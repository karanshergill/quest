import { Buffer } from 'node:buffer';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { inspectObservedClaim } from './mapper-review.mjs';

const SIMPLE = /^[a-z][a-z0-9_]{0,79}$/;
const SOURCE = /^[a-z0-9][a-z0-9._-]{0,159}$/;
const OBS = /^ui_observation:[a-z][a-z0-9_]{0,79}$/;
const CLAIM = /^claim:map_presence_[a-f0-9]{24}$/;
const id = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? id(value.id) : String(value);
const first = (rows) => Array.isArray(rows) ? rows[0] : rows;
const q = JSON.stringify;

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
  if (!response.ok) throw new Error('SurrealDB case review HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.some((row) => row.status !== 'OK')) {
    throw new Error('SurrealDB rejected case review query');
  }
  return rows.map((row) => row.result);
}
function safeText(value, min, max) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max ||
      /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(value) ||
      /\b(?:\+?\d[\d ().-]{8,}\d)\b/.test(value) ||
      /\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/.test(value) ||
      /\b[A-Za-z0-9_-]{40,}\b/.test(value)) {
    throw new Error('Case review text is missing, too long, or contains private values');
  }
  return value.trim();
}
function sorted(values) { return [...values].sort(); }
function redacted(value) {
  return String(value ?? '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[phone]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]').slice(0, 180);
}

/** Only a single recorded state presence can currently meet this narrow contract. */
export async function inspectPresenceCase(raw, caseSourceId, {
  inspectClaim = inspectObservedClaim,
} = {}) {
  const config = configFor(raw);
  if (!SOURCE.test(caseSourceId ?? '')) throw new Error('Invalid case source ID');
  const app = 'application:' + config.applicationId;
  const scope = 'mapping_scope:' + config.scopeId;
  const context = 'observation_context:' + config.contextId;
  const [cases] = await sql(config, 'SELECT id, application, scope, source_id, label, status, observed_context, evidence_refs, map_records FROM coverage_case WHERE application = ' +
    app + ' AND scope = ' + scope + ' AND source_id = ' + q(caseSourceId) + ' LIMIT 2;');
  if (cases.length !== 1) throw new Error('Scoped coverage case is missing or ambiguous');
  const item = cases[0];
  const evidence = (item.evidence_refs ?? []).map(id);
  const blockers = [];
  if (id(item.application) !== app || id(item.scope) !== scope ||
      id(item.observed_context) !== context) blockers.push('foreign_or_unobserved_context');
  if (item.status !== 'observed_unmapped') blockers.push('case_status_not_observed_unmapped');
  if ((item.map_records ?? []).length) blockers.push('case_already_has_map_records');
  if (evidence.length !== 1 || !OBS.test(evidence[0] ?? '')) {
    blockers.push('requires_exactly_one_ui_observation');
  }
  if (blockers.length) return { caseId: id(item.id), caseSourceId, label: redacted(item.label),
    eligible: false, blockers, evidenceIds: evidence };
  const observationId = evidence[0];
  const [supports, interactions] = await sql(config, [
    'SELECT in FROM supported_by WHERE out = ' + observationId + ' LIMIT 21',
    'SELECT id FROM interaction_occurrence WHERE before = ' + observationId +
      ' OR after = ' + observationId + ' LIMIT 21',
  ].join(';\n') + ';');
  if (supports.length !== 1) blockers.push('requires_exactly_one_direct_claim');
  if (interactions.length) blockers.push('observation_has_action_ambiguity');
  const claimId = supports.length === 1 ? id(supports[0].in) : null;
  if (claimId && !CLAIM.test(claimId)) blockers.push('support_is_not_narrow_presence_claim');
  if (blockers.length) return { caseId: id(item.id), caseSourceId, label: redacted(item.label),
    eligible: false, blockers, evidenceIds: evidence, claimId };
  const [claims, decisions] = await sql(config, [
    'SELECT id, application, basis, source, standing, history, missing FROM ' + claimId,
    'SELECT id, outcome FROM quest_review_decision WHERE subject = ' + claimId +
      ' AND scope = ' + scope + ' LIMIT 21',
  ].join(';\n') + ';');
  const claim = first(claims), last = claim?.history?.at(-1);
  if (!claim || id(claim.application) !== app || claim.basis !== 'observed' ||
      claim.source !== 'app_explorer' || claim.standing !== 'active' ||
      claim.missing != null || last?.to !== 'active' ||
      last?.by?.source !== 'app_explorer' || last?.by?.name !== 'quest-reviewer') {
    blockers.push('claim_not_independently_accepted');
  }
  if (decisions.length) blockers.push('claim_has_unresolved_review_decision');
  if (blockers.length) return { caseId: id(item.id), caseSourceId, label: redacted(item.label),
    eligible: false, blockers, evidenceIds: evidence, claimId };
  let review;
  try { review = await inspectClaim(config, claimId); }
  catch { blockers.push('claim_artifacts_or_shape_unverified'); }
  if (review && (review.kind !== 'presence' || review.standing !== 'active' ||
      review.evidenceIds.length !== 1 || review.evidenceIds[0] !== observationId ||
      sorted(review.coveredIds.map((value) => id(value).split(':')[0])).join(',') !==
        'instance_of,ui_state' || review.previews.length !== 1)) {
    blockers.push('accepted_claim_does_not_match_exact_case_presence');
  }
  return { caseId: id(item.id), caseSourceId, label: redacted(item.label),
    eligible: !blockers.length, blockers, evidenceIds: evidence, claimId,
    mapRecords: review?.coveredIds ?? [],
    stateName: review?.definitions?.find((value) => value.id.startsWith('ui_state:'))?.name ?? null,
    preview: review?.previews?.[0] ?? null,
    context };
}

/** Independent case reviewer accepts only the exact one-observation presence contract. */
export async function reconcilePresenceCase(raw, args, options = {}) {
  const config = configFor(raw);
  const review = await inspectPresenceCase(config, args.caseSourceId, options);
  if (!review.eligible) throw new Error('Case has unresolved reconciliation blockers: ' + review.blockers.join(','));
  if (args.caseId !== review.caseId || args.claimId !== review.claimId ||
      args.evidenceId !== review.evidenceIds[0] || args.stateId !==
        review.mapRecords.find((value) => value.startsWith('ui_state:'))) {
    throw new Error('Case contract does not name the exact reviewed evidence and state');
  }
  const quote = safeText(args.visibleQuote, 12, 160);
  if (/^\[(?:email|phone|token|long value)\]$/i.test(quote) ||
      !review.preview.snapshot.toLowerCase().includes(quote.toLowerCase())) {
    throw new Error('Visible case anchor is absent from verified snapshot');
  }
  const statement = safeText(args.scopeStatement, 35, 240);
  if (!statement.toLowerCase().startsWith('observed presence of ') ||
      !statement.toLowerCase().includes(review.stateName?.toLowerCase() ?? '\0') ||
      /\b(?:entire|complete application|all workflows|permission|persisted|durable outcome)\b/i.test(statement)) {
    throw new Error('Case scope is broader than the accepted visible state');
  }
  const app = 'application:' + config.applicationId;
  const scope = 'mapping_scope:' + config.scopeId;
  const context = 'observation_context:' + config.contextId;
  const reason = statement + ' Only this recorded state presence is reconciled; other controls and outcomes remain unverified.';
  const map = sorted(review.mapRecords);
  const batch = [
    'BEGIN',
    'UPDATE ONLY ' + app + ' SET turn += 1 RETURN NONE',
    'LET $case = SELECT id, application, scope, source_id, status, observed_context, evidence_refs, map_records FROM ' + review.caseId,
    'LET $claim = SELECT id, application, basis, source, standing, missing, history FROM ' + review.claimId,
    'LET $support = SELECT in, out FROM supported_by WHERE in = ' + review.claimId,
    'LET $covers = SELECT out FROM covers WHERE in = ' + review.claimId,
    'LET $actions = SELECT id FROM interaction_occurrence WHERE before = ' + review.evidenceIds[0] + ' OR after = ' + review.evidenceIds[0],
    'LET $decisions = SELECT id FROM quest_review_decision WHERE subject = ' + review.claimId +
      ' AND scope = ' + scope,
    'IF $case.len() != 1 OR $case[0].application != ' + app +
      ' OR $case[0].source_id != ' + q(args.caseSourceId) +
      ' OR $case[0].status != "observed_unmapped" OR $case[0].scope != ' + scope +
      ' OR $case[0].observed_context != ' + context + ' OR $case[0].evidence_refs != [' +
      review.evidenceIds.join(',') + '] OR $case[0].map_records.len() != 0 { THROW "Case changed during review" }',
    'IF $claim.len() != 1 OR $claim[0].application != ' + app +
      ' OR $claim[0].basis != "observed" OR $claim[0].source != "app_explorer" OR $claim[0].missing != NONE' +
      ' OR $claim[0].standing != "active" OR array::last($claim[0].history).to != "active"' +
      ' OR array::last($claim[0].history).by.source != "app_explorer"' +
      ' OR array::last($claim[0].history).by.name != "quest-reviewer" { THROW "Claim changed during review" }',
    'IF $support.len() != 1 OR $support[0].out != ' + review.evidenceIds[0] +
      ' OR $actions.len() != 0 OR $decisions.len() != 0' +
      ' OR $covers.len() != 2 OR array::sort($covers.map(|$x| $x.out)) != [' +
      map.join(',') + '] { THROW "Claim support or covers changed" }',
    'UPDATE ONLY ' + review.caseId + ' SET status = "reconciled", map_records = [' +
      map.join(',') + '], reviewer = "quest-case-reviewer", reason = ' + q(reason) +
      ', checked_at = time::now() WHERE status = "observed_unmapped" RETURN AFTER',
    'COMMIT',
  ].join(';\n') + ';';
  await sql(config, batch);
  const [after] = await sql(config, 'SELECT id, status, scope, observed_context, evidence_refs, map_records, reviewer, reason FROM ' +
    review.caseId + ';');
  const row = first(after);
  if (!row || id(row.id) !== review.caseId || row.status !== 'reconciled' ||
      row.reviewer !== 'quest-case-reviewer' || row.reason !== reason ||
      sorted((row.map_records ?? []).map(id)).join(',') !== map.join(',')) {
    throw new Error('Case reconciliation was not retained exactly');
  }
  return { caseId: review.caseId, status: 'reconciled', claimId: review.claimId,
    evidenceId: review.evidenceIds[0], mapRecords: map, scopeStatement: statement,
    otherControlsAndOutcomes: 'unverified' };
}

export function createPresenceCaseReviewExtension(config) {
  const validated = configFor(config);
  const delegatedCaseSourceId = config.delegatedCaseSourceId ?? null;
  if (delegatedCaseSourceId && !SOURCE.test(delegatedCaseSourceId)) {
    throw new Error('Invalid delegated case source ID');
  }
  const onlyDelegated = (sourceId) => {
    if (delegatedCaseSourceId && sourceId !== delegatedCaseSourceId) {
      throw new Error('Case is outside the independent review delegation');
    }
  };
  return defineExtension({ name: 'quest-presence-case-review', tools: [
    defineTool({ name: 'inspect_presence_case', replay: 'safe',
      description: 'Inspect one exact single-observation case, accepted presence claim, capture hashes, and reconciliation blockers. Read-only.',
      parameters: obj({ caseSourceId: str() }),
      execute: async ({ caseSourceId }) => {
        onlyDelegated(caseSourceId);
        return { output: [{ type: 'text',
          text: JSON.stringify(await inspectPresenceCase(validated, caseSourceId)) }] };
      },
    }),
    defineTool({ name: 'reconcile_presence_case', replay: 'safe',
      description: 'After independent semantic review, reconcile only the exact visible state presence case with a narrow scope statement and verified quote. No workflow or whole-route coverage.',
      parameters: obj({ caseSourceId: str(), caseId: str(), claimId: str(),
        evidenceId: str(), stateId: str(), visibleQuote: str(), scopeStatement: str() }),
      execute: async (args) => {
        onlyDelegated(args.caseSourceId);
        return { output: [{ type: 'text',
          text: JSON.stringify(await reconcilePresenceCase(validated, args)) }] };
      },
    }),
  ] });
}
