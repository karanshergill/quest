import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { deriveControlFrontier } from './control-frontier.mjs';
import { obj } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const EVIDENCE_ID = /^(?:ui_observation|interaction_occurrence):[a-z][a-z0-9_]{0,79}$/;
const CLAIM_ID = /^claim:[a-z][a-z0-9_]{0,79}$/;
const OBSERVATION_LIMIT = 2000;
const INTERACTION_LIMIT = 2000;
const STATE_LIMIT = 50;
const SAMPLE_LIMIT = 20;
const CONTROL_SCAN_LIMIT = 160;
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
    unlinkedObservations: { count: 0, sample: [] },
    unlinkedInteractions: { count: 0, sample: [] }, truncated: false,
    controls: { status: 'empty', routes: [], ambiguousInteractions: [],
      failures: { count: 0, sample: [] }, outOfWindowInteractionCount: 0,
      outOfWindowInteractions: { count: 0, sample: [] }, sourceWindow: null,
      sourceTruncated: null, snapshotCutoff: null, newerEvidenceDeferred: null,
      observedStateCount: 0, unrepresentedObservedStates: { count: 0, sample: [], more: false } } };
}

/** A bounded route key contains no URL host, arbitrary query, fragment, or free text. */
function routeState(address, allowedOrigin) {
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
export async function readControlLeads(config, observationRows, interactionRows) {
  if (!config.allowedOrigin || !path.isAbsolute(config.evidenceRoot ?? '')) {
    return { status: 'unavailable', reason: 'evidence_root_or_origin_missing',
      routes: [], ambiguousInteractions: [], failures: { count: 0, sample: [] },
      outOfWindowInteractionCount: 0, outOfWindowInteractions: { count: 0, sample: [] },
      sourceWindow: null, sourceTruncated: null,
      snapshotCutoff: null, newerEvidenceDeferred: null, truncated: true };
  }
  const recent = (rows) => [...rows].sort((a, b) =>
    (Date.parse(b.observed_at) || 0) - (Date.parse(a.observed_at) || 0));
  const eligibleObservations = recent(observationRows)
    .filter((row) => EVIDENCE_ID.test(idText(row.id)) &&
      idText(row.id).startsWith('ui_observation:'));
  const eligibleInteractions = recent(interactionRows)
    .filter((row) => EVIDENCE_ID.test(idText(row.id)) &&
      idText(row.id).startsWith('interaction_occurrence:'));
  const observations = eligibleObservations.slice(0, CONTROL_SCAN_LIMIT);
  const interactions = eligibleInteractions.slice(0, CONTROL_SCAN_LIMIT);
  const sourceWindow = { observationLimit: CONTROL_SCAN_LIMIT,
    interactionLimit: CONTROL_SCAN_LIMIT,
    observationsOmittedAtLeast: Math.max(0, eligibleObservations.length - observations.length),
    interactionsOmittedAtLeast: Math.max(0, eligibleInteractions.length - interactions.length) };
  const sourceTruncated = sourceWindow.observationsOmittedAtLeast > 0 ||
    sourceWindow.interactionsOmittedAtLeast > 0;
  const occurrenceIds = [...observations, ...interactions].map((row) => idText(row.id));
  if (!occurrenceIds.length) return { status: 'empty', routes: [],
    ambiguousInteractions: [], failures: { count: 0, sample: [] },
    observationsScanned: 0, observationsVerified: 0, interactionsScanned: 0,
    outOfWindowInteractionCount: 0, outOfWindowInteractions: { count: 0, sample: [] },
    sourceWindow, sourceTruncated, snapshotCutoff: null, newerEvidenceDeferred: null,
    truncated: sourceTruncated };
  const maxLinks = CONTROL_SCAN_LIMIT * 3;
  const [links] = await sql(config,
    `SELECT in, out, position, content FROM captured_in WHERE in IN [${occurrenceIds.join(',')}] LIMIT ${maxLinks + 1};`);
  if (links.length > maxLinks) return { status: 'truncated', reason: 'capture_links_exceed_bound',
    routes: [], ambiguousInteractions: [], failures: { count: 0, sample: [] },
    outOfWindowInteractionCount: 0, outOfWindowInteractions: { count: 0, sample: [] },
    sourceWindow, sourceTruncated: true,
    snapshotCutoff: null, newerEvidenceDeferred: null, truncated: true };
  const artifactIds = [...new Set(links.map((row) => idText(row.out)))];
  if (artifactIds.some((value) => !/^artifact:[a-z][a-z0-9_]{0,79}$/.test(value))) {
    throw new Error('Control frontier contains an invalid artifact reference');
  }
  const [artifacts] = artifactIds.length ? await sql(config,
    `SELECT id, application, source, reference, sha256, availability FROM artifact WHERE id IN [${artifactIds.join(',')}] LIMIT ${maxLinks + 1};`) : [[]];
  if (artifacts.length > maxLinks) throw new Error('Control frontier artifact result exceeds bound');
  const byArtifact = new Map(artifacts
    .filter((item) => idText(item.application) === record('application', config.applicationId) &&
      item.source === 'app_explorer' && item.availability === 'available')
    .map((item) => [idText(item.id), item]));
  const byOccurrence = new Map();
  for (const link of links) {
    const from = idText(link.in);
    if (!byOccurrence.has(from)) byOccurrence.set(from, []);
    byOccurrence.get(from).push(link);
  }
  const capture = (occurrenceId, position) => {
    const matches = (byOccurrence.get(occurrenceId) ?? []).filter((row) => String(row.position) === String(position));
    return matches.length === 1 ? { link: matches[0],
      artifact: byArtifact.get(idText(matches[0].out)) } : {};
  };
  const captureRows = observations.map((row) => {
    const screenshot = capture(idText(row.id), 'screenshot').artifact;
    const snapshot = capture(idText(row.id), 'accessibility snapshot').artifact;
    return { evidenceId: idText(row.id), sourceId: row.source_id, url: row.address_shown,
      screenshotPath: screenshot?.reference, screenshotSha256: screenshot?.sha256,
      snapshotPath: snapshot?.reference, snapshotSha256: snapshot?.sha256 };
  });
  const actionRows = interactions.map((row) => {
    const receipt = capture(idText(row.id), 1);
    return { evidenceId: idText(row.id), sourceId: row.source_id,
      beforeEvidenceId: idText(row.before), afterEvidenceId: idText(row.after),
      receiptPath: receipt.artifact?.reference,
      receiptSha256: receipt.link?.content?.sha256 && receipt.artifact?.sha256 &&
        receipt.link.content.sha256 !== receipt.artifact.sha256 ? null :
        receipt.artifact?.sha256 ?? receipt.link?.content?.sha256 ?? null };
  });
  let derived;
  try {
    derived = await deriveControlFrontier({ origin: config.allowedOrigin,
      evidenceRoot: config.evidenceRoot, observations: captureRows,
      interactions: actionRows, knownObservationIds: eligibleObservations.map((row) => idText(row.id)),
      maxObservations: CONTROL_SCAN_LIMIT,
      maxInteractions: CONTROL_SCAN_LIMIT });
  } catch (error) {
    return { status: 'unavailable', reason: 'evidence_root_unreadable',
      routes: [], ambiguousInteractions: [], failures: { count: 0, sample: [] },
      outOfWindowInteractionCount: 0, outOfWindowInteractions: { count: 0, sample: [] },
      sourceWindow, sourceTruncated,
      snapshotCutoff: null, newerEvidenceDeferred: null, truncated: true };
  }
  const routes = derived.routes.slice(0, STATE_LIMIT).map((route) => ({
    key: route.key, controlCount: route.controlCount,
    controlsTruncated: route.controlsTruncated || route.controls.length > CONTROL_PER_ROUTE,
    capturesWithoutParsedControls: route.capturesWithoutParsedControls,
    controls: route.controls.slice(0, CONTROL_PER_ROUTE).map((item) => ({
      key: item.key, role: item.role, label: item.label, disabled: item.disabled,
      riskHint: item.riskHint, evidenceIds: item.evidenceIds.slice(0, 3),
    })),
  }));
  const unparsedCaptureCount = derived.routes.reduce((sum, route) =>
    sum + route.capturesWithoutParsedControls, 0);
  return { status: 'verified_leads', routes,
    routeCount: derived.routes.length, moreRoutes: derived.routes.length > STATE_LIMIT,
    moreControls: routes.some((route) => route.controlsTruncated),
    unparsedCaptureCount, parsingIncomplete: unparsedCaptureCount > 0,
    ambiguousInteractions: derived.ambiguousInteractions.slice(0, SAMPLE_LIMIT),
    ambiguousInteractionCount: derived.ambiguousInteractions.length,
    failures: { count: derived.failures.length, sample: derived.failures.slice(0, SAMPLE_LIMIT) },
    outOfWindowInteractionCount: derived.outOfWindowInteractions.length,
    outOfWindowInteractions: { count: derived.outOfWindowInteractions.length,
      sample: derived.outOfWindowInteractions.slice(0, SAMPLE_LIMIT) },
    sourceWindow, sourceTruncated, snapshotCutoff: null, newerEvidenceDeferred: null,
    observationsScanned: derived.observationsScanned,
    observationsVerified: derived.observationsVerified,
    interactionsScanned: derived.interactionsScanned,
    truncated: derived.truncated || sourceTruncated || derived.routes.length > STATE_LIMIT ||
      routes.some((route) => route.controlsTruncated),
    note: derived.note };
}

async function readFrontier(config, context, caseRows, evidenceIds) {
  const [observations, interactions] = await sql(config, [
    `SELECT id, source_id, address_shown, observed_at FROM ui_observation WHERE context = ${context} LIMIT ${OBSERVATION_LIMIT + 1}`,
    `SELECT id, source_id, before, after, observed_at FROM interaction_occurrence WHERE context = ${context} LIMIT ${INTERACTION_LIMIT + 1}`,
  ].join(';\n') + ';');
  if (!Array.isArray(observations) || !Array.isArray(interactions)) {
    throw new Error('Scoped observation frontier is malformed');
  }
  const truncated = observations.length > OBSERVATION_LIMIT || interactions.length > INTERACTION_LIMIT;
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
  for (const item of observations.slice(0, OBSERVATION_LIMIT)) {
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
  for (const item of interactions.slice(0, INTERACTION_LIMIT)) {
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
  const controls = await readControlLeads(config, observations, interactions);
  const represented = new Set((controls.routes ?? []).map((route) => route.key));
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
      total: 0, counts: { reconciled: 0, observed_unmapped: 0, unvisited: 0, blocked: 0, excluded: 0 },
      cases: [], coverage: { ready: false, total: 0 }, gaps: { number: null, sample: [], more: false },
      checkMap: { number: null, rulesChecked: null },
      claimStanding: { basis: 'claims supporting inventoried case evidence', active: 0,
        candidate: 0, disputed: 0, withdrawn: 0, other: 0, linkedEvidenceCount: 0,
        candidateClaimIds: [] },
      frontier: emptyFrontier() };
  }
  const [caseRows, coverage, gaps, check] = await sql(config, [
    `SELECT id, source_id, area, label, context, status, observed_context, evidence_refs FROM coverage_case WHERE application = ${application} AND scope = ${scope} ORDER BY source_id LIMIT 1001`,
    `RETURN fn::coverage_report(${application}, ${scope})`,
    `RETURN fn::list_mapping_gaps(${application}, NONE, { scope: ${scope}, parts: ["gaps"], records: 20 })`,
    `RETURN fn::check_map(NONE, { scope: ${scope} })`,
  ].join(';\n') + ';');
  if (!Array.isArray(caseRows) || caseRows.length > 1000) {
    throw new Error('Scoped coverage inventory is missing or exceeds 1000 cases');
  }
  const cases = caseRows.map((item) => ({
    id: idText(item.id), sourceId: label(item.source_id, 160), area: label(item.area, 100),
    label: label(item.label), context: label(item.context, 100),
    status: label(item.status, 40), observedContext: item.observed_context ? idText(item.observed_context) : null,
    evidenceCount: Array.isArray(item.evidence_refs) ? item.evidence_refs.length : 0,
  }));
  const counts = Object.fromEntries(['reconciled', 'observed_unmapped', 'unvisited', 'blocked', 'excluded']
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
  const frontier = await readFrontier(config, context, caseRows, evidenceIds);
  const coverageReport = first(coverage);
  const gapReport = first(gaps);
  const checkReport = first(check);
  return {
    application, scope, context, bootstrapNeeded: cases.length === 0,
    bootstrapReason: cases.length === 0 ? 'inventory_empty' : null,
    total: cases.length, counts, cases,
    coverage: {
      ready: Boolean(coverageReport?.db_ready ?? coverageReport?.coverage_ready ?? coverageReport?.ready),
      total: typeof coverageReport?.total === 'number' ? coverageReport.total : cases.length,
    },
    gaps: { number: typeof gapReport?.number === 'number' ? gapReport.number : null,
      sample: Array.isArray(gapReport?.gaps) ? gapReport.gaps.slice(0, 20).map((gap) => ({
        kind: label(gap.gap, 80), id: label(idText(gap.id), 120),
        wouldCloseIt: label(gap.would_close_it),
      })) : [], more: Boolean(gapReport?.more?.gaps) },
    checkMap: { number: typeof checkReport?.number === 'number' ? checkReport.number : null,
      rulesChecked: typeof checkReport?.rules_checked === 'number' ? checkReport.rules_checked : null },
    claimStanding, frontier,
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
export function createGoalInventoryExtension(domains, readDomainInventory) {
  if (!Array.isArray(domains) || !domains.length || typeof readDomainInventory !== 'function') {
    throw new Error('Domains and a read-only inventory reader are required');
  }
  return defineExtension({ name: 'quest-goal-inventory', tools: [defineTool({
    name: 'inspect_mapping_scope',
    description: 'Read all declared domains, their independent case inventories, evidence counts, gaps and integrity. Read-only; inspect after each mapper delegation.',
    parameters: obj({}), replay: 'safe',
    execute: async () => ({ output: [{ type: 'text', text: JSON.stringify({
      domains: await Promise.all(domains.map(async (domain) => ({
        domain, inventory: await readDomainInventory(domain),
      }))),
    }) }] }),
  })] });
}
