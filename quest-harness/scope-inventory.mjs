import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { deriveScopedFrontierFromRows, readPagedScopedEvidence } from './control-frontier-cli.mjs';
import { summarizeGapReport } from './gap-diagnostics.mjs';
export { readGapDiagnostics } from './gap-diagnostics.mjs';
import { readPendingIdleProofs } from './pending-idle-proofs.mjs';
export { readPendingIdleProofs } from './pending-idle-proofs.mjs';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const EVIDENCE_ID = /^(?:ui_observation|interaction_occurrence|artifact):[a-z][a-z0-9_]{0,79}$/;
const CLAIM_ID = /^claim:[a-z][a-z0-9_]{0,79}$/;
const REVIEWABLE_CLAIM = /^claim:map_(?:presence|transition|feature)_[a-f0-9]{24}$/;
const INTEGRITY_ID = /^[a-z][a-z0-9_]{0,63}:[a-z][a-z0-9_]{0,79}$/;
const INTEGRITY_RULE = /^[a-z][a-z0-9 -]{0,79}$/;
const STATE_LIMIT = 50;
const SAMPLE_LIMIT = 20;
const CONTROL_PER_ROUTE = 12;
const first = (value) => Array.isArray(value) ? value[0] : value;
const idText = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? `${value.tb}:${value.id}` :
  value?.id !== undefined ? idText(value.id) : String(value);

function record(table, id) {
  if (!ID.test(id ?? '')) throw new Error(`Invalid ${table} ID`);
  return `${table}:${id}`;
}
function label(value, max = 180) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[phone]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]')
    .slice(0, max);
}
function configFor(config) {
  const url = new URL(config.url ?? config.surrealUrl ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SurrealDB URL must use HTTP(S)');
  for (const key of ['applicationId', 'contextId', 'scopeId']) record(key, config[key]);
  for (const key of ['namespace', 'database', 'username', 'password']) {
    if (typeof config[key] !== 'string' || !config[key]) throw new Error(`${key} is required`);
  }
  let allowedOrigin = null;
  if (config.allowedOrigin) {
    const parsed = new URL(config.allowedOrigin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
        parsed.pathname !== '/' || parsed.search || parsed.hash ||
        parsed.origin !== config.allowedOrigin) throw new Error('allowedOrigin must be an exact HTTP(S) origin');
    allowedOrigin = parsed.origin;
  }
  return { ...config, url, allowedOrigin, fetchImpl: config.fetchImpl ?? fetch };
}
async function sql(config, statement) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : `${config.url.href}/`);
  const response = await config.fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`,
      'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
      Accept: 'application/json', 'Content-Type': 'text/plain',
    },
    body: statement,
  });
  if (!response.ok) throw new Error(`SurrealDB HTTP ${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error('SurrealDB returned a non-statement response');
  const failed = rows.filter((row) => row.status !== 'OK');
  if (failed.length) throw new Error('SurrealDB rejected inventory read: ' +
    failed.map((row) => row.detail ?? row.status).join('; '));
  return rows.map((row) => row.result);
}

function emptyFrontier() {
  return { observationsTotal: 0, interactionsTotal: 0, linkedObservations: 0,
    linkedInteractions: 0, stateCount: 0, states: [], moreStates: false,
    stateFingerprint: createHash('sha256').update('[]').digest('hex'), statePageNeeded: false,
    unlinkedObservations: { count: 0, sample: [] },
    unlinkedInteractions: { count: 0, sample: [] }, truncated: false,
    controls: { status: 'empty', routes: [], ambiguousInteractions: [],
      failures: { count: 0, sample: [] }, outOfWindowInteractionCount: 0,
      outOfWindowInteractions: { count: 0, sample: [] }, sourceWindow: null,
      sourceTruncated: null, snapshotCutoff: null, newerEvidenceDeferred: null,
      observedStateCount: 0, unrepresentedObservedStates: { count: 0, sample: [], more: false } } };
}

/** A bounded route key contains no URL host, arbitrary query, fragment, or free text. */
export function routeState(address, allowedOrigin) {
  let url;
  try { url = new URL(address); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || (allowedOrigin && url.origin !== allowedOrigin)) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  const head = /^[a-z]{2,30}$/.test(segments[0] ?? '') ? segments[0] :
    ':path_' + createHash('sha256').update(segments[0] ?? '').digest('hex').slice(0, 10);
  // Later path segments can contain usernames, emails, or record IDs. Keep a
  // stable opaque route key without returning those bytes to the coordinator.
  const route = segments.length === 0 ? '/' : segments.length === 1 ? '/' + head :
    '/' + head + '/:path_' + createHash('sha256').update(url.pathname).digest('hex').slice(0, 10);
  const rawTab = url.searchParams.get('tab');
  const tab = rawTab && /^[a-z][a-z0-9_-]{0,39}$/.test(rawTab) ? rawTab : '';
  const entryRoute = segments.length && !head.startsWith(':') ? '/' + head : '/';
  return { key: route + (tab ? `?tab=${tab}` : ''), route, entryRoute, tab };
}

/** Build bounded control leads only from scoped, locally verified captures. */
export async function readControlLeads(config, observationRows, interactionRows, source = {}) {
  if (!config.allowedOrigin || !path.isAbsolute(config.evidenceRoot ?? '')) {
    return { status: 'unavailable', reason: 'evidence_root_or_origin_missing',
      routes: [], ambiguousInteractions: [], failures: { count: 0, sample: [] },
      outOfWindowInteractionCount: 0, outOfWindowInteractions: { count: 0, sample: [] },
      sourceWindow: source.sourceWindow ?? null, sourceTruncated: source.sourceTruncated ?? null,
      snapshotCutoff: source.snapshotCutoff ?? null,
      newerEvidenceDeferred: source.newerEvidenceDeferred ?? null, truncated: true };
  }
  const sourceWindow = source.sourceWindow ?? {
    observationLimit: Math.max(observationRows.length, 1),
    interactionLimit: Math.max(interactionRows.length, 1),
    observationsOmittedAtLeast: 0, interactionsOmittedAtLeast: 0,
  };
  const sourceTruncated = Boolean(source.sourceTruncated);
  const eligibleObservations = observationRows.filter((row) =>
    EVIDENCE_ID.test(idText(row.id)) && idText(row.id).startsWith('ui_observation:'));
  const eligibleInteractions = interactionRows.filter((row) =>
    EVIDENCE_ID.test(idText(row.id)) && idText(row.id).startsWith('interaction_occurrence:'));
  if (!eligibleObservations.length && !eligibleInteractions.length) {
    return { status: 'empty', routes: [], ambiguousInteractions: [],
      failures: { count: 0, sample: [] }, observationsScanned: 0,
      observationsVerified: 0, interactionsScanned: 0,
      outOfWindowInteractionCount: 0, outOfWindowInteractions: { count: 0, sample: [] },
      sourceWindow, sourceTruncated, snapshotCutoff: source.snapshotCutoff ?? null,
      newerEvidenceDeferred: Boolean(source.newerEvidenceDeferred), truncated: sourceTruncated,
      verificationTruncated: false, verifiedRouteKeys: [], verifiedControlCount: 0,
      attemptedVerifiedControlCount: 0, unattemptedVerifiedControlCount: 0 };
  }
  let derived;
  try {
    derived = await deriveScopedFrontierFromRows(config, config.allowedOrigin,
      config.evidenceRoot, eligibleObservations, eligibleInteractions,
      { snapshotCutoff: source.snapshotCutoff ?? null });
  } catch (error) {
    if (!/ENOENT|EACCES|ENOTDIR/.test(String(error?.code ?? ''))) throw error;
    return { status: 'unavailable', reason: 'evidence_root_unreadable',
      routes: [], ambiguousInteractions: [], failures: { count: 0, sample: [] },
      outOfWindowInteractionCount: 0, outOfWindowInteractions: { count: 0, sample: [] },
      sourceWindow, sourceTruncated, snapshotCutoff: source.snapshotCutoff ?? null,
      newerEvidenceDeferred: Boolean(source.newerEvidenceDeferred), truncated: true };
  }
  const routes = derived.routes.slice(0, STATE_LIMIT).map((route) => ({
    key: route.key, controlCount: route.controlCount,
    attemptedControlCount: route.attemptedControlCount,
    unattemptedControlCount: route.unattemptedControlCount,
    controlsTruncated: route.controlsTruncated || route.controls.length > CONTROL_PER_ROUTE,
    capturesWithoutParsedControls: route.capturesWithoutParsedControls,
    attributedAttemptCount: route.attributedAttemptCount ?? 0,
    unattributedAttemptCount: route.unattributedAttemptCount ?? 0,
    unattributedInteractionEvidenceIds: (route.unattributedInteractionEvidenceIds ?? []).slice(0, 5),
    controls: route.controls.slice(0, CONTROL_PER_ROUTE).map((item) => ({
      key: item.key, role: item.role, label: item.label, disabled: item.disabled,
      riskHint: item.riskHint, evidenceIds: item.evidenceIds.slice(0, 3),
      attemptedReceiptCount: item.attemptedReceiptCount ?? 0,
      attemptedReceiptEvidenceIds: (item.attemptedReceiptEvidenceIds ?? []).slice(0, 5),
    })),
  }));
  const unparsedCaptureCount = derived.routes.reduce((sum, route) =>
    sum + route.capturesWithoutParsedControls, 0);
  return { status: 'verified_leads', routes,
    verifiedRouteKeys: derived.routes.map((route) => route.key),
    routeCount: derived.routes.length, moreRoutes: derived.routes.length > STATE_LIMIT,
    verifiedControlCount: derived.routes.reduce((sum, route) => sum + route.controlCount, 0),
    attemptedVerifiedControlCount: derived.routes.reduce((sum, route) =>
      sum + route.attemptedControlCount, 0),
    unattemptedVerifiedControlCount: derived.routes.reduce((sum, route) =>
      sum + route.unattemptedControlCount, 0),
    verificationTruncated: derived.scanTruncated ||
      derived.routes.some((route) => route.parsedControlsTruncated),
    moreControls: routes.some((route) => route.controlsTruncated),
    unparsedCaptureCount, parsingIncomplete: unparsedCaptureCount > 0,
    ambiguousInteractions: derived.ambiguousInteractions.slice(0, SAMPLE_LIMIT),
    ambiguousInteractionCount: derived.ambiguousInteractions.length,
    attributedAttemptCount: derived.routes.reduce((sum, route) =>
      sum + (route.attributedAttemptCount ?? 0), 0),
    unattributedAttemptCount: derived.unattributedInteractions?.length ?? 0,
    unattributedInteractions: (derived.unattributedInteractions ?? []).slice(0, SAMPLE_LIMIT),
    failures: { count: derived.failures.length, sample: derived.failures.slice(0, SAMPLE_LIMIT) },
    outOfWindowInteractionCount: derived.outOfWindowInteractions.length,
    outOfWindowInteractions: { count: derived.outOfWindowInteractions.length,
      sample: derived.outOfWindowInteractions.slice(0, SAMPLE_LIMIT) },
    sourceWindow, sourceTruncated, snapshotCutoff: source.snapshotCutoff ?? null,
    newerEvidenceDeferred: Boolean(source.newerEvidenceDeferred),
    observationsScanned: derived.observationsScanned,
    observationsVerified: derived.observationsVerified,
    interactionsScanned: derived.interactionsScanned,
    truncated: derived.truncated || sourceTruncated || derived.routes.length > STATE_LIMIT ||
      routes.some((route) => route.controlsTruncated),
    note: derived.note };
}

async function readFrontier(config, context, caseRows, evidenceIds) {
  const snapshotCutoff = new Date(Date.now() - 1).toISOString();
  const scanned = await readPagedScopedEvidence(config, context, { snapshotCutoff });
  const { observations, interactions } = scanned;
  const truncated = scanned.sourceTruncated;
  const linked = new Set(evidenceIds);
  const caseByEvidence = new Map();
  for (const item of caseRows) for (const ref of item.evidence_refs ?? []) {
    const id = idText(ref);
    if (!caseByEvidence.has(id)) caseByEvidence.set(id, new Set());
    caseByEvidence.get(id).add(label(item.source_id, 100));
  }
  const stateMap = new Map();
  const observationKey = new Map();
  const unseenObservations = [];
  let linkedObservations = 0;
  let observationCount = 0;
  for (const item of observations) {
    const state = routeState(item.address_shown, config.allowedOrigin);
    if (!state) continue;
    const id = idText(item.id);
    if (!EVIDENCE_ID.test(id) || !id.startsWith('ui_observation:')) continue;
    observationCount++;
    observationKey.set(id, state.key);
    if (!stateMap.has(state.key)) stateMap.set(state.key, {
      ...state, observations: 0, linkedObservations: 0, caseSourceIds: new Set(),
    });
    const group = stateMap.get(state.key);
    group.observations++;
    if (linked.has(id)) {
      linkedObservations++;
      group.linkedObservations++;
      for (const sourceId of caseByEvidence.get(id) ?? []) group.caseSourceIds.add(sourceId);
    } else {
      unseenObservations.push({ id, sourceId: label(String(item.source_id ?? '').split('/').pop(), 96),
        key: state.key });
    }
  }
  const unseenInteractions = [];
  let interactionCount = 0;
  let linkedInteractions = 0;
  for (const item of interactions) {
    const id = idText(item.id);
    if (!EVIDENCE_ID.test(id) || !id.startsWith('interaction_occurrence:')) continue;
    const beforeKey = observationKey.get(idText(item.before)) ?? null;
    const afterKey = observationKey.get(idText(item.after)) ?? null;
    if (config.allowedOrigin && !beforeKey && !afterKey) continue;
    interactionCount++;
    if (linked.has(id)) linkedInteractions++;
    else unseenInteractions.push({ id, sourceId: label(String(item.source_id ?? '').split('/').pop(), 96),
      beforeKey, afterKey });
  }
  const allStates = [...stateMap.values()].sort((a, b) => a.key.localeCompare(b.key));
  const controls = await readControlLeads({ ...config, contextId: context },
    observations, interactions, { ...scanned, snapshotCutoff });
  const represented = new Set(controls.verifiedRouteKeys ??
    (controls.routes ?? []).map((route) => route.key));
  delete controls.verifiedRouteKeys;
  const unrepresented = allStates.filter((state) => !represented.has(state.key));
  controls.unrepresentedObservedStates = {
    count: unrepresented.length,
    sample: unrepresented.slice(0, SAMPLE_LIMIT).map((state) => state.key),
    more: unrepresented.length > SAMPLE_LIMIT,
  };
  controls.observedStateCount = allStates.length;
  if (unrepresented.length) controls.truncated = true;
  return {
    observationsTotal: observationCount, interactionsTotal: interactionCount,
    linkedObservations, linkedInteractions,
    stateCount: allStates.length, moreStates: allStates.length > STATE_LIMIT,
    stateFingerprint: createHash('sha256').update(JSON.stringify(allStates.map((state) => state.key))).digest('hex'),
    statePageNeeded: allStates.length > STATE_LIMIT,
    states: allStates.slice(0, STATE_LIMIT).map((state) => ({
      ...state, caseSourceIds: [...state.caseSourceIds].sort().slice(0, 8),
    })),
    unlinkedObservations: { count: unseenObservations.length,
      sample: unseenObservations.slice(0, SAMPLE_LIMIT) },
    unlinkedInteractions: { count: unseenInteractions.length,
      sample: unseenInteractions.slice(0, SAMPLE_LIMIT) },
    truncated,
    controls,
  };
}

/** Bounded integrity leads omit diagnostic prose and semantic labels from check_map. */
async function readIntegrityLeads(config, context, report) {
  const raw = Array.isArray(report?.problems) ? report.problems : [];
  const sample = raw.slice(0, SAMPLE_LIMIT).map((problem) => {
    const id = idText(problem?.id);
    return { rule: INTEGRITY_RULE.test(problem?.rule ?? '') ? problem.rule : 'unrecognized rule',
      id: INTEGRITY_ID.test(id) ? id : null, focusKeys: [] };
  });
  const stateIds = [...new Set(sample.map((item) => item.id)
    .filter((id) => id?.startsWith('ui_state:')))];
  let focusTruncated = false;
  if (config.allowedOrigin && stateIds.length) {
    const [links] = await sql(config,
      'SELECT in, out, in.context AS observation_context, in.address_shown AS address_shown ' +
      'FROM instance_of WHERE out IN [' + stateIds.join(',') + '] ' +
      "AND record::tb(in) = 'ui_observation' LIMIT 1001;");
    if (!Array.isArray(links)) throw new Error('Scoped integrity observation links are malformed');
    focusTruncated = links.length > 1000;
    if (!focusTruncated) for (const item of sample) {
      if (!item.id?.startsWith('ui_state:')) continue;
      item.focusKeys = [...new Set(links
        .filter((row) => idText(row.out) === item.id &&
          idText(row.observation_context) === context)
        .map((row) => routeState(row.address_shown, config.allowedOrigin)?.key)
        .filter(Boolean))].sort().slice(0, 3);
    }
  }
  return { problems: sample,
    moreProblems: raw.length > SAMPLE_LIMIT ||
      (typeof report?.number === 'number' && report.number > sample.length),
    unsupportedIdCount: sample.filter((item) => !item.id).length,
    focusTruncated };
}

/** The coordinator reads the declared inventory and integrity, without browser or write tools. */
export async function readScopeInventory(rawConfig) {
  const config = configFor(rawConfig);
  const application = record('application', config.applicationId);
  const scope = record('mapping_scope', config.scopeId);
  const context = record('observation_context', config.contextId);
  const [appRows, scopeRows, contextRows] = await sql(config, [
    `SELECT id FROM ${application}`,
    `SELECT id, application FROM ${scope}`,
    `SELECT id, application FROM ${context}`,
  ].join(';\n') + ';');
  const appExists = Boolean(first(appRows));
  const scopeExists = idText(first(scopeRows)?.application) === application;
  const contextExists = idText(first(contextRows)?.application) === application;
  if (!appExists || !scopeExists || !contextExists) {
    return { application, scope, context, bootstrapNeeded: true,
      bootstrapReason: !appExists ? 'application_missing' : !scopeExists ? 'scope_missing' : 'context_missing',
      total: 0, recordsTotal: 0, counts: { reconciled: 0, observed_unmapped: 0, unvisited: 0, blocked: 0, excluded: 0, superseded: 0 },
      cases: [], coverage: { ready: false, total: 0 }, gaps: { number: null, byKind: [], sample: [], more: false,
         scannedComplete: false, diagnosticsAvailable: true },
      checkMap: { number: null, rulesChecked: null, problems: [], moreProblems: false,
        unsupportedIdCount: 0, focusTruncated: false },
      claimStanding: { basis: 'claims supporting inventoried case evidence', active: 0,
        candidate: 0, disputed: 0, withdrawn: 0, other: 0, linkedEvidenceCount: 0,
        candidateClaimIds: [] },
       reviewQueue: { basis: 'same-context direct UI evidence', candidateClaimIds: [], count: 0,
         scannedComplete: true },
       frontier: emptyFrontier(),
       pendingIdleProofs: { count: 0, sample: [], more: false,
         scannedComplete: false, truncationReason: 'scope_not_bootstrapped',
         verificationFailures: { count: 0, byReason: {} }, notReady: {} } };
  }
  const [caseRows, coverage, gaps, check, candidateRows] = await sql(config, [
    `SELECT id, source_id, area, label, context, status, observed_context, derived_from, superseded_by, contract_ref, evidence_refs FROM coverage_case WHERE application = ${application} AND scope = ${scope} ORDER BY source_id LIMIT 1001`,
    `RETURN fn::coverage_report(${application}, ${scope})`,
    `RETURN fn::list_mapping_gaps(${application}, NONE, { scope: ${scope}, parts: ["gaps", "by_kind"], records: 20 })`,
    `RETURN fn::check_map(NONE, { scope: ${scope} })`,
    `SELECT id FROM claim WHERE application = ${application} AND standing = 'candidate' AND basis = 'observed' AND source = 'app_explorer' LIMIT 1001`,
  ].join(';\n') + ';');
  if (!Array.isArray(caseRows) || caseRows.length > 1000) {
    throw new Error('Scoped coverage inventory is missing or exceeds 1000 cases');
  }
  const cases = caseRows.map((item) => ({
    id: idText(item.id), sourceId: label(item.source_id, 160), area: label(item.area, 100),
    label: label(item.label), context: label(item.context, 100),
    status: label(item.status, 40), observedContext: item.observed_context ? idText(item.observed_context) : null,
    derivedFrom: item.derived_from ? idText(item.derived_from) : null,
    supersededBy: item.superseded_by ? idText(item.superseded_by) : null,
    contractRef: item.contract_ref ? idText(item.contract_ref) : null,
    evidenceCount: Array.isArray(item.evidence_refs) ? item.evidence_refs.length : 0,
  }));
  const activeCaseRows = caseRows.filter((item) => item.status !== 'superseded');
  const counts = Object.fromEntries(['reconciled', 'observed_unmapped', 'unvisited', 'blocked', 'excluded', 'superseded']
    .map((status) => [status, cases.filter((item) => item.status === status).length]));
  const evidenceIds = [...new Set(caseRows.flatMap((item) => item.evidence_refs ?? []).map(idText))];
  if (evidenceIds.length > 1000 || evidenceIds.some((id) => !EVIDENCE_ID.test(id))) {
    throw new Error('Scoped case evidence is malformed or exceeds 1000 references');
  }
  let claimRows = [];
  if (evidenceIds.length) {
    const [supportRows] = await sql(config,
      `SELECT in, out FROM supported_by WHERE out IN [${evidenceIds.join(',')}] LIMIT 1001;`);
    if (supportRows.length > 1000) throw new Error('Scoped case support exceeds 1000 relationships');
    const claimIds = [...new Set(supportRows.map((item) => idText(item.in)))];
    if (claimIds.some((id) => !CLAIM_ID.test(id))) throw new Error('Scoped support has malformed claim IDs');
    if (claimIds.length) {
      [claimRows] = await sql(config,
        `SELECT id, standing FROM claim WHERE application = ${application} AND id IN [${claimIds.join(',')}] LIMIT 1001;`);
    }
  }
  const claimStanding = { basis: 'claims supporting inventoried case evidence',
    active: 0, candidate: 0, disputed: 0, withdrawn: 0, other: 0,
    linkedEvidenceCount: evidenceIds.length,
    candidateClaimIds: claimRows.filter((item) => item.standing === 'candidate')
      .map((item) => idText(item.id)).sort(),
  };
  for (const claim of claimRows) {
    const standing = claim.standing;
    claimStanding[['active', 'candidate', 'disputed', 'withdrawn'].includes(standing) ? standing : 'other']++;
  }
  if ((candidateRows ?? []).length > 1000) {
    throw new Error('Scoped observed candidate review queue exceeds 1000 claims');
  }
  const candidates = [...new Set((candidateRows ?? []).map((item) => idText(item.id)))]
    .filter((claimId) => REVIEWABLE_CLAIM.test(claimId)).sort();
  let reviewable = [];
  if (candidates.length) {
    const [supports] = await sql(config,
      `SELECT in, out FROM supported_by WHERE in IN [${candidates.join(',')}] LIMIT 3001;`);
    if (supports.length > 3000) throw new Error('Scoped candidate review support exceeds 3000 relationships');
    const observations = [...new Set(supports.map((item) => idText(item.out)))]
      .filter((evidenceId) => /^ui_observation:[a-z][a-z0-9_]{0,79}$/.test(evidenceId));
    if (observations.length) {
      if (observations.length > 1000) throw new Error('Scoped candidate review evidence exceeds 1000 observations');
      const [rows] = await sql(config,
        `SELECT id, application, context, source FROM ui_observation WHERE id IN [${observations.join(',')}] LIMIT 1001;`);
      if (rows.length > 1000) throw new Error('Scoped candidate review evidence exceeds 1000 observations');
      const scoped = new Set(rows.filter((item) => idText(item.application) === application &&
        idText(item.context) === context && item.source === 'app_explorer')
        .map((item) => idText(item.id)));
      const supported = new Set(supports.filter((item) => scoped.has(idText(item.out)))
        .map((item) => idText(item.in)));
      reviewable = candidates.filter((claimId) => supported.has(claimId));
    }
  }
  const reviewQueue = { basis: 'candidate observed mapper claims with same-context direct UI observation support',
    candidateClaimIds: reviewable, count: reviewable.length, scannedComplete: true };
  const frontier = await readFrontier(config, context, activeCaseRows, evidenceIds);
  const pending = config.allowedOrigin && path.isAbsolute(config.evidenceRoot ?? '') ?
    await readPendingIdleProofs(config) :
    { count: 0, items: [], scannedComplete: false,
      truncationReason: 'evidence_root_or_origin_missing',
      verificationFailures: { count: 0, byReason: {} }, notReady: {} };
  const coverageReport = first(coverage);
  const gapReport = first(gaps);
  const checkReport = first(check);
  const integrity = await readIntegrityLeads(config, context, checkReport);
  return {
    application, scope, context, bootstrapNeeded: cases.length === 0,
    bootstrapReason: cases.length === 0 ? 'inventory_empty' : null,
    total: activeCaseRows.length, recordsTotal: cases.length, counts, cases,
    coverage: {
      ready: Boolean(coverageReport?.db_ready ?? coverageReport?.coverage_ready ?? coverageReport?.ready),
      total: typeof coverageReport?.total === 'number' ? coverageReport.total : activeCaseRows.length,
      recordsTotal: typeof coverageReport?.total_records === 'number' ? coverageReport.total_records : cases.length,
      invalidSupersessionCount: Array.isArray(coverageReport?.invalid_supersession) ?
        coverageReport.invalid_supersession.length : null,
    },
    gaps: summarizeGapReport(gapReport),
    checkMap: { number: typeof checkReport?.number === 'number' ? checkReport.number : null,
      rulesChecked: typeof checkReport?.rules_checked === 'number' ? checkReport.rules_checked : null,
      ...integrity },
    claimStanding, reviewQueue, frontier,
    pendingIdleProofs: { count: pending.count,
      sample: pending.items.slice(0, 10), more: pending.items.length > 10,
      scannedComplete: pending.scannedComplete,
      truncationReason: pending.truncationReason,
      verificationFailures: pending.verificationFailures,
      notReady: pending.notReady },
  };
}

export function createScopeInventoryExtension(config, { reader = readScopeInventory } = {}) {
  const validated = configFor(config);
  return defineExtension({ name: 'quest-scope-inventory', tools: [defineTool({
    name: 'inspect_mapping_scope',
    description: 'Read the declared case inventory, statuses, evidence counts, mapping gaps and integrity for this account scope. Read-only; call before and after each mapper delegation.',
    parameters: obj({}), replay: 'safe',
    execute: async () => ({ output: [{ type: 'text', text: JSON.stringify(await reader(validated)) }] }),
  })] });
}

/** The root sees every exact domain's inventory, even when one needs bootstrap. */
export function createGoalInventoryExtension(domains, readDomainInventory,
  { pendingReader = null } = {}) {
  if (!Array.isArray(domains) || !domains.length || typeof readDomainInventory !== 'function') {
    throw new Error('Domains and a read-only inventory reader are required');
  }
  const tools = [defineTool({
    name: 'inspect_mapping_scope',
    description: 'Read all declared domains, their independent case inventories, evidence counts, gaps and integrity. Read-only; inspect after each mapper delegation.',
    parameters: obj({}), replay: 'safe',
    execute: async () => ({ output: [{ type: 'text', text: JSON.stringify({
      domains: await Promise.all(domains.map(async (domain) => ({
        domain, inventory: await readDomainInventory(domain),
      }))),
    }) }] }),
  })];
  if (pendingReader) tools.push(defineTool({
    name: 'inspect_pending_idle_proofs', replay: 'safe',
    description: 'Page verified, independently reviewed idle proof packages for the exact domain. Read-only; each package still needs browser-free DB confirmation.',
    parameters: obj({ domain: str(), pageToken: str() }),
    execute: async ({ domain, pageToken }) => {
      if (!domains.includes(domain)) throw new Error('Domain is outside the exact goal');
      if (pageToken !== 'start' &&
          (typeof pageToken !== 'string' || pageToken.length > 300 ||
            !/^[A-Za-z0-9_-]+$/.test(pageToken))) throw new Error('Invalid idle proof cursor');
      const queue = await pendingReader(domain);
      if (!queue.scannedComplete) return { output: [{ type: 'text', text: JSON.stringify({
        status: 'source_incomplete', domain, truncationReason: queue.truncationReason,
        verificationFailures: queue.verificationFailures }) }] };
      const fingerprint = createHash('sha256').update(JSON.stringify(queue.items.map((item) =>
        [item.sourceJobId, item.idleId, item.idleProofSha256]))).digest('hex');
      let from = 0;
      if (pageToken !== 'start') {
        let cursor;
        try { cursor = JSON.parse(Buffer.from(pageToken, 'base64url').toString('utf8')); }
        catch { throw new Error('Invalid idle proof cursor'); }
        if (!Number.isInteger(cursor?.from) || cursor.from < 0 ||
            cursor.from > queue.count || !/^[a-f0-9]{64}$/.test(cursor.fingerprint ?? '')) {
          throw new Error('Invalid idle proof cursor');
        }
        if (cursor.fingerprint !== fingerprint) return { output: [{ type: 'text',
          text: JSON.stringify({ status: 'queue_changed', domain, restartCursor: 'start' }) }] };
        from = cursor.from;
      }
      const items = queue.items.slice(from, from + 10);
      const nextCursor = from + items.length < queue.count ?
        Buffer.from(JSON.stringify({ from: from + items.length, fingerprint }))
          .toString('base64url') : null;
      return { output: [{ type: 'text', text: JSON.stringify({
        status: 'pending_verified_proofs', domain, count: queue.count,
        returned: items.length, items, nextCursor,
        verificationFailures: queue.verificationFailures, notReady: queue.notReady }) }] };
    },
  }));
  return defineExtension({ name: 'quest-goal-inventory', tools });
}

