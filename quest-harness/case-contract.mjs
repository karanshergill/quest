import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { arr, obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { inspectObservedClaim } from './mapper-review.mjs';

const SIMPLE = /^[a-z][a-z0-9_]{0,79}$/;
const SOURCE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const OBS = /^ui_observation:[a-z][a-z0-9_]{0,79}$/;
const ACTION_EVIDENCE = /^interaction_occurrence:[a-z][a-z0-9_]{0,79}$/;
const CLAIM = /^claim:map_(?:presence|transition)_[a-f0-9]{24}$/;
const MAP = /^(?:ui_state|action|offers|leads_to|instance_of):[a-z][a-z0-9_]{0,79}$/;
const CONTRACT = /^quest_case_contract:contract_[a-f0-9]{24}$/;
const REVIEW_JOB = /^quest_[a-f0-9]{24}\.case_[a-f0-9]{20}$/;
const SHA = /^[a-f0-9]{64}$/;
const q = JSON.stringify;
const first = (rows) => Array.isArray(rows) ? rows[0] : rows;
const id = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? id(value.id) : String(value);
const sorted = (values) => [...values].sort();
const same = (a, b) => q(sorted(a)) === q(sorted(b));
const digest = (value) => createHash('sha256').update(value).digest('hex');
const recordList = (values) => '[' + values.join(',') + ']';
function redacted(value) {
  return String(value ?? '').replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[phone]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]');
}
function safeText(value, label, min, max) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max ||
      redacted(value) !== value.trim()) {
    throw new Error(label + ' is missing, too long, or contains private values');
  }
  return value.trim();
}
// Only literal accessible names from a SHA-verified, redacted snapshot may be suggested.
// A narrow UI vocabulary excludes names, free-form content, values, and arbitrary page text.
const GENERIC_UI_WORDS = new Set([
  'a', 'about', 'account', 'accounts', 'add', 'all', 'application', 'applications',
  'applied', 'apply', 'assessment', 'assessments', 'available', 'availability',
  'back', 'basic', 'browse', 'candidate', 'candidates', 'change', 'close',
  'companies', 'company', 'complete', 'completed', 'continue', 'create', 'current',
  'dashboard', 'detail', 'details', 'download', 'edit', 'education', 'email',
  'experience', 'explore', 'filter', 'filters', 'find', 'form', 'general', 'get',
  'go', 'help', 'home', 'in', 'information', 'interview', 'interviews', 'job',
  'jobs', 'list', 'log', 'login', 'manage', 'menu', 'message', 'messages', 'more',
  'my', 'new', 'next', 'notification', 'notifications', 'of', 'on', 'open',
  'opportunities', 'opportunity', 'overview', 'page', 'preferences', 'profile',
  'progress', 'project', 'projects', 'recent', 'remove', 'result', 'results',
  'resume', 'role', 'roles', 'save', 'saved', 'search', 'see', 'select', 'settings',
  'sign', 'skills', 'start', 'status', 'step', 'submit', 'support', 'the', 'to',
  'update', 'upload', 'view', 'work', 'your',
]);
function genericUiLabel(value) {
  if (value.length < 12 || value.length > 160 || /\d|[<>{}[\]\\/@]/.test(value) ||
      /\[(?:email|phone|token|long value)\]/i.test(value) ||
      redacted(value) !== value.trim()) return false;
  const words = value.toLowerCase().match(/[a-z]+/g) ?? [];
  return words.length >= 2 && words.length <= 12 &&
    words.every((word) => GENERIC_UI_WORDS.has(word));
}
/** Return an exact visible label or null; the verified snapshot itself is the authority. */
export function suggestVerifiedVisibleQuote(snapshot, stateName) {
  if (typeof snapshot !== 'string') return null;
  if (typeof stateName === 'string' && stateName.length >= 12 &&
      stateName.length <= 160 && redacted(stateName) === stateName &&
      snapshot.toLowerCase().includes(stateName.toLowerCase())) return stateName;
  const candidates = [];
  for (const line of snapshot.split('\n')) {
    const match = line.match(/^\s*-\s*(heading|dialog|tab|button|link)\s+"([^"\n]+)"/i);
    if (!match || !genericUiLabel(match[2])) continue;
    candidates.push({ quote: match[2], rank: {
      heading: 0, dialog: 1, tab: 2, button: 3, link: 4,
    }[match[1].toLowerCase()] });
  }
  candidates.sort((a, b) => a.rank - b.rank);
  return candidates[0]?.quote ?? null;
}
function claimInspectionReason(error) {
  const message = String(error?.message ?? '');
  if (/(?:HTTP \d{3}|rejected reviewer query|fetch failed|E(?:CONN|TIMEDOUT|HOST|PIPE)|network|timeout)/i.test(message)) {
    return 'inspection_unavailable';
  }
  if (/(?:sha-256|digest|artifact|manifest|receipt|capture|\bfile\b)/i.test(message)) {
    return 'artifact_or_receipt_unverified';
  }
  if (/^(?:Only \d+\/\d+ direct supports|Claim |Reviewer context|Coverage inventory|Evidence records|Evidence belongs|Navigation is not|Navigation evidence|Navigation definition|Navigation states|Presence classification)/i.test(message)) {
    return 'structural_review_incomplete';
  }
  // Unknown failures may be transient. Never reinterpret them as missing proof.
  return 'inspection_unavailable';
}

function configFor(raw) {
  for (const key of ['applicationId', 'contextId', 'scopeId']) {
    if (!SIMPLE.test(raw[key] ?? '')) throw new Error('Invalid ' + key);
  }
  for (const key of ['namespace', 'database', 'username', 'password']) {
    if (typeof raw[key] !== 'string' || !raw[key]) throw new Error(key + ' is required');
  }
  const origin = new URL(raw.allowedOrigin);
  if (origin.origin !== raw.allowedOrigin || origin.pathname !== '/' ||
      !['http:', 'https:'].includes(origin.protocol)) throw new Error('Exact origin required');
  if (!raw.evidenceRoot || !raw.evidenceRoot.startsWith('/')) throw new Error('Absolute evidenceRoot required');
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
  if (!response.ok) throw new Error('SurrealDB case contract HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.some((row) => row.status !== 'OK')) {
    throw new Error('SurrealDB rejected case contract query: ' +
      (rows?.find((row) => row.status !== 'OK')?.detail ?? 'invalid response'));
  }
  return rows.map((row) => row.result);
}
function scopeFor(config) {
  return { app: 'application:' + config.applicationId,
    scope: 'mapping_scope:' + config.scopeId,
    context: 'observation_context:' + config.contextId };
}
function checkedProposal(input) {
  if (!SOURCE.test(input.caseSourceId ?? '')) throw new Error('Invalid case source ID');
  const title = safeText(input.title, 'Case title', 8, 160);
  const boundary = safeText(input.boundary, 'Case boundary', 40, 300);
  if (/\b(?:entire|complete application|all workflows|permission granted|persisted|durable outcome|business outcome)\b/i.test(boundary)) {
    throw new Error('Case boundary asserts more than observed UI evidence');
  }
  const states = input.states, actions = input.actions;
  if (!Array.isArray(states) || states.length < 1 || states.length > 12 ||
      !Array.isArray(actions) || actions.length > 8) {
    throw new Error('Contract needs one to twelve states and at most eight actions');
  }
  const observations = new Set();
  const stateRows = states.map((state) => {
    if (!OBS.test(state.observationId ?? '') || !MAP.test(state.stateId ?? '') ||
        !state.stateId.startsWith('ui_state:') ||
        !/^claim:map_presence_[a-f0-9]{24}$/.test(state.claimId ?? '') ||
        observations.has(state.observationId)) throw new Error('Invalid or repeated state evidence');
    observations.add(state.observationId);
    return { observationId: state.observationId, stateId: state.stateId,
      claimId: state.claimId,
      visibleQuote: safeText(state.visibleQuote, 'Visible state quote', 12, 160) };
  });
  const interactionIds = new Set();
  const actionRows = actions.map((action) => {
    if (!ACTION_EVIDENCE.test(action.interactionId ?? '') ||
        !/^action:[a-z][a-z0-9_]{0,79}$/.test(action.actionId ?? '') ||
        !/^claim:map_transition_[a-f0-9]{24}$/.test(action.claimId ?? '') ||
        !observations.has(action.beforeObservationId) ||
        !observations.has(action.afterObservationId) ||
        !['click', 'fill', 'press', 'select'].includes(action.actionKind) ||
        interactionIds.has(action.interactionId)) throw new Error('Invalid or repeated action evidence');
    interactionIds.add(action.interactionId);
    return { interactionId: action.interactionId, actionId: action.actionId,
      claimId: action.claimId, beforeObservationId: action.beforeObservationId,
      afterObservationId: action.afterObservationId, actionKind: action.actionKind,
      observedOutcome: 'after_state_visible' };
  });
  if (actionRows.length !== stateRows.length - 1 || actionRows.some((action, index) =>
    action.beforeObservationId !== stateRows[index].observationId ||
    action.afterObservationId !== stateRows[index + 1].observationId)) {
    throw new Error('Contract states and actions must form one observed path in order');
  }
  const evidenceRefs = sorted([...observations, ...interactionIds]);
  const claimRefs = sorted([...new Set([...stateRows, ...actionRows].map((row) => row.claimId))]);
  if (claimRefs.length !== states.length + actions.length) {
    throw new Error('Each state and action needs its own direct claim');
  }
  return { proposal: { version: 1, title, boundary, states: stateRows, actions: actionRows,
    limit: 'Only the listed visible states and performed UI actions in this recorded context' },
  evidenceRefs, claimRefs };
}

/** Mapper proposes a typed contract only for a delegated, already observed case. */
export async function proposeCaseContract(raw, input) {
  const config = configFor(raw);
  const delegated = Array.isArray(config.caseIds) && config.caseIds.includes(input.caseSourceId);
  const discoveredHere = Array.isArray(config.caseIds) && config.caseIds.length === 0 &&
    config.scopeId.startsWith('disc_');
  if (!SOURCE.test(config.jobId ?? '') || (!delegated && !discoveredHere)) {
    throw new Error('Case is outside mapper delegation');
  }
  const { proposal, evidenceRefs, claimRefs } = checkedProposal(input);
  const { app, scope, context } = scopeFor(config);
  const [cases, claims, supports, existing] = await sql(config, [
    'SELECT id, application, scope, source_id, status, observed_context, evidence_refs, map_records, contract_ref, discovered_job_id FROM coverage_case WHERE application = ' +
      app + ' AND scope = ' + scope + ' AND source_id = ' + q(input.caseSourceId) + ' LIMIT 2',
    'SELECT id, application, source, basis, standing, missing FROM claim WHERE id IN ' + recordList(claimRefs),
    'SELECT in, out FROM supported_by WHERE in IN ' + recordList(claimRefs),
    'SELECT id, proposal_sha256 FROM quest_case_contract WHERE application = ' + app +
      ' AND scope = ' + scope + ' AND source_id = ' + q(input.caseSourceId) + ' LIMIT 21',
  ].join(';\n') + ';');
  const item = first(cases);
  if (cases.length !== 1 || id(item.application) !== app || id(item.scope) !== scope ||
      id(item.observed_context) !== context || item.status !== 'observed_unmapped' ||
      (item.map_records ?? []).length || item.contract_ref ||
      !same((item.evidence_refs ?? []).map(id), evidenceRefs)) {
    throw new Error('Case is not an exact observed, unreconciled evidence set');
  }
  if (discoveredHere && item.discovered_job_id !== config.jobId) {
    throw new Error('Discovery case was not registered by this mapping job');
  }
  if (claims.length !== claimRefs.length || claims.some((claim) =>
    id(claim.application) !== app || claim.source !== 'app_explorer' ||
    claim.basis !== 'observed' || claim.missing != null ||
    !['candidate', 'active'].includes(claim.standing)) ||
    !claimRefs.every((claimId) => claims.some((claim) => id(claim.id) === claimId))) {
    throw new Error('Proposal needs live scoped observed claims');
  }
  for (const state of proposal.states) {
    if (!supports.some((edge) => id(edge.in) === state.claimId &&
        id(edge.out) === state.observationId)) throw new Error('State lacks direct claim support');
  }
  for (const action of proposal.actions) {
    const direct = supports.filter((edge) => id(edge.in) === action.claimId).map((edge) => id(edge.out));
    if (!same(direct, [action.beforeObservationId, action.interactionId,
      action.afterObservationId])) throw new Error('Action claim lacks exact before/receipt/after support');
  }
  const proposalSha256 = digest(q(proposal));
  const contractId = 'quest_case_contract:contract_' + digest(
    app + '/' + scope + '/' + id(item.id) + '/' + proposalSha256).slice(0, 24);
  if (existing.some((row) => id(row.id) !== contractId || row.proposal_sha256 !== proposalSha256)) {
    throw new Error('Case has a different proposal; resolve it before proposing another');
  }
  if (!existing.length) {
    await sql(config, [
      'BEGIN',
      'UPDATE ONLY ' + app + ' SET turn += 1 RETURN NONE',
      'LET $case = SELECT id, status, observed_context, evidence_refs, map_records, contract_ref FROM ' + id(item.id),
      'IF $case.len() != 1 OR $case[0].status != "observed_unmapped" OR $case[0].observed_context != ' +
        context + ' OR array::sort($case[0].evidence_refs) != ' + recordList(evidenceRefs) +
        ' OR $case[0].map_records.len() != 0 OR $case[0].contract_ref != NONE { THROW "Case changed before proposal" }',
      'LET $prior = SELECT id FROM quest_case_contract WHERE coverage_case = ' + id(item.id),
      'IF $prior.len() != 0 { THROW "Another case proposal exists" }',
      'CREATE ONLY ' + contractId + ' SET application = ' + app +
        ', scope = ' + scope + ', context = ' + context + ', coverage_case = ' + id(item.id) +
        ', source_id = ' + q(input.caseSourceId) + ', proposer_job_id = ' + q(config.jobId) +
        ', proposer = "quest-mapper", proposal = ' + q(proposal) +
        ', proposal_sha256 = ' + q(proposalSha256) +
        ', evidence_refs = ' + recordList(evidenceRefs) +
        ', claim_refs = ' + recordList(claimRefs) + ' RETURN NONE',
      'COMMIT',
    ].join(';\n') + ';');
  }
  return { caseSourceId: input.caseSourceId, caseId: id(item.id), contractId,
    proposalSha256, evidenceRefs, claimRefs, status: 'proposed',
    note: 'Independent review is required; coverage remains observed_unmapped' };
}

/** Mapper-side read of one already captured case; no browser route list is required. */
export async function readCaseContractInputs(raw, caseSourceId, {
  inspectClaim = inspectObservedClaim,
} = {}) {
  const config = configFor(raw);
  if (!SOURCE.test(caseSourceId ?? '')) throw new Error('Invalid case source ID');
  const delegated = Array.isArray(config.caseIds) && config.caseIds.includes(caseSourceId);
  const discoveredHere = Array.isArray(config.caseIds) && config.caseIds.length === 0 &&
    config.scopeId.startsWith('disc_');
  if (!SOURCE.test(config.jobId ?? '') || (!delegated && !discoveredHere)) {
    throw new Error('Case is outside mapper delegation');
  }
  const { app, scope, context } = scopeFor(config);
  const [cases] = await sql(config,
    'SELECT id, application, scope, source_id, label, status, observed_context, evidence_refs, map_records, discovered_job_id FROM coverage_case WHERE application = ' +
      app + ' AND scope = ' + scope + ' AND source_id = ' + q(caseSourceId) + ' LIMIT 2;');
  const item = first(cases);
  if (cases.length !== 1 || id(item.application) !== app || id(item.scope) !== scope ||
      id(item.observed_context) !== context || item.status !== 'observed_unmapped' ||
      (item.map_records ?? []).length || (discoveredHere && item.discovered_job_id !== config.jobId)) {
    throw new Error('Case is not a delegated observed, unreconciled case');
  }
  const evidenceIds = sorted((item.evidence_refs ?? []).map(id));
  if (!evidenceIds.length || evidenceIds.some((value) => !OBS.test(value) &&
      !ACTION_EVIDENCE.test(value)) || new Set(evidenceIds).size !== evidenceIds.length) {
    throw new Error('Case evidence references are absent, duplicated, or invalid');
  }
  const observationIds = evidenceIds.filter((value) => OBS.test(value));
  const interactionIds = evidenceIds.filter((value) => ACTION_EVIDENCE.test(value));
  const blockers = [];
  if (observationIds.length > 12) blockers.push('more_than_twelve_observations');
  if (interactionIds.length > 8) blockers.push('more_than_eight_actions');
  if (interactionIds.length !== observationIds.length - 1) {
    blockers.push('evidence_not_one_state_action_path');
  }
  const [edges, occurrences] = await sql(config, [
    'SELECT in, out FROM supported_by WHERE out IN ' + recordList(evidenceIds) + ' LIMIT 101',
    interactionIds.length ?
      'SELECT id, before, after, kind, origin FROM interaction_occurrence WHERE id IN ' +
        recordList(interactionIds) + ' LIMIT 9' : 'RETURN []',
  ].join(';\n') + ';');
  if (edges.length > 100 || occurrences.length !== interactionIds.length) {
    blockers.push('support_or_action_inventory_incomplete');
  }
  const claimIds = sorted(new Set(edges.map((edge) => id(edge.in)).filter((value) => CLAIM.test(value))));
  if (claimIds.length > 32) blockers.push('too_many_direct_claims');
  const reviews = new Map(), claimInspectionIssues = [];
  for (const claimId of claimIds.slice(0, 32)) {
    try { reviews.set(claimId, await inspectClaim(config, claimId)); }
    catch (error) {
      const reason = claimInspectionReason(error);
      claimInspectionIssues.push({ claimId, reason });
      blockers.push(({
        artifact_or_receipt_unverified: 'claim_artifacts_or_receipt_unverified',
        structural_review_incomplete: 'claim_structure_unverified',
        inspection_unavailable: 'claim_inspection_unavailable',
      })[reason] + ':' + claimId);
    }
  }
  const failedClaimSupports = (evidenceId, kind) => edges.some((edge) =>
    id(edge.out) === evidenceId &&
    claimInspectionIssues.some((issue) => issue.claimId === id(edge.in) &&
      issue.claimId.startsWith('claim:map_' + kind + '_')));
  const states = observationIds.map((observationId) => {
    const matches = [...reviews].filter(([, review]) =>
      review.kind === 'presence' && same(review.evidenceIds, [observationId]));
    if (matches.length !== 1 && (matches.length ||
        !failedClaimSupports(observationId, 'presence'))) blockers.push(
      (matches.length ? 'ambiguous_presence_claim:' : 'missing_direct_presence_claim:') + observationId);
    const [claimId, review] = matches[0] ?? [];
    const stateId = review?.coveredIds.find((value) => value.startsWith('ui_state:')) ?? null;
    const name = review?.definitions.find((value) => value.id === stateId)?.name ?? null;
    const snapshot = review?.previews[0]?.snapshot ?? '';
    const suggestedQuote = review ?
      suggestVerifiedVisibleQuote(snapshot, name) : null;
    if (review && !suggestedQuote) {
      blockers.push('verified_visible_quote_unavailable:' + observationId);
    }
    return { observationId, stateId, claimId: claimId ?? null,
      stateName: name, suggestedQuote,
      snapshotSha256: review?.previews[0]?.snapshotSha256 ?? null,
      screenshotSha256: review?.previews[0]?.screenshotSha256 ?? null,
      standing: review?.standing ?? null };
  });
  const actions = interactionIds.map((interactionId) => {
    const occurrence = occurrences.find((row) => id(row.id) === interactionId);
    const beforeObservationId = occurrence ? id(occurrence.before) : null;
    const afterObservationId = occurrence ? id(occurrence.after) : null;
    const matches = [...reviews].filter(([, review]) =>
      review.kind === 'navigation' && review.action?.evidenceId === interactionId &&
      same(review.evidenceIds, [beforeObservationId, interactionId, afterObservationId]));
    if (matches.length !== 1 && (matches.length ||
        !failedClaimSupports(interactionId, 'transition'))) blockers.push(
      (matches.length ? 'ambiguous_action_claim:' : 'missing_direct_action_claim:') + interactionId);
    const [claimId, review] = matches[0] ?? [];
    const actionId = review?.coveredIds.find((value) => value.startsWith('action:')) ?? null;
    if (!observationIds.includes(beforeObservationId) ||
        !observationIds.includes(afterObservationId) || occurrence?.kind !== 'ui' ||
        occurrence?.origin !== 'normal') blockers.push('action_boundary_outside_case:' + interactionId);
    return { interactionId, actionId, claimId: claimId ?? null,
      beforeObservationId, afterObservationId,
      actionKind: review?.action?.action ?? null,
      receiptSha256: review?.action?.receiptSha256 ?? null,
      standing: review?.standing ?? null };
  });
  const byBefore = new Map();
  const afterSet = new Set();
  for (const action of actions) {
    if (byBefore.has(action.beforeObservationId) || afterSet.has(action.afterObservationId)) {
      blockers.push('branching_or_ambiguous_action_path');
    }
    byBefore.set(action.beforeObservationId, action);
    afterSet.add(action.afterObservationId);
  }
  const starts = states.filter((state) => !afterSet.has(state.observationId));
  const orderedStates = [], orderedActions = [];
  if (starts.length === 1) {
    let current = starts[0].observationId;
    while (current && !orderedStates.includes(current)) {
      orderedStates.push(current);
      const action = byBefore.get(current);
      if (action) { orderedActions.push(action.interactionId); current = action.afterObservationId; }
      else current = null;
    }
  }
  if (orderedStates.length !== states.length || orderedActions.length !== actions.length) {
    blockers.push('disconnected_or_cyclic_action_path');
  }
  return { caseId: id(item.id), caseSourceId, label: redacted(item.label).slice(0, 160),
    evidenceIds, evidenceCounts: { observations: observationIds.length,
      actions: interactionIds.length }, states, actions,
    suggestedOrder: { observationIds: orderedStates, interactionIds: orderedActions },
    proposalFeasible: blockers.length === 0, blockers: [...new Set(blockers)],
    claimInspectionIssues,
    note: 'Definitions and suggested quotes are evidence pointers, not reviewed assertions; do not omit case evidence' };
}

/** Read-only independent inspection. Every listed capture and receipt is SHA verified. */
export async function inspectCaseContract(raw, caseSourceId, {
  inspectClaim = inspectObservedClaim,
} = {}) {
  const config = configFor(raw);
  if (!SOURCE.test(caseSourceId ?? '')) throw new Error('Invalid case source ID');
  const { app, scope, context } = scopeFor(config);
  const [cases, contracts] = await sql(config, [
    'SELECT id, application, scope, source_id, label, status, observed_context, evidence_refs, map_records, contract_ref FROM coverage_case WHERE application = ' +
      app + ' AND scope = ' + scope + ' AND source_id = ' + q(caseSourceId) + ' LIMIT 2',
    'SELECT id, application, scope, context, coverage_case, source_id, proposer, proposal, proposal_sha256, evidence_refs, claim_refs FROM quest_case_contract WHERE application = ' +
      app + ' AND scope = ' + scope + ' AND source_id = ' + q(caseSourceId) + ' LIMIT 21',
  ].join(';\n') + ';');
  if (cases.length !== 1) throw new Error('Scoped coverage case is missing or ambiguous');
  const item = cases[0], caseId = id(item.id), blockers = [];
  const base = { caseSourceId, caseId, label: redacted(item.label), contractId: null,
    eligible: false, blockers };
  if (id(item.application) !== app || id(item.scope) !== scope ||
      id(item.observed_context) !== context) blockers.push('foreign_or_unobserved_context');
  if (item.status !== 'observed_unmapped' || (item.map_records ?? []).length || item.contract_ref) {
    blockers.push('case_not_open_for_reconciliation');
  }
  if (contracts.length !== 1) {
    blockers.push(contracts.length ? 'multiple_case_contract_proposals' : 'no_case_contract_proposal');
    return base;
  }
  const contract = contracts[0], contractId = id(contract.id);
  base.contractId = contractId;
  if (!CONTRACT.test(contractId) || id(contract.application) !== app ||
      id(contract.scope) !== scope || id(contract.context) !== context ||
      id(contract.coverage_case) !== caseId || contract.source_id !== caseSourceId ||
      contract.proposer !== 'quest-mapper') blockers.push('proposal_scope_or_provenance_invalid');
  let checked;
  try { checked = checkedProposal({ caseSourceId, ...contract.proposal }); }
  catch { blockers.push('proposal_shape_invalid'); }
  if (!checked || digest(q(checked.proposal)) !== contract.proposal_sha256 ||
      !same((contract.evidence_refs ?? []).map(id), checked.evidenceRefs) ||
      !same((contract.claim_refs ?? []).map(id), checked.claimRefs) ||
      !same((item.evidence_refs ?? []).map(id), checked.evidenceRefs)) {
    blockers.push('proposal_digest_or_case_evidence_changed');
  }
  if (blockers.length) return base;
  const [prior, decisions] = await sql(config, [
    'SELECT id, outcome FROM quest_case_contract_review WHERE contract = ' + contractId + ' LIMIT 2',
    'SELECT id, subject, outcome FROM quest_review_decision WHERE scope = ' + scope +
      ' AND subject IN ' + recordList(checked.claimRefs) + ' LIMIT 21',
  ].join(';\n') + ';');
  if (prior.length) blockers.push('case_contract_already_reviewed');
  if (decisions.length) blockers.push('claim_has_unresolved_review_decision');
  if (blockers.length) return base;

  const reviews = new Map();
  for (const claimId of checked.claimRefs) {
    let review;
    try { review = await inspectClaim(config, claimId); }
    catch { blockers.push('claim_artifacts_or_shape_unverified'); break; }
    const last = review.history?.at(-1);
    if (review.standing !== 'active' || last?.to !== 'active' ||
        last?.by?.source !== 'app_explorer' || last?.by?.name !== 'quest-reviewer') {
      blockers.push('claim_not_independently_accepted');
    }
    reviews.set(claimId, review);
  }
  if (blockers.length) return base;
  const states = [];
  for (const state of checked.proposal.states) {
    const review = reviews.get(state.claimId);
    const preview = review?.previews?.[0];
    if (review?.kind !== 'presence' || !same(review.evidenceIds, [state.observationId]) ||
        !review.coveredIds.includes(state.stateId) || review.previews.length !== 1 ||
        preview.evidenceId !== state.observationId ||
        !preview.snapshot.toLowerCase().includes(state.visibleQuote.toLowerCase())) {
      blockers.push('proposed_state_not_supported_by_verified_capture');
      continue;
    }
    states.push({ ...state, stateName: review.definitions.find((entry) =>
      entry.id === state.stateId)?.name ?? null, preview });
  }
  const actions = [];
  for (const action of checked.proposal.actions) {
    const review = reviews.get(action.claimId);
    if (review?.kind !== 'navigation' ||
        !same(review.evidenceIds, [action.beforeObservationId, action.interactionId,
          action.afterObservationId]) ||
        !review.coveredIds.includes(action.actionId) ||
        review.action?.evidenceId !== action.interactionId ||
        review.action?.action !== action.actionKind ||
        !review.previews.some((preview) => preview.evidenceId === action.beforeObservationId) ||
        !review.previews.some((preview) => preview.evidenceId === action.afterObservationId)) {
      blockers.push('proposed_action_not_supported_by_verified_receipt');
      continue;
    }
    const beforeStateId = checked.proposal.states.find((state) =>
      state.observationId === action.beforeObservationId)?.stateId;
    const afterStateId = checked.proposal.states.find((state) =>
      state.observationId === action.afterObservationId)?.stateId;
    const leadId = review.coveredIds.find((value) => value.startsWith('leads_to:'));
    const offerId = review.coveredIds.find((value) => value.startsWith('offers:'));
    if (!leadId || !offerId || !beforeStateId || !afterStateId) {
      blockers.push('transition_states_do_not_match_proposed_presence_states');
      continue;
    }
    const [leadRows, offerRows] = await sql(config, [
      'SELECT in, out, cause FROM ' + leadId,
      'SELECT in, out FROM ' + offerId,
    ].join(';\n') + ';');
    const lead = first(leadRows), offer = first(offerRows);
    if (leadRows.length !== 1 || offerRows.length !== 1 ||
        id(lead.in) !== beforeStateId || id(lead.out) !== afterStateId ||
        id(lead.cause) !== action.actionId || id(offer.in) !== beforeStateId ||
        id(offer.out) !== action.actionId) {
      blockers.push('transition_states_do_not_match_proposed_presence_states');
      continue;
    }
    actions.push({ ...action, actionName: review.definitions.find((entry) =>
      entry.id === action.actionId)?.name ?? null,
    leadId, offerId, beforeStateId, afterStateId,
    receiptSha256: review.action.receiptSha256,
    beforeUrl: review.action.beforeUrl, afterUrl: review.action.afterUrl });
  }
  const evidenceIds = sorted([...states.map((state) => state.observationId),
    ...actions.map((action) => action.interactionId)]);
  if (!same(evidenceIds, checked.evidenceRefs)) blockers.push('contract_does_not_account_for_all_case_evidence');
  const mapRecords = sorted(new Set([...reviews.values()].flatMap((review) => review.coveredIds)));
  if (!mapRecords.length || mapRecords.some((value) => !MAP.test(value))) {
    blockers.push('covered_map_records_invalid');
  }
  if (blockers.length) return base;

  const [captureRows] = await sql(config,
    'SELECT id, in, out, position, content FROM captured_in WHERE in IN ' +
      recordList(checked.evidenceRefs) + ' LIMIT 49;');
  const captureIds = sorted(captureRows.map((row) => id(row.id)));
  const artifactIds = sorted(new Set(captureRows.map((row) => id(row.out))));
  if (captureRows.length !== checked.proposal.states.length * 2 + checked.proposal.actions.length ||
      captureIds.length !== new Set(captureIds).size ||
      captureIds.some((value) => !/^captured_in:[a-z][a-z0-9_]{0,79}$/.test(value)) ||
      artifactIds.some((value) => !/^artifact:[a-z][a-z0-9_]{0,79}$/.test(value))) {
    blockers.push('capture_links_changed_or_ambiguous');
  }
  let artifacts = [];
  if (!blockers.length) {
    [artifacts] = await sql(config,
      'SELECT id, reference, sha256, availability FROM artifact WHERE id IN ' + recordList(artifactIds) + ';');
    if (artifacts.length !== artifactIds.length || artifacts.some((row) =>
      !SHA.test(row.sha256 ?? '') || row.availability !== 'available')) {
      blockers.push('artifact_digest_or_availability_changed');
    }
  }
  const byArtifact = new Map(artifacts.map((row) => [id(row.id), row]));
  for (const state of states) {
    const captures = captureRows.filter((row) => id(row.in) === state.observationId);
    const screenshot = captures.find((row) => row.position === 'screenshot');
    const snapshot = captures.find((row) => row.position === 'accessibility snapshot');
    if (captures.length !== 2 || !screenshot || !snapshot ||
        byArtifact.get(id(screenshot.out))?.sha256 !== state.preview.screenshotSha256 ||
        byArtifact.get(id(snapshot.out))?.sha256 !== state.preview.snapshotSha256) {
      blockers.push('state_capture_digest_changed');
    }
  }
  for (const action of actions) {
    const captures = captureRows.filter((row) => id(row.in) === action.interactionId);
    if (captures.length !== 1 ||
        byArtifact.get(id(captures[0]?.out))?.sha256 !== action.receiptSha256 ||
        captures[0]?.content?.sha256 !== action.receiptSha256) {
      blockers.push('action_receipt_digest_changed');
    }
  }
  if (blockers.length) return base;
  const captures = captureRows.map((row) => ({ id: id(row.id), evidenceId: id(row.in),
    artifactId: id(row.out), position: row.position,
    receiptSha256: row.content?.sha256 ?? null }));
  return { ...base, eligible: true, blockers: [], proposalSha256: contract.proposal_sha256,
    title: checked.proposal.title, boundary: checked.proposal.boundary,
    limit: checked.proposal.limit, states, actions, evidenceIds: checked.evidenceRefs,
    claimIds: checked.claimRefs, mapRecords, captures,
    artifacts: artifacts.map((row) => ({ id: id(row.id), reference: row.reference,
      sha256: row.sha256, availability: row.availability })),
    claimReviews: [...reviews].map(([claimId, review]) => ({ claimId,
      evidenceIds: review.evidenceIds, coveredIds: review.coveredIds })) };
}

function exactIds(actual, expected, label) {
  if (!Array.isArray(actual) || !same(actual, expected) ||
      actual.length !== expected.length) throw new Error(label + ' is not the exact reviewed set');
}
function reviewerJob(config) {
  if (!REVIEW_JOB.test(config.reviewJobId ?? '')) throw new Error('Delegated independent case review job required');
}
function decisionId(contractId) {
  return 'quest_case_contract_review:review_' + digest(contractId).slice(0, 24);
}
function decisionFields(review, config, outcome, reason, anchors, issue = null) {
  const { app, scope, context } = scopeFor(config);
  const did = decisionId(review.contractId);
  return { did, sql: 'INSERT INTO quest_case_contract_review { id: ' + did +
    ', application: ' + app + ', scope: ' + scope + ', context: ' + context +
    ', coverage_case: ' + review.caseId + ', contract: ' + review.contractId +
    ', proposal_sha256: ' + q(review.proposalSha256) +
    ', outcome: ' + q(outcome) + ', reason: ' + q(reason) +
    ', evidence_refs: ' + recordList(review.evidenceIds) +
    ', claim_refs: ' + recordList(review.claimIds) +
    ', map_records: ' + recordList(outcome === 'accepted' ? review.mapRecords : []) +
    ', anchors: ' + q(anchors) + ', verification_issue: ' + (issue ? q(issue) : 'NONE') +
    ', reviewer_job_id: ' + q(config.reviewJobId) +
    ', reviewer: "quest-case-reviewer" } RETURN NONE' };
}

/** A separate Pi reviewer certifies exact quotes/receipts and reconciles atomically. */
export async function acceptCaseContract(raw, args, options = {}) {
  const config = configFor(raw);
  reviewerJob(config);
  const review = await inspectCaseContract(config, args.caseSourceId, options);
  if (!review.eligible) {
    throw new Error('Case has unresolved contract blockers: ' + review.blockers.join(','));
  }
  if (args.caseId !== review.caseId || args.contractId !== review.contractId ||
      args.proposalSha256 !== review.proposalSha256) {
    throw new Error('Case acceptance names another contract or stale proposal');
  }
  exactIds(args.reviewedEvidenceIds, review.evidenceIds, 'Reviewed evidence');
  exactIds(args.reviewedClaimIds, review.claimIds, 'Reviewed claims');
  exactIds(args.reviewedActionIds, review.actions.map((row) => row.interactionId),
    'Reviewed action receipts');
  const anchors = args.observationAnchors ?? [];
  exactIds(anchors.map((row) => row.observationId),
    review.states.map((row) => row.observationId), 'Observation anchors');
  const checkedAnchors = review.states.map((state) => {
    const anchor = anchors.find((row) => row.observationId === state.observationId);
    const quote = safeText(anchor.quote, 'Independent visible anchor', 12, 160);
    if (/^\[(?:email|phone|token|long value)\]$/i.test(quote) ||
        !state.preview.snapshot.toLowerCase().includes(quote.toLowerCase())) {
      throw new Error('Independent visible anchor is absent from verified snapshot');
    }
    return { observationId: state.observationId, quote };
  });
  const reason = safeText(args.reason, 'Case review reason', 30, 400);
  if (!/^observed\b/i.test(reason) ||
      /\b(?:entire|complete application|all workflows|permission granted|persisted|durable outcome|business outcome|at.rest)\b/i.test(reason)) {
    throw new Error('Case review reason is broader than visible UI evidence');
  }
  const { app, scope, context } = scopeFor(config);
  const { did, sql: insertDecision } = decisionFields(review, config, 'accepted', reason, checkedAnchors);
  const caseReason = 'Independently reviewed exact case contract ' + review.contractId +
    '. ' + review.boundary + '. ' + reason +
    ' Other contexts, controls, and business outcomes remain unverified.';
  const statements = [
    'BEGIN',
    'UPDATE ONLY ' + app + ' SET turn += 1 RETURN NONE',
    'LET $case = SELECT id, application, scope, source_id, status, observed_context, evidence_refs, map_records, contract_ref FROM ' + review.caseId,
    'LET $contract = SELECT id, application, scope, context, coverage_case, proposal_sha256, evidence_refs, claim_refs FROM ' + review.contractId,
    'LET $prior = SELECT id FROM quest_case_contract_review WHERE contract = ' + review.contractId,
    'IF $case.len() != 1 OR $case[0].application != ' + app +
      ' OR $case[0].scope != ' + scope + ' OR $case[0].source_id != ' + q(args.caseSourceId) +
      ' OR $case[0].status != "observed_unmapped" OR $case[0].observed_context != ' + context +
      ' OR array::sort($case[0].evidence_refs) != ' + recordList(review.evidenceIds) +
      ' OR $case[0].map_records.len() != 0 OR $case[0].contract_ref != NONE { THROW "Case changed during contract review" }',
    'IF $contract.len() != 1 OR $contract[0].application != ' + app +
      ' OR $contract[0].scope != ' + scope + ' OR $contract[0].context != ' + context +
      ' OR $contract[0].coverage_case != ' + review.caseId +
      ' OR $contract[0].proposal_sha256 != ' + q(review.proposalSha256) +
      ' OR array::sort($contract[0].evidence_refs) != ' + recordList(review.evidenceIds) +
      ' OR array::sort($contract[0].claim_refs) != ' + recordList(review.claimIds) +
      ' OR $prior.len() != 0 { THROW "Contract changed or already reviewed" }',
  ];
  for (const item of review.claimReviews) {
    const name = digest(item.claimId).slice(0, 8);
    statements.push(
      'LET $claim_' + name + ' = SELECT id, application, source, basis, standing, missing, history FROM ' + item.claimId,
      'LET $support_' + name + ' = SELECT out FROM supported_by WHERE in = ' + item.claimId,
      'LET $covers_' + name + ' = SELECT out FROM covers WHERE in = ' + item.claimId,
      'LET $decision_' + name + ' = SELECT id FROM quest_review_decision WHERE subject = ' + item.claimId +
        ' AND scope = ' + scope,
      'IF $claim_' + name + '.len() != 1 OR $claim_' + name + '[0].application != ' + app +
        ' OR $claim_' + name + '[0].source != "app_explorer" OR $claim_' + name + '[0].basis != "observed"' +
        ' OR $claim_' + name + '[0].standing != "active" OR $claim_' + name + '[0].missing != NONE' +
        ' OR array::last($claim_' + name + '[0].history).to != "active"' +
        ' OR array::last($claim_' + name + '[0].history).by.source != "app_explorer"' +
        ' OR array::last($claim_' + name + '[0].history).by.name != "quest-reviewer"' +
        ' OR $decision_' + name + '.len() != 0' +
        ' OR array::sort($support_' + name + '.map(|$x| $x.out)) != ' +
          recordList(sorted(item.evidenceIds)) +
        ' OR array::sort($covers_' + name + '.map(|$x| $x.out)) != ' +
          recordList(sorted(item.coveredIds)) +
        ' { THROW "Claim support, standing, or covers changed" }');
  }
  for (const action of review.actions) {
    const name = digest(action.interactionId).slice(0, 8);
    statements.push(
      'LET $lead_' + name + ' = SELECT in, out, cause FROM ' + action.leadId,
      'LET $offer_' + name + ' = SELECT in, out FROM ' + action.offerId,
      'IF $lead_' + name + '.len() != 1 OR $lead_' + name + '[0].in != ' +
        action.beforeStateId + ' OR $lead_' + name + '[0].out != ' +
        action.afterStateId + ' OR $lead_' + name + '[0].cause != ' +
        action.actionId + ' OR $offer_' + name + '.len() != 1 OR $offer_' + name +
        '[0].in != ' + action.beforeStateId + ' OR $offer_' + name + '[0].out != ' +
        action.actionId + ' { THROW "Transition state binding changed" }');
  }
  statements.push(
    'LET $captures = SELECT id FROM captured_in WHERE in IN ' + recordList(review.evidenceIds),
    'IF array::sort($captures.map(|$x| $x.id)) != ' +
      recordList(sorted(review.captures.map((row) => row.id))) +
      ' { THROW "Case capture links changed" }');
  for (const capture of review.captures) {
    statements.push(
      'LET $capture_' + digest(capture.id).slice(0, 8) +
        ' = SELECT id, in, out, position, content FROM ' + capture.id,
      'IF $capture_' + digest(capture.id).slice(0, 8) +
        '.len() != 1 OR $capture_' + digest(capture.id).slice(0, 8) +
        '[0].in != ' + capture.evidenceId + ' OR $capture_' + digest(capture.id).slice(0, 8) +
        '[0].out != ' + capture.artifactId + ' OR $capture_' + digest(capture.id).slice(0, 8) +
        '[0].position != ' + q(capture.position) +
        (capture.receiptSha256 ? ' OR $capture_' + digest(capture.id).slice(0, 8) +
          '[0].content.sha256 != ' + q(capture.receiptSha256) : '') +
        ' { THROW "Capture identity or receipt changed" }');
  }
  for (const artifact of review.artifacts) {
    const name = digest(artifact.id).slice(0, 8);
    statements.push(
      'LET $artifact_' + name + ' = SELECT id, reference, sha256, availability FROM ' + artifact.id,
      'IF $artifact_' + name + '.len() != 1 OR $artifact_' + name +
        '[0].reference != ' + q(artifact.reference) + ' OR $artifact_' + name +
        '[0].sha256 != ' + q(artifact.sha256) + ' OR $artifact_' + name +
        '[0].availability != "available" { THROW "Artifact digest changed" }');
  }
  statements.push(insertDecision,
    'UPDATE ONLY ' + review.caseId + ' SET status = "reconciled", map_records = ' +
      recordList(review.mapRecords) + ', contract_ref = ' + review.contractId +
      ', reviewer = "quest-case-reviewer", reason = ' + q(caseReason) +
      ', checked_at = time::now() WHERE status = "observed_unmapped" RETURN NONE',
    'COMMIT');
  await sql(config, statements.join(';\n') + ';');
  const [cases, decisions] = await sql(config, [
    'SELECT id, status, map_records, contract_ref, reviewer, reason FROM ' + review.caseId,
    'SELECT id, contract, outcome, proposal_sha256, evidence_refs, claim_refs, map_records, reviewer FROM ' + did,
  ].join(';\n') + ';');
  const after = first(cases), decision = first(decisions);
  if (!after || after.status !== 'reconciled' || id(after.contract_ref) !== review.contractId ||
      after.reviewer !== 'quest-case-reviewer' || after.reason !== caseReason ||
      !same((after.map_records ?? []).map(id), review.mapRecords) ||
      !decision || decision.outcome !== 'accepted' ||
      id(decision.contract) !== review.contractId ||
      decision.proposal_sha256 !== review.proposalSha256 ||
      !same((decision.evidence_refs ?? []).map(id), review.evidenceIds) ||
      !same((decision.claim_refs ?? []).map(id), review.claimIds)) {
    throw new Error('Accepted case contract was not retained exactly');
  }
  return { caseId: review.caseId, caseSourceId: review.caseSourceId,
    contractId: review.contractId, decisionId: did, status: 'reconciled',
    evidenceIds: review.evidenceIds, claimIds: review.claimIds,
    mapRecords: review.mapRecords, boundary: review.boundary,
    otherContextsControlsAndBusinessOutcomes: 'unverified' };
}

/** An unresolved or rejected proposal stays visible; no case coverage is closed. */
export async function recordCaseContractDecision(raw, args, options = {}) {
  const config = configFor(raw);
  reviewerJob(config);
  if (!['declined', 'inconclusive'].includes(args.outcome)) {
    throw new Error('Only declined or inconclusive decisions are recorded here');
  }
  const reason = safeText(args.reason, 'Case decision reason', 30, 400);
  const review = await inspectCaseContract(config, args.caseSourceId, options);
  if (!review.contractId || args.contractId !== review.contractId) {
    throw new Error('No exact scoped contract for this decision');
  }
  if (args.outcome === 'declined' && !review.eligible) {
    throw new Error('Decline requires verified contract evidence; use inconclusive');
  }
  if (review.blockers.includes('case_contract_already_reviewed') ||
      review.blockers.includes('case_not_open_for_reconciliation') ||
      review.blockers.includes('foreign_or_unobserved_context')) {
    throw new Error('Case contract already decided or outside scoped observed case');
  }
  const { app, scope, context } = scopeFor(config);
  // For damaged evidence, retain the proposal's exact refs and digest as the
  // decision's audit subject. They cannot become an accepted map.
  if (!review.eligible) {
    const [contracts] = await sql(config,
      'SELECT proposal_sha256, evidence_refs, claim_refs FROM ' + review.contractId + ';');
    const row = first(contracts);
    if (!row || !SHA.test(row.proposal_sha256 ?? '')) throw new Error('Contract digest missing');
    review.proposalSha256 = row.proposal_sha256;
    review.evidenceIds = (row.evidence_refs ?? []).map(id);
    review.claimIds = (row.claim_refs ?? []).map(id);
    if (review.evidenceIds.some((value) => !OBS.test(value) && !ACTION_EVIDENCE.test(value)) ||
        review.claimIds.some((value) => !CLAIM.test(value))) {
      throw new Error('Damaged contract references cannot be recorded as a decision');
    }
    review.mapRecords = [];
  }
  const issue = review.eligible ? null : review.blockers.join(',').slice(0, 240);
  const { did, sql: insertDecision } = decisionFields(review, config,
    args.outcome, reason, [], issue);
  await sql(config, [
    'BEGIN',
    'UPDATE ONLY ' + app + ' SET turn += 1 RETURN NONE',
    'LET $case = SELECT id, application, scope, status, observed_context, contract_ref FROM ' + review.caseId,
    'LET $contract = SELECT id, application, scope, context, coverage_case, proposal_sha256 FROM ' + review.contractId,
    'LET $prior = SELECT id FROM quest_case_contract_review WHERE contract = ' + review.contractId,
    'IF $case.len() != 1 OR $case[0].application != ' + app +
      ' OR $case[0].scope != ' + scope +
      ' OR $case[0].status != "observed_unmapped" OR $case[0].observed_context != ' + context +
      ' OR $case[0].contract_ref != NONE OR $contract.len() != 1' +
      ' OR $contract[0].application != ' + app + ' OR $contract[0].scope != ' + scope +
      ' OR $contract[0].context != ' + context +
      ' OR $contract[0].coverage_case != ' + review.caseId +
      ' OR $contract[0].proposal_sha256 != ' + q(review.proposalSha256) +
      ' OR $prior.len() != 0 { THROW "Case or proposal changed before decision" }',
    insertDecision, 'COMMIT',
  ].join(';\n') + ';');
  const [decisions] = await sql(config,
    'SELECT id, outcome, contract, reviewer, reason FROM ' + did + ';');
  const after = first(decisions);
  if (!after || after.outcome !== args.outcome ||
      id(after.contract) !== review.contractId ||
      after.reviewer !== 'quest-case-reviewer' || after.reason !== reason) {
    throw new Error('Case review decision was not retained exactly');
  }
  return { decisionId: did, contractId: review.contractId,
    caseId: review.caseId, outcome: args.outcome,
    caseStatus: 'observed_unmapped', verificationIssue: issue };
}

export function createCaseContractProposalExtension(config) {
  const validated = configFor(config);
  return defineExtension({ name: 'quest-case-contract-proposal', tools: [
    defineTool({ name: 'read_case_contract_inputs', replay: 'safe',
      description: 'Read one delegated case exact evidence and verified claim references, expected state/action shape, receipts, and feasibility blockers. Does not return raw private snapshots or write coverage.',
      parameters: obj({ caseSourceId: str() }),
      execute: async ({ caseSourceId }) => ({ output: [{ type: 'text',
        text: JSON.stringify(await readCaseContractInputs(validated, caseSourceId)) }] }),
    }),
    defineTool({ name: 'propose_case_contract', replay: 'safe',
      description: 'Propose one exact observed case as ordered visible states and performed UI actions, with direct candidate/active claim IDs and visible quotes. It does not accept claims or reconcile coverage.',
      parameters: obj({ caseSourceId: str(), title: str(), boundary: str(),
        states: arr(obj({ observationId: str(), stateId: str(),
          claimId: str(), visibleQuote: str() })),
        actions: arr(obj({ interactionId: str(), actionId: str(), claimId: str(),
          beforeObservationId: str(), afterObservationId: str(), actionKind: str() })) }),
      execute: async (args) => ({ output: [{ type: 'text',
        text: JSON.stringify(await proposeCaseContract(validated, args)) }] }),
    }),
  ] });
}
export function createCaseContractReviewExtension(config) {
  const validated = configFor(config);
  const delegated = config.delegatedCaseSourceId;
  if (delegated && !SOURCE.test(delegated)) throw new Error('Invalid delegated case source ID');
  const onlyDelegated = (source) => {
    if (delegated && delegated !== source) {
      throw new Error('Case is outside the independent review delegation');
    }
  };
  return defineExtension({ name: 'quest-case-contract-review', tools: [
    defineTool({ name: 'inspect_case_contract', replay: 'safe',
      description: 'Independently verify all scoped state captures, action receipts, active claims, proposal digest, and exact case evidence. Read-only.',
      parameters: obj({ caseSourceId: str() }),
      execute: async ({ caseSourceId }) => {
        onlyDelegated(caseSourceId);
        const reviewed = await inspectCaseContract(validated, caseSourceId);
        if (reviewed.artifacts) reviewed.artifacts = reviewed.artifacts.map(
          ({ reference, ...publicArtifact }) => publicArtifact);
        return { output: [{ type: 'text',
          text: JSON.stringify(reviewed) }] };
      } }),
    defineTool({ name: 'accept_case_contract', replay: 'safe',
      description: 'After semantic review, atomically accept only exact verified states/actions with a visible quote per state and every performed receipt. Never assert broader app completeness.',
      parameters: obj({ caseSourceId: str(), caseId: str(), contractId: str(),
        proposalSha256: str(), reviewedEvidenceIds: arr(str()),
        reviewedClaimIds: arr(str()), reviewedActionIds: arr(str()),
        observationAnchors: arr(obj({ observationId: str(), quote: str() })),
        reason: str() }),
      execute: async (args) => {
        onlyDelegated(args.caseSourceId);
        return { output: [{ type: 'text',
          text: JSON.stringify(await acceptCaseContract(validated, args)) }] };
      } }),
    defineTool({ name: 'record_case_contract_decision', replay: 'safe',
      description: 'Record declined or inconclusive independent review without reconciling coverage. Use inconclusive when captures or receipts cannot be verified.',
      parameters: obj({ caseSourceId: str(), contractId: str(),
        outcome: str(), reason: str() }),
      execute: async (args) => {
        onlyDelegated(args.caseSourceId);
        return { output: [{ type: 'text',
          text: JSON.stringify(await recordCaseContractDecision(validated, args)) }] };
      } }),
  ] });
}
