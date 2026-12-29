import { Buffer } from 'node:buffer';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveControlFrontier } from './control-frontier.mjs';
import { normalizeDomain, resolveDomainScope } from './mapper-bootstrap.mjs';

const RECORD = /^[a-z_][a-z0-9_]*:[A-Za-z0-9_]+$/;
const id = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? `${value.tb}:${value.id}` :
  value?.id !== undefined ? id(value.id) : String(value);
function checked(value) {
  const result = id(value);
  if (!RECORD.test(result)) throw new Error('Invalid record ID in scoped evidence');
  return result;
}
async function sql(config, statement) {
  const base = String(config.url);
  const endpoint = new URL('sql', base.endsWith('/') ? base : `${base}/`);
  const reply = await (config.fetchImpl ?? fetch)(endpoint, { method: 'POST', headers: {
    Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`,
    'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body: statement });
  if (!reply.ok) throw new Error(`SurrealDB HTTP ${reply.status}`);
  const results = await reply.json();
  if (!Array.isArray(results) || results.some((entry) => entry.status !== 'OK')) {
    throw new Error('SurrealDB rejected scoped control read');
  }
  return results.map((entry) => entry.result);
}
async function byIds(config, table, fields, field, ids, limit, perIdLimit = 1) {
  if (!ids.length) return [];
  const rows = [];
  for (let i = 0; i < ids.length; i += 150) {
    const batch = ids.slice(i, i + 150);
    const batchLimit = batch.length * perIdLimit;
    const [part] = await sql(config, `SELECT ${fields} FROM ${table} WHERE ${field} IN [${batch.join(',')}] LIMIT ${batchLimit + 1};`);
    if (!Array.isArray(part) || part.length > batchLimit) throw new Error('Scoped evidence query was truncated');
    rows.push(...part);
    if (rows.length > limit) throw new Error('Scoped evidence exceeds reader limit');
  }
  return rows;
}
function matchingOrigin(value, origin) {
  try { return new URL(value).origin === origin; } catch { return false; }
}
function digest(artifact, link) {
  const stored = artifact?.sha256, linked = link?.content?.sha256;
  if (stored && linked && stored !== linked) return null;
  return stored ?? linked ?? null;
}

const PAGE_SIZE = 128;
const SCAN_LIMIT = 4096;

/** A bounded slice is retained for compatibility with callers presenting rows. */
export function boundRecentEvidence(observations, interactions, limit = 200) {
  if (!Array.isArray(observations) || !Array.isArray(interactions) ||
      !Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error('Scoped control evidence rows are malformed');
  }
  return { observations: observations.slice(0, limit),
    interactions: interactions.slice(0, limit),
    sourceTruncated: observations.length > limit || interactions.length > limit,
    omittedAtLeast: { observations: Math.max(0, observations.length - limit),
      interactions: Math.max(0, interactions.length - limit) } };
}

/** Keyset pages keep every selected row inside one frozen, scope-bound read. */
export function scopedEvidenceStatements(context, snapshotCutoff = null, {
  observationAfter = '', interactionAfter = '', pageSize = PAGE_SIZE,
} = {}) {
  if (!checked(context).startsWith('observation_context:')) {
    throw new Error('Invalid scoped evidence context');
  }
  if (snapshotCutoff !== null &&
      (typeof snapshotCutoff !== 'string' ||
       !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(snapshotCutoff) ||
       !Number.isFinite(Date.parse(snapshotCutoff)) ||
       new Date(snapshotCutoff).toISOString() !== snapshotCutoff)) {
    throw new Error('Invalid scoped evidence cutoff');
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE) {
    throw new Error('Invalid scoped evidence page size');
  }
  if (observationAfter && !checked(observationAfter).startsWith('ui_observation:')) {
    throw new Error('Invalid observation cursor');
  }
  if (interactionAfter && !checked(interactionAfter).startsWith('interaction_occurrence:')) {
    throw new Error('Invalid interaction cursor');
  }
  const frozen = snapshotCutoff ? ` AND observed_at <= d'${snapshotCutoff}'` : '';
  return {
    selected: [
      `SELECT id, context, source_id, address_shown, observed_at FROM ui_observation WHERE context = ${context}${frozen}${observationAfter ? ` AND id > ${observationAfter}` : ''} ORDER BY id ASC LIMIT ${pageSize + 1}`,
      `SELECT id, context, source_id, before, after, observed_at FROM interaction_occurrence WHERE context = ${context}${frozen}${interactionAfter ? ` AND id > ${interactionAfter}` : ''} ORDER BY id ASC LIMIT ${pageSize + 1}`,
    ],
    deferred: snapshotCutoff ? [
      `SELECT id FROM ui_observation WHERE context = ${context} AND observed_at > d'${snapshotCutoff}' LIMIT 1`,
      `SELECT id FROM interaction_occurrence WHERE context = ${context} AND observed_at > d'${snapshotCutoff}' LIMIT 1`,
    ] : null,
  };
}

/** Read all available pages within an explicit budget; never disguise a partial scan. */
export async function readPagedScopedEvidence(config, context, {
  snapshotCutoff = null, scanLimit = SCAN_LIMIT, pageSize = PAGE_SIZE,
  sourceAfter = null,
} = {}) {
  if (!Number.isInteger(scanLimit) || scanLimit < 1 || scanLimit > SCAN_LIMIT ||
      !Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE) {
    throw new Error('Invalid scoped evidence scan budget');
  }
  if (sourceAfter !== null &&
      (!snapshotCutoff || typeof sourceAfter !== 'object' || Array.isArray(sourceAfter) ||
       !Object.hasOwn(sourceAfter, 'observations') ||
       !Object.hasOwn(sourceAfter, 'interactions') ||
       [sourceAfter.observations, sourceAfter.interactions].some((cursor) =>
         cursor !== null && (typeof cursor !== 'string' || !cursor)))) {
    throw new Error('A frozen cutoff and both source cursors are required to resume');
  }
  if (sourceAfter?.observations) {
    const cursor = checked(sourceAfter.observations);
    if (!cursor.startsWith('ui_observation:')) throw new Error('Invalid observation resume cursor');
  }
  if (sourceAfter?.interactions) {
    const cursor = checked(sourceAfter.interactions);
    if (!cursor.startsWith('interaction_occurrence:')) throw new Error('Invalid interaction resume cursor');
  }
  const streams = [
    { kind: 'observations', rows: [], cursor: sourceAfter?.observations ?? '',
      complete: sourceAfter?.observations === null && sourceAfter !== null, more: false },
    { kind: 'interactions', rows: [], cursor: sourceAfter?.interactions ?? '',
      complete: sourceAfter?.interactions === null && sourceAfter !== null, more: false },
  ];
  while (streams.some((stream) => !stream.complete)) {
    const active = streams.filter((stream) => !stream.complete);
    const queries = active.map((stream) => {
      const size = Math.min(pageSize, scanLimit - stream.rows.length);
      const plan = scopedEvidenceStatements(context, snapshotCutoff, {
        observationAfter: streams[0].cursor, interactionAfter: streams[1].cursor,
        pageSize: size,
      });
      return plan.selected[stream.kind === 'observations' ? 0 : 1];
    });
    const results = await sql(config, queries.join(';\n') + ';');
    for (let i = 0; i < active.length; i++) {
      const stream = active[i], result = results[i];
      const size = Math.min(pageSize, scanLimit - stream.rows.length);
      if (!Array.isArray(result) || result.length > size + 1) {
        throw new Error('Scoped evidence page is malformed or exceeds its bound');
      }
      const rows = result.slice(0, size);
      for (const row of rows) {
        const rowId = checked(row.id);
        if (!rowId.startsWith(stream.kind === 'observations' ? 'ui_observation:' : 'interaction_occurrence:') ||
            (stream.cursor && rowId <= stream.cursor) || checked(row.context) !== context) {
          throw new Error('Scoped evidence page escaped its context or cursor');
        }
        stream.cursor = rowId;
      }
      stream.rows.push(...rows);
      stream.complete = result.length <= size || stream.rows.length >= scanLimit;
      stream.more = result.length > size;
    }
  }
  const deferred = snapshotCutoff
    ? await sql(config, scopedEvidenceStatements(context, snapshotCutoff)
      .deferred.join(';\n') + ';') : [[], []];
  return {
    observations: streams[0].rows, interactions: streams[1].rows,
    sourceTruncated: streams.some((stream) => stream.more),
    omittedAtLeast: {
      observations: streams[0].more ? 1 : 0,
      interactions: streams[1].more ? 1 : 0,
    },
    sourceCursor: {
      observations: streams[0].more ? streams[0].cursor : null,
      interactions: streams[1].more ? streams[1].cursor : null,
    },
    sourceWindow: {
      observationLimit: scanLimit, interactionLimit: scanLimit,
      observationsOmittedAtLeast: streams[0].more ? 1 : 0,
      interactionsOmittedAtLeast: streams[1].more ? 1 : 0,
    },
    newerEvidenceDeferred: deferred.some((rows) => Array.isArray(rows) && rows.length > 0),
  };
}

/** Close interaction endpoints, resolve captures, and verify locally. */
export async function deriveScopedFrontierFromRows(config, origin, evidenceRoot,
  observationRows, interactionRows, { snapshotCutoff = null, maxControls = 250,
    controlAfterKey = '' } = {}) {
  const context = config.contextId
    ? checked(config.contextId.startsWith('observation_context:') ?
      config.contextId : `observation_context:${config.contextId}`) : null;
  const observations = new Map(observationRows.map((row) => [checked(row.id), row]));
  const missing = [...new Set(interactionRows.flatMap((row) =>
    [checked(row.before), checked(row.after)]))].filter((rowId) => !observations.has(rowId));
  if (missing.some((rowId) => !rowId.startsWith('ui_observation:'))) {
    throw new Error('Interaction endpoint is not an observation');
  }
  if (missing.length && !context) throw new Error('Context is required to close receipt endpoints');
  const endpoints = await byIds(config, 'ui_observation',
    'id, context, source_id, address_shown, observed_at', 'id', missing, missing.length);
  for (const row of endpoints) {
    const rowId = checked(row.id);
    if (checked(row.context) === context && (!snapshotCutoff ||
        Date.parse(row.observed_at) <= Date.parse(snapshotCutoff))) observations.set(rowId, row);
  }
  const scopedObservations = [...observations.values()]
    .filter((row) => matchingOrigin(row.address_shown, origin));
  const scopedIds = new Set(scopedObservations.map((row) => checked(row.id)));
  const scopedInteractions = interactionRows.filter((row) =>
    scopedIds.has(checked(row.before)) || scopedIds.has(checked(row.after)));
  const evidenceIds = [...scopedIds, ...scopedInteractions.map((row) => checked(row.id))];
  const links = await byIds(config, 'captured_in', 'in, out, position, content',
    'in', evidenceIds, evidenceIds.length * 8, 8);
  const artifactIds = [...new Set(links.map((row) => checked(row.out)))];
  const artifactRows = await byIds(config, 'artifact',
    'id, application, source, availability, reference, sha256', 'id',
    artifactIds, artifactIds.length);
  const artifact = new Map(artifactRows.filter((row) =>
    (!config.applicationId || checked(row.application) === `application:${config.applicationId}`) &&
    row.source === 'app_explorer' && row.availability === 'available'
  ).map((row) => [checked(row.id), row]));
  const linked = new Map();
  for (const link of links) {
    const evidenceId = checked(link.in);
    if (!linked.has(evidenceId)) linked.set(evidenceId, []);
    linked.get(evidenceId).push(link);
  }
  const capture = (evidenceId, position) => {
    const matches = (linked.get(evidenceId) ?? []).filter((row) => String(row.position) === position);
    if (matches.length !== 1) return { path: null, sha: null };
    const item = artifact.get(checked(matches[0].out));
    return { path: item?.reference ?? null, sha: item ? digest(item, matches[0]) : null };
  };
  const observationInputs = scopedObservations.map((row) => {
    const evidenceId = checked(row.id);
    const screenshot = capture(evidenceId, 'screenshot');
    const snapshot = capture(evidenceId, 'accessibility snapshot');
    return { evidenceId, sourceId: row.source_id, url: row.address_shown,
      screenshotPath: screenshot.path, screenshotSha256: screenshot.sha,
      snapshotPath: snapshot.path, snapshotSha256: snapshot.sha };
  });
  const interactionInputs = scopedInteractions.map((row) => {
    const evidenceId = checked(row.id);
    const receipt = capture(evidenceId, '1');
    return { evidenceId, sourceId: row.source_id,
      beforeEvidenceId: checked(row.before), afterEvidenceId: checked(row.after),
      receiptPath: receipt.path, receiptSha256: receipt.sha };
  });
  return deriveControlFrontier({ origin, evidenceRoot,
    observations: observationInputs, interactions: interactionInputs,
    knownObservationIds: [...scopedIds], maxObservations: observationInputs.length,
    maxInteractions: interactionInputs.length, maxControls, controlAfterKey });
}

/** Read-only adapter; the verifier refuses missing and conflicting digest inputs. */
export async function readScopedControlFrontier(operator, domain, { maxControls = 250,
  controlAfterKey = '', snapshotCutoff = null } = {}) {
  const parsed = normalizeDomain(domain);
  const config = { ...operator.surreal };
  if (!config.password) throw new Error('SurrealDB password is required');
  const plan = await resolveDomainScope({ ...config, allowedOrigins: [parsed.origin] }, parsed.hostname);
  if (plan.bootstrapNeeded) throw new Error('No autonomous scope exists for this domain');
  const context = checked(`observation_context:${plan.contextId}`);
  config.contextId = context;
  config.applicationId = plan.applicationId;
  if (snapshotCutoff !== null &&
      (typeof snapshotCutoff !== 'string' ||
       !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(snapshotCutoff) ||
       !Number.isFinite(Date.parse(snapshotCutoff)) ||
       new Date(snapshotCutoff).toISOString() !== snapshotCutoff ||
       Date.parse(snapshotCutoff) > Date.now() + 60_000)) {
    throw new Error('Invalid frozen evidence cutoff');
  }
  const cutoff = snapshotCutoff ?? new Date(Date.now() - 1).toISOString();
  const scanned = await readPagedScopedEvidence(config, context, { snapshotCutoff: cutoff });
  const frontier = await deriveScopedFrontierFromRows(config, parsed.origin,
    operator.browser?.evidenceRoot, scanned.observations, scanned.interactions,
    { snapshotCutoff: cutoff, maxControls, controlAfterKey });
  return { ...frontier, scopeId: `mapping_scope:${plan.scopeId}`,
    contextId: `observation_context:${plan.contextId}`,
    scanTruncated: scanned.sourceTruncated || frontier.scanTruncated,
    truncated: scanned.sourceTruncated || frontier.truncated,
    sourceTruncated: scanned.sourceTruncated, omittedAtLeast: scanned.omittedAtLeast,
    sourceCursor: scanned.sourceCursor, sourceWindow: scanned.sourceWindow,
    snapshotCutoff: cutoff, newerEvidenceDeferred: scanned.newerEvidenceDeferred };
}

async function main() {
  if (process.argv[2] !== '--domain' || !process.argv[3] || process.argv[4] !== '--out' ||
      !process.argv[5] || process.argv.length !== 6) {
    throw new Error('Usage: node control-frontier-cli.mjs --domain exact.example --out /private/control-frontier.json');
  }
  const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
  const operator = JSON.parse(await readFile(operatorPath, 'utf8'));
  operator.surreal.password = operator.surreal.password ??
    (operator.surreal.passwordFile ? (await readFile(operator.surreal.passwordFile, 'utf8')).trim() :
      process.env.QUEST_SURREAL_PASSWORD);
  const result = await readScopedControlFrontier(operator, process.argv[3]);
  const out = path.resolve(process.argv[5]);
  await mkdir(path.dirname(out), { recursive: true, mode: 0o700 });
  await writeFile(out, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  const riskCounts = {};
  for (const route of result.routes) for (const lead of route.controls) {
    riskCounts[lead.riskHint] = (riskCounts[lead.riskHint] ?? 0) + 1;
  }
  process.stdout.write(JSON.stringify({ destination: out, routeCount: result.routes.length,
    visibleControlLeads: result.routes.reduce((sum, route) => sum + route.controlCount, 0),
    riskCounts, ambiguousSameRouteActions: result.ambiguousInteractions.length,
    observationsVerified: result.observationsVerified, failures: result.failures.length,
    truncated: result.truncated }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`Quest control frontier: ${error.message}\n`); process.exitCode = 1; });
}
