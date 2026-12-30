import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { renderMapReport, verifyHandoff } from '../map-report.mjs';

function fixture() {
  const body = {
    format: 'quest.black-box.handoff.v1', domain: 'fixture.example',
    origin: 'https://fixture.example', application: 'application:fixture',
    environment: 'environment:fixture', context: 'observation_context:fixture',
    scope: 'mapping_scope:fixture',
    boundary: { identity: 'unknown', completeness: 'not asserted' },
    inventory: {
      total: 1, counts: { reconciled: 0, observed_unmapped: 1 },
      checkMap: { number: 0, rulesChecked: 51 }, gaps: { number: 3,
        sample: [{ kind: 'candidate_claim', id: 'claim:presence' }] },
      claimStanding: { active: 0, candidate: 1 },
      cases: [{ id: 'coverage_case:entry', sourceId: 'home.amendments-empty',
        area: 'home', label: 'Private person secret@example.com',
        status: 'observed_unmapped', evidenceRefs: ['ui_observation:first',
          'interaction_occurrence:open'], mapRecords: [] }],
      frontier: { controls: { status: 'verified_leads', routeCount: 1,
        observationsScanned: 2, observationsVerified: 2,
        ambiguousInteractionCount: 1, attributedAttemptCount: 1,
        unattributedAttemptCount: 1,
        unattributedInteractions: [{ evidenceId: 'interaction_occurrence:legacy', routeKey: '/home' }],
        unparsedCaptureCount: 0, truncated: true,
        sourceTruncated: true, sourceWindow: { observationLimit: 160,
          observationsOmittedAtLeast: 18, interactionLimit: 160,
          interactionsOmittedAtLeast: 0 }, newerEvidenceDeferred: null,
        observedStateCount: 2, unrepresentedObservedStates: { count: 1,
          sample: ['/profile?tab=resume'], more: false },
        outOfWindowInteractionCount: 1, outOfWindowInteractions: { count: 1,
          sample: [{ evidenceId: 'interaction_occurrence:open',
            endpointEvidenceIds: ['ui_observation:old'],
            reason: 'endpoint_outside_verified_window' }] },
        failures: { count: 0 }, routes: [{ key: '/home', controlCount: 14,
          controlsTruncated: true, attributedAttemptCount: 1,
          unattributedAttemptCount: 1, controls: [{ key: 'a'.repeat(20),
            role: 'button', label: 'Private person secret@example.com',
            riskHint: 'unknown_effect', evidenceIds: ['ui_observation:first'],
             attemptedReceiptCount: 1,
             attemptedReceiptEvidenceIds: ['interaction_occurrence:open'] }] }] } },
    },
    definitions: { features: [], screens: [], states: [], actions: [] },
    graph: { instanceOf: [], hasScreen: [], offers: [], leadsTo: [] },
    observations: [{ id: 'ui_observation:first', routeKey: '/home', linkedToCase: true },
      { id: 'ui_observation:second', routeKey: '/profile?tab=resume', linkedToCase: false }],
    interactions: [{ id: 'interaction_occurrence:open', before: 'ui_observation:first',
      after: 'ui_observation:second', summary: 'Private person', linkedToCase: true }],
    captures: [], artifacts: [{ id: 'artifact:tree', status: 'verified',
      relativePath: 'private-person.snapshot.txt' }],
    claims: [{ id: 'claim:presence', standing: 'candidate', evidenceRefs: ['ui_observation:first'] }],
    reviewDecisions: [{ id: 'quest_review_decision:one', subject: 'claim:presence',
      outcome: 'inconclusive', reason: 'Private person secret@example.com',
      evidenceVerified: false, evidenceRefs: ['ui_observation:first'],
      verificationIssue: 'missing_quote' }],
    audit: { linkedObservations: 1, unlinkedObservations: 1,
      linkedInteractions: 1, unlinkedInteractions: 0,
      evidenceReferencesComplete: true, artifactStatus: { verified: 1 },
      independentReview: 'partial recorded claim review',
      claimReview: { activeByReviewer: 0, declined: 0, inconclusive: 1,
        candidatesRemaining: 1 }, networkEvidence: { status: 'no_scoped_metadata',
        verifiedArtifacts: 0 } },
  };
  return { ...body, fingerprintSha256: createHash('sha256')
    .update(JSON.stringify(body)).digest('hex') };
}

test('human report traces scoped cases and leads without private labels or raw captures', () => {
  const report = renderMapReport(fixture());
  assert.match(report, /home\.amendments-empty/);
  assert.match(report, /\/profile\?tab=resume/);
  assert.match(report, /unknown_effect/);
  assert.ok(report.includes('Actions attributed to a visible control | 1'));
  assert.ok(report.includes('Actions without a provable control match | 1'));
  assert.ok(report.includes('interaction_occurrence:legacy | /home'));
  assert.ok(report.includes('Action receipts | Receipt IDs'));
  assert.match(report, /Frontier truncated: yes/);
  assert.match(report, /Observations omitted at least \| 18/);
  assert.match(report, /Observed states absent from verified control leads \| 1/);
  assert.match(report, /Receipts with endpoints outside the verified window \| 1/);
  assert.match(report, /interaction_occurrence:open \| ui_observation:old/);
  assert.match(report, /not applicable to live inventory/);
  assert.match(report, /inconclusive/);
  assert.match(report, /coverage is not asserted/i);
  assert.doesNotMatch(report, /secret@example\.com|Private person|private-person\.snapshot/);
  assert.doesNotMatch(report, /missing_quote.*Private/);
});

test('modified or foreign handoff is refused before rendering', () => {
  const input = fixture();
  input.inventory.cases[0].status = 'reconciled';
  assert.throws(() => verifyHandoff(input), /fingerprint mismatch/);
  const other = fixture();
  other.origin = 'https://other.example';
  other.fingerprintSha256 = createHash('sha256')
    .update(JSON.stringify((({ fingerprintSha256, ...body }) => body)(other)))
    .digest('hex');
  assert.throws(() => renderMapReport(other), /Unexpected handoff origin/);
});

test('report shows superseded lineage without double counting its case source', () => {
  const handoff = fixture();
  handoff.inventory.total = 1;
  handoff.inventory.counts = { observed_unmapped: 1, superseded: 1 };
  handoff.inventory.cases[0].status = 'superseded';
  handoff.inventory.cases[0].supersededBy = 'quest_case_split:split_fixture';
  handoff.inventory.cases.push({
    ...handoff.inventory.cases[0], id: 'coverage_case:child',
    sourceId: 'home.amendments-empty.part_01_abcdef1234',
    status: 'observed_unmapped', derivedFrom: 'coverage_case:entry',
    supersededBy: null,
  });
  handoff.caseSplits = [{
    id: 'quest_case_split:split_fixture', parent: 'coverage_case:entry',
    children: ['coverage_case:child'],
    evidenceRefs: ['ui_observation:first', 'interaction_occurrence:open'],
    assignmentSha256: 'a'.repeat(64), priorReviewRefs: [],
  }];
  handoff.audit.caseLineage = { splitCount: 1, supersededParents: 1,
    derivedChildren: 1, missingSplitRecords: [], invalidSplitRecords: [],
    missingContractRecords: [], missingPriorReviewRecords: [] };
  handoff.caseContracts = [{ id: 'quest_case_contract:contract_fixture',
    caseId: 'coverage_case:child', statePath: [{ observationId: 'ui_observation:first' }],
    actionPath: [], evidenceRefs: ['ui_observation:first'],
    claimRefs: ['claim:presence'] }];
  handoff.caseContractReviews = [{ id: 'quest_case_contract_review:review_fixture',
    contractId: 'quest_case_contract:contract_fixture', outcome: 'inconclusive',
    evidenceRefs: ['ui_observation:first'], verificationIssue: 'overbroad_case' }];
  handoff.audit.caseReconciliation = { narrowPresenceReviewed: 0,
    multiEvidenceContractReviewed: 0, contractNeedsRevalidation: [] };
  const { fingerprintSha256: previous, ...body } = handoff;
  handoff.fingerprintSha256 = createHash('sha256')
    .update(JSON.stringify(body)).digest('hex');
  const report = renderMapReport(handoff);
  assert.match(report, /Superseded parent cases \| 1/);
  assert.match(report, /coverage_case:entry/);
  assert.match(report, /quest_case_split:split_fixture/);
  assert.match(report, /home\.amendments-empty\.part_01_abcdef1234/);
  assert.match(report, /Reviewed case splits/);
  assert.match(report, /Invalid split assignments \| 0/);
  assert.match(report, /Independent case contracts/);
  assert.match(report, /quest_case_contract_review:review_fixture/);
});

test('graph table discloses how many evidence relations are omitted from the human preview', () => {
  const handoff = fixture();
  handoff.graph.leadsTo = Array.from({ length: 201 }, () => ({
    in: 'ui_state:home', out: 'ui_state:details', cause: 'interaction_occurrence:open' }));
  const { fingerprintSha256: ignored, ...body } = handoff;
  handoff.fingerprintSha256 = createHash('sha256')
    .update(JSON.stringify(body)).digest('hex');
  const report = renderMapReport(handoff);
  assert.match(report, /\| leadsTo \| 201 \| 200 \| 1 \|/);
  assert.match(report, /offline graph command for every exported/);
});

test('report retains every scoped gap and stage blocker beyond the old preview', () => {
  const handoff = fixture();
  const items = Array.from({ length: 203 }, (_, index) => ({
    key: 'gap_' + index, kind: 'unclassified occurrence',
    id: 'interaction_occurrence:receipt_' + index,
    wouldCloseIt: 'A supported observed action classification',
    disposition: 'needs_review', reasonCode: 'review_pending',
    reason: 'Observed action lacks an independent decision',
  }));
  handoff.inventory.gaps.number = items.length;
  handoff.inventory.gapDiagnostics = { number: items.length,
    byKind: [{ kind: 'unclassified occurrence', count: items.length }],
    items, scannedComplete: true, pagesRead: 3, snapshotChanged: false };
  handoff.inventory.caseDiagnostics = {
    proposal: { scannedComplete: true, inspectionFailures: 0, eligible: [],
      blockedCases: [{ caseId: 'coverage_case:entry',
        caseSourceId: 'home.amendments-empty', blockers: ['claim_review_pending'] }] },
    contractReview: { scannedComplete: false, inspectionFailures: 1, eligible: [],
      blockedCases: [{ caseId: 'coverage_case:entry',
        caseSourceId: 'home.amendments-empty', blockers: ['input_inspection_failed'] }] },
  };
  const { fingerprintSha256: ignored, ...body } = handoff;
  handoff.fingerprintSha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const report = renderMapReport(handoff);
  assert.match(report, /Indexed diagnostics \| 203/);
  assert.match(report, /interaction_occurrence:receipt_202/);
  assert.match(report, /claim_review_pending/);
  assert.match(report, /input_inspection_failed/);
  assert.match(report, /contractReview \| no \| 1/);
});
