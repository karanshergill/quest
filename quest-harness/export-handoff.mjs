import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile, realpath, stat, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDomain, resolveDomainScope } from './mapper-bootstrap.mjs';
import { readScopeInventory, readGapDiagnostics } from './scope-inventory.mjs';
import { readCaseProposalQueue } from './case-proposal-only.mjs';
import { readCaseContractQueue } from './case-review-only.mjs';

const RECORD = /^[a-z_][a-z0-9_]*:[A-Za-z0-9_]+$/;
const SHA256 = /^[a-f0-9]{64}$/;
const CONTROL_ROUTE = /^\/(?:(?:[a-z]{2,30}|:path_[a-f0-9]{10})(?:\/:path_[a-f0-9]{10})?)?(?:\?tab=[a-z][a-z0-9_-]{0,39})?$/;
const CONTROL_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio',
  'switch', 'combobox', 'textbox', 'searchbox']);
const MAX = { cases: 1000, observations: 2000, interactions: 2000,
  captures: 6000, artifacts: 6000, supports: 6000, claims: 3000,
  covers: 6000, definitions: 1000, graph: 6000, reviewDecisions: 3000,
  networkArtifacts: 500, caseSplits: 1000, caseContracts: 1000,
  caseContractReviews: 1000 };
const first = (rows) => Array.isArray(rows) ? rows[0] : rows;
const idText = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? `${value.tb}:${value.id}` :
  value?.id !== undefined ? idText(value.id) : String(value);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function id(value) {
  const text = idText(value);
  if (!RECORD.test(text)) throw new Error('Unsupported record ID in handoff export');
  return text;
}
function scrub(value, max = 180) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/https?:\/\/[^\s)"']+/gi, '[url]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[phone]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]').slice(0, max);
}
function safeRoute(address, origin) {
  try {
    const u = new URL(address);
    if (u.origin !== origin) return null;
    const segments = u.pathname.split('/').filter(Boolean);
    const head = /^[a-z]{2,30}$/.test(segments[0] ?? '') ? segments[0] :
      `:path_${hash(segments[0] ?? '').slice(0, 10)}`;
    const route = segments.length === 0 ? '/' : segments.length === 1 ? `/${head}` :
      `/${head}/:path_${hash(u.pathname).slice(0, 10)}`;
    const rawTab = u.searchParams.get('tab');
    const tab = rawTab && /^[a-z][a-z0-9_-]{0,39}$/.test(rawTab) ? rawTab : '';
    return route + (tab ? `?tab=${tab}` : '');
  } catch { return null; }
}
function sortedIds(items) { return [...new Set(items.map(id))].sort(); }
function checkedRows(rows, label, max) {
  if (!Array.isArray(rows) || rows.length > max) throw new Error(`${label} is malformed or exceeds ${max} rows`);
  return rows;
}
function queryConfig(raw) {
  const url = new URL(raw.url ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SurrealDB endpoint must use HTTP(S)');
  for (const key of ['namespace', 'database', 'username', 'password']) {
    if (typeof raw[key] !== 'string' || !raw[key]) throw new Error(`Missing ${key}`);
  }
  return { ...raw, url, fetchImpl: raw.fetchImpl ?? fetch };
}
async function sql(config, statement) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : `${config.url.href}/`);
  const response = await config.fetchImpl(endpoint, { method: 'POST', headers: {
    Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`,
    'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body: statement });
  if (!response.ok) throw new Error(`SurrealDB HTTP ${response.status}`);
  const results = await response.json();
  if (!Array.isArray(results) || results.some((item) => item.status !== 'OK')) {
    throw new Error('SurrealDB rejected a read-only handoff query');
  }
  return results.map((item) => item.result);
}
async function select(config, statement, name, max) {
  const [rows] = await sql(config, `${statement} LIMIT ${max + 1};`);
  return checkedRows(rows, name, max);
}
async function selectByIds(config, table, fields, field, ids, name, max) {
  if (!ids.length) return [];
  const result = [];
  for (let offset = 0; offset < ids.length; offset += 200) {
    const chunk = ids.slice(offset, offset + 200);
    const rows = await select(config,
      `SELECT ${fields} FROM ${table} WHERE ${field} IN [${chunk.join(',')}]`, name, max);
    result.push(...rows);
    if (result.length > max) throw new Error(`${name} exceeds ${max} rows`);
  }
  return result;
}
function safeRelative(relative) {
  return relative.split(path.sep).every((part) =>
    /^[A-Za-z0-9._-]{1,160}$/.test(part) && !part.includes('@'));
}

function safeControlRoute(value) {
  if (typeof value !== 'string' || !CONTROL_ROUTE.test(value)) {
    throw new Error('Unbounded control frontier route');
  }
  return value;
}

/** Copy only bounded, redacted leads; never export raw captures or URLs. */
function exportControlFrontier(raw = {}) {
  const boundedCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const window = raw.sourceWindow ?? {};
  const omittedRoutes = checkedRows(raw.unrepresentedObservedStates?.sample ?? [],
    'unrepresented control states', 20).map(safeControlRoute);
  const omittedReceipts = checkedRows(raw.outOfWindowInteractions?.sample ?? [],
    'out-of-window receipts', 20).map((item) => ({
    evidenceId: id(item.evidenceId),
    endpointEvidenceIds: sortedIds(checkedRows(item.endpointEvidenceIds ?? [],
      'out-of-window receipt endpoints', 2)),
    reason: item.reason === 'endpoint_outside_verified_window' ? item.reason : 'unknown',
  }));
  const routes = checkedRows(raw.routes ?? [], 'control routes', 50).slice(0, 50)
    .map((route) => ({
      key: safeControlRoute(route.key),
      controlCount: Number.isInteger(route.controlCount) ? route.controlCount : null,
      controlsTruncated: Boolean(route.controlsTruncated),
      capturesWithoutParsedControls: Number.isInteger(route.capturesWithoutParsedControls) ?
        route.capturesWithoutParsedControls : null,
      attributedAttemptCount: boundedCount(route.attributedAttemptCount),
      unattributedAttemptCount: boundedCount(route.unattributedAttemptCount),
      unattributedInteractionEvidenceIds: sortedIds(checkedRows(
        route.unattributedInteractionEvidenceIds ?? [], 'unattributed route actions', 5)),
      controls: checkedRows(route.controls ?? [], 'control leads', 12).map((item) => ({
        key: /^[a-f0-9]{20}$/.test(item.key ?? '') ? item.key : null,
        role: CONTROL_ROLES.has(item.role) ? item.role : 'unknown',
        label: scrub(item.label, 120), disabled: Boolean(item.disabled),
        riskHint: ['disabled', 'consequential', 'input', 'unknown_effect'].includes(item.riskHint) ?
          item.riskHint : 'unknown_effect',
        evidenceIds: sortedIds((item.evidenceIds ?? []).slice(0, 3)),
        attemptedReceiptCount: boundedCount(item.attemptedReceiptCount),
        attemptedReceiptEvidenceIds: sortedIds(checkedRows(
          item.attemptedReceiptEvidenceIds ?? [], 'control attempt receipts', 5)),
      })),
    }));
  const ambiguousInteractions = checkedRows(raw.ambiguousInteractions ?? [],
    'ambiguous controls', 20).map((item) => ({
    evidenceId: id(item.evidenceId), beforeEvidenceId: id(item.beforeEvidenceId),
    afterEvidenceId: id(item.afterEvidenceId), routeKey: safeControlRoute(item.routeKey),
    action: ['click', 'fill', 'press', 'select'].includes(item.action) ? item.action : 'unknown',
    snapshotChanged: Boolean(item.snapshotChanged), effect: 'requires_review',
  }));
  const unattributedInteractions = checkedRows(raw.unattributedInteractions ?? [],
    'unattributed actions', 20).map((item) => ({
    evidenceId: id(item.evidenceId), routeKey: safeControlRoute(item.routeKey),
    reason: item.reason === 'control_not_attributable_from_before_capture' ?
      item.reason : 'unknown',
  }));
  const failures = checkedRows(raw.failures?.sample ?? [], 'control verification failures', 20)
    .map((item) => ({ evidenceId: id(item.evidenceId), reason: scrub(item.reason, 40) }));
  return {
    status: scrub(raw.status, 40), routeCount: raw.routeCount ?? routes.length,
    routes, moreRoutes: Boolean(raw.moreRoutes), moreControls: Boolean(raw.moreControls),
    ambiguousInteractions, ambiguousInteractionCount: raw.ambiguousInteractionCount ??
      ambiguousInteractions.length,
    attributedAttemptCount: boundedCount(raw.attributedAttemptCount),
    unattributedAttemptCount: boundedCount(raw.unattributedAttemptCount),
    unattributedInteractions,
    failures: { count: raw.failures?.count ?? failures.length, sample: failures },
    sourceWindow: raw.sourceWindow ? {
      observationLimit: boundedCount(window.observationLimit),
      observationsOmittedAtLeast: boundedCount(window.observationsOmittedAtLeast),
      interactionLimit: boundedCount(window.interactionLimit),
      interactionsOmittedAtLeast: boundedCount(window.interactionsOmittedAtLeast),
    } : null,
    sourceTruncated: typeof raw.sourceTruncated === 'boolean' ? raw.sourceTruncated : null,
    snapshotCutoff: null,
    newerEvidenceDeferred: typeof raw.newerEvidenceDeferred === 'boolean' ?
      raw.newerEvidenceDeferred : null,
    observedStateCount: boundedCount(raw.observedStateCount),
    unrepresentedObservedStates: {
      count: boundedCount(raw.unrepresentedObservedStates?.count),
      sample: omittedRoutes, more: Boolean(raw.unrepresentedObservedStates?.more),
    },
    outOfWindowInteractionCount: boundedCount(raw.outOfWindowInteractionCount),
    outOfWindowInteractions: { count: boundedCount(raw.outOfWindowInteractions?.count),
      sample: omittedReceipts },
    observationsScanned: raw.observationsScanned ?? null,
    observationsVerified: raw.observationsVerified ?? null,
    interactionsScanned: raw.interactionsScanned ?? null,
    unparsedCaptureCount: raw.unparsedCaptureCount ?? null,
    parsingIncomplete: Boolean(raw.parsingIncomplete), truncated: Boolean(raw.truncated),
    note: 'Derived controls are leads; receipt attribution proves an attempted action only, not effect or safety.',
  };
}

function reviewerEvents(history) {
  if (!Array.isArray(history)) return [];
  return history.filter((event) => event?.by?.source === 'app_explorer' &&
    event?.by?.name === 'quest-reviewer').slice(-20).map((event) => ({
    from: scrub(event.from, 40), to: scrub(event.to, 40),
    reason: scrub(event.reason, 240),
    at: Number.isFinite(Date.parse(event.at)) ? new Date(event.at).toISOString() : null,
    reviewer: 'quest-reviewer',
  }));
}

/** Verify bytes without embedding the screenshot, snapshot, or receipt in the export. */
export async function artifactManifest(artifacts, captureRows, evidenceRoot) {
  if (!path.isAbsolute(evidenceRoot)) throw new Error('evidenceRoot must be absolute');
  const root = await realpath(evidenceRoot);
  const captureByArtifact = new Map();
  for (const row of captureRows) {
    const target = id(row.out);
    if (!captureByArtifact.has(target)) captureByArtifact.set(target, []);
    captureByArtifact.get(target).push(row);
  }
  const manifest = [];
  for (const artifact of [...artifacts].sort((a, b) => id(a.id).localeCompare(id(b.id)))) {
    const artifactId = id(artifact.id);
    const linkDigests = [...new Set((captureByArtifact.get(artifactId) ?? [])
      .map((row) => row.content?.sha256).filter((value) => SHA256.test(value ?? '')))];
    const dbDigest = SHA256.test(artifact.sha256 ?? '') ? artifact.sha256 : null;
    const expected = dbDigest ?? (linkDigests.length === 1 ? linkDigests[0] : null);
    let relativePath = null;
    let actualSha256 = null;
    let status = dbDigest || linkDigests.length === 1 ? 'missing_file' : 'missing_digest';
    try {
      if (!path.isAbsolute(artifact.reference ?? '')) throw new Error('outside');
      const file = await realpath(artifact.reference);
      const relative = path.relative(root, file);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative) ||
          !safeRelative(relative)) throw new Error('outside');
      relativePath = relative.split(path.sep).join('/');
      if (!(await stat(file)).isFile()) throw new Error('missing');
      actualSha256 = hash(await readFile(file));
      status = !expected ? 'missing_digest' :
        linkDigests.some((value) => value !== expected) ? 'conflicting_digest' :
        actualSha256 === expected ? 'verified' : 'hash_mismatch';
    } catch (error) {
      status = error.message === 'outside' ? 'outside_root_or_unsafe_path' :
        error.code === 'ENOENT' ? 'missing_file' : status;
    }
    manifest.push({ id: artifactId, relativePath, expectedSha256: expected,
      actualSha256, dbDigestPresent: Boolean(dbDigest), status,
      captureIds: sortedIds((captureByArtifact.get(artifactId) ?? []).map((row) => row.in)) });
  }
  return manifest;
}

/**
 * Proxy captures remain separate from browser observations and claims. The audit
 * verifies only a bounded set of redacted metadata files for this exact origin.
 */
export async function caidoEvidenceAudit(artifacts, evidenceRoot, origin, configured = false,
  truncated = false) {
  const rows = checkedRows(artifacts, 'network artifacts', MAX.networkArtifacts);
  const manifest = await artifactManifest(rows, [], evidenceRoot);
  const byId = new Map(rows.map((row) => [id(row.id), row]));
  const sample = [];
  const statusCounts = {};
  let verified = 0;
  for (const item of manifest) {
    let status = item.status;
    let lead = null;
    if (status === 'verified') {
      try {
        const row = byId.get(item.id);
        if (row.source !== 'caido' || row.artifact_type !== 'traffic metadata') {
          throw new Error('invalid source');
        }
        // Re-read and rehash: a file may have changed after manifest verification.
        const bytes = await readFile(path.join(evidenceRoot, item.relativePath));
        if (hash(bytes) !== item.expectedSha256) throw new Error('changed');
        const metadata = JSON.parse(bytes.toString('utf8'));
        if (metadata.format !== 'quest-caido-metadata-v1' ||
            metadata.origin !== origin || metadata.rawOmitted !== true ||
            !/^[A-Za-z0-9_-]{1,80}$/.test(metadata.caidoRequestId) ||
            !/^[A-Z]{2,16}$/.test(metadata.method) ||
            (metadata.status != null && (!Number.isInteger(metadata.status) ||
              metadata.status < 100 || metadata.status > 599)) ||
            !Number.isFinite(Date.parse(metadata.observedAt))) {
          throw new Error('invalid metadata');
        }
        verified++;
        lead = { artifactId: item.id, relativePath: item.relativePath,
          sha256: item.expectedSha256, requestId: metadata.caidoRequestId,
          observedAt: new Date(metadata.observedAt).toISOString(),
          method: metadata.method, responseStatus: metadata.status ?? null,
          pathShape: /^\/(?::segment(?:\/|$))*$/.test(metadata.pathShape) ?
            metadata.pathShape : null };
      } catch {
        status = 'invalid_or_changed_metadata';
      }
    }
    statusCounts[status] = (statusCounts[status] ?? 0) + 1;
    if (lead && sample.length < 50) sample.push(lead);
  }
  return {
    status: !rows.length ? 'no_scoped_metadata' :
      verified ? 'metadata_only' : 'unverified_metadata',
    operatorConfigured: Boolean(configured),
    artifactsScanned: rows.length, verifiedArtifacts: verified,
    artifactStatus: statusCounts, sample,
    sampleTruncated: verified > sample.length,
    queryTruncated: Boolean(truncated),
    browserCorrelation: 'not established',
    claimBoundary: 'Transport metadata does not establish UI behavior, identity, endpoint semantics, or business outcome.',
  };
}

/** Pure assembly is useful for a browser-free independent reviewer and tests. */
export async function assembleHandoff({ origin, plan, inventory, rows, evidenceRoot,
  networkArtifacts = [], caidoConfigured = false, networkTruncated = false,
  gapDiagnostics = null, caseDiagnostics = null }) {
  const cases = checkedRows(rows.cases, 'cases', MAX.cases).map((item) => ({
    id: id(item.id), sourceId: scrub(item.source_id, 160), area: scrub(item.area, 100),
    label: scrub(item.label), context: scrub(item.context, 100), status: scrub(item.status, 40),
    observedContext: item.observed_context ? id(item.observed_context) : null,
    derivedFrom: item.derived_from ? id(item.derived_from) : null,
    supersededBy: item.superseded_by ? id(item.superseded_by) : null,
    contractRef: item.contract_ref ? id(item.contract_ref) : null,
    evidenceRefs: sortedIds(item.evidence_refs ?? []),
    mapRecords: sortedIds(item.map_records ?? []),
    reviewer: item.reviewer ? scrub(item.reviewer, 60) : null,
    reason: item.reason ? scrub(item.reason, 300) : null,
    checkedAt: Number.isFinite(Date.parse(item.checked_at)) ?
      new Date(item.checked_at).toISOString() : null,
  })).sort((a, b) => a.id.localeCompare(b.id));
  const caseSplits = checkedRows(rows.caseSplits ?? [], 'case splits', MAX.caseSplits)
    .map((item) => ({
      id: id(item.id), application: id(item.application), scope: id(item.scope),
      context: id(item.context), parent: id(item.parent),
      children: (item.children ?? []).map(id),
      evidenceRefs: sortedIds(item.evidence_refs ?? []),
      assignments: checkedRows(item.assignments ?? [], 'split assignments', 100).map((part) => ({
        childId: id(part.childId), sourceId: scrub(part.sourceId, 160),
        kind: ['path', 'residual'].includes(part.kind) ? part.kind : 'unknown',
        observationIds: (part.observationIds ?? []).map(id),
        interactionIds: (part.interactionIds ?? []).map(id),
        evidenceIds: sortedIds(part.evidenceIds ?? []),
      })),
      parentEvidenceSha256: SHA256.test(item.parent_evidence_sha256 ?? '') ?
        item.parent_evidence_sha256 : null,
      assignmentSha256: SHA256.test(item.assignment_sha256 ?? '') ?
        item.assignment_sha256 : null,
      verifiedArtifactSha256: SHA256.test(item.verified_artifact_sha256 ?? '') ?
        item.verified_artifact_sha256 : null,
      requestSha256: SHA256.test(item.request_sha256 ?? '') ? item.request_sha256 : null,
      priorReviewRefs: sortedIds(item.prior_review_refs ?? []),
      reason: scrub(item.reason, 400), reviewer: scrub(item.reviewer, 40),
      recordedAt: Number.isFinite(Date.parse(item.recorded_at)) ?
        new Date(item.recorded_at).toISOString() : null,
    })).sort((a, b) => a.id.localeCompare(b.id));
  const caseContracts = checkedRows(rows.caseContracts ?? [], 'case contracts', MAX.caseContracts)
    .map((item) => ({
      id: id(item.id), application: id(item.application), scope: id(item.scope),
      context: id(item.context), caseId: id(item.coverage_case),
      sourceId: scrub(item.source_id, 160),
      proposalSha256: SHA256.test(item.proposal_sha256 ?? '') ?
        item.proposal_sha256 : null,
      title: scrub(item.proposal?.title, 160),
      boundary: scrub(item.proposal?.boundary, 300),
      statePath: (item.proposal?.states ?? []).map((state) => ({
        observationId: id(state.observationId), stateId: id(state.stateId),
        claimId: id(state.claimId),
      })),
      actionPath: (item.proposal?.actions ?? []).map((action) => ({
        interactionId: id(action.interactionId), actionId: id(action.actionId),
        claimId: id(action.claimId),
        beforeObservationId: id(action.beforeObservationId),
        afterObservationId: id(action.afterObservationId),
        actionKind: scrub(action.actionKind, 20),
      })),
      evidenceRefs: sortedIds(item.evidence_refs ?? []),
      claimRefs: sortedIds(item.claim_refs ?? []),
      proposedAt: Number.isFinite(Date.parse(item.proposed_at)) ?
        new Date(item.proposed_at).toISOString() : null,
    })).sort((a, b) => a.id.localeCompare(b.id));
  const caseContractReviews = checkedRows(rows.caseContractReviews ?? [],
    'case contract reviews', MAX.caseContractReviews).map((item) => ({
      id: id(item.id), application: id(item.application), scope: id(item.scope),
      context: id(item.context), caseId: id(item.coverage_case),
      contractId: id(item.contract),
      proposalSha256: SHA256.test(item.proposal_sha256 ?? '') ?
        item.proposal_sha256 : null,
      outcome: scrub(item.outcome, 40), reason: scrub(item.reason, 400),
      evidenceRefs: sortedIds(item.evidence_refs ?? []),
      claimRefs: sortedIds(item.claim_refs ?? []),
      mapRecords: sortedIds(item.map_records ?? []),
      verificationIssue: item.verification_issue ?
        scrub(item.verification_issue, 80) : null,
      reviewer: scrub(item.reviewer, 40),
      recordedAt: Number.isFinite(Date.parse(item.recorded_at)) ?
        new Date(item.recorded_at).toISOString() : null,
    })).sort((a, b) => a.id.localeCompare(b.id));
  const caseById = new Map(cases.map((item) => [item.id, item]));
  const splitById = new Map(caseSplits.map((item) => [item.id, item]));
  const contractById = new Map(caseContracts.map((item) => [item.id, item]));
  const contractReviewById = new Map(caseContractReviews.map((item) => [item.id, item]));
  const missingContractRecords = cases.filter((item) =>
    item.contractRef && !contractById.has(item.contractRef)).map((item) => item.id);
  const missingPriorReviewRecords = caseSplits.flatMap((item) => item.priorReviewRefs)
    .filter((value) => !contractReviewById.has(value));
  const missingSplitRecords = cases.filter((item) =>
    item.status === 'superseded' && !splitById.has(item.supersededBy)).map((item) => item.id);
  const invalidSplitRecords = caseSplits.filter((split) => {
    const parent = caseById.get(split.parent);
    const childIds = split.assignments.map((part) => part.childId);
    const assigned = split.assignments.flatMap((part) => part.evidenceIds);
    const expected = parent?.evidenceRefs ?? [];
    return split.application !== 'application:' + plan.applicationId ||
      split.scope !== 'mapping_scope:' + plan.scopeId ||
      split.context !== 'observation_context:' + plan.contextId ||
      !parent || parent.status !== 'superseded' || parent.supersededBy !== split.id ||
      JSON.stringify(split.children) !== JSON.stringify(childIds) ||
      JSON.stringify(split.evidenceRefs) !== JSON.stringify(expected) ||
      JSON.stringify(sortedIds(assigned)) !== JSON.stringify(expected) ||
      split.assignments.some((part) => {
        const child = caseById.get(part.childId);
        return !child || child.derivedFrom !== parent.id || child.sourceId !== part.sourceId ||
          child.status === 'superseded' ||
          JSON.stringify(child.evidenceRefs) !== JSON.stringify(part.evidenceIds);
      }) || !split.parentEvidenceSha256 || !split.assignmentSha256 ||
      !split.verifiedArtifactSha256 || !split.requestSha256;
  }).map((item) => item.id);
  const linked = new Set(cases.flatMap((item) => item.evidenceRefs));
  const observations = checkedRows(rows.observations, 'observations', MAX.observations).map((item) => ({
    id: id(item.id), sourceId: scrub(item.source_id, 160),
    routeKey: safeRoute(item.address_shown, origin), observedAt: item.observed_at ?? null,
    linkedToCase: linked.has(id(item.id)),
  })).filter((item) => item.routeKey).sort((a, b) => a.id.localeCompare(b.id));
  const observationIds = new Set(observations.map((item) => item.id));
  const interactions = checkedRows(rows.interactions, 'interactions', MAX.interactions).map((item) => ({
    id: id(item.id), sourceId: scrub(item.source_id, 160),
    summary: scrub(item.summary), before: id(item.before), after: id(item.after),
    observedAt: item.observed_at ?? null, linkedToCase: linked.has(id(item.id)),
  })).filter((item) => observationIds.has(item.before) || observationIds.has(item.after))
    .sort((a, b) => a.id.localeCompare(b.id));
  const interactionIds = new Set(interactions.map((item) => item.id));
  const captures = checkedRows(rows.captures, 'capture links', MAX.captures)
    .map((item) => ({ id: id(item.id), in: id(item.in), out: id(item.out),
      position: scrub(String(item.position ?? ''), 80),
      content: item.content?.sha256 && SHA256.test(item.content.sha256) ?
        { sha256: item.content.sha256 } : null,
    })).sort((a, b) => a.id.localeCompare(b.id));
  const artifacts = await artifactManifest(checkedRows(rows.artifacts, 'artifacts', MAX.artifacts),
    captures, evidenceRoot);
  const networkEvidence = await caidoEvidenceAudit(networkArtifacts, evidenceRoot, origin,
    caidoConfigured, networkTruncated);
  const captureByEvidence = new Map();
  for (const item of captures) {
    if (!captureByEvidence.has(item.in)) captureByEvidence.set(item.in, []);
    captureByEvidence.get(item.in).push(item);
  }
  const knownArtifacts = new Set(artifacts.map((item) => item.id));
  const knownEvidence = new Set([...observationIds, ...interactionIds, ...knownArtifacts]);
  const evidenceReferences = {
    missingCaseEvidence: sortedIds(cases.flatMap((item) => item.evidenceRefs)
      .filter((value) => !knownEvidence.has(value))),
    incompleteObservationCaptures: observations.filter((item) => {
      const positions = (captureByEvidence.get(item.id) ?? []).map((capture) => capture.position);
      return !positions.includes('screenshot') || !positions.includes('accessibility snapshot');
    }).map((item) => item.id),
    missingInteractionReceipts: interactions.filter((item) =>
      !(captureByEvidence.get(item.id) ?? []).length).map((item) => item.id),
    missingArtifactRecords: sortedIds(captures.map((item) => item.out)
      .filter((value) => !knownArtifacts.has(value))),
  };
  const supporting = checkedRows(rows.supports, 'support links', MAX.supports)
    .map((item) => ({ claim: id(item.in), evidence: id(item.out) }))
    .filter((item) => observationIds.has(item.evidence) || interactionIds.has(item.evidence))
    .sort((a, b) => a.claim.localeCompare(b.claim) || a.evidence.localeCompare(b.evidence));
  const supportByClaim = new Map();
  for (const edge of supporting) {
    if (!supportByClaim.has(edge.claim)) supportByClaim.set(edge.claim, []);
    supportByClaim.get(edge.claim).push(edge.evidence);
  }
  const coversByClaim = new Map();
  for (const edge of checkedRows(rows.covers, 'cover links', MAX.covers)) {
    const claim = id(edge.in);
    if (!coversByClaim.has(claim)) coversByClaim.set(claim, []);
    coversByClaim.get(claim).push({ record: id(edge.out),
      values: Array.isArray(edge.values) ? edge.values.map((v) => scrub(v, 80)).sort() : scrub(edge.values, 80) });
  }
  const claims = checkedRows(rows.claims, 'claims', MAX.claims).map((item) => ({
    id: id(item.id), standing: scrub(item.standing, 40), basis: scrub(item.basis, 40),
    source: scrub(item.source, 60), evidenceRefs: sortedIds(supportByClaim.get(id(item.id)) ?? []),
    covers: (coversByClaim.get(id(item.id)) ?? []).sort((a, b) => a.record.localeCompare(b.record)),
    reviewerEvents: reviewerEvents(item.history),
    activeByReviewer: item.standing === 'active' &&
      item.history?.at?.(-1)?.to === 'active' &&
      item.history?.at?.(-1)?.by?.source === 'app_explorer' &&
      item.history?.at?.(-1)?.by?.name === 'quest-reviewer',
  })).sort((a, b) => a.id.localeCompare(b.id));
  const knownClaims = new Set(claims.map((item) => item.id));
  evidenceReferences.missingClaimRecords = sortedIds(supporting.map((item) => item.claim)
    .filter((value) => !knownClaims.has(value)));
  // An application may also contain older or manually seeded definitions.
  // Include only nodes reached by this scope's cases or evidence-backed claims.
  const relevant = new Set([...cases.flatMap((item) => item.mapRecords),
    ...claims.flatMap((item) => item.covers.map((cover) => cover.record))]);
  const graph = {};
  for (const table of ['instanceOf', 'hasScreen', 'offers', 'leadsTo']) {
    graph[table] = checkedRows(rows[table] ?? [], table, MAX.graph)
      .filter((item) => relevant.has(id(item.id)))
      .map((item) => ({ id: id(item.id), in: id(item.in), out: id(item.out),
        ...(item.cause ? { cause: id(item.cause) } : {}),
      })).sort((a, b) => a.id.localeCompare(b.id));
    for (const edge of graph[table]) {
      relevant.add(edge.in); relevant.add(edge.out);
      if (edge.cause) relevant.add(edge.cause);
    }
  }
  for (const state of checkedRows(rows.states ?? [], 'states', MAX.definitions)) {
    if (relevant.has(id(state.id))) relevant.add(id(state.parent));
  }
  const definitions = {};
  for (const table of ['features', 'screens', 'states', 'actions']) {
    definitions[table] = checkedRows(rows[table] ?? [], table, MAX.definitions)
      .filter((item) => relevant.has(id(item.id))).map((item) => ({
      id: id(item.id), slug: scrub(item.slug, 80), name: scrub(item.name),
      ...(item.parent ? { parent: id(item.parent) } : {}),
      ...(item.purpose ? { purpose: scrub(item.purpose, 240) } : {}),
    })).sort((a, b) => a.id.localeCompare(b.id));
  }
  const knownClaimIds = new Set(claims.map((item) => item.id));
  const knownEvidenceIds = new Set([...observationIds, ...interactionIds]);
  const reviewDecisions = checkedRows(rows.reviewDecisions ?? [], 'review decisions', MAX.reviewDecisions)
    .map((item) => ({
      id: id(item.id), application: id(item.application), scope: id(item.scope),
      context: id(item.context), subject: id(item.subject),
      outcome: scrub(item.outcome, 40), reason: scrub(item.reason, 400),
      evidenceRefs: sortedIds(item.evidence_refs ?? []),
      evidenceVerified: Boolean(item.evidence_verified),
      verificationIssue: item.verification_issue ? scrub(item.verification_issue, 80) : null,
      reviewJobId: scrub(item.review_job_id, 100),
      reviewer: scrub(item.reviewer, 40),
      recordedAt: Number.isFinite(Date.parse(item.recorded_at)) ?
        new Date(item.recorded_at).toISOString() : null,
    })).sort((a, b) => a.id.localeCompare(b.id));
  if (reviewDecisions.some((item) => item.application !== `application:${plan.applicationId}` ||
      item.scope !== `mapping_scope:${plan.scopeId}` ||
      item.context !== `observation_context:${plan.contextId}` ||
      item.reviewer !== 'quest-reviewer')) {
    throw new Error('Foreign review decision in scoped export');
  }
  const missingDecisionClaims = sortedIds(reviewDecisions.map((item) => item.subject)
    .filter((value) => !knownClaimIds.has(value)));
  const missingDecisionEvidence = sortedIds(reviewDecisions.flatMap((item) => item.evidenceRefs)
    .filter((value) => !knownEvidenceIds.has(value)));
  const scopedFrontier = { ...inventory.frontier,
    controls: exportControlFrontier(inventory.frontier?.controls) };
  const reviewedCases = cases.filter((item) =>
    item.status === 'reconciled' && item.reviewer === 'quest-case-reviewer' && !item.contractRef);
  const contractReviewedCases = cases.filter((item) =>
    item.status === 'reconciled' && item.reviewer === 'quest-case-reviewer' && item.contractRef);
  const caseRevalidation = reviewedCases.filter((item) => {
    if (item.evidenceRefs.length !== 1 ||
        !item.evidenceRefs[0].startsWith('ui_observation:') ||
        item.mapRecords.length !== 2 ||
        !item.reason?.startsWith('Observed presence of ')) return true;
    const exactClaim = claims.some((claim) => claim.activeByReviewer &&
      claim.id.startsWith('claim:map_presence_') &&
      claim.evidenceRefs.length === 1 &&
      claim.evidenceRefs[0] === item.evidenceRefs[0] &&
      !reviewDecisions.some((decision) => decision.subject === claim.id) &&
      sortedIds(claim.covers.map((cover) => cover.record)).join(',') ===
        item.mapRecords.join(','));
    const links = captureByEvidence.get(item.evidenceRefs[0]) ?? [];
    const bytesVerified = links.length === 2 && links.every((link) =>
      artifacts.some((artifact) => artifact.id === link.out &&
        artifact.status === 'verified'));
    return !exactClaim || !bytesVerified;
  }).map((item) => item.id);
  const contractRevalidation = contractReviewedCases.filter((item) => {
    const contract = contractById.get(item.contractRef);
    const decision = caseContractReviews.find((review) =>
      review.contractId === item.contractRef && review.outcome === 'accepted');
    return !contract || !decision || decision.caseId !== item.id ||
      decision.proposalSha256 !== contract.proposalSha256 ||
      JSON.stringify(contract.evidenceRefs) !== JSON.stringify(item.evidenceRefs) ||
      JSON.stringify(decision.evidenceRefs) !== JSON.stringify(item.evidenceRefs) ||
      JSON.stringify(decision.mapRecords) !== JSON.stringify(item.mapRecords) ||
      contract.claimRefs.some((ref) => !claims.some((claim) =>
        claim.id === ref && claim.activeByReviewer));
  }).map((item) => item.id);
  const activeByReviewer = claims.filter((item) => item.activeByReviewer).length;
  const recordedReviewerEvents = claims.reduce((sum, item) => sum + item.reviewerEvents.length, 0);
  const document = {
    format: 'quest.black-box.handoff.v1', domain: new URL(origin).hostname,
    origin, application: `application:${plan.applicationId}`,
    environment: `environment:${plan.environmentId}`,
    context: `observation_context:${plan.contextId}`,
    scope: `mapping_scope:${plan.scopeId}`,
    boundary: { identity: 'unknown unless independently verified',
      otherRoles: 'not observed in this context', proxyContracts: 'metadata leads only',
      completeness: 'not asserted', definitions: 'scoped evidence or case linked only' },
    inventory: { total: inventory.total ?? cases.filter((item) => item.status !== 'superseded').length,
      recordsTotal: cases.length, counts: inventory.counts,
      coverage: inventory.coverage, checkMap: inventory.checkMap,
      gaps: inventory.gaps, gapDiagnostics, caseDiagnostics,
      claimStanding: inventory.claimStanding,
      frontier: scopedFrontier, cases },
    definitions, graph, observations, interactions, captures, artifacts, claims,
    reviewDecisions, caseSplits, caseContracts, caseContractReviews,
    audit: {
      networkEvidence,
      linkedObservations: observations.filter((item) => item.linkedToCase).length,
      unlinkedObservations: observations.filter((item) => !item.linkedToCase).length,
      linkedInteractions: interactions.filter((item) => item.linkedToCase).length,
      unlinkedInteractions: interactions.filter((item) => !item.linkedToCase).length,
      artifactStatus: Object.fromEntries(['verified', 'missing_digest', 'missing_file',
        'hash_mismatch', 'conflicting_digest', 'outside_root_or_unsafe_path']
        .map((status) => [status, artifacts.filter((item) => item.status === status).length])),
      evidenceReferencesComplete: Object.values(evidenceReferences)
        .every((items) => items.length === 0) &&
        missingSplitRecords.length === 0 && invalidSplitRecords.length === 0 &&
        missingContractRecords.length === 0 && missingPriorReviewRecords.length === 0,
      caseLineage: { splitCount: caseSplits.length,
        supersededParents: cases.filter((item) => item.status === 'superseded').length,
        derivedChildren: cases.filter((item) => item.derivedFrom).length,
        missingSplitRecords, invalidSplitRecords,
        missingContractRecords, missingPriorReviewRecords },
      evidenceReferences,
      independentReview: activeByReviewer || reviewDecisions.length ?
        'partial recorded claim review' : 'no recorded claim review',
      caseReconciliation: {
        narrowPresenceReviewed: reviewedCases.length,
        multiEvidenceContractReviewed: contractReviewedCases.length,
        needsRevalidation: caseRevalidation,
        contractNeedsRevalidation: contractRevalidation,
        contractDecisions: { accepted: caseContractReviews.filter((item) => item.outcome === 'accepted').length,
          declined: caseContractReviews.filter((item) => item.outcome === 'declined').length,
          inconclusive: caseContractReviews.filter((item) => item.outcome === 'inconclusive').length },
        contract: 'only independently reviewed exact observed UI paths; no application-wide completeness',
      },
      claimReview: { recordedReviewerEvents, activeByReviewer,
        declined: reviewDecisions.filter((item) => item.outcome === 'declined').length,
        inconclusive: reviewDecisions.filter((item) => item.outcome === 'inconclusive').length,
        candidatesRemaining: claims.filter((item) => item.standing === 'candidate').length,
        missingDecisionClaims, missingDecisionEvidence,
        scope: 'only scoped case evidence reached claims and quest-reviewer decisions' },
    },
  };
  return { ...document, fingerprintSha256: hash(JSON.stringify(document)) };
}

/** Read-only export from one exact domain's autonomous scope. */
export async function exportHandoff(operator, domain, { resolveScope = resolveDomainScope,
  inventoryReader = readScopeInventory, gapReader = readGapDiagnostics,
  proposalQueueReader = readCaseProposalQueue, contractQueueReader = readCaseContractQueue } = {}) {
  const parsed = normalizeDomain(domain);
  const config = queryConfig(operator.surreal ?? {});
  const evidenceRoot = operator.browser?.evidenceRoot;
  if (!evidenceRoot || !path.isAbsolute(evidenceRoot)) throw new Error('Private absolute evidenceRoot is required');
  const plan = await resolveScope({ ...config, allowedOrigins: [parsed.origin] }, parsed.hostname);
  if (plan.bootstrapNeeded) throw new Error('No materialized autonomous scope for this domain');
  const application = id(`application:${plan.applicationId}`);
  const scope = id(`mapping_scope:${plan.scopeId}`);
  const context = id(`observation_context:${plan.contextId}`);
  const inventory = await inventoryReader({ ...config, applicationId: plan.applicationId,
    contextId: plan.contextId, scopeId: plan.scopeId, allowedOrigin: parsed.origin,
    evidenceRoot });
  // Queue readers use string URL operations; the export SQL reader retains its URL object.
  const scopedConfig = { ...config, url: config.url.href, evidenceRoot };
  const [gapDiagnostics, proposalQueue, contractQueue] = await Promise.all([
    gapReader({ ...scopedConfig, applicationId: plan.applicationId,
      scopeId: plan.scopeId, contextId: plan.contextId, allowedOrigin: parsed.origin }),
    proposalQueueReader(scopedConfig, parsed.hostname, plan),
    contractQueueReader(scopedConfig, parsed.hostname, plan),
  ]);
  if (gapDiagnostics?.scannedComplete !== true ||
      gapDiagnostics.items?.length !== gapDiagnostics.number ||
      gapDiagnostics.number !== inventory.gaps?.number) {
    throw new Error('Gap diagnostics changed or are incomplete; retry frozen handoff export');
  }
  const caseDiagnostics = { proposal: proposalQueue, contractReview: contractQueue };
  const [cases, caseSplits, caseContracts, caseContractReviews,
    observations, interactions, features, screens, states, actions] = await Promise.all([
    select(config, `SELECT id, source_id, area, label, context, status, observed_context, derived_from, superseded_by, contract_ref, evidence_refs, map_records, reviewer, reason, checked_at FROM coverage_case WHERE application = ${application} AND scope = ${scope} ORDER BY source_id`, 'cases', MAX.cases),
    select(config, `SELECT id, application, scope, context, parent, children, evidence_refs, assignments, parent_evidence_sha256, assignment_sha256, verified_artifact_sha256, request_sha256, prior_review_refs, reason, reviewer, recorded_at FROM quest_case_split WHERE application = ${application} AND scope = ${scope} ORDER BY id`, 'caseSplits', MAX.caseSplits),
    select(config, `SELECT id, application, scope, context, coverage_case, source_id, proposal, proposal_sha256, evidence_refs, claim_refs, proposed_at FROM quest_case_contract WHERE application = ${application} AND scope = ${scope} ORDER BY id`, 'caseContracts', MAX.caseContracts),
    select(config, `SELECT id, application, scope, context, coverage_case, contract, proposal_sha256, outcome, reason, evidence_refs, claim_refs, map_records, verification_issue, reviewer, recorded_at FROM quest_case_contract_review WHERE application = ${application} AND scope = ${scope} ORDER BY id`, 'caseContractReviews', MAX.caseContractReviews),
    select(config, `SELECT id, source_id, address_shown, observed_at FROM ui_observation WHERE context = ${context} ORDER BY observed_at`, 'observations', MAX.observations),
    select(config, `SELECT id, source_id, summary, before, after, observed_at FROM interaction_occurrence WHERE context = ${context} ORDER BY observed_at`, 'interactions', MAX.interactions),
    select(config, `SELECT id, slug, name, purpose FROM feature WHERE application = ${application}`, 'features', MAX.definitions),
    select(config, `SELECT id, slug, name FROM screen WHERE application = ${application}`, 'screens', MAX.definitions),
    select(config, `SELECT id, parent, slug, name FROM ui_state WHERE application = ${application}`, 'states', MAX.definitions),
    select(config, `SELECT id, slug, name FROM action WHERE application = ${application}`, 'actions', MAX.definitions),
  ]);
  const scopedObservations = observations.filter((item) => safeRoute(item.address_shown, parsed.origin));
  const scopedObservationIds = new Set(scopedObservations.map((item) => id(item.id)));
  const scopedInteractions = interactions.filter((item) =>
    scopedObservationIds.has(id(item.before)) || scopedObservationIds.has(id(item.after)));
  const evidenceIds = sortedIds([...scopedObservations, ...scopedInteractions].map((item) => item.id));
  const stateIds = sortedIds(states.map((item) => item.id));
  const featureIds = sortedIds(features.map((item) => item.id));
  const [captures, supports, instanceOf, hasScreen, offers, leadsTo] = await Promise.all([
    selectByIds(config, 'captured_in', 'id, in, out, position, content', 'in', evidenceIds, 'captures', MAX.captures),
    selectByIds(config, 'supported_by', 'in, out', 'out', evidenceIds, 'supports', MAX.supports),
    selectByIds(config, 'instance_of', 'id, in, out', 'in', evidenceIds, 'instanceOf', MAX.graph),
    selectByIds(config, 'has_screen', 'id, in, out', 'in', featureIds, 'hasScreen', MAX.graph),
    selectByIds(config, 'offers', 'id, in, out', 'in', stateIds, 'offers', MAX.graph),
    selectByIds(config, 'leads_to', 'id, in, out, cause', 'in', stateIds, 'leadsTo', MAX.graph),
  ]);
  const artifactIds = sortedIds([...captures.map((item) => item.out),
    ...cases.flatMap((item) => item.evidence_refs ?? [])
      .filter((value) => idText(value).startsWith('artifact:'))]);
  const claimIds = sortedIds(supports.map((item) => item.in));
  const [artifacts, claims, covers, reviewDecisions] = await Promise.all([
    selectByIds(config, 'artifact', 'id, application, reference, sha256, availability', 'id', artifactIds, 'artifacts', MAX.artifacts),
    selectByIds(config, 'claim', 'id, application, standing, basis, source, history', 'id', claimIds, 'claims', MAX.claims),
    selectByIds(config, 'covers', 'id, in, out, values', 'in', claimIds, 'covers', MAX.covers),
    select(config, `SELECT id, application, scope, context, subject, outcome, reason, evidence_refs, evidence_verified, verification_issue, review_job_id, reviewer, recorded_at FROM quest_review_decision WHERE application = ${application} AND scope = ${scope}`, 'reviewDecisions', MAX.reviewDecisions),
  ]);
  if (artifacts.some((item) => id(item.application) !== application)) throw new Error('Foreign artifact in scoped evidence');
  if (claims.some((item) => id(item.application) !== application)) throw new Error('Foreign claim in scoped evidence');
  const [networkRows] = await sql(config, `SELECT id, application, source, artifact_type, reference, sha256 FROM artifact WHERE application = ${application} AND source = 'caido' AND artifact_type = 'traffic metadata' ORDER BY id LIMIT ${MAX.networkArtifacts + 1};`);
  const networkAll = checkedRows(networkRows, 'network artifacts', MAX.networkArtifacts + 1);
  const networkTruncated = networkAll.length > MAX.networkArtifacts;
  const networkArtifacts = networkAll.slice(0, MAX.networkArtifacts);
  if (networkArtifacts.some((item) => id(item.application) !== application)) {
    throw new Error('Foreign network artifact in scoped evidence');
  }
  return assembleHandoff({ origin: parsed.origin, plan, inventory, evidenceRoot,
    gapDiagnostics, caseDiagnostics,
    networkArtifacts, networkTruncated, caidoConfigured: Boolean(operator.caido?.url && operator.caido?.patFile),
    rows: { cases, caseSplits, caseContracts, caseContractReviews,
      observations: scopedObservations, interactions: scopedInteractions,
      captures, artifacts, supports, claims, reviewDecisions,
      covers, features, screens, states, actions, instanceOf, hasScreen, offers, leadsTo } });
}

async function main() {
  if (process.argv[2] !== '--domain' || !process.argv[3] || process.argv[4] !== '--out' ||
      !process.argv[5] || process.argv.length !== 6) {
    throw new Error('Usage: node export-handoff.mjs --domain exact.example --out /private/handoff.json');
  }
  const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
  const operator = JSON.parse(await readFile(operatorPath, 'utf8'));
  operator.surreal.password = operator.surreal.password ??
    (operator.surreal.passwordFile ? (await readFile(operator.surreal.passwordFile, 'utf8')).trim() :
      process.env.QUEST_SURREAL_PASSWORD);
  const result = await exportHandoff(operator, process.argv[3]);
  const destination = path.resolve(process.argv[5]);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ destination, fingerprintSha256: result.fingerprintSha256,
    cases: result.inventory.total, artifactStatus: result.audit.artifactStatus,
    independentReview: result.audit.independentReview,
    networkEvidence: result.audit.networkEvidence.status }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`Quest export: ${error.message}\n`); process.exitCode = 1; });
}
