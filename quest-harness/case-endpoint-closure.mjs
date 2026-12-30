import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { resolveDomainScope } from './mapper-bootstrap.mjs';

const SIMPLE = /^[a-z][a-z0-9_]{0,79}$/;
const SOURCE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const JOB = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const OBS = /^ui_observation:[a-z][a-z0-9_]{0,79}$/;
const ACTION = /^interaction_occurrence:[a-z][a-z0-9_]{0,79}$/;
const ARTIFACT = /^artifact:[a-z][a-z0-9_]{0,79}$/;
const EDGE = /^(captured_in|supported_by):[a-z][a-z0-9_]{0,79}$/;
const SHA = /^[a-f0-9]{64}$/;
const MAX_CASES = 100;
const MAX_QUEUE_PAGES = 16;
const MAX_EVIDENCE = 48;
const MAX_CAPTURE = 150;
const MAX_ASSET = 16 * 1024 * 1024;
const MAX_TOTAL = 128 * 1024 * 1024;
const q = JSON.stringify;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const id = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? id(value.id) : String(value);
const first = (rows) => Array.isArray(rows) ? rows[0] : rows;
const sorted = (values) => [...values].sort();
const list = (values) => '[' + values.join(',') + ']';
const same = (a, b) => q(sorted(a)) === q(sorted(b));

function configFor(raw) {
  for (const key of ['applicationId', 'scopeId', 'contextId']) {
    if (!SIMPLE.test(raw[key] ?? '')) throw new Error('Invalid exact scope');
  }
  for (const key of ['namespace', 'database', 'username', 'password']) {
    if (typeof raw[key] !== 'string' || !raw[key]) throw new Error('Incomplete SurrealDB settings');
  }
  const origin = new URL(raw.allowedOrigin);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== raw.allowedOrigin ||
      origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
    throw new Error('Exact allowed origin required');
  }
  if (!path.isAbsolute(raw.evidenceRoot ?? '')) throw new Error('Absolute private evidence root required');
  const url = new URL(raw.url ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SurrealDB URL must be HTTP(S)');
  return { ...raw, url, evidenceRoot: path.resolve(raw.evidenceRoot),
    fetchImpl: raw.fetchImpl ?? fetch };
}
async function sql(config, body) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : config.url.href + '/');
  const response = await config.fetchImpl(endpoint, { method: 'POST', headers: {
    Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
    'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body });
  if (!response.ok) throw new Error('SurrealDB HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.some((row) => row.status !== 'OK')) {
    throw new Error('SurrealDB endpoint closure query rejected: ' +
      (rows?.find((row) => row.status !== 'OK')?.detail ?? 'invalid response'));
  }
  return rows.map((row) => row.result);
}
function scoped(config) {
  return { app: 'application:' + config.applicationId,
    scope: 'mapping_scope:' + config.scopeId,
    context: 'observation_context:' + config.contextId };
}
function sourceParts(value) {
  const parts = String(value ?? '').split('/');
  if (parts.length !== 2 || !JOB.test(parts[0]) || !JOB.test(parts[1])) {
    throw new Error('Evidence lacks a bounded mapper job/source ID');
  }
  return { jobId: parts[0], sourceId: parts[1] };
}
function date(value) {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) throw new Error('Evidence has no valid timestamp');
  return timestamp;
}
function exactOrigin(value, origin) {
  if (new URL(value).origin !== origin) throw new Error('Evidence URL is outside exact origin');
}
export function artifactMetadataIssue(row) {
  if (!ARTIFACT.test(id(row?.id))) return 'artifact_id_invalid';
  if (row.source !== 'app_explorer') return 'artifact_source_mismatch';
  if (row.availability !== 'available') return 'artifact_unavailable';
  if (!SHA.test(row.sha256 ?? '')) return 'artifact_digest_metadata_invalid';
  if (!path.isAbsolute(row.reference ?? '')) return 'artifact_reference_not_absolute';
  return null;
}
async function verifiedBytes(root, row, expectedSha) {
  // A legacy receipt may have no artifact digest, while its immutable capture
  // edge already contains the digest verified when the action was recorded.
  // Never replace a present digest or derive a missing one from bytes alone.
  const effectiveSha = row.sha256 ?? expectedSha;
  const issue = artifactMetadataIssue({ ...row, sha256: effectiveSha });
  if (issue) throw Object.assign(new Error('Unverified artifact metadata'), {
    endpointCode: issue,
  });
  if (expectedSha && expectedSha !== effectiveSha) {
    throw new Error('Receipt edge and artifact digest disagree');
  }
  const file = path.resolve(row.reference);
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_ASSET) {
    throw new Error('Artifact is not a bounded regular file');
  }
  const actual = await realpath(file);
  if (!actual.startsWith(root + path.sep)) throw new Error('Artifact escaped private evidence root');
  const bytes = await readFile(actual);
  if (bytes.length !== info.size || hash(bytes) !== effectiveSha) {
    throw new Error('Artifact SHA-256 mismatch');
  }
  return { file: actual, bytes, sha256: effectiveSha };
}
async function verifiedManifest(root, observation, screenshot, snapshot) {
  const source = sourceParts(observation.source_id);
  const directory = path.join(root, 'job-' + hash(source.jobId).slice(0, 16));
  if (path.dirname(screenshot.file) !== directory || path.dirname(snapshot.file) !== directory) {
    throw new Error('Capture artifacts are outside their mapper job directory');
  }
  const filename = path.join(directory, source.sourceId + '.json');
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_ASSET) {
    throw new Error('Capture manifest is not a bounded regular file');
  }
  const actual = await realpath(filename);
  if (actual !== filename) throw new Error('Capture manifest path changed');
  const bytes = await readFile(actual);
  if (bytes.length !== info.size) throw new Error('Capture manifest changed while reading');
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (manifest.sourceId !== source.sourceId || manifest.url !== observation.address_shown ||
      date(manifest.capturedAt) !== date(observation.observed_at) ||
      manifest.screenshotPath !== screenshot.file || manifest.snapshotPath !== snapshot.file ||
      manifest.screenshotSha256 !== hash(screenshot.bytes) ||
      manifest.snapshotSha256 !== hash(snapshot.bytes)) {
    throw new Error('Capture manifest disagrees with observation or artifact bytes');
  }
  return hash(bytes);
}

/** Verify recorded before/action/after evidence without navigating or changing a claim. */
export async function verifyScopedEndpointEvidence(rawConfig, oldEvidenceIds, { expectedJobId } = {}) {
  const config = configFor(rawConfig);
  if (!Array.isArray(oldEvidenceIds) || !oldEvidenceIds.length ||
      oldEvidenceIds.length > MAX_EVIDENCE || new Set(oldEvidenceIds).size !== oldEvidenceIds.length ||
      oldEvidenceIds.some((value) => !OBS.test(value) && !ACTION.test(value))) {
    throw new Error('Case evidence is absent, duplicated, malformed, or beyond budget');
  }
  if (expectedJobId && !JOB.test(expectedJobId)) throw new Error('Invalid expected mapper job');
  const { app, scope, context } = scoped(config);
  const originalObs = oldEvidenceIds.filter((value) => OBS.test(value));
  const actionIds = oldEvidenceIds.filter((value) => ACTION.test(value));
  if (!actionIds.length) return { oldEvidenceIds, addedEvidenceIds: [],
    newEvidenceIds: oldEvidenceIds, interactions: [], observations: [], captures: [],
    artifacts: [], claims: [], supports: [], sessions: [], artifactFingerprint: null,
    manifestFingerprint: null };
  const [scopeRows, contextRows, interactions] = await sql(config, [
    'SELECT id, application FROM ' + scope,
    'SELECT id, application FROM ' + context,
    'SELECT id, application, context, source, source_id, kind, origin, before, after, observed_at FROM interaction_occurrence WHERE id IN ' +
      list(actionIds) + ' LIMIT ' + (MAX_EVIDENCE + 1),
  ].join(';\n') + ';');
  if (id(first(scopeRows)?.application) !== app || id(first(contextRows)?.application) !== app ||
      interactions.length !== actionIds.length) throw new Error('Scoped interaction inventory is incomplete');
  const endpoints = [];
  const claimIds = [];
  for (const occurrence of interactions) {
    const source = sourceParts(occurrence.source_id);
    if (!actionIds.includes(id(occurrence.id)) || id(occurrence.application) !== app ||
        id(occurrence.context) !== context || occurrence.source !== 'app_explorer' ||
        occurrence.kind !== 'ui' || occurrence.origin !== 'normal' ||
        (expectedJobId && source.jobId !== expectedJobId) ||
        !OBS.test(id(occurrence.before)) || !OBS.test(id(occurrence.after)) ||
        id(occurrence.before) === id(occurrence.after)) {
      throw new Error('Interaction is outside exact actor or has invalid endpoints');
    }
    endpoints.push(id(occurrence.before), id(occurrence.after));
    claimIds.push('claim:map_transition_' + hash(config.applicationId + '/' + occurrence.source_id).slice(0, 24));
  }
  const obsIds = sorted(new Set([...originalObs, ...endpoints]));
  if (obsIds.length + actionIds.length > MAX_EVIDENCE) {
    throw new Error('Closed case evidence exceeds budget');
  }
  const allEvidence = [...obsIds, ...actionIds];
  const [observations, captures, claims, supports] = await sql(config, [
    'SELECT id, application, context, session, source, source_id, address_shown, observed_at FROM ui_observation WHERE id IN ' +
      list(obsIds) + ' LIMIT ' + (MAX_EVIDENCE + 1),
    'SELECT id, in, out, position, content FROM captured_in WHERE in IN ' +
      list(allEvidence) + ' LIMIT ' + (MAX_CAPTURE + 1),
    'SELECT id, application, source, author, basis, standing, missing FROM claim WHERE id IN ' +
      list(claimIds) + ' LIMIT ' + (MAX_EVIDENCE + 1),
    'SELECT id, in, out FROM supported_by WHERE in IN ' +
      list(claimIds) + ' LIMIT ' + (MAX_EVIDENCE * 3 + 1),
  ].join(';\n') + ';');
  if (observations.length !== obsIds.length || captures.length > MAX_CAPTURE ||
      claims.length !== new Set(claimIds).size || supports.length > MAX_EVIDENCE * 3) {
    throw new Error('Endpoint captures or direct claim inventory is incomplete');
  }
  const byObs = new Map(observations.map((row) => [id(row.id), row]));
  const byClaim = new Map(claims.map((row) => [id(row.id), row]));
  for (const row of observations) {
    if (!obsIds.includes(id(row.id)) || id(row.application) !== app ||
        id(row.context) !== context || row.source !== 'app_explorer' ||
        (expectedJobId && sourceParts(row.source_id).jobId !== expectedJobId)) {
      throw new Error('Observation is outside exact actor or mapper source');
    }
    exactOrigin(row.address_shown, config.allowedOrigin);
    const source = sourceParts(row.source_id);
    const sessionId = 'exploration_session:map_' +
      hash(config.applicationId + '/app_explorer/' + source.jobId).slice(0, 24);
    if (id(row.session) !== sessionId) throw new Error('Observation is outside its mapper session');
  }
  for (let index = 0; index < interactions.length; index++) {
    const row = interactions[index];
    const before = byObs.get(id(row.before)), after = byObs.get(id(row.after));
    const job = sourceParts(row.source_id).jobId;
    const claimId = 'claim:map_transition_' + hash(config.applicationId + '/' + row.source_id).slice(0, 24);
    const claim = byClaim.get(claimId);
    if (!before || !after || sourceParts(before.source_id).jobId !== job ||
        sourceParts(after.source_id).jobId !== job ||
        date(before.observed_at) > date(row.observed_at) ||
        date(row.observed_at) > date(after.observed_at) ||
        !claim || id(claim.application) !== app || claim.source !== 'app_explorer' ||
        claim.basis !== 'observed' || claim.missing != null ||
        !['candidate', 'active'].includes(claim.standing) ||
        !same(supports.filter((edge) => id(edge.in) === claimId).map((edge) => id(edge.out)),
          [id(row.before), id(row.id), id(row.after)])) {
      throw new Error('Interaction lacks exact bracketing observations and direct live claim');
    }
    exactOrigin(before.address_shown, config.allowedOrigin);
    exactOrigin(after.address_shown, config.allowedOrigin);
  }
  const sessionIds = sorted(new Set(observations.map((row) => id(row.session))));
  const [sessions] = await sql(config,
    'SELECT id, application, context, source, source_id FROM exploration_session WHERE id IN ' +
      list(sessionIds) + ' LIMIT ' + (MAX_EVIDENCE + 1) + ';');
  if (sessions.length !== sessionIds.length || sessions.some((row) =>
    !sessionIds.includes(id(row.id)) || id(row.application) !== app ||
    id(row.context) !== context || row.source !== 'app_explorer' ||
    !JOB.test(row.source_id ?? ''))) throw new Error('Mapper session is missing or foreign');
  const bySession = new Map(sessions.map((row) => [id(row.id), row]));
  if (observations.some((row) => bySession.get(id(row.session))?.source_id !==
      sourceParts(row.source_id).jobId)) throw new Error('Mapper session source disagrees with observation');
  if (captures.length !== obsIds.length * 2 + actionIds.length ||
      captures.some((row) => !EDGE.test(id(row.id)) || !allEvidence.includes(id(row.in)) ||
        !ARTIFACT.test(id(row.out)))) throw new Error('Capture edge set is incomplete or ambiguous');
  const artifactIds = sorted(new Set(captures.map((row) => id(row.out))));
  const [artifacts] = await sql(config,
    'SELECT id, application, source, availability, reference, sha256 FROM artifact WHERE id IN ' +
      list(artifactIds) + ' LIMIT ' + (MAX_CAPTURE + 1) + ';');
  if (artifacts.length !== artifactIds.length) throw new Error('Captured artifact records are missing');
  const missingDigests = artifacts.filter((row) => !SHA.test(row.sha256 ?? ''));
  const receiptDigestAdditions = [];
  for (const row of missingDigests) {
    const links = captures.filter((edge) => id(edge.out) === id(row.id));
    const position = links.some((edge) => Number(edge.position) === 1) ? 'receipt' :
      links.some((edge) => edge.position === 'screenshot') ? 'screenshot' :
        links.some((edge) => edge.position === 'accessibility snapshot') ? 'snapshot' : 'other';
    if (row.sha256 == null && links.length === 1 &&
        ACTION.test(id(links[0].in)) && Number(links[0].position) === 1 &&
        SHA.test(links[0].content?.sha256 ?? '')) {
      receiptDigestAdditions.push({ id: id(row.id), sha256: links[0].content.sha256 });
    } else {
      throw Object.assign(new Error('Unverified artifact metadata'), {
        endpointCode: 'artifact_digest_' +
          (row.sha256 == null ? 'missing_' : 'invalid_') + position,
      });
    }
  }
  const receiptDigestById = new Map(receiptDigestAdditions.map((row) => [row.id, row.sha256]));
  const root = await realpath(config.evidenceRoot);
  const byArtifact = new Map();
  let total = 0;
  for (const row of artifacts) {
    if (id(row.application) !== app || !artifactIds.includes(id(row.id))) {
      throw new Error('Captured artifact belongs to another application');
    }
    const verified = await verifiedBytes(root, row, receiptDigestById.get(id(row.id)));
    total += verified.bytes.length;
    if (total > MAX_TOTAL) throw new Error('Verified artifact budget exceeded');
    byArtifact.set(id(row.id), { row, ...verified });
  }
  const manifests = [];
  for (const observation of observations) {
    const edges = captures.filter((edge) => id(edge.in) === id(observation.id));
    const screenshot = edges.filter((edge) => edge.position === 'screenshot');
    const snapshot = edges.filter((edge) => edge.position === 'accessibility snapshot');
    if (edges.length !== 2 || screenshot.length !== 1 || snapshot.length !== 1) {
      throw new Error('Observation screenshot or snapshot capture is ambiguous');
    }
    const image = byArtifact.get(id(screenshot[0].out));
    const tree = byArtifact.get(id(snapshot[0].out));
    for (const edge of edges) {
      if (!byArtifact.has(id(edge.out)) ||
          (edge.content?.sha256 && edge.content.sha256 !== byArtifact.get(id(edge.out)).row.sha256)) {
        throw new Error('Observation capture digest disagrees with artifact');
      }
    }
    manifests.push(id(observation.id) + '/' + await verifiedManifest(root, observation, image, tree));
  }
  for (const occurrence of interactions) {
    const edges = captures.filter((edge) => id(edge.in) === id(occurrence.id));
    if (edges.length !== 1 || Number(edges[0].position) !== 1) {
      throw new Error('Performed receipt capture is missing or ambiguous');
    }
    const artifact = byArtifact.get(id(edges[0].out));
    const source = sourceParts(occurrence.source_id);
    const before = byObs.get(id(occurrence.before)), after = byObs.get(id(occurrence.after));
    const jobDirectory = path.join(root, 'job-' + hash(source.jobId).slice(0, 16));
    if (!artifact || edges[0].content?.sha256 !== artifact.sha256 ||
        edges[0].content?.interactionId !== source.sourceId ||
        path.dirname(artifact.file) !== jobDirectory ||
        path.basename(artifact.file) !== source.sourceId + '.interaction.json') {
      throw new Error('Receipt capture disagrees with recorded interaction');
    }
    const receipt = JSON.parse(artifact.bytes.toString('utf8'));
    if (receipt.status !== 'performed' || !['click', 'fill', 'press', 'select'].includes(receipt.action) ||
        receipt.interactionId !== source.sourceId ||
        receipt.beforeSourceId !== sourceParts(before.source_id).sourceId ||
        receipt.url !== before.address_shown || receipt.resultUrl !== after.address_shown ||
        date(receipt.performedAt) !== date(occurrence.observed_at)) {
      throw new Error('Performed receipt disagrees with before/action/after evidence');
    }
    exactOrigin(receipt.url, config.allowedOrigin);
    exactOrigin(receipt.resultUrl, config.allowedOrigin);
  }
  const addedEvidenceIds = sorted(new Set(endpoints.filter((value) => !oldEvidenceIds.includes(value))));
  const newEvidenceIds = [...oldEvidenceIds, ...addedEvidenceIds];
  return { oldEvidenceIds, addedEvidenceIds, newEvidenceIds,
    interactions, observations, captures, artifacts, claims, supports, sessions,
    receiptDigestAdditions,
    artifactFingerprint: hash(q(sorted(artifacts.map((row) =>
      id(row.id) + '/' + byArtifact.get(id(row.id)).sha256)))),
    manifestFingerprint: hash(q(sorted(manifests))) };
}

/** Compare all database links and digests again inside the caller's write transaction. */
export function endpointEvidenceGuards(proof) {
  const statements = [];
  function guard(name, recordId, fields, message) {
    const variable = '$' + name;
    const conditions = Object.entries(fields).map(([key, value]) =>
      variable + '[0].' + key + ' != ' + value);
    const projected = [...new Set(Object.keys(fields).map((key) => key.split('.')[0]))];
    statements.push('LET ' + variable + ' = SELECT id, ' + projected.join(', ') +
      ' FROM ' + recordId);
    statements.push('IF ' + variable + '.len() != 1 OR ' + conditions.join(' OR ') +
      ' { THROW ' + q(message) + ' }');
  }
  for (const [kind, rows] of [['i', proof.interactions], ['o', proof.observations],
    ['a', proof.artifacts], ['c', proof.claims], ['s', proof.sessions]]) {
    rows.forEach((row, index) => {
      const fields = kind === 'i' ? {
        application: id(row.application), context: id(row.context), source: q(row.source),
        source_id: q(row.source_id), kind: q(row.kind), origin: q(row.origin),
        before: id(row.before), after: id(row.after),
        observed_at: 'd' + q(new Date(row.observed_at).toISOString()),
      } : kind === 'o' ? {
        application: id(row.application), context: id(row.context), session: id(row.session),
        source: q(row.source), source_id: q(row.source_id), address_shown: q(row.address_shown),
        observed_at: 'd' + q(new Date(row.observed_at).toISOString()),
      } : kind === 'a' ? {
        application: id(row.application), source: q(row.source),
        availability: q(row.availability), reference: q(row.reference),
        sha256: row.sha256 == null ? 'NONE' : q(row.sha256),
      } : kind === 'c' ? {
        application: id(row.application), source: q(row.source), author: q(row.author),
        basis: q(row.basis), standing: q(row.standing), missing: 'NONE',
      } : { application: id(row.application), context: id(row.context),
        source: q(row.source), source_id: q(row.source_id) };
      guard(kind + index, id(row.id), fields, 'Endpoint evidence changed before case write');
    });
  }
  [...proof.captures, ...proof.supports].forEach((row, index) => {
    const fields = { in: id(row.in), out: id(row.out) };
    if ('position' in row) fields.position = q(row.position);
    if (row.content?.sha256) fields['content.sha256'] = q(row.content.sha256);
    if (row.content?.interactionId) fields['content.interactionId'] = q(row.content.interactionId);
    guard('e' + index, id(row.id), fields, 'Endpoint evidence edge changed before case write');
  });
  const evidence = [...proof.observations, ...proof.interactions].map((row) => id(row.id));
  const claims = proof.claims.map((row) => id(row.id));
  statements.push('LET $captureSet = SELECT id FROM captured_in WHERE in IN ' + list(evidence));
  statements.push('IF array::sort($captureSet.map(|$r| $r.id)) != ' +
    list(sorted(proof.captures.map((row) => id(row.id)))) +
    ' { THROW "Capture edge set changed before case write" }');
  statements.push('LET $supportSet = SELECT id FROM supported_by WHERE in IN ' + list(claims));
  statements.push('IF array::sort($supportSet.map(|$r| $r.id)) != ' +
    list(sorted(proof.supports.map((row) => id(row.id)))) +
    ' { THROW "Direct claim support changed before case write" }');
  return statements;
}

export function endpointReceiptDigestBackfillStatements(proof) {
  return (proof.receiptDigestAdditions ?? []).map((row) =>
    'UPDATE ONLY ' + row.id + ' SET sha256 = ' + q(row.sha256) +
    ' WHERE sha256 = NONE RETURN NONE');
}

/** A finite, aggregate-safe vocabulary; never report raw error messages or paths. */
export function endpointBlockerCode(error) {
  if (['artifact_id_invalid', 'artifact_source_mismatch', 'artifact_unavailable',
    'artifact_digest_metadata_invalid', 'artifact_reference_not_absolute']
    .includes(error?.endpointCode)) return error.endpointCode;
  if (/^artifact_digest_(?:missing|invalid)_(?:receipt|screenshot|snapshot|other)$/
    .test(error?.endpointCode ?? '')) return error.endpointCode;
  if (['ENOENT', 'EACCES', 'ENOTDIR'].includes(error?.code)) return 'local_evidence_unavailable';
  const codes = new Map([
    ['Evidence lacks a bounded mapper job/source ID', 'source_id_invalid'],
    ['Evidence has no valid timestamp', 'time_invalid'],
    ['Evidence URL is outside exact origin', 'origin_mismatch'],
    ['Unverified artifact metadata', 'artifact_metadata_invalid'],
    ['Artifact is not a bounded regular file', 'artifact_file_invalid'],
    ['Artifact escaped private evidence root', 'artifact_root_escape'],
    ['Artifact SHA-256 mismatch', 'artifact_digest_mismatch'],
    ['Receipt edge and artifact digest disagree', 'receipt_digest_conflict'],
    ['Capture artifacts are outside their mapper job directory', 'capture_job_directory_mismatch'],
    ['Capture manifest is not a bounded regular file', 'manifest_file_invalid'],
    ['Capture manifest path changed', 'manifest_path_changed'],
    ['Capture manifest changed while reading', 'manifest_read_changed'],
    ['Capture manifest disagrees with observation or artifact bytes', 'manifest_observation_mismatch'],
    ['Case evidence is absent, duplicated, malformed, or beyond budget', 'case_evidence_invalid'],
    ['Scoped interaction inventory is incomplete', 'interaction_inventory_incomplete'],
    ['Interaction is outside exact actor or has invalid endpoints', 'interaction_scope_or_endpoint_invalid'],
    ['Closed case evidence exceeds budget', 'closed_evidence_budget'],
    ['Endpoint captures or direct claim inventory is incomplete', 'capture_or_claim_inventory_incomplete'],
    ['Observation is outside exact actor or mapper source', 'observation_scope_invalid'],
    ['Observation is outside its mapper session', 'observation_session_mismatch'],
    ['Interaction lacks exact bracketing observations and direct live claim', 'action_claim_or_time_mismatch'],
    ['Mapper session is missing or foreign', 'mapper_session_missing'],
    ['Mapper session source disagrees with observation', 'mapper_session_source_mismatch'],
    ['Capture edge set is incomplete or ambiguous', 'capture_edge_set_invalid'],
    ['Captured artifact records are missing', 'artifact_index_incomplete'],
    ['Captured artifact belongs to another application', 'artifact_application_mismatch'],
    ['Verified artifact budget exceeded', 'artifact_budget'],
    ['Observation screenshot or snapshot capture is ambiguous', 'observation_capture_ambiguous'],
    ['Observation capture digest disagrees with artifact', 'observation_capture_digest_mismatch'],
    ['Performed receipt capture is missing or ambiguous', 'receipt_capture_ambiguous'],
    ['Receipt capture disagrees with recorded interaction', 'receipt_capture_binding_mismatch'],
    ['Performed receipt disagrees with before/action/after evidence', 'receipt_observation_binding_mismatch'],
    ['Case is not an active, unsplit, unreviewed observed case', 'case_state_ineligible'],
    ['Case has proposal, review, or split history', 'case_review_history'],
    ['Endpoint closure did not retain its exact audit and case evidence', 'post_write_integrity'],
  ]);
  if (codes.has(error?.message)) return codes.get(error.message);
  if (String(error?.message).startsWith('SurrealDB endpoint closure query rejected:')) {
    return 'database_statement_rejected';
  }
  return 'verification_unknown';
}

async function caseFor(config, sourceId) {
  if (!SOURCE.test(sourceId ?? '')) throw new Error('Invalid internal case source ID');
  const { app, scope, context } = scoped(config);
  const [rows] = await sql(config,
    'SELECT id, application, scope, source_id, status, observed_context, evidence_refs, map_records, ' +
      'contract_ref, superseded_by, derived_from FROM coverage_case WHERE application = ' + app +
      ' AND scope = ' + scope + ' AND source_id = ' + q(sourceId) + ' LIMIT 2;');
  if (rows.length !== 1 || id(rows[0].application) !== app || id(rows[0].scope) !== scope ||
      id(rows[0].observed_context) !== context || rows[0].status !== 'observed_unmapped' ||
      (rows[0].map_records ?? []).length || rows[0].contract_ref ||
      rows[0].superseded_by || rows[0].derived_from) {
    throw new Error('Case is not an active, unsplit, unreviewed observed case');
  }
  return rows[0];
}
export async function enrichCaseEndpoints(rawConfig, sourceId, { inspectOnly = false } = {}) {
  const config = configFor(rawConfig);
  const { app, scope, context } = scoped(config);
  const item = await caseFor(config, sourceId);
  const caseId = id(item.id);
  const oldRefs = (item.evidence_refs ?? []).map(id);
  const [proposals, reviews, splits] = await sql(config, [
    'SELECT id FROM quest_case_contract WHERE coverage_case = ' + caseId + ' LIMIT 1',
    'SELECT id FROM quest_case_contract_review WHERE coverage_case = ' + caseId + ' LIMIT 1',
    'SELECT id FROM quest_case_split WHERE parent = ' + caseId + ' LIMIT 1',
  ].join(';\n') + ';');
  if (proposals.length || reviews.length || splits.length) {
    throw new Error('Case has proposal, review, or split history');
  }
  const proof = await verifyScopedEndpointEvidence(config, oldRefs);
  if (!proof.addedEvidenceIds.length) return { status: 'unchanged', added: 0 };
  if (inspectOnly) return { status: 'verified', added: proof.addedEvidenceIds.length,
    evidenceCount: proof.newEvidenceIds.length };
  const oldHash = hash(q(sorted(oldRefs))), newHash = hash(q(sorted(proof.newEvidenceIds)));
  const auditId = 'quest_case_endpoint_enrichment:close_' +
    hash(caseId + '/' + oldHash).slice(0, 24);
  const claimRefs = sorted(proof.claims.map((row) => id(row.id)));
  const actionRefs = sorted(proof.interactions.map((row) => id(row.id)));
  const statements = [
    'BEGIN',
    'UPDATE ONLY ' + app + ' SET turn += 1 RETURN NONE',
    'LET $case = SELECT id, application, scope, source_id, status, observed_context, evidence_refs, ' +
      'map_records, contract_ref, superseded_by, derived_from FROM ' + caseId,
    'IF $case.len() != 1 OR $case[0].application != ' + app +
      ' OR $case[0].scope != ' + scope + ' OR $case[0].source_id != ' + q(sourceId) +
      ' OR $case[0].status != "observed_unmapped" OR $case[0].observed_context != ' + context +
      ' OR $case[0].map_records.len() != 0 OR $case[0].contract_ref != NONE' +
      ' OR $case[0].superseded_by != NONE OR $case[0].derived_from != NONE' +
      ' OR $case[0].evidence_refs != ' + list(oldRefs) +
      ' { THROW "Case changed before endpoint closure" }',
    'LET $proposals = SELECT id FROM quest_case_contract WHERE coverage_case = ' + caseId,
    'LET $reviews = SELECT id FROM quest_case_contract_review WHERE coverage_case = ' + caseId,
    'LET $splits = SELECT id FROM quest_case_split WHERE parent = ' + caseId,
    'IF $proposals.len() != 0 OR $reviews.len() != 0 OR $splits.len() != 0' +
      ' { THROW "Case review or split changed" }',
    ...endpointEvidenceGuards(proof),
    ...endpointReceiptDigestBackfillStatements(proof),
    'CREATE ONLY ' + auditId + ' SET application = ' + app + ', scope = ' + scope +
      ', context = ' + context + ', coverage_case = ' + caseId +
      ', source_id = ' + q(sourceId) +
      ', old_evidence_refs = ' + list(oldRefs) +
      ', added_evidence_refs = ' + list(proof.addedEvidenceIds) +
      ', new_evidence_refs = ' + list(proof.newEvidenceIds) +
      ', interaction_refs = ' + list(actionRefs) +
      ', supporting_claim_refs = ' + list(claimRefs) +
      ', digest_added_artifact_refs = ' +
      list(proof.receiptDigestAdditions.map((row) => row.id)) +
      ', old_evidence_sha256 = ' + q(oldHash) +
      ', new_evidence_sha256 = ' + q(newHash) +
      ', verified_artifact_sha256 = ' + q(proof.artifactFingerprint) +
      ', verified_manifest_sha256 = ' + q(proof.manifestFingerprint) +
      ', verifier = "quest-endpoint-closure" RETURN NONE',
    'UPDATE ONLY ' + caseId + ' SET evidence_refs = array::concat($case[0].evidence_refs, ' +
      list(proof.addedEvidenceIds) + '), checked_at = time::now()' +
      ' WHERE status = "observed_unmapped" RETURN NONE',
    'COMMIT',
  ];
  await sql(config, statements.join(';\n') + ';');
  const [caseRows, auditRows, digestRows] = await sql(config, [
    'SELECT id, status, evidence_refs FROM ' + caseId,
    'SELECT id, coverage_case, old_evidence_sha256, new_evidence_sha256, digest_added_artifact_refs FROM ' + auditId,
    proof.receiptDigestAdditions.length ?
      'SELECT id, sha256 FROM artifact WHERE id IN ' +
        list(proof.receiptDigestAdditions.map((row) => row.id)) : 'RETURN []',
  ].join(';\n') + ';');
  if (first(caseRows)?.status !== 'observed_unmapped' ||
      !same((first(caseRows)?.evidence_refs ?? []).map(id), proof.newEvidenceIds) ||
      id(first(auditRows)?.coverage_case) !== caseId ||
      first(auditRows)?.old_evidence_sha256 !== oldHash ||
      first(auditRows)?.new_evidence_sha256 !== newHash ||
      !same((first(auditRows)?.digest_added_artifact_refs ?? []).map(id),
        proof.receiptDigestAdditions.map((row) => row.id)) ||
      digestRows.length !== proof.receiptDigestAdditions.length ||
      digestRows.some((row) => proof.receiptDigestAdditions.find((item) =>
        item.id === id(row.id))?.sha256 !== row.sha256)) {
    throw new Error('Endpoint closure did not retain its exact audit and case evidence');
  }
  return { status: 'enriched', added: proof.addedEvidenceIds.length,
    auditId, evidenceCount: proof.newEvidenceIds.length };
}

/** A bounded domain queue; no case IDs are required from the operator. */
export async function readEndpointClosureQueue(rawConfig) {
  const config = configFor(rawConfig);
  const { app, scope, context } = scoped(config);
  const eligible = [];
  let total = 0;
  let cursor = null;
  let scannedComplete = false;
  for (let page = 0; page < MAX_QUEUE_PAGES; page++) {
    const [rows] = await sql(config,
      'SELECT source_id, evidence_refs, observed_context, derived_from, superseded_by, ' +
        'map_records, contract_ref FROM coverage_case WHERE application = ' + app +
        ' AND scope = ' + scope + ' AND status = "observed_unmapped"' +
        (cursor === null ? '' : ' AND source_id > ' + q(cursor)) +
        ' ORDER BY source_id LIMIT ' + (MAX_CASES + 1) + ';');
    const boundedRows = rows.slice(0, MAX_CASES);
    total += boundedRows.length;
    const possible = boundedRows.filter((row) => id(row.observed_context) === context &&
      !row.derived_from && !row.superseded_by && !row.contract_ref &&
      !(row.map_records ?? []).length &&
      (row.evidence_refs ?? []).some((value) => ACTION.test(id(value))) &&
      SOURCE.test(row.source_id ?? ''));
    const actionIds = sorted(new Set(possible.flatMap((row) => (row.evidence_refs ?? [])
      .map(id).filter((value) => ACTION.test(value)))));
    if (actionIds.length > MAX_CASES * MAX_EVIDENCE) {
      throw new Error('Scoped interaction queue exceeds bounded pass');
    }
    const [actions] = actionIds.length ? await sql(config,
      'SELECT id, before, after FROM interaction_occurrence WHERE id IN ' +
        list(actionIds) + ' LIMIT ' + (actionIds.length + 1) + ';') : [[]];
    if (actions.length > actionIds.length) throw new Error('Scoped interaction queue is ambiguous');
    const byAction = new Map(actions.map((row) => [id(row.id), row]));
    eligible.push(...possible.filter((row) => {
      const refs = (row.evidence_refs ?? []).map(id);
      return refs.some((value) => ACTION.test(value) &&
        (!byAction.has(value) || !refs.includes(id(byAction.get(value).before)) ||
          !refs.includes(id(byAction.get(value).after))));
    }).map((row) => row.source_id));
    if (rows.length <= MAX_CASES) {
      scannedComplete = true;
      break;
    }
    const next = boundedRows.at(-1)?.source_id;
    // Duplicate source IDs at a page boundary cannot be advanced safely with
    // this cursor. Report a partial scan instead of silently skipping a case.
    if (!SOURCE.test(next ?? '') || (cursor !== null && next <= cursor) ||
        rows[MAX_CASES]?.source_id <= next) break;
    cursor = next;
  }
  return { total, eligible, scannedComplete };
}
export async function runEndpointClosureGoal(config, {
  resolveScope = resolveDomainScope, enrich = enrichCaseEndpoints, inspectOnly = false,
} = {}) {
  const domains = config.goal?.domains ?? config.domains;
  if (!Array.isArray(domains) || domains.length < 1 || domains.length > 8 ||
      new Set(domains).size !== domains.length || domains.some((value) =>
        typeof value !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(value))) {
    throw new Error('One to eight exact domains are required');
  }
  if (!config.surreal || !path.isAbsolute(config.browser?.evidenceRoot ?? '')) {
    throw new Error('SurrealDB settings and private evidence root required');
  }
  const results = [];
  for (const domain of domains) {
    const plan = await resolveScope({ ...config.surreal,
      allowedOrigins: ['https://' + domain] }, domain);
    if (plan.bootstrapNeeded) throw new Error('No existing exact domain scope for endpoint closure');
    const scopedConfig = { ...config.surreal, applicationId: plan.applicationId,
      scopeId: plan.scopeId, contextId: plan.contextId, allowedOrigin: 'https://' + domain,
      evidenceRoot: config.browser.evidenceRoot };
    const queue = await readEndpointClosureQueue(scopedConfig);
    const summary = { domain, scanned: queue.total, scannedComplete: queue.scannedComplete,
      candidates: queue.eligible.length,
      enriched: 0, verified: 0, endpointsAdded: 0, unchanged: 0, blocked: 0, blockers: {} };
    for (const sourceId of queue.eligible) {
      try {
        const result = await enrich(scopedConfig, sourceId, { inspectOnly });
        if (result.status === 'enriched') {
          summary.enriched++;
          summary.endpointsAdded += result.added;
        } else if (result.status === 'verified') {
          summary.verified++;
          summary.endpointsAdded += result.added;
        } else summary.unchanged++;
      } catch (error) {
        summary.blocked++;
        const reason = endpointBlockerCode(error);
        summary.blockers[reason] = (summary.blockers[reason] ?? 0) + 1;
      }
    }
    results.push(summary);
  }
  return { status: results.some((row) => row.blocked || !row.scannedComplete) ? 'partial' : 'done',
    mode: inspectOnly ? 'inspect' : 'apply',
    structuralEvidenceOnly: true, results };
}

