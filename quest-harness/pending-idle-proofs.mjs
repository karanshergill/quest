import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { readGapDiagnostics } from './gap-diagnostics.mjs';

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const SOURCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const JOB = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const SHA = /^[a-f0-9]{64}$/;
const HASH_DIR = /^job-[a-f0-9]{16}$/;
const MAX_DIRS = 1000;
const MAX_PROOFS = 1000;
const MAX_FILE_BYTES = 20000;
const MAX_DB_ROWS = 4000;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const idText = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? idText(value.id) : String(value);
const resultRows = (value) => Array.isArray(value) ? value : [];

function validate(config) {
  if (!ID.test(config?.applicationId ?? '') || !ID.test(config?.scopeId ?? '') ||
      !ID.test(config?.contextId ?? '') ||
      !path.isAbsolute(config.evidenceRoot ?? '') ||
      typeof config.allowedOrigin !== 'string' ||
      new URL(config.allowedOrigin).origin !== config.allowedOrigin) {
    throw new Error('Exact scoped context, origin and evidence root are required');
  }
  for (const key of ['namespace', 'database', 'username', 'password']) {
    if (typeof config[key] !== 'string' || !config[key]) throw new Error(key + ' is required');
  }
  const url = new URL(config.url ?? config.surrealUrl ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SurrealDB URL must use HTTP(S)');
  return { ...config, url, fetchImpl: config.fetchImpl ?? fetch };
}

async function sql(config, statements) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : config.url.href + '/');
  const response = await config.fetchImpl(endpoint, { method: 'POST',
    headers: { Authorization: 'Basic ' +
      Buffer.from(config.username + ':' + config.password).toString('base64'),
    'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
    Accept: 'application/json', 'Content-Type': 'text/plain' },
    body: statements.join(';\n') + ';' });
  if (!response.ok) throw new Error('SurrealDB pending idle read HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.length !== statements.length ||
      rows.some((row) => row.status !== 'OK' || !Array.isArray(row.result) ||
        row.result.length > MAX_DB_ROWS)) {
    throw new Error('Scoped pending idle database read was rejected or truncated');
  }
  return rows.map((row) => row.result);
}

async function boundedFile(root, file) {
  const actual = await realpath(file);
  if (path.dirname(actual) !== root || path.dirname(file) !== root) {
    throw new Error('wrong_directory');
  }
  const meta = await stat(actual);
  if (!meta.isFile() || meta.size < 1 || meta.size > MAX_FILE_BYTES) {
    throw new Error('invalid_size');
  }
  return readFile(actual);
}

async function verifiedAsset(root, file, expectedSha, maxBytes) {
  if (!SHA.test(expectedSha ?? '') || typeof file !== 'string') throw new Error('invalid_asset');
  const actual = await realpath(file);
  if (path.dirname(actual) !== root || path.dirname(file) !== root) {
    throw new Error('invalid_asset');
  }
  const meta = await stat(actual);
  if (!meta.isFile() || meta.size < 1 || meta.size > maxBytes ||
      hash(await readFile(actual)) !== expectedSha) throw new Error('invalid_asset');
}

async function verifyProof(evidenceRoot, root, file, origin) {
  const bytes = await boundedFile(root, file);
  const proof = JSON.parse(bytes.toString('utf8'));
  if (!JOB.test(proof.sourceJobId ?? '') || !SOURCE.test(proof.idleId ?? '') ||
      !SOURCE.test(proof.beforeSourceId ?? '') || !SOURCE.test(proof.afterSourceId ?? '') ||
      new Set([proof.idleId, proof.beforeSourceId, proof.afterSourceId]).size !== 3 ||
      path.basename(file) !== proof.idleId + '.idle.json' ||
      ![evidenceRoot, path.join(evidenceRoot,
        'job-' + hash(proof.sourceJobId).slice(0, 16))].includes(root) ||
      !SHA.test(proof.beforeSnapshotSha256 ?? '') ||
      !SHA.test(proof.afterSnapshotSha256 ?? '') ||
      !SHA.test(proof.startScreenshotSha256 ?? '') ||
      !SHA.test(proof.afterScreenshotSha256 ?? '') ||
      !SHA.test(proof.beforeManifestSha256 ?? '') ||
      !SHA.test(proof.afterManifestSha256 ?? '') ||
      proof.beforeSnapshotSha256 !== proof.afterSnapshotSha256 ||
      proof.startScreenshotSha256 !== proof.afterScreenshotSha256 ||
      proof.requestOpen !== false || proof.domMutations !== 0 ||
      proof.userEvents !== 0 || !Number.isFinite(proof.unchangedForMs) ||
      proof.unchangedForMs < 5000 || proof.unchangedForMs > 30_000) {
    throw new Error('invalid_proof');
  }
  let url;
  try { url = new URL(proof.url); } catch { throw new Error('invalid_origin'); }
  if (url.origin !== origin) return null;
  if (url.username || url.password || url.hash) throw new Error('invalid_origin');
  const started = Date.parse(proof.startedAt), finished = Date.parse(proof.afterCapturedAt);
  if (!Number.isFinite(started) || !Number.isFinite(finished) ||
      finished - started !== proof.unchangedForMs) throw new Error('invalid_interval');
  const beforeBytes = await boundedFile(root, path.join(root, proof.beforeSourceId + '.json'));
  const afterBytes = await boundedFile(root, path.join(root, proof.afterSourceId + '.json'));
  if (hash(beforeBytes) !== proof.beforeManifestSha256 ||
      hash(afterBytes) !== proof.afterManifestSha256) throw new Error('manifest_digest_mismatch');
  const before = JSON.parse(beforeBytes.toString('utf8'));
  const after = JSON.parse(afterBytes.toString('utf8'));
  if (before.sourceId !== proof.beforeSourceId ||
      after.sourceId !== proof.afterSourceId ||
      before.snapshotSha256 !== proof.beforeSnapshotSha256 ||
      after.snapshotSha256 !== proof.afterSnapshotSha256 ||
      after.screenshotSha256 !== proof.afterScreenshotSha256 ||
      before.url !== proof.url || after.url !== proof.url) {
    throw new Error('manifest_mismatch');
  }
  if (root !== evidenceRoot &&
      (proof.browserBackend !== 'interceptor' ||
        before.browserBackend !== 'interceptor' ||
        after.browserBackend !== 'interceptor' ||
        !SHA.test(proof.fullUrlSha256 ?? '') ||
        proof.fullUrlSha256 !== before.fullUrlSha256 ||
        proof.fullUrlSha256 !== after.fullUrlSha256)) {
    throw new Error('manifest_mismatch');
  }
  return { ...proof, beforeCapture: before, afterCapture: after,
    proofDir: root, idleProofPath: file, idleProofSha256: hash(bytes) };
}

/** Read-only, scope-bound proof queue. Confirmation always rechecks this evidence. */
export async function readPendingIdleProofs(rawConfig) {
  const config = validate(rawConfig);
  let evidenceRoot;
  try { evidenceRoot = await realpath(config.evidenceRoot); }
  catch {
    return { count: 0, items: [], scannedComplete: false,
      truncationReason: 'evidence_root_unavailable',
      verificationFailures: { count: 0, byReason: {} }, notReady: {} };
  }
  const entries = await readdir(evidenceRoot, { withFileTypes: true });
  const folders = entries.filter((entry) => entry.isDirectory() && HASH_DIR.test(entry.name));
  const direct = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.idle.json'));
  if (folders.length > MAX_DIRS) {
    return { count: 0, items: [], scannedComplete: false,
      truncationReason: 'proof_directory_budget_exceeded',
      verificationFailures: { count: 0, byReason: {} }, notReady: {} };
  }
  const candidates = direct.map((entry) => [evidenceRoot, entry.name]);
  for (const folder of folders) {
    const dir = path.join(evidenceRoot, folder.name);
    const files = await readdir(dir, { withFileTypes: true });
    for (const entry of files) {
      if (entry.isFile() && entry.name.endsWith('.idle.json')) candidates.push([dir, entry.name]);
    }
    if (candidates.length > MAX_PROOFS) break;
  }
  if (candidates.length > MAX_PROOFS) {
    return { count: 0, items: [], scannedComplete: false,
      truncationReason: 'proof_file_budget_exceeded',
      verificationFailures: { count: 0, byReason: {} }, notReady: {} };
  }
  candidates.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const proofRows = [], failures = {};
  for (const [dir, name] of candidates) {
    try {
      const proof = await verifyProof(evidenceRoot, dir, path.join(dir, name),
        config.allowedOrigin);
      if (proof) proofRows.push(proof);
    } catch (error) {
      const reason = ['wrong_directory', 'invalid_size', 'invalid_proof',
        'invalid_origin', 'invalid_interval', 'manifest_digest_mismatch',
        'manifest_mismatch'].includes(error?.message) ? error.message : 'proof_unverified';
      failures[reason] = (failures[reason] ?? 0) + 1;
    }
  }
  if (!proofRows.length) return { count: 0, items: [], scannedComplete: true,
    truncationReason: null,
    verificationFailures: { count: Object.values(failures).reduce((a, b) => a + b, 0),
      byReason: failures }, notReady: {} };
  const source = 'app_explorer';
  const refs = proofRows.map((proof) => {
    const beforeShort = hash(config.applicationId + '/' + source + '/' +
      proof.sourceJobId + '/' + proof.beforeSourceId).slice(0, 24);
    const afterShort = hash(config.applicationId + '/' + source + '/' +
      proof.sourceJobId + '/' + proof.afterSourceId).slice(0, 24);
    return { proof,
      beforeClaimId: 'claim:map_presence_' + beforeShort,
      afterClaimId: 'claim:map_presence_' + afterShort,
      beforeObservationId: 'ui_observation:map_' + beforeShort,
      afterObservationId: 'ui_observation:map_' + afterShort };
  });
  const claims = [...new Set(refs.flatMap((row) =>
    [row.beforeClaimId, row.afterClaimId]))];
  const observations = [...new Set(refs.flatMap((row) =>
    [row.beforeObservationId, row.afterObservationId]))];
  if (claims.length > 2000 || observations.length > 2000) {
    throw new Error('Pending idle database read exceeds bounded IDs');
  }
  const [claimRows, observationRows, relationRows, supportRows] = await sql(config, [
    'SELECT id, application, standing FROM claim WHERE id IN [' + claims.join(',') + '] LIMIT 4001',
    'SELECT id, context, source_id, at_rest FROM ui_observation WHERE id IN [' +
      observations.join(',') + '] LIMIT 4001',
    'SELECT id, in, out FROM instance_of WHERE in IN [' +
      observations.join(',') + '] LIMIT 4001',
    'SELECT in, out FROM supported_by WHERE in IN [' +
      claims.join(',') + '] AND out IN [' + observations.join(',') + '] LIMIT 4001',
  ]);
  const claimMap = new Map(resultRows(claimRows).map((row) => [idText(row.id), row]));
  const observationMap = new Map(resultRows(observationRows).map((row) => [idText(row.id), row]));
  const support = new Set(resultRows(supportRows).map((row) =>
    idText(row.in) + '/' + idText(row.out)));
  const gaps = await readGapDiagnostics(config, { kind: 'unsettled state',
    pageSize: 100, maxItems: 10000 });
  if (!gaps.scannedComplete) return { count: 0, items: [], scannedComplete: false,
    truncationReason: gaps.truncationReason ?? 'gap_view_incomplete',
    verificationFailures: { count: Object.values(failures).reduce((a, b) => a + b, 0),
      byReason: failures }, notReady: {} };
  const gapIds = new Set(gaps.items.map((item) => item.id));
  const items = [], notReady = {};
  const skip = (reason) => { notReady[reason] = (notReady[reason] ?? 0) + 1; };
  for (const row of refs) {
    const beforeClaim = claimMap.get(row.beforeClaimId);
    const afterClaim = claimMap.get(row.afterClaimId);
    const beforeObs = observationMap.get(row.beforeObservationId);
    const afterObs = observationMap.get(row.afterObservationId);
    if (idText(beforeClaim?.application) !== 'application:' + config.applicationId ||
        idText(afterClaim?.application) !== 'application:' + config.applicationId ||
        idText(beforeObs?.context) !== 'observation_context:' + config.contextId ||
        idText(afterObs?.context) !== 'observation_context:' + config.contextId ||
        beforeObs?.source_id !== row.proof.sourceJobId + '/' + row.proof.beforeSourceId ||
        afterObs?.source_id !== row.proof.sourceJobId + '/' + row.proof.afterSourceId ||
        !support.has(row.beforeClaimId + '/' + row.beforeObservationId) ||
        !support.has(row.afterClaimId + '/' + row.afterObservationId)) {
      skip('scope_or_provenance_mismatch'); continue;
    }
    if (beforeClaim.standing !== 'active' || afterClaim.standing !== 'active') {
      skip('presence_review_pending'); continue;
    }
    const beforeInstanceId = 'instance_of:map_' +
      row.beforeObservationId.slice('ui_observation:map_'.length);
    const afterInstanceId = 'instance_of:map_' +
      row.afterObservationId.slice('ui_observation:map_'.length);
    const beforeStates = resultRows(relationRows).filter((edge) =>
      idText(edge.id) === beforeInstanceId &&
      idText(edge.in) === row.beforeObservationId).map((edge) => idText(edge.out));
    const afterEdges = resultRows(relationRows).filter((edge) =>
      idText(edge.id) === afterInstanceId &&
      idText(edge.in) === row.afterObservationId);
    const states = [...new Set(afterEdges.map((edge) => idText(edge.out))
      .filter((state) => beforeStates.includes(state) &&
        /^ui_state:[a-z][a-z0-9_]{0,79}$/.test(state)))];
    if (states.length !== 1) { skip('state_classification_missing'); continue; }
    const stateId = states[0];
    if (!gapIds.has(stateId) || afterObs.at_rest === true) {
      skip('state_already_settled_or_outside_scope'); continue;
    }
    try {
      for (const capture of [row.proof.beforeCapture, row.proof.afterCapture]) {
        await verifiedAsset(row.proof.proofDir, capture.screenshotPath,
          capture.screenshotSha256, 30_000_000);
        await verifiedAsset(row.proof.proofDir, capture.snapshotPath,
          capture.snapshotSha256, 5_000_000);
      }
      await verifiedAsset(row.proof.proofDir,
        path.join(row.proof.proofDir, row.proof.idleId + '.idle-start.png'),
        row.proof.startScreenshotSha256, 30_000_000);
    } catch {
      skip('proof_artifacts_unverified'); continue;
    }
    items.push({ sourceJobId: row.proof.sourceJobId, idleId: row.proof.idleId,
      beforeSourceId: row.proof.beforeSourceId,
      afterSourceId: row.proof.afterSourceId, stateId,
      idleProofPath: row.proof.idleProofPath,
      idleProofSha256: row.proof.idleProofSha256,
      beforeClaimId: row.beforeClaimId, afterClaimId: row.afterClaimId });
  }
  items.sort((a, b) => a.sourceJobId.localeCompare(b.sourceJobId) ||
    a.idleId.localeCompare(b.idleId));
  return { count: items.length, items, scannedComplete: true,
    truncationReason: null,
    verificationFailures: { count: Object.values(failures).reduce((a, b) => a + b, 0),
      byReason: failures }, notReady };
}
