import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { arr, obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';

const SIMPLE = /^[a-z][a-z0-9_]{0,79}$/;
const SOURCE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const OBS = /^ui_observation:[a-z][a-z0-9_]{0,79}$/;
const ACTION = /^interaction_occurrence:[a-z][a-z0-9_]{0,79}$/;
const ARTIFACT = /^artifact:[a-z][a-z0-9_]{0,79}$/;
const REVIEW_JOB = /^quest_[a-f0-9]{24}\.case_[a-f0-9]{20}$/;
const SHA = /^[a-f0-9]{64}$/;
const MAX_EVIDENCE = 300;
const MAX_ASSET = 16 * 1024 * 1024;
const MAX_TOTAL_ASSETS = 256 * 1024 * 1024;
const q = JSON.stringify;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const id = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? id(value.id) : String(value);
const first = (rows) => Array.isArray(rows) ? rows[0] : rows;
const sorted = (values) => [...values].sort();
const same = (a, b) => q(sorted(a)) === q(sorted(b));
const list = (values) => '[' + values.join(',') + ']';

function redact(value) {
  return String(value ?? '').replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[phone]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]');
}
function safeText(value, name, min, max) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max ||
      value !== value.trim() || redact(value) !== value) {
    throw new Error(name + ' is absent, too long, or contains a private value');
  }
  return value;
}
function configFor(raw) {
  for (const key of ['applicationId', 'scopeId', 'contextId']) {
    if (!SIMPLE.test(raw[key] ?? '')) throw new Error('Invalid ' + key);
  }
  for (const key of ['namespace', 'database', 'username', 'password']) {
    if (typeof raw[key] !== 'string' || !raw[key]) throw new Error(key + ' is required');
  }
  const origin = new URL(raw.allowedOrigin);
  if (origin.origin !== raw.allowedOrigin || origin.pathname !== '/' ||
      !['https:', 'http:'].includes(origin.protocol)) throw new Error('Exact origin required');
  if (!path.isAbsolute(raw.evidenceRoot ?? '')) throw new Error('Absolute private evidenceRoot required');
  return { ...raw, url: new URL(raw.url ?? 'http://127.0.0.1:8000'),
    fetchImpl: raw.fetchImpl ?? fetch };
}
async function sql(config, body) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : config.url.href + '/');
  const response = await config.fetchImpl(endpoint, { method: 'POST', headers: {
    Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
    'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body });
  if (!response.ok) throw new Error('SurrealDB case split HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.some((row) => row.status !== 'OK')) {
    throw new Error('SurrealDB rejected case split: ' +
      (rows?.find((row) => row.status !== 'OK')?.detail ?? 'invalid response'));
  }
  return rows.map((row) => row.result);
}
function refs(config) {
  return { app: 'application:' + config.applicationId,
    scope: 'mapping_scope:' + config.scopeId,
    context: 'observation_context:' + config.contextId };
}
function evidenceId(value) {
  return OBS.test(value) || ACTION.test(value) || ARTIFACT.test(value);
}
async function verifyArtifact(root, row) {
  if (!ARTIFACT.test(id(row?.id)) || row.source !== 'app_explorer' ||
      row.availability !== 'available' || !SHA.test(row.sha256 ?? '') ||
      !path.isAbsolute(row.reference ?? '')) throw new Error('Unverified artifact metadata');
  const filename = path.resolve(row.reference);
  if (!filename.startsWith(root + path.sep)) throw new Error('Artifact outside private evidence root');
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_ASSET) {
    throw new Error('Artifact is not a bounded regular file');
  }
  const actual = await realpath(filename);
  if (!actual.startsWith(root + path.sep)) throw new Error('Artifact symlink or root escape');
  const bytes = await readFile(actual);
  if (bytes.length !== info.size || hash(bytes) !== row.sha256) {
    throw new Error('Artifact bytes disagree with recorded SHA-256');
  }
  return { id: id(row.id), sha256: row.sha256, reference: row.reference,
    byteLength: bytes.length };
}

/** Internal verified state; never return artifact paths or snapshot values to Pi. */
async function readSplitState(config, sourceId) {
  if (!SOURCE.test(sourceId ?? '')) throw new Error('Invalid parent source ID');
  const { app, scope, context } = refs(config);
  const [cases] = await sql(config,
    'SELECT id, application, scope, source_id, area, label, context, status, observed_context, evidence_refs, map_records, contract_ref, superseded_by FROM coverage_case WHERE application = ' +
      app + ' AND scope = ' + scope + ' AND source_id = ' + q(sourceId) + ' LIMIT 2;');
  if (cases.length !== 1) throw new Error('Parent is missing or ambiguous in exact scope');
  const parent = cases[0], parentId = id(parent.id);
  if (id(parent.application) !== app || id(parent.scope) !== scope ||
      id(parent.observed_context) !== context || parent.status !== 'observed_unmapped' ||
      (parent.map_records ?? []).length || parent.contract_ref || parent.superseded_by) {
    throw new Error('Parent is not an open observed aggregate');
  }
  const evidenceIds = (parent.evidence_refs ?? []).map(id);
  if (evidenceIds.length < 2 || evidenceIds.length > MAX_EVIDENCE ||
      new Set(evidenceIds).size !== evidenceIds.length ||
      evidenceIds.some((value) => !evidenceId(value))) {
    throw new Error('Parent evidence is empty, duplicated, malformed, or beyond split budget');
  }
  const obsIds = evidenceIds.filter((value) => OBS.test(value));
  const actionIds = evidenceIds.filter((value) => ACTION.test(value));
  const directArtifactIds = evidenceIds.filter((value) => ARTIFACT.test(value));
  const [observations, actions, links, reviews] = await sql(config, [
    obsIds.length ? 'SELECT id, application, context, source, address_shown FROM ui_observation WHERE id IN ' +
      list(obsIds) + ' LIMIT ' + (MAX_EVIDENCE + 1) : 'RETURN []',
    actionIds.length ? 'SELECT id, application, context, source, kind, origin, before, after FROM interaction_occurrence WHERE id IN ' +
      list(actionIds) + ' LIMIT ' + (MAX_EVIDENCE + 1) : 'RETURN []',
    obsIds.length + actionIds.length ?
      'SELECT in, out, position, content FROM captured_in WHERE in IN ' +
        list([...obsIds, ...actionIds]) + ' LIMIT ' + (MAX_EVIDENCE * 4 + 1) : 'RETURN []',
    'SELECT id, outcome FROM quest_case_contract_review WHERE coverage_case = ' +
      parentId + ' LIMIT 21',
  ].join(';\n') + ';');
  if (observations.length !== obsIds.length || actions.length !== actionIds.length ||
      links.length > MAX_EVIDENCE * 4 || reviews.length > 20 ||
      reviews.some((row) => row.outcome === 'accepted')) {
    throw new Error('Parent evidence or earlier case review is not eligible');
  }
  for (const row of observations) {
    if (!obsIds.includes(id(row.id)) || id(row.application) !== app ||
        id(row.context) !== context || row.source !== 'app_explorer' ||
        new URL(row.address_shown).origin !== config.allowedOrigin) {
      throw new Error('Observation is outside the exact actor or origin');
    }
  }
  for (const row of actions) {
    if (!actionIds.includes(id(row.id)) || id(row.application) !== app ||
        id(row.context) !== context || row.source !== 'app_explorer' ||
        row.kind !== 'ui' || row.origin !== 'normal') {
      throw new Error('Interaction is outside the exact actor or UI source');
    }
  }
  const capturedIds = [...new Set([...directArtifactIds, ...links.map((row) => id(row.out))])];
  if (!capturedIds.length || capturedIds.some((value) => !ARTIFACT.test(value))) {
    throw new Error('Evidence lacks valid captured artifacts');
  }
  const [artifacts] = await sql(config,
    'SELECT id, application, source, availability, reference, sha256 FROM artifact WHERE id IN ' +
      list(capturedIds) + ' LIMIT ' + (MAX_EVIDENCE * 4 + 1) + ';');
  if (artifacts.length !== capturedIds.length) throw new Error('Captured artifact index is incomplete');
  const root = await realpath(config.evidenceRoot);
  const verified = [];
  let verifiedBytes = 0;
  for (const row of artifacts) {
    if (id(row.application) !== app || !capturedIds.includes(id(row.id))) {
      throw new Error('Captured artifact is outside the exact application');
    }
    const asset = await verifyArtifact(root, row);
    verifiedBytes += asset.byteLength;
    if (verifiedBytes > MAX_TOTAL_ASSETS) throw new Error('Verified artifact budget exceeded');
    verified.push(asset);
  }
  const byArtifact = new Map(verified.map((row) => [row.id, row]));
  for (const edge of links) {
    const artifact = byArtifact.get(id(edge.out));
    if (!artifact || ![...obsIds, ...actionIds].includes(id(edge.in)) ||
        (edge.content?.sha256 && edge.content.sha256 !== artifact.sha256)) {
      throw new Error('Capture edge disagrees with verified artifact');
    }
  }
  for (const observationId of obsIds) {
    const edges = links.filter((row) => id(row.in) === observationId);
    if (edges.filter((row) => row.position === 'screenshot').length !== 1 ||
        edges.filter((row) => row.position === 'accessibility snapshot').length !== 1) {
      throw new Error('Observation screenshot or snapshot edge is missing or ambiguous');
    }
  }
  for (const actionId of actionIds) {
    if (links.filter((row) => id(row.in) === actionId &&
        String(row.position) === '1').length !== 1) {
      throw new Error('Performed interaction receipt is missing or ambiguous');
    }
  }
  const artifactFingerprint = hash(q(sorted(verified.map((row) => row.id + '/' + row.sha256))));
  return { parent, parentId, evidenceIds: sorted(evidenceIds),
    observations: obsIds, actions: actions.map((row) => ({
      interactionId: id(row.id), beforeObservationId: id(row.before),
      afterObservationId: id(row.after) })),
    priorReviewRefs: sorted(reviews.map((row) => id(row.id))),
    verifiedArtifacts: verified, artifactFingerprint };
}

export async function inspectCaseSplit(raw, parentSourceId) {
  const config = configFor(raw);
  if (config.delegatedParentSourceId && config.delegatedParentSourceId !== parentSourceId) {
    throw new Error('Parent is outside the split reviewer delegation');
  }
  try {
    const state = await readSplitState(config, parentSourceId);
    const actions = state.actions;
    const used = new Set(actions.flatMap((row) =>
      [row.beforeObservationId, row.afterObservationId]));
    const suggestedChildren = actions.filter((row) =>
      state.observations.includes(row.beforeObservationId) &&
      state.observations.includes(row.afterObservationId)).map((row) => ({
      kind: 'path', observationIds: [row.beforeObservationId, row.afterObservationId],
      interactionIds: [row.interactionId], evidenceIds: [],
    }));
    for (const observationId of state.observations) {
      if (!used.has(observationId)) suggestedChildren.push({
        kind: 'path', observationIds: [observationId], interactionIds: [], evidenceIds: [],
      });
    }
    const assigned = new Set(suggestedChildren.flatMap((child) =>
      [...child.observationIds, ...child.interactionIds]));
    const residual = state.evidenceIds.filter((value) => !assigned.has(value));
    if (residual.length) suggestedChildren.push({
      kind: 'residual', observationIds: [], interactionIds: [], evidenceIds: residual,
    });
    return {
      eligible: suggestedChildren.length >= 2,
      blockers: suggestedChildren.length < 2 ? ['already_one_observed_path'] : [],
      parentCaseId: state.parentId, parentSourceId,
      parentLabel: redact(state.parent.label).slice(0, 160),
      evidenceIds: state.evidenceIds,
      counts: { observations: state.observations.length, actions: actions.length,
        directArtifacts: state.evidenceIds.filter((value) => ARTIFACT.test(value)).length },
      actions, suggestedChildren, artifactFingerprint: state.artifactFingerprint,
      verifiedArtifactCount: state.verifiedArtifacts.length,
      priorReviewRefs: state.priorReviewRefs,
      note: 'Suggestions partition verified evidence; they do not certify the meaning of a child label or reconcile any case.',
    };
  } catch (error) {
    const safeBlockers = new Set([
      'Parent is missing or ambiguous in exact scope',
      'Parent is not an open observed aggregate',
      'Parent evidence is empty, duplicated, malformed, or beyond split budget',
      'Parent evidence or earlier case review is not eligible',
      'Observation is outside the exact actor or origin',
      'Interaction is outside the exact actor or UI source',
      'Evidence lacks valid captured artifacts',
      'Captured artifact index is incomplete',
      'Captured artifact is outside the exact application',
      'Unverified artifact metadata', 'Artifact outside private evidence root',
      'Artifact is not a bounded regular file', 'Artifact symlink or root escape',
      'Artifact bytes disagree with recorded SHA-256',
      'Verified artifact budget exceeded',
      'Capture edge disagrees with verified artifact',
      'Observation screenshot or snapshot edge is missing or ambiguous',
      'Performed interaction receipt is missing or ambiguous',
    ]);
    return { eligible: false, parentSourceId,
      blockers: [safeBlockers.has(error.message) ? error.message : 'split_candidate_query_unavailable'],
      note: 'No split is written when scope, evidence, or digest verification fails.' };
  }
}

function checkedAssignments(state, input) {
  if (!Array.isArray(input.children) || input.children.length < 2 ||
      input.children.length > 100) throw new Error('Split needs two to one hundred child cases');
  if (!same(input.reviewedEvidenceIds ?? [], state.evidenceIds) ||
      (input.reviewedEvidenceIds ?? []).length !== state.evidenceIds.length ||
      input.expectedArtifactFingerprint !== state.artifactFingerprint) {
    throw new Error('Reviewer did not attest the complete verified parent evidence');
  }
  const known = new Set(state.evidenceIds);
  const byAction = new Map(state.actions.map((row) => [row.interactionId, row]));
  const all = new Set(), interactions = new Set();
  const normalized = input.children.map((child, index) => {
    const kind = child.kind;
    const label = safeText(child.label, 'Child label', 8, 160);
    if (!['path', 'residual'].includes(kind) || !Array.isArray(child.observationIds) ||
        !Array.isArray(child.interactionIds) || !Array.isArray(child.evidenceIds)) {
      throw new Error('Child has an invalid kind or evidence arrays');
    }
    let ids;
    if (kind === 'path') {
      const obs = child.observationIds, acts = child.interactionIds;
      if (obs.length < 1 || obs.length > 12 || acts.length > 8 ||
          acts.length !== obs.length - 1 ||
          new Set(obs).size !== obs.length ||
          obs.some((value) => !OBS.test(value) || !known.has(value)) ||
          acts.some((value) => !ACTION.test(value) || !known.has(value)) ||
          child.evidenceIds.length) throw new Error('Child path is not a bounded exact UI sequence');
      if (acts.some((actionId, i) => {
        const row = byAction.get(actionId);
        return !row || row.beforeObservationId !== obs[i] ||
          row.afterObservationId !== obs[i + 1];
      })) throw new Error('Child path does not match performed interaction endpoints');
      ids = sorted([...obs, ...acts]);
    } else {
      if (child.observationIds.length || child.interactionIds.length ||
          !child.evidenceIds.length || child.evidenceIds.length > MAX_EVIDENCE ||
          new Set(child.evidenceIds).size !== child.evidenceIds.length ||
          child.evidenceIds.some((value) => !known.has(value))) {
        throw new Error('Residual child does not name exact unmatched evidence');
      }
      ids = sorted(child.evidenceIds);
    }
    if (ids.every((value) => all.has(value))) {
      throw new Error('A derived child adds no distinct parent evidence');
    }
    for (const value of ids) {
      if (ACTION.test(value) && interactions.has(value)) {
        throw new Error('Performed interaction was assigned more than once');
      }
      if (ACTION.test(value)) interactions.add(value);
      if (kind === 'residual' && all.has(value)) {
        throw new Error('Residual child repeats an assigned evidence record');
      }
      all.add(value);
    }
    const suffix = '.part_' + String(index + 1).padStart(2, '0') + '_' +
      hash(q(ids)).slice(0, 8);
    const sourceId = state.parent.source_id.slice(0, 160 - suffix.length) + suffix;
    const caseId = 'coverage_case:split_' + hash(
      state.parentId + '/' + sourceId + '/' + q(ids)).slice(0, 24);
    return { kind, label, observationIds: kind === 'path' ? [...child.observationIds] : [],
      interactionIds: kind === 'path' ? [...child.interactionIds] : [],
      evidenceIds: ids, sourceId, caseId };
  });
  if (!same([...all], state.evidenceIds) ||
      interactions.size !== state.actions.length) {
    throw new Error('Derived children do not account for every parent evidence record');
  }
  return normalized;
}

/** Split inventory only after independent, complete, byte-verified review. */
export async function recordCaseSplit(raw, input) {
  const config = configFor(raw);
  if (!REVIEW_JOB.test(config.reviewJobId ?? '') ||
      config.delegatedParentSourceId !== input.parentSourceId ||
      !SOURCE.test(input.parentSourceId ?? '')) {
    throw new Error('Split job is not scoped to this exact parent');
  }
  const reason = safeText(input.reason, 'Split reason', 40, 400);
  const requestSha256 = hash(q({ parentSourceId: input.parentSourceId, reason,
    reviewedEvidenceIds: sorted(input.reviewedEvidenceIds ?? []),
    expectedArtifactFingerprint: input.expectedArtifactFingerprint,
    children: input.children }));
  const { app, scope, context } = refs(config);
  const [parentRows] = await sql(config,
    'SELECT id, status, superseded_by FROM coverage_case WHERE application = ' + app +
      ' AND scope = ' + scope + ' AND source_id = ' + q(input.parentSourceId) + ' LIMIT 2;');
  if (parentRows.length === 1 && parentRows[0].status === 'superseded' &&
      parentRows[0].superseded_by) {
    const splitId = id(parentRows[0].superseded_by);
    const [rows] = await sql(config,
      'SELECT id, request_sha256, reviewer_job_id, children FROM ' + splitId + ';');
    if (rows.length === 1 && rows[0].request_sha256 === requestSha256 &&
        rows[0].reviewer_job_id === config.reviewJobId) {
      return { status: 'already_split', parentCaseId: id(parentRows[0].id),
        splitId, childCaseIds: (rows[0].children ?? []).map(id) };
    }
    throw new Error('Parent was already superseded by a different reviewed split');
  }
  const state = await readSplitState(config, input.parentSourceId);
  const children = checkedAssignments(state, input);
  const assignment = children.map((child) => ({
    childId: child.caseId, sourceId: child.sourceId, kind: child.kind,
    observationIds: child.observationIds, interactionIds: child.interactionIds,
    evidenceIds: child.evidenceIds,
  }));
  const assignmentSha256 = hash(q(assignment));
  const parentEvidenceSha256 = hash(q(state.evidenceIds));
  const splitId = 'quest_case_split:split_' + hash(
    state.parentId + '/' + assignmentSha256 + '/' + reason).slice(0, 24);
  const reviewIds = state.priorReviewRefs;
  const guards = state.verifiedArtifacts.map((artifact) =>
    'LET $a = SELECT id, sha256, reference FROM ' + artifact.id +
      '; IF $a.len() != 1 OR $a[0].sha256 != ' + q(artifact.sha256) +
      ' OR $a[0].reference != ' + q(artifact.reference) +
      ' { THROW "Verified artifact changed before split" }');
  const statements = [
    'BEGIN',
    'UPDATE ONLY ' + app + ' SET turn += 1 RETURN NONE',
    'LET $p = SELECT id, application, scope, source_id, status, observed_context, evidence_refs, map_records, contract_ref, superseded_by FROM ' + state.parentId,
    'IF $p.len() != 1 OR $p[0].application != ' + app +
      ' OR $p[0].scope != ' + scope + ' OR $p[0].source_id != ' + q(input.parentSourceId) +
      ' OR $p[0].status != "observed_unmapped" OR $p[0].observed_context != ' + context +
      ' OR $p[0].map_records.len() != 0 OR $p[0].contract_ref != NONE OR $p[0].superseded_by != NONE' +
      ' OR array::sort($p[0].evidence_refs) != ' + list(state.evidenceIds) +
      ' { THROW "Parent changed before reviewed split" }',
    'LET $prior = SELECT id FROM quest_case_split WHERE parent = ' + state.parentId,
    'IF $prior.len() != 0 { THROW "Parent already has a split" }',
    'LET $reviews = SELECT id, outcome FROM quest_case_contract_review WHERE coverage_case = ' + state.parentId,
    'IF $reviews.any(|$r| $r.outcome = "accepted") OR array::sort($reviews.map(|$r| $r.id)) != ' +
      list(reviewIds) + ' { THROW "Parent review history changed" }',
    ...guards,
  ];
  for (const child of children) statements.push(
    'CREATE ONLY ' + child.caseId + ' SET application = ' + app +
      ', scope = ' + scope + ', source_id = ' + q(child.sourceId) +
      ', area = ' + q(state.parent.area) + ', label = ' + q(child.label) +
      ', context = ' + q(state.parent.context) + ', observed_context = ' + context +
      ', status = "observed_unmapped", evidence_refs = ' + list(child.evidenceIds) +
      ', map_records = [], derived_from = ' + state.parentId +
      ', reason = ' + q(child.kind === 'residual' ?
        'Unresolved residual evidence from reviewed parent split' :
        'Narrow observed UI path from reviewed parent split') + ' RETURN NONE');
  statements.push(
    'CREATE ONLY ' + splitId + ' SET application = ' + app + ', scope = ' + scope +
      ', context = ' + context + ', parent = ' + state.parentId +
      ', children = ' + list(children.map((child) => child.caseId)) +
      ', evidence_refs = ' + list(state.evidenceIds) +
      ', assignments = ' + q(assignment) +
      ', parent_evidence_sha256 = ' + q(parentEvidenceSha256) +
      ', assignment_sha256 = ' + q(assignmentSha256) +
      ', verified_artifact_sha256 = ' + q(state.artifactFingerprint) +
      ', request_sha256 = ' + q(requestSha256) +
      ', reason = ' + q(reason) +
      ', prior_review_refs = ' + list(reviewIds) +
      ', reviewer_job_id = ' + q(config.reviewJobId) +
      ', reviewer = "quest-split-reviewer" RETURN NONE',
    'UPDATE ONLY ' + state.parentId + ' SET status = "superseded", superseded_by = ' +
      splitId + ', reason = ' + q(reason) +
      ', reviewer = "quest-split-reviewer", checked_at = time::now()' +
      ' WHERE status = "observed_unmapped" AND superseded_by = NONE RETURN NONE',
    'COMMIT',
  );
  await sql(config, statements.join(';\n') + ';');
  const [parentAfter, childAfter, splitAfter] = await sql(config, [
    'SELECT id, status, superseded_by, evidence_refs FROM ' + state.parentId,
    'SELECT id, status, derived_from, evidence_refs FROM coverage_case WHERE id IN ' +
      list(children.map((child) => child.caseId)),
    'SELECT id, parent, children, assignment_sha256 FROM ' + splitId,
  ].join(';\n') + ';');
  if (first(parentAfter)?.status !== 'superseded' ||
      id(first(parentAfter)?.superseded_by) !== splitId ||
      childAfter.length !== children.length ||
      childAfter.some((row) => row.status !== 'observed_unmapped' ||
        id(row.derived_from) !== state.parentId) ||
      first(splitAfter)?.assignment_sha256 !== assignmentSha256) {
    throw new Error('Reviewed split did not retain exact parent and child lineage');
  }
  return { status: 'split', splitId, parentCaseId: state.parentId,
    childCaseIds: children.map((child) => child.caseId),
    parentEvidenceSha256, assignmentSha256,
    note: 'Parent evidence is retained; every child remains observed_unmapped for independent case review.' };
}

/** Cheap exact-domain queue; the child verifies all bytes before a split. */
export async function readCaseSplitQueue(raw, domain, plan) {
  for (const key of ['applicationId', 'scopeId', 'contextId']) {
    if (!SIMPLE.test(plan[key] ?? '')) throw new Error('Invalid exact split scope');
  }
  const config = configFor({ ...raw, ...plan, allowedOrigin: 'https://' + domain });
  const { app, scope, context } = refs(config);
  const [rows] = await sql(config,
    'SELECT source_id, status, observed_context, evidence_refs, map_records, contract_ref FROM coverage_case WHERE application = ' +
      app + ' AND scope = ' + scope + ' ORDER BY source_id LIMIT 1001;');
  if (rows.length > 1000) throw new Error('Split queue exceeds bounded case inventory');
  const eligible = [];
  const blockedCounts = {};
  for (const row of rows) {
    let blocker = null;
    if (row.status !== 'observed_unmapped') blocker = row.status;
    else if ((row.evidence_refs ?? []).length < 2) blocker = 'single_evidence';
    else if ((row.map_records ?? []).length || row.contract_ref ||
        id(row.observed_context) !== context || !SOURCE.test(row.source_id ?? '')) {
      blocker = 'reviewed_or_foreign';
    }
    if (blocker) blockedCounts[blocker] = (blockedCounts[blocker] ?? 0) + 1;
    else eligible.push({ caseSourceId: row.source_id,
      evidenceCount: row.evidence_refs.length });
  }
  return { domain, casesTotal: rows.length, eligible, blockedCounts,
    scannedComplete: true, reviewScope: 'partition only; child evidence verification required' };
}

export function createCaseSplitReviewExtension(config) {
  const checked = configFor(config);
  if (!REVIEW_JOB.test(checked.reviewJobId ?? '') ||
      !SOURCE.test(checked.delegatedParentSourceId ?? '')) {
    throw new Error('A bounded independent split review job is required');
  }
  const inspect = defineTool({ name: 'inspect_case_split', replay: 'safe',
    description: 'Read verified parent evidence and suggested partition for one delegated open case; no browser or mutation.',
    parameters: obj({ parentSourceId: str() }),
    execute: async ({ parentSourceId }) => ({ output: [{ type: 'text',
      text: q(await inspectCaseSplit(checked, parentSourceId)) }] }),
  });
  const split = defineTool({ name: 'record_case_split', replay: 'safe',
    description: 'Atomically retain a reviewed parent and partition all its evidence into open derived cases. No claim acceptance or reconciliation.',
    parameters: obj({ parentSourceId: str(), reason: str(),
      reviewedEvidenceIds: arr(str()), expectedArtifactFingerprint: str(),
      children: arr(obj({ kind: str(), label: str(), observationIds: arr(str()),
        interactionIds: arr(str()), evidenceIds: arr(str()) })) }),
    execute: async (args) => ({ output: [{ type: 'text',
      text: q(await recordCaseSplit(checked, args)) }] }),
  });
  return defineExtension({ name: 'quest-case-split-review', tools: [inspect, split] });
}
