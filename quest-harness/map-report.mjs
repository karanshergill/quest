import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RECORD = /^[a-z_][a-z0-9_]*:[A-Za-z0-9_]+$/;
const SOURCE = /^[a-z0-9][a-z0-9_.:-]{0,160}$/;
const ROUTE = /^\/(?:(?:[a-z]{2,30}|:path_[a-f0-9]{10})(?:\/:path_[a-f0-9]{10})?)?(?:\?tab=[a-z][a-z0-9_-]{0,39})?$/;
const ROLE = new Set(['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio',
  'switch', 'combobox', 'textbox', 'searchbox']);
const RISK = new Set(['disabled', 'consequential', 'input', 'unknown_effect']);
const STATUS = new Set(['reconciled', 'observed_unmapped', 'unvisited', 'blocked', 'excluded', 'superseded']);
const SHA = /^[a-f0-9]{64}$/;
const MAX_INPUT = 20_000_000;
export const REPORT_RENDERER = 'gap-subject-v1';
export const LEGACY_REPORT_RENDERERS = Object.freeze(['evidence-trace-v1', 'initial-v1']);
const GAP_TRACE_GUIDANCE = {
  [REPORT_RENDERER]: 'For a gap with a record ID, run `node handoff-bundle.mjs trace --bundle /private/review.bundle.gz --id RECORD:ID` with that exact ID. The trace shows matching gap reasons and, when the record is exported, its capture links and related records. A gap-only trace explicitly means no matching evidence record or capture is available in this handoff. Other subjects can be inspected through the graph and case diagnostics.',
  'evidence-trace-v1': 'For a gap that names an observation, interaction, case, or claim record, run `node handoff-bundle.mjs trace --bundle /private/review.bundle.gz --id RECORD:ID` with that exact record ID to find its captures, linked records, and matching gap reason. Other gap subjects can be inspected through the graph and case diagnostics.',
};

const rows = (value, cap = 6000) => Array.isArray(value) ? value.slice(0, cap) : [];
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const knownCount = (value) => Number.isSafeInteger(value) && value >= 0 ? String(value) : 'unknown';
const record = (value) => RECORD.test(value ?? '') ? value : '[invalid record]';
const source = (value) => SOURCE.test(value ?? '') ? value : '[redacted]';
const gapKind = (value) => /^[a-z][a-z_ ]{0,60}$/.test(value ?? '') ? value : '[redacted]';
const route = (value) => ROUTE.test(value ?? '') ? value : '[invalid route]';
const choice = (value, choices) => choices.has(value) ? value : 'unknown';
const mark = (value) => value ? 'yes' : 'no';
const safeNote = (value, max = 240) => typeof value === 'string' ?
  value.replace(/https?:\/\/[^\s)"']+/gi, '[url]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]')
    .replace(/[\r\n|<>\x00-\x1f]/g, ' ').replace(/`/g, "'").slice(0, max) : '—';
const caseStage = (stage, caseItem) => {
  if (!stage) return 'not exported';
  if (caseItem.status !== 'observed_unmapped') return 'not in this stage';
  const blocked = rows(stage.blockedCases, 1000).find((item) => item.caseId === caseItem.id);
  if (blocked) return list(rows(blocked.blockers, 20).map(source), 20);
  if (rows(stage.eligible, 1000).some((item) => item.caseId === caseItem.id)) return 'eligible';
  return stage.scannedComplete ? 'not in this stage' : 'scan incomplete';
};
const list = (values, cap = 6) => {
  const safe = values.filter(Boolean);
  return safe.length ? `${safe.slice(0, cap).join(', ')}${safe.length > cap ? ` (+${safe.length - cap})` : ''}` : '—';
};
const table = (head, body) => [
  `| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`,
  ...(body.length ? body : [head.map(() => '—')]).map((row) => `| ${row.join(' | ')} |`),
  '',
];

/** The exporter fingerprint detects a modified index, not authenticity of the server. */
export function verifyHandoff(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      input.format !== 'quest.black-box.handoff.v1' || !SHA.test(input.fingerprintSha256 ?? '')) {
    throw new Error('Expected a Quest handoff v1 with SHA-256 fingerprint');
  }
  const { fingerprintSha256, ...body } = input;
  const actual = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  if (actual !== fingerprintSha256) throw new Error('Handoff fingerprint mismatch');
  if (!/^[a-z0-9.-]{1,253}$/.test(input.domain ?? '') ||
      input.origin !== `https://${input.domain}`) throw new Error('Unexpected handoff origin');
  return input;
}

/** Render an evidence index. Arbitrary page text, labels, reasons and raw captures are omitted. */
export function renderMapReport(raw, { renderer = REPORT_RENDERER } = {}) {
  if (renderer !== REPORT_RENDERER && !LEGACY_REPORT_RENDERERS.includes(renderer)) {
    throw new Error('Unknown map report renderer');
  }
  const data = verifyHandoff(raw);
  const inventory = data.inventory ?? {};
  const audit = data.audit ?? {};
  const cases = rows(inventory.cases, 1000);
  const observations = rows(data.observations, 2000);
  const interactions = rows(data.interactions, 2000);
  const claims = rows(data.claims, 3000);
  const control = inventory.frontier?.controls ?? {};
  const controlRoutes = rows(control.routes, 50);
  const controlWindow = control.sourceWindow ?? {};
  const omittedRoutes = rows(control.unrepresentedObservedStates?.sample, 20);
  const omittedReceipts = rows(control.outOfWindowInteractions?.sample, 20);
  const byObservation = new Map(observations.map((item) => [item.id, route(item.routeKey)]));
  const byInteraction = new Map(interactions.map((item) => [item.id, item]));
  const evidenceRoute = (ref) => {
    if (byObservation.has(ref)) return [byObservation.get(ref)];
    const action = byInteraction.get(ref);
    return action ? [byObservation.get(action.before), byObservation.get(action.after)].filter(Boolean) : [];
  };
  const routeCounts = new Map();
  for (const item of observations) {
    const key = route(item.routeKey);
    if (!routeCounts.has(key)) routeCounts.set(key, { observations: 0, linked: 0, cases: new Set() });
    const value = routeCounts.get(key);
    value.observations++;
    if (item.linkedToCase) value.linked++;
  }
  for (const item of cases.filter((entry) => entry.status !== 'superseded')) for (const ref of rows(item.evidenceRefs, 1000)) {
    for (const key of evidenceRoute(ref)) routeCounts.get(key)?.cases.add(source(item.sourceId));
  }
  const pairs = new Map();
  for (const item of interactions) {
    const before = byObservation.get(item.before);
    const after = byObservation.get(item.after);
    if (!before || !after) continue;
    const key = `${before}\u0000${after}`;
    const value = pairs.get(key) ?? { before, after, count: 0, evidence: [] };
    value.count++;
    value.evidence.push(record(item.id));
    pairs.set(key, value);
  }
  const artifactStatus = audit.artifactStatus ?? {};
  const claimAudit = audit.claimReview ?? {};
  const network = audit.networkEvidence ?? {};
  const gap = inventory.gaps ?? {};
  const diagnostics = inventory.gapDiagnostics ?? null;
  const diagnosticRows = diagnostics?.items;
  if (diagnosticRows && (!Array.isArray(diagnosticRows) || diagnosticRows.length > 10000)) {
    throw new Error('Gap diagnostic index is malformed or too large');
  }
  const caseDiagnostics = inventory.caseDiagnostics ?? {};
  const completeGapIndex = diagnostics?.scannedComplete === true &&
    diagnosticRows?.length === diagnostics.number && diagnostics.number === gap.number;
  const lines = [
    `# Application map evidence index: ${data.domain}`, '',
    `Handoff fingerprint: \`${data.fingerprintSha256}\``, '',
    '**Coverage is not asserted.** This report describes one observed context and its recorded evidence. A route, control lead, or zero integrity error does not prove a completed workflow or the entire application. Raw captures remain in the private evidence directory and are not included here.', '',
    '## Scope and integrity', '',
    ...table(['Field', 'Value'], [
      ['Application', record(data.application)], ['Environment', record(data.environment)],
      ['Context', record(data.context)], ['Mapping scope', record(data.scope)],
      ['Account identity', 'unknown unless separately verified'],
      ['Other roles and populated states', 'not observed in this context'],
      ['Active cases', String(count(inventory.total))],
      ['Superseded parent cases', String(count(inventory.counts?.superseded))],
      ['Case records including lineage', String(cases.length)], ['Open map gaps', String(count(gap.number))],
      ['Integrity violations', String(count(inventory.checkMap?.number))],
      ['Rules checked', String(count(inventory.checkMap?.rulesChecked))],
      ['Evidence references complete', mark(audit.evidenceReferencesComplete)],
      ['Independent review', audit.independentReview === 'partial recorded claim review' ? 'partial' : 'none recorded'],
    ]),
    '## Case coverage', '',
    ...table(['Status', 'Count'], [...STATUS].map((status) => [status, String(count(inventory.counts?.[status]))])),
    ...table(['Case source', 'Area', 'Status', 'Derived from', 'Superseded by', 'Recorded routes', 'Evidence refs', 'Map records'],
      cases.map((item) => [source(item.sourceId), source(item.area), choice(item.status, STATUS),
        item.derivedFrom ? record(item.derivedFrom) : '—',
        item.supersededBy ? record(item.supersededBy) : '—',
        list([...new Set(rows(item.evidenceRefs, 1000).flatMap(evidenceRoute))].sort(), 4),
        String(rows(item.evidenceRefs, 1000).length), String(rows(item.mapRecords, 1000).length)])),
    'Case names and page text are omitted here to avoid exposing account content. Source IDs and evidence IDs can be resolved in the private JSON and captures.', '',
    '### Per-case review blockers', '',
    ...table(['Case source', 'Status', 'Proposal stage', 'Contract review stage'],
      cases.map((item) => [source(item.sourceId), choice(item.status, STATUS),
        caseStage(caseDiagnostics.proposal, item), caseStage(caseDiagnostics.contractReview, item)])),
    ...table(['Queue stage', 'Scan complete', 'Inspection failures', 'Eligible', 'Blocked cases'],
      ['proposal', 'contractReview'].map((key) => [key,
        caseDiagnostics[key] ? mark(caseDiagnostics[key].scannedComplete) : 'not exported',
        knownCount(caseDiagnostics[key]?.inspectionFailures),
        knownCount(caseDiagnostics[key]?.eligible?.length),
        knownCount(caseDiagnostics[key]?.blockedCases?.length)])),
    'Stage blockers are structural diagnostic codes, not evidence of an external account or application restriction. A failed inspection means the stage is unresolved. The private trace also includes each case\'s recorded reason and decision history.', '',
    '### Reviewed case splits', '',
    ...table(['Split', 'Parent', 'Derived children', 'Assigned evidence', 'Assignment SHA-256', 'Prior review decisions'],
      rows(data.caseSplits, 1000).map((item) => [record(item.id), record(item.parent),
        list(rows(item.children, 100).map(record), 4), String(rows(item.evidenceRefs, 1000).length),
        /^[a-f0-9]{64}$/.test(item.assignmentSha256 ?? '') ? item.assignmentSha256 : '[invalid digest]',
        list(rows(item.priorReviewRefs, 100).map(record), 3)])),
    ...table(['Lineage audit', 'Count'], [
      ['Split records', String(count(audit.caseLineage?.splitCount))],
      ['Superseded parents', String(count(audit.caseLineage?.supersededParents))],
      ['Derived children', String(count(audit.caseLineage?.derivedChildren))],
      ['Missing split records', String(rows(audit.caseLineage?.missingSplitRecords, 1000).length)],
      ['Invalid split assignments', String(rows(audit.caseLineage?.invalidSplitRecords, 1000).length)],
    ]),
    'A superseded parent remains in the evidence history. Only its derived cases count toward active coverage; a split does not reconcile them.', '',
    '### Independent case contracts', '',
    ...table(['Contract', 'Case', 'States', 'Actions', 'Evidence refs', 'Claim refs'],
      rows(data.caseContracts, 1000).map((item) => [record(item.id), record(item.caseId),
        String(rows(item.statePath, 12).length), String(rows(item.actionPath, 8).length),
        String(rows(item.evidenceRefs, 1000).length),
        String(rows(item.claimRefs, 1000).length)])),
    ...table(['Contract review', 'Contract', 'Outcome', 'Evidence refs', 'Verification issue'],
      rows(data.caseContractReviews, 1000).map((item) => [record(item.id),
        record(item.contractId), source(item.outcome),
        String(rows(item.evidenceRefs, 1000).length),
        source(item.verificationIssue ?? 'none')])),
    ...table(['Case review audit', 'Count'], [
      ['Narrow presence reconciled', String(count(audit.caseReconciliation?.narrowPresenceReviewed))],
      ['Multi-evidence contract reconciled', String(count(audit.caseReconciliation?.multiEvidenceContractReviewed))],
      ['Contracts needing revalidation', String(rows(audit.caseReconciliation?.contractNeedsRevalidation, 1000).length)],
      ['Missing contract records', String(rows(audit.caseLineage?.missingContractRecords, 1000).length)],
      ['Missing prior split decisions', String(rows(audit.caseLineage?.missingPriorReviewRecords, 1000).length)],
    ]),
    'A proposed contract is not acceptance. Each accepted decision supports only its exact recorded UI path and actor context.', '',
    '## Observed route and tab states', '',
    ...table(['Route key', 'Observations', 'Case linked observations', 'Case sources'],
      [...routeCounts].sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, String(value.observations), String(value.linked),
          list([...value.cases].sort(), 5)])),
    '### Recorded before and after route pairs', '',
    'These are interaction capture pairs. Same-route actions and changed routes need semantic review before a navigation or outcome claim is accepted.', '',
    ...table(['Before', 'After', 'Records', 'Evidence IDs'],
      [...pairs.values()].sort((a, b) => a.before.localeCompare(b.before) || a.after.localeCompare(b.after))
        .map((item) => [item.before, item.after, String(item.count), list(item.evidence, 3)])),
    '## Visible control leads', '',
    `Verified observations in bounded control scan: ${knownCount(control.observationsVerified)} of ${knownCount(control.observationsScanned)}. Same-route ambiguous interactions: ${knownCount(control.ambiguousInteractionCount)}. Attributed action receipts: ${knownCount(control.attributedAttemptCount)}. Unattributed action receipts: ${knownCount(control.unattributedAttemptCount)}. Unparsed captures: ${knownCount(control.unparsedCaptureCount)}. Verification failures: ${knownCount(control.failures?.count)}. Frontier truncated: ${mark(control.truncated || control.moreRoutes || control.moreControls)}.`, '',
    ...table(['Control-window field', 'Value'], [
      ['Source window truncated', control.sourceTruncated == null ? 'unknown' : mark(control.sourceTruncated)],
      ['Observation scan limit', knownCount(controlWindow.observationLimit)],
      ['Observations omitted at least', knownCount(controlWindow.observationsOmittedAtLeast)],
      ['Interaction scan limit', knownCount(controlWindow.interactionLimit)],
      ['Interactions omitted at least', knownCount(controlWindow.interactionsOmittedAtLeast)],
      ['Observed route states', knownCount(control.observedStateCount)],
      ['Routes with verified controls', knownCount(control.routeCount)],
      ['Observed states absent from verified control leads',
        knownCount(control.unrepresentedObservedStates?.count)],
      ['Receipts with endpoints outside the verified window',
        knownCount(control.outOfWindowInteractionCount)],
       ['Actions attributed to a visible control', knownCount(control.attributedAttemptCount)],
       ['Actions without a provable control match', knownCount(control.unattributedAttemptCount)],
      ['Newer evidence deferred', control.newerEvidenceDeferred == null ?
        'not applicable to live inventory' : mark(control.newerEvidenceDeferred)],
    ]),
    'Omitted receipts are coverage gaps, separate from failed artifact verification. Routes absent from verified control leads may have visible controls in older or unparsed captures.', '',
    ...table(['Observed route absent from verified leads'],
      omittedRoutes.map((key) => [route(key)])),
    ...table(['Out-of-window receipt', 'Missing endpoint evidence IDs'],
      omittedReceipts.map((item) => [record(item.evidenceId),
        list(rows(item.endpointEvidenceIds, 4).map(record), 4)])),
    'Control labels are omitted; keys, roles, risk hints and evidence IDs point to private captures. Shown leads are a bounded sample per route. A receipt proves only an attempted action; neither a risk hint nor a receipt proves effect, safety or completed workflow.', '',
    ...table(['Route', 'Visible controls', 'Shown leads', 'Attributed actions', 'Unattributed actions', 'Risk hints in shown leads', 'Sample truncated'],
      controlRoutes.map((item) => {
        const visible = rows(item.controls, 12);
        const risks = [...RISK].map((risk) => `${risk}:${visible.filter((lead) => lead.riskHint === risk).length}`);
        return [route(item.key), String(count(item.controlCount)), String(visible.length),
          String(count(item.attributedAttemptCount)), String(count(item.unattributedAttemptCount)),
          risks.join(', '), mark(item.controlsTruncated)];
      })),
    ...table(['Route', 'Control key', 'Role', 'Risk hint', 'Seen in', 'Action receipts', 'Receipt IDs'],
      controlRoutes.flatMap((item) => rows(item.controls, 12).map((lead) => [
        route(item.key), /^[a-f0-9]{20}$/.test(lead.key ?? '') ? lead.key : '[invalid key]',
        choice(lead.role, ROLE), choice(lead.riskHint, RISK),
        list(rows(lead.evidenceIds, 3).map(record), 3),
        String(count(lead.attemptedReceiptCount)),
        list(rows(lead.attemptedReceiptEvidenceIds, 5).map(record), 5),
      ]))),
    ...table(['Unattributed action receipt', 'Observed route'],
      rows(control.unattributedInteractions, 20).map((item) => [
        record(item.evidenceId), route(item.routeKey),
      ])),
    '## Evidence and review', '',
    ...table(['Evidence class', 'Recorded', 'Linked to cases', 'Unlinked'], [
      ['UI observations', String(observations.length), String(count(audit.linkedObservations)), String(count(audit.unlinkedObservations))],
      ['Interactions', String(interactions.length), String(count(audit.linkedInteractions)), String(count(audit.unlinkedInteractions))],
    ]),
    ...table(['Artifact status', 'Count'], Object.keys(artifactStatus).sort()
      .map((status) => [source(status), String(count(artifactStatus[status]))])),
    ...table(['Reference audit', 'Missing IDs'], [
      'missingCaseEvidence', 'incompleteObservationCaptures', 'missingInteractionReceipts',
      'missingArtifactRecords', 'missingClaimRecords',
    ].map((kind) => [kind, String(rows(audit.evidenceReferences?.[kind], 6000).length)])),
    ...table(['Claim standing', 'Count'], ['active', 'candidate', 'disputed', 'withdrawn']
      .map((standing) => [standing, String(count(inventory.claimStanding?.[standing]))])),
    ...table(['Reviewer decision', 'Count'], [
      ['Accepted by quest-reviewer', String(count(claimAudit.activeByReviewer))],
      ['Declined', String(count(claimAudit.declined))],
      ['Inconclusive', String(count(claimAudit.inconclusive))],
      ['Candidates remaining in export', String(count(claimAudit.candidatesRemaining))],
    ]),
    ...table(['Reviewed claim', 'Standing', 'Evidence refs', 'Recorded reviewer events'],
      claims.filter((item) => item.activeByReviewer || rows(item.reviewerEvents, 20).length)
        .slice(0, 100).map((item) => [record(item.id), source(item.standing),
          String(rows(item.evidenceRefs, 1000).length), String(rows(item.reviewerEvents, 20).length)])),
    ...table(['Decision', 'Claim', 'Outcome', 'Evidence verified', 'Evidence refs', 'Verification issue'],
      rows(data.reviewDecisions, 100).map((item) => [record(item.id), record(item.subject),
        source(item.outcome), mark(item.evidenceVerified), String(rows(item.evidenceRefs, 1000).length),
        source(item.verificationIssue ?? 'none')])),
    'A candidate is not an accepted map fact. An accepted observed claim does not reconcile a coverage case or prove server effects.', '',
    '## Evidence-reached graph', '',
    ...table(['Definition kind', 'Count'], ['features', 'screens', 'states', 'actions']
      .map((kind) => [kind, String(rows(data.definitions?.[kind], 1000).length)])),
    ...table(['Relation', 'Total', 'Shown', 'Omitted'], ['instanceOf', 'hasScreen', 'offers', 'leadsTo']
      .map((kind) => {
        const total = rows(data.graph?.[kind], 6000).length;
        return [kind, String(total), String(Math.min(total, 200)),
          String(Math.max(0, total - 200))];
      })),
    ...table(['Relation', 'From', 'To', 'Cause'], ['instanceOf', 'hasScreen', 'offers', 'leadsTo']
      .flatMap((kind) => rows(data.graph?.[kind], 200).map((edge) => [kind,
        record(edge.in), record(edge.out), edge.cause ? record(edge.cause) : '—']))),
    'The human table shows up to 200 edges per relation. Use the offline graph command for every exported evidence-reached relation. Relations are records, not inferred workflow effects or application-wide coverage.', '',
    '## Open questions and transport evidence', '',
    ...table(['Gap diagnostic', 'Value'], [
      ['Reported gaps', knownCount(gap.number)],
      ['Indexed diagnostics', knownCount(diagnosticRows?.length)],
      ['Scan complete', completeGapIndex ? 'yes' : 'no'],
      ['Pages read', knownCount(diagnostics?.pagesRead)],
      ['Snapshot changed', diagnostics?.snapshotChanged == null ? 'unknown' :
        mark(diagnostics.snapshotChanged)],
    ]),
    ...table(['Gap kind', 'Count'], rows(diagnostics?.byKind, 100)
      .map((item) => [gapKind(item.kind), knownCount(item.count)])),
    ...table(['Gap kind', 'Record ID', 'Reason code', 'Disposition', 'Would close it', 'Reason'],
      (diagnosticRows ?? rows(gap.sample, 20)).map((item) => [
        gapKind(item.kind), item.id ? record(item.id) : '—', source(item.reasonCode ?? 'unknown'),
        source(item.disposition ?? 'unknown'), safeNote(item.wouldCloseIt), safeNote(item.reason)])),
    completeGapIndex ? 'The diagnostic table includes every gap returned by the scoped reader.' :
      'Gap diagnostic index is incomplete or absent. The table may show only a sample.', '',
    ...(GAP_TRACE_GUIDANCE[renderer] ? [GAP_TRACE_GUIDANCE[renderer], ''] : []),
    ...table(['Proxy audit', 'Value'], [
      ['Status', source(network.status ?? 'unknown')],
      ['Verified metadata artifacts', String(count(network.verifiedArtifacts))],
      ['Browser identity correlation', 'not established'],
    ]),
    'Guest and other roles, populated account states, durable outcomes, application submission, enrollment, uploads, external sharing and payment completion require separate evidence. Proxy metadata cannot establish UI behavior or account identity.', '',
    '## Provenance', '',
    `The source is the private \`quest.black-box.handoff.v1\` JSON for \`${data.domain}\`. Its fingerprint was verified before rendering. Artifact SHA counts and missing-reference findings are included above; inspect the private capture files and independently compare an external coverage inventory before accepting broader claims.`, '',
  ];
  return lines.join('\n');
}

async function main() {
  if (process.argv.length !== 6 || process.argv[2] !== '--handoff' ||
      process.argv[4] !== '--out') {
    throw new Error('Usage: node map-report.mjs --handoff /private/handoff.json --out /private/map.md');
  }
  const input = await readFile(process.argv[3]);
  if (input.length > MAX_INPUT) throw new Error('Handoff exceeds the report input limit');
  const report = renderMapReport(JSON.parse(input.toString('utf8')));
  const destination = path.resolve(process.argv[5]);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, report, { mode: 0o600 });
  process.stdout.write(JSON.stringify({ destination, bytes: Buffer.byteLength(report),
    format: 'quest.black-box.map-report.v1' }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`Quest map report: ${error.message}\n`); process.exitCode = 1; });
}

