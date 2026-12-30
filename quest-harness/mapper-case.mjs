import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { obj, str, arr } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { verifyScopedEndpointEvidence, endpointEvidenceGuards, endpointReceiptDigestBackfillStatements } from './case-endpoint-closure.mjs';

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const CASE_SOURCE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const EVIDENCE_ID = /^(ui_observation|interaction_occurrence):[A-Za-z0-9_]+$/;
const CAPTURE_SOURCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const q = JSON.stringify;
const first = (rows) => Array.isArray(rows) ? rows[0] : rows;
const idText = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? idText(value.id) : String(value);

function ref(table, id) {
  if (!ID.test(id ?? '')) throw new Error('Invalid ' + table + ' ID');
  return table + ':' + id;
}
function configFor(config) {
  const url = new URL(config.url ?? config.surrealUrl ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SurrealDB URL must use HTTP(S)');
  for (const key of ['applicationId', 'contextId', 'scopeId']) ref(key, config[key]);
  if (!CASE_SOURCE.test(config.jobId ?? '')) throw new Error('Invalid jobId');
  if (config.source && config.source !== 'app_explorer') throw new Error('Only app_explorer evidence is supported');
  for (const key of ['namespace', 'database', 'username', 'password']) {
    if (typeof config[key] !== 'string' || !config[key]) throw new Error(key + ' is required');
  }
  if (!Array.isArray(config.caseIds) || !config.caseIds.every((id) => CASE_SOURCE.test(id))) {
    throw new Error('A bounded case queue is required');
  }
  return { ...config, url, source: 'app_explorer', author: config.author ?? 'quest-mapper/' + config.jobId,
    fetchImpl: config.fetchImpl ?? fetch };
}
async function sql(config, statement) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : config.url.href + '/');
  const response = await config.fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
      'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
      Accept: 'application/json', 'Content-Type': 'text/plain',
    },
    body: statement,
  });
  if (!response.ok) throw new Error('SurrealDB HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error('SurrealDB returned a non-statement response');
  const failed = rows.filter((row) => row.status !== 'OK');
  if (failed.length) throw new Error('SurrealDB rejected the batch: ' + failed.map((row) => row.detail ?? row.status).join('; '));
  return rows.map((row) => row.result);
}
function checkedInput(caseSourceId, evidenceIds) {
  if (!CASE_SOURCE.test(caseSourceId ?? '')) throw new Error('caseSourceId must be a stable coverage source ID');
  if (!Array.isArray(evidenceIds) || evidenceIds.length < 1 || evidenceIds.length > 16) {
    throw new Error('Provide one to 16 evidence record IDs');
  }
  if (evidenceIds.some((id) => !EVIDENCE_ID.test(id ?? '')) || new Set(evidenceIds).size !== evidenceIds.length) {
    throw new Error('Evidence IDs must be distinct UI observation or interaction occurrence records');
  }
  if (!evidenceIds.some((id) => id.startsWith('ui_observation:'))) {
    throw new Error('At least one UI observation is required');
  }
  return { caseSourceId, evidenceIds };
}

async function verifyDiscoveryRegistration(config, coverageCase) {
  if (coverageCase.discovered_job_id !== config.jobId ||
      !CAPTURE_SOURCE.test(coverageCase.discovered_capture_source_id ?? '') ||
      !SHA256.test(coverageCase.discovered_capture_sha256 ?? '')) {
    throw new Error('Coverage case was not registered from a verified capture in this discovery job');
  }
  if (!path.isAbsolute(config.evidenceRoot ?? '')) throw new Error('Discovery evidence root must be absolute');
  const root = await fs.realpath(path.resolve(config.evidenceRoot, 'job-' + createHash('sha256')
    .update(config.jobId).digest('hex').slice(0, 16)));
  const manifestPath = await fs.realpath(path.join(root, coverageCase.discovered_capture_source_id + '.json'));
  if (path.dirname(manifestPath) !== root) throw new Error('Registration manifest escaped the job directory');
  const bytes = await fs.readFile(manifestPath);
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (hash !== coverageCase.discovered_capture_sha256 ||
      JSON.parse(bytes.toString('utf8')).sourceId !== coverageCase.discovered_capture_source_id) {
    throw new Error('Registration capture manifest changed since discovery');
  }
}

/** Advance independent inventory only to observed_unmapped; never accept a claim. */
export async function recordMapCaseProgress(rawConfig, rawInput) {
  const config = configFor(rawConfig);
  let { caseSourceId, evidenceIds } = checkedInput(rawInput.caseSourceId, rawInput.evidenceIds);
  const delegated = config.caseIds.includes(caseSourceId);
  const discovery = !delegated && config.caseIds.length === 0 && config.scopeId.startsWith('disc_');
  if (!delegated && !discovery) throw new Error('Coverage case is outside this job queue');
  // Close only endpoints already recorded by the performed interaction. This shared
  // verifier checks receipt, capture manifests, digests, actor, and direct claim.
  const endpointProof = evidenceIds.some((value) => value.startsWith('interaction_occurrence:')) ?
    await verifyScopedEndpointEvidence(config, evidenceIds, { expectedJobId: config.jobId }) : null;
  if (endpointProof) evidenceIds = endpointProof.newEvidenceIds;
  const application = ref('application', config.applicationId);
  const context = ref('observation_context', config.contextId);
  const scope = ref('mapping_scope', config.scopeId);
  const observations = evidenceIds.filter((id) => id.startsWith('ui_observation:'));
  const interactions = evidenceIds.filter((id) => id.startsWith('interaction_occurrence:'));
  const jobSession = 'exploration_session:map_' + createHash('sha256')
    .update(config.applicationId + '/' + config.source + '/' + config.jobId).digest('hex').slice(0, 24);
  const [caseRows, contextRows, scopeRows, sessionRows, observationRows, interactionRows, captureRows, supportRows] = await sql(config, [
    'SELECT id, application, scope, source_id, status, observed_context, evidence_refs, map_records, contract_ref, superseded_by, derived_from, discovered_job_id, discovered_capture_source_id, discovered_capture_sha256 FROM coverage_case WHERE application = ' +
      application + ' AND scope = ' + scope + ' AND source_id = ' + q(caseSourceId),
    'SELECT id, application FROM ' + context,
    'SELECT id, application FROM ' + scope,
    'SELECT id, application, source, source_id, context FROM ' + jobSession,
    'SELECT id, application, source, source_id, context, session FROM ui_observation WHERE id IN [' + observations.join(',') + ']',
    'SELECT id, application, source, source_id, context FROM interaction_occurrence WHERE id IN [' + interactions.join(',') + ']',
    'SELECT in, out FROM captured_in WHERE in IN [' + evidenceIds.join(',') + ']',
    'SELECT in, out FROM supported_by WHERE out IN [' + evidenceIds.join(',') + ']',
  ].join(';\n') + ';');
  if (caseRows.length !== 1) throw new Error('Coverage case is missing or ambiguous for this scope');
  const coverageCase = caseRows[0];
  if (discovery) await verifyDiscoveryRegistration(config, coverageCase);
  if (idText(first(contextRows)?.application) !== application || idText(first(scopeRows)?.application) !== application) {
    throw new Error('Observation context or mapping scope is missing or foreign');
  }
  const session = first(sessionRows);
  if (!session || idText(session.application) !== application || session.source !== config.source ||
      session.source_id !== config.jobId || idText(session.context) !== context) {
    throw new Error('The mapping job has no matching exploration session');
  }
  if (!['unvisited', 'observed_unmapped'].includes(coverageCase.status) ||
      (coverageCase.map_records ?? []).length || coverageCase.contract_ref ||
      coverageCase.superseded_by || coverageCase.derived_from) {
    throw new Error('Coverage case has a review or split state; do not overwrite its decision');
  }
  if (coverageCase.observed_context && idText(coverageCase.observed_context) !== context) {
    throw new Error('Coverage case was observed in another context');
  }
  const rows = [...observationRows, ...interactionRows];
  if (rows.length !== evidenceIds.length || new Set(rows.map((row) => idText(row.id))).size !== evidenceIds.length) {
    throw new Error('A requested evidence record does not exist');
  }
  if (discovery && !observationRows.some((row) =>
    row.source_id === config.jobId + '/' + coverageCase.discovered_capture_source_id)) {
    throw new Error('Discovery case requires a recorded observation of its registration capture');
  }
  for (const row of rows) {
    const id = idText(row.id);
    if (!evidenceIds.includes(id) || idText(row.application) !== application ||
        row.source !== config.source || !row.source_id?.startsWith(config.jobId + '/') ||
        idText(row.context) !== context) {
      throw new Error('Evidence ' + id + ' is outside this job or actor context');
    }
    if (id.startsWith('ui_observation:') && idText(row.session) !== jobSession) {
      throw new Error('Observation ' + id + ' is outside the mapping session');
    }
    const minimumCaptures = id.startsWith('ui_observation:') ? 2 : 1;
    if (captureRows.filter((capture) => idText(capture.in) === id).length < minimumCaptures) {
      throw new Error('Evidence ' + id + ' lacks captured artifact links');
    }
  }
  const claimIds = [...new Set(supportRows.map((edge) => idText(edge.in)))];
  const claimRows = claimIds.length ? first(await sql(config,
    'SELECT id, application, source, author, standing FROM claim WHERE id IN [' + claimIds.join(',') + '];')) : [];
  for (const id of evidenceIds) {
    const claims = supportRows.filter((edge) => idText(edge.out) === id)
      .map((edge) => claimRows.find((claim) => idText(claim.id) === idText(edge.in))).filter(Boolean);
    if (!claims.some((claim) => idText(claim.application) === application && claim.source === config.source &&
        claim.author === config.author && ['candidate', 'active'].includes(claim.standing))) {
      throw new Error('Evidence ' + id + ' has no live claim from this mapper');
    }
  }
  const caseId = idText(coverageCase.id);
  const previousRefs = (coverageCase.evidence_refs ?? []).map(idText);
  const addedRefs = evidenceIds.filter((id) => !previousRefs.includes(id));
  if (coverageCase.status === 'unvisited' || addedRefs.length || !coverageCase.observed_context) {
    await sql(config, [
      'BEGIN',
      'UPDATE ONLY ' + application + ' SET turn += 1 RETURN NONE',
      'LET $case = SELECT id, application, scope, source_id, status, observed_context, evidence_refs, map_records, contract_ref, superseded_by, derived_from FROM ' + caseId,
      'IF $case.len() != 1 OR $case[0].application != ' + application +
        ' OR $case[0].scope != ' + scope + ' OR $case[0].source_id != ' + q(caseSourceId) +
        ' OR $case[0].status != ' + q(coverageCase.status) +
        ' OR $case[0].observed_context != ' + (coverageCase.observed_context ? context : 'NONE') +
        ' OR $case[0].map_records.len() != 0 OR $case[0].contract_ref != NONE' +
        ' OR $case[0].superseded_by != NONE OR $case[0].derived_from != NONE' +
        ' OR $case[0].evidence_refs != [' + previousRefs.join(',') + ']' +
        ' { THROW "Case changed before mapper evidence write" }',
      'LET $proposals = SELECT id FROM quest_case_contract WHERE coverage_case = ' + caseId,
      'LET $reviews = SELECT id FROM quest_case_contract_review WHERE coverage_case = ' + caseId,
      'LET $splits = SELECT id FROM quest_case_split WHERE parent = ' + caseId,
      'IF $proposals.len() != 0 OR $reviews.len() != 0 OR $splits.len() != 0' +
        ' { THROW "Case review or split changed before mapper evidence write" }',
      ...(endpointProof ? endpointEvidenceGuards(endpointProof) : []),
      ...(endpointProof ? endpointReceiptDigestBackfillStatements(endpointProof) : []),
      'UPDATE ONLY ' + caseId + " SET status = 'observed_unmapped', observed_context = " + context +
        ", evidence_refs = array::distinct(array::concat(evidence_refs ?? [], [" + evidenceIds.join(',') +
        "])), checked_at = time::now() WHERE status IN ['unvisited','observed_unmapped'] AND (observed_context = NONE OR observed_context = " + context + ')',
      'COMMIT',
    ].join(';\n') + ';');
  }
  const [caseAfter, coverage, check] = await sql(config, [
    'SELECT id, status, observed_context, evidence_refs FROM ' + caseId,
    'RETURN fn::coverage_report(' + application + ', ' + scope + ')',
    'RETURN fn::check_map(NONE, { scope: ' + scope + ' })',
  ].join(';\n') + ';');
  const observed = first(caseAfter);
  if (!observed || observed.status !== 'observed_unmapped' || idText(observed.observed_context) !== context) {
    throw new Error('Coverage case did not retain observed context');
  }
  return {
    case: caseId, caseSourceId, status: observed.status, observedContext: context,
    evidenceRefs: (observed.evidence_refs ?? []).map(idText), addedEvidenceRefs: addedRefs,
    claims: claimRows.filter((claim) => claim.source === config.source && claim.author === config.author)
      .map((claim) => ({ id: idText(claim.id), standing: claim.standing })),
    coverage: { total: coverage?.total ?? null, observedUnmapped: coverage?.observed_unmapped ?? null,
      unvisited: coverage?.unvisited ?? null, unresolved: coverage?.unresolved?.length ?? null },
    checkMap: check?.number ?? null,
  };
}

export function createCaseProgressExtension(config) {
  const validated = configFor(config);
  const tool = defineTool({
    name: 'record_map_case_progress',
    description: 'Mark an independent inventory case observed_unmapped after verifying captured same-job UI evidence and non-withdrawn mapper claims. This does not reconcile coverage or accept claims.',
    replay: 'safe',
    parameters: obj({ caseSourceId: str(), evidenceIds: arr(str()) }),
    execute: async (input) => ({ output: [{ type: 'text', text: JSON.stringify(await recordMapCaseProgress(validated, input)) }] }),
  });
  return defineExtension({ name: 'quest-mapper-case-progress', tools: [tool] });
}
