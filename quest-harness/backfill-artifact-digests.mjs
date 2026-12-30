import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDomain, resolveDomainScope } from './mapper-bootstrap.mjs';

const SHA256 = /^[a-f0-9]{64}$/;
const RECORD = /^[a-z_][a-z0-9_]*:[A-Za-z0-9_]+$/;
const SOURCE = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;
const LIMIT = { observations: 2000, captures: 6000, artifacts: 6000 };
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const idText = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? `${value.tb}:${value.id}` :
  value?.id !== undefined ? idText(value.id) : String(value);

function id(value, table) {
  const result = idText(value);
  if (!RECORD.test(result) || (table && !result.startsWith(table + ':'))) {
    throw new Error('Unsupported scoped record ID');
  }
  return result;
}

async function sql(config, statement) {
  const url = new URL('sql', config.url.endsWith('/') ? config.url : config.url + '/');
  const response = await (config.fetchImpl ?? fetch)(url, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
      'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
      Accept: 'application/json', 'Content-Type': 'text/plain',
    },
    body: statement,
  });
  if (!response.ok) throw new Error('SurrealDB HTTP ' + response.status);
  const results = await response.json();
  if (!Array.isArray(results) || results.some((row) => row.status !== 'OK')) {
    throw new Error('SurrealDB rejected digest backfill query');
  }
  return results.map((row) => row.result);
}

async function select(config, statement, label, max) {
  const [rows] = await sql(config, statement + ` LIMIT ${max + 1};`);
  if (!Array.isArray(rows) || rows.length > max) throw new Error(label + ' exceeds bounded read');
  return rows;
}

async function selectByIds(config, table, fields, field, ids, label, max) {
  const result = [];
  for (let i = 0; i < ids.length; i += 200) {
    const batch = ids.slice(i, i + 200);
    result.push(...await select(config,
      `SELECT ${fields} FROM ${table} WHERE ${field} IN [${batch.join(',')}]`, label, max));
    if (result.length > max) throw new Error(label + ' exceeds bounded read');
  }
  return result;
}

async function verifiedPath(root, filename, expectedDirectory) {
  if (!path.isAbsolute(filename)) throw new Error('unsafe_path');
  const file = await realpath(filename);
  if (path.dirname(file) !== expectedDirectory ||
      !(await stat(file)).isFile() || path.relative(root, file).startsWith('..')) {
    throw new Error('unsafe_path');
  }
  return file;
}

/** Verify both capture files against the same job's manifest and DB observation. */
export async function verifyLegacyPair({ observation, captures, artifacts, evidenceRoot,
  origin, application }) {
  const match = SOURCE.exec(observation.source_id ?? '');
  if (!match) throw new Error('unsupported_source_id');
  const [, jobId, sourceId] = match;
  if (new URL(observation.address_shown).origin !== origin) throw new Error('outside_origin');
  const root = await realpath(evidenceRoot);
  const jobDirectory = await realpath(path.join(root, 'job-' + digest(jobId).slice(0, 16)));
  if (path.dirname(jobDirectory) !== root) throw new Error('unsafe_path');
  const manifestFile = await verifiedPath(root, path.join(jobDirectory, sourceId + '.json'), jobDirectory);
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  if (captures.length !== 2 ||
      new Set(captures.map((edge) => edge.position)).size !== 2) throw new Error('capture_pair_missing');
  const byPosition = new Map(captures.map((edge) => [edge.position, edge]));
  const entries = [
    ['screenshot', 'screenshotPath', 'screenshotSha256'],
    ['accessibility snapshot', 'snapshotPath', 'snapshotSha256'],
  ];
  if (manifest.sourceId !== sourceId || manifest.url !== observation.address_shown ||
      manifest.title !== observation.title ||
      new Date(manifest.capturedAt).getTime() !== new Date(observation.observed_at).getTime()) {
    throw new Error('manifest_observation_mismatch');
  }
  const verified = [];
  for (const [position, pathKey, shaKey] of entries) {
    const edge = byPosition.get(position);
    const artifact = artifacts.get(id(edge?.out, 'artifact'));
    const expected = manifest[shaKey];
    if (!artifact || id(artifact.application, 'application') !== application ||
        artifact.reference !== manifest[pathKey] || !SHA256.test(expected ?? '')) {
      throw new Error('manifest_artifact_mismatch');
    }
    const file = await verifiedPath(root, artifact.reference, jobDirectory);
    if (path.basename(file) !== sourceId + (position === 'screenshot' ? '.png' : '.snapshot.txt')) {
      throw new Error('unexpected_capture_filename');
    }
    if (digest(await readFile(file)) !== expected) throw new Error('capture_hash_mismatch');
    if (artifact.sha256 != null && artifact.sha256 !== expected) throw new Error('db_digest_conflict');
    if (edge.content?.sha256 != null && edge.content.sha256 !== expected) {
      throw new Error('edge_digest_conflict');
    }
    verified.push({ artifactId: id(artifact.id, 'artifact'), sha256: expected,
      missing: artifact.sha256 == null });
  }
  return verified;
}

export async function backfillArtifactDigests(operator, domain, { apply = false,
  resolveScope = resolveDomainScope } = {}) {
  const parsed = normalizeDomain(domain);
  const config = { ...operator.surreal, fetchImpl: operator.surreal.fetchImpl ?? fetch };
  for (const field of ['url', 'namespace', 'database', 'username', 'password']) {
    if (typeof config[field] !== 'string' || !config[field]) throw new Error('Missing SurrealDB ' + field);
  }
  const evidenceRoot = operator.browser?.evidenceRoot;
  if (!path.isAbsolute(evidenceRoot ?? '')) throw new Error('Private absolute evidenceRoot is required');
  const plan = await resolveScope({ ...config, allowedOrigins: [parsed.origin] }, parsed.hostname);
  if (plan.bootstrapNeeded) throw new Error('No materialized autonomous scope for this domain');
  const application = id('application:' + plan.applicationId, 'application');
  const context = id('observation_context:' + plan.contextId, 'observation_context');
  const observations = (await select(config,
    `SELECT id, source, source_id, context, address_shown, title, observed_at FROM ui_observation WHERE context = ${context} AND source = "app_explorer"`,
    'observations', LIMIT.observations)).filter((row) => {
    try { return new URL(row.address_shown).origin === parsed.origin; } catch { return false; }
  });
  const observationIds = observations.map((row) => id(row.id, 'ui_observation'));
  const captures = await selectByIds(config, 'captured_in', 'id, in, out, position, content',
    'in', observationIds, 'captures', LIMIT.captures);
  const artifactIds = [...new Set(captures.map((row) => id(row.out, 'artifact')))];
  const artifactRows = await selectByIds(config, 'artifact',
    'id, application, reference, sha256', 'id', artifactIds, 'artifacts', LIMIT.artifacts);
  const artifacts = new Map(artifactRows.map((row) => [id(row.id, 'artifact'), row]));
  const captureMap = new Map();
  for (const row of captures) {
    const key = id(row.in, 'ui_observation');
    if (!captureMap.has(key)) captureMap.set(key, []);
    captureMap.get(key).push(row);
  }
  const verified = new Map();
  const skipped = {};
  for (const observation of observations) {
    try {
      const pair = await verifyLegacyPair({ observation,
        captures: captureMap.get(id(observation.id)) ?? [], artifacts,
        evidenceRoot, origin: parsed.origin, application });
      for (const item of pair) {
        const prior = verified.get(item.artifactId);
        if (prior && prior.sha256 !== item.sha256) throw new Error('duplicate_digest_conflict');
      }
      for (const item of pair) {
        verified.set(item.artifactId, item);
      }
    } catch (error) {
      const reason = /^[a-z_]+$/.test(error.message) ? error.message : 'unverifiable';
      skipped[reason] = (skipped[reason] ?? 0) + 1;
    }
  }
  const missing = [...verified.values()].filter((item) => item.missing);
  if (apply) {
    for (const item of missing) {
      await sql(config, `UPDATE ONLY ${item.artifactId} SET sha256 = "${item.sha256}" WHERE sha256 = NONE RETURN NONE;`);
      const [rows] = await sql(config, `SELECT sha256 FROM ${item.artifactId};`);
      if (rows?.[0]?.sha256 !== item.sha256) throw new Error('Concurrent digest conflict during backfill');
    }
  }
  return { mode: apply ? 'applied' : 'dry_run', observations: observations.length,
    verifiedArtifacts: verified.size, eligibleMissingDigests: missing.length,
    updatedDigests: apply ? missing.length : 0, skippedObservations: skipped };
}

async function main() {
  if (process.argv[2] !== '--domain' || !process.argv[3] ||
      ![4, 5].includes(process.argv.length) ||
      (process.argv.length === 5 && process.argv[4] !== '--apply')) {
    throw new Error('Usage: node backfill-artifact-digests.mjs --domain exact.example [--apply]');
  }
  const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
  const operator = JSON.parse(await readFile(operatorPath, 'utf8'));
  operator.surreal.password = operator.surreal.password ??
    (operator.surreal.passwordFile ? (await readFile(operator.surreal.passwordFile, 'utf8')).trim() :
      process.env.QUEST_SURREAL_PASSWORD);
  const result = await backfillArtifactDigests(operator, process.argv[3],
    { apply: process.argv[4] === '--apply' });
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`Quest digest backfill: ${error.message}\n`); process.exitCode = 1; });
}
