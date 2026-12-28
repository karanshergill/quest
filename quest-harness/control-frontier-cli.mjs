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
  const endpoint = new URL('sql', config.url.endsWith('/') ? config.url : `${config.url}/`);
  const reply = await fetch(endpoint, { method: 'POST', headers: {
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
async function byIds(config, table, fields, field, ids, limit) {
  if (!ids.length) return [];
  const rows = [];
  for (let i = 0; i < ids.length; i += 150) {
    const [part] = await sql(config, `SELECT ${fields} FROM ${table} WHERE ${field} IN [${ids.slice(i, i + 150).join(',')}] LIMIT ${limit + 1};`);
    if (!Array.isArray(part) || part.length > limit) throw new Error('Scoped evidence query was truncated');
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

/** Keep the newest bounded evidence while making omitted history explicit. */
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

/** Keep both capture and receipt reads inside one frozen evidence boundary. */
export function scopedEvidenceStatements(context, snapshotCutoff = null) {
  const frozen = snapshotCutoff ? ` AND observed_at <= d'${snapshotCutoff}'` : '';
  return {
    selected: [
      `SELECT id, source_id, address_shown FROM ui_observation WHERE context = ${context}${frozen} ORDER BY observed_at DESC LIMIT 201`,
      `SELECT id, source_id, before, after FROM interaction_occurrence WHERE context = ${context}${frozen} ORDER BY observed_at DESC LIMIT 201`,
    ],
    deferred: snapshotCutoff ? [
      `SELECT id FROM ui_observation WHERE context = ${context} AND observed_at > d'${snapshotCutoff}' LIMIT 1`,
      `SELECT id FROM interaction_occurrence WHERE context = ${context} AND observed_at > d'${snapshotCutoff}' LIMIT 1`,
    ] : null,
  };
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
  if (snapshotCutoff !== null &&
      (typeof snapshotCutoff !== 'string' ||
       !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(snapshotCutoff) ||
       !Number.isFinite(Date.parse(snapshotCutoff)) ||
       new Date(snapshotCutoff).toISOString() !== snapshotCutoff ||
       Date.parse(snapshotCutoff) > Date.now() + 60_000)) {
    throw new Error('Invalid frozen evidence cutoff');
  }
  const statements = scopedEvidenceStatements(context, snapshotCutoff);
  const [observationRows, interactionRows] = await sql(config,
    statements.selected.join(';\\n') + ';');
  const deferred = statements.deferred
    ? await sql(config, statements.deferred.join(';\\n') + ';')
    : [[], []];
  const newerEvidenceDeferred = deferred.some((rows) => Array.isArray(rows) && rows.length > 0);
  const bounded = boundRecentEvidence(observationRows, interactionRows);
  const { observations, interactions, sourceTruncated } = bounded;
  const scopedObservations = observations.filter((row) => matchingOrigin(row.address_shown, parsed.origin));
  const observationIds = new Set(scopedObservations.map((row) => checked(row.id)));
  const scopedInteractions = interactions.filter((row) =>
    observationIds.has(checked(row.before)) && observationIds.has(checked(row.after)));
  const evidenceIds = [...observationIds, ...scopedInteractions.map((row) => checked(row.id))];
  const links = await byIds(config, 'captured_in', 'in, out, position, content', 'in', evidenceIds, 600);
  const artifactIds = [...new Set(links.map((row) => checked(row.out)))];
  const artifactRows = await byIds(config, 'artifact', 'id, reference, sha256', 'id', artifactIds, 600);
  const artifact = new Map(artifactRows.map((row) => [checked(row.id), row]));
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
    return { path: item?.reference ?? null, sha: digest(item, matches[0]) };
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
    // Existing writer records one receipt link; its position is numeric 1.
    const receipt = capture(evidenceId, '1');
    return { evidenceId, sourceId: row.source_id,
      beforeEvidenceId: checked(row.before), afterEvidenceId: checked(row.after),
      receiptPath: receipt.path, receiptSha256: receipt.sha };
  });
  const frontier = await deriveControlFrontier({ origin: parsed.origin,
    evidenceRoot: operator.browser?.evidenceRoot,
    observations: observationInputs, interactions: interactionInputs,
    maxControls, controlAfterKey });
  return { ...frontier, scopeId: `mapping_scope:${plan.scopeId}`,
    contextId: `observation_context:${plan.contextId}`,
    scanTruncated: sourceTruncated || frontier.scanTruncated,
    truncated: sourceTruncated || frontier.truncated,
    sourceTruncated, omittedAtLeast: bounded.omittedAtLeast,
    snapshotCutoff, newerEvidenceDeferred };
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
