import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assembleHandoff, artifactManifest, caidoEvidenceAudit, exportHandoff } from '../export-handoff.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');

test('handoff export binds cases, observations, claims, and verified artifacts without page content', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quest-handoff-'));
  try {
    const job = path.join(root, 'job-abcd');
    await mkdir(job);
    const screenshot = path.join(job, 'first.png');
    const snapshot = path.join(job, 'first.snapshot.txt');
    const imageBytes = Buffer.from('private screenshot bytes');
    const treeBytes = Buffer.from('private accessibility tree and secret@example.com');
    await writeFile(screenshot, imageBytes);
    await writeFile(snapshot, treeBytes);
    const rows = {
      cases: [{ id: 'coverage_case:disc_entry', source_id: 'entry', area: 'profile',
        label: 'Location for secret@example.com', context: 'Unknown browser identity',
        status: 'observed_unmapped', observed_context: 'observation_context:disc_fixture',
        evidence_refs: ['ui_observation:map_first'], map_records: [] }],
      observations: [
        { id: 'ui_observation:map_first', source_id: 'job/first',
          address_shown: 'https://fixture.example/profile?tab=location&search=secret@example.com',
          observed_at: '2026-01-01T00:00:00Z' },
        { id: 'ui_observation:map_second', source_id: 'job/second',
          address_shown: 'https://fixture.example/learn/sensitive-person?token=hidden',
          observed_at: '2026-01-01T00:01:00Z' },
      ],
      interactions: [{ id: 'interaction_occurrence:map_action', source_id: 'job/open',
        summary: 'Open details', before: 'ui_observation:map_first', after: 'ui_observation:map_second',
        observed_at: '2026-01-01T00:00:30Z' }],
      captures: [
        { id: 'captured_in:map_first_image', in: 'ui_observation:map_first', out: 'artifact:map_image', position: 'screenshot' },
        { id: 'captured_in:map_first_tree', in: 'ui_observation:map_first', out: 'artifact:map_tree', position: 'accessibility snapshot' },
      ],
      artifacts: [
        { id: 'artifact:map_image', application: 'application:fixture', reference: screenshot, sha256: sha(imageBytes) },
        { id: 'artifact:map_tree', application: 'application:fixture', reference: snapshot, sha256: sha(treeBytes) },
      ],
      supports: [{ in: 'claim:map_presence', out: 'ui_observation:map_first' }],
      claims: [{ id: 'claim:map_presence', application: 'application:fixture',
        standing: 'candidate', basis: 'observed', source: 'app_explorer' }],
      covers: [{ id: 'covers:map_state', in: 'claim:map_presence', out: 'ui_state:map_first', values: ['existence'] }],
      features: [], screens: [{ id: 'screen:disc_entry', slug: 'entry', name: 'Entry' }],
      states: [{ id: 'ui_state:map_first', parent: 'screen:disc_entry', slug: 'location', name: 'Location' }],
      actions: [], hasScreen: [], offers: [], leadsTo: [],
    };
    const inventory = { counts: { observed_unmapped: 1 }, coverage: { ready: false },
      checkMap: { number: 0 }, gaps: { number: 3 }, claimStanding: { candidate: 1 },
      frontier: { stateCount: 2 } };
    const data = { origin: 'https://fixture.example', evidenceRoot: root,
      plan: { applicationId: 'fixture', environmentId: 'fixture', contextId: 'disc_fixture', scopeId: 'disc_fixture' },
      inventory, rows };
    const result = await assembleHandoff(data);
    assert.equal(result.inventory.total, 1);
    const directRows = structuredClone(rows);
    directRows.cases[0].evidence_refs = ['artifact:map_image'];
    const direct = await assembleHandoff({ ...data, rows: directRows });
    assert.deepEqual(direct.audit.evidenceReferences.missingCaseEvidence, []);
    const splitRows = structuredClone(rows);
    const parentRefs = ['ui_observation:map_first', 'ui_observation:map_second',
      'interaction_occurrence:map_action'];
    splitRows.cases[0].status = 'superseded';
    splitRows.cases[0].superseded_by = 'quest_case_split:split_fixture';
    splitRows.cases[0].evidence_refs = parentRefs;
    splitRows.cases.push({ ...splitRows.cases[0], id: 'coverage_case:disc_child_one',
      source_id: 'entry.part_01_abcdef12', status: 'observed_unmapped',
      evidence_refs: ['ui_observation:map_first'],
      derived_from: 'coverage_case:disc_entry', superseded_by: null });
    splitRows.cases.push({ ...splitRows.cases[0], id: 'coverage_case:disc_child_two',
      source_id: 'entry.part_02_abcdef12', status: 'observed_unmapped',
      evidence_refs: ['ui_observation:map_second', 'interaction_occurrence:map_action'],
      derived_from: 'coverage_case:disc_entry', superseded_by: null });
    splitRows.caseSplits = [{ id: 'quest_case_split:split_fixture',
      application: 'application:fixture', scope: 'mapping_scope:disc_fixture',
      context: 'observation_context:disc_fixture',
      parent: 'coverage_case:disc_entry',
      children: ['coverage_case:disc_child_one', 'coverage_case:disc_child_two'],
      evidence_refs: parentRefs,
      assignments: [
        { childId: 'coverage_case:disc_child_one', sourceId: 'entry.part_01_abcdef12',
          kind: 'path', observationIds: ['ui_observation:map_first'],
          interactionIds: [], evidenceIds: ['ui_observation:map_first'] },
        { childId: 'coverage_case:disc_child_two', sourceId: 'entry.part_02_abcdef12',
          kind: 'residual', observationIds: [], interactionIds: [],
          evidenceIds: ['ui_observation:map_second', 'interaction_occurrence:map_action'] },
      ],
      parent_evidence_sha256: sha('parent'), assignment_sha256: sha('assignment'),
      verified_artifact_sha256: sha('verified'), request_sha256: sha('request'),
      prior_review_refs: ['quest_case_contract_review:review_fixture'],
      reason: 'Verified partition of observed route and action.',
      reviewer: 'quest-split-reviewer', recorded_at: '2026-12-29T12:01:00Z' }];
    splitRows.caseContracts = [{ id: 'quest_case_contract:contract_fixture',
      application: 'application:fixture', scope: 'mapping_scope:disc_fixture',
      context: 'observation_context:disc_fixture',
      coverage_case: 'coverage_case:disc_entry', source_id: 'entry',
      proposal: { title: 'State for secret@example.com',
        boundary: 'Only the visible state in this captured context.',
        states: [{ observationId: 'ui_observation:map_first',
          stateId: 'ui_state:map_first', claimId: 'claim:map_presence' }],
        actions: [] }, proposal_sha256: sha('proposal'),
      evidence_refs: ['ui_observation:map_first'],
      claim_refs: ['claim:map_presence'], proposed_at: '2026-12-29T12:00:00Z' }];
    splitRows.caseContractReviews = [{
      id: 'quest_case_contract_review:review_fixture',
      application: 'application:fixture', scope: 'mapping_scope:disc_fixture',
      context: 'observation_context:disc_fixture',
      coverage_case: 'coverage_case:disc_entry',
      contract: 'quest_case_contract:contract_fixture',
      proposal_sha256: sha('proposal'), outcome: 'inconclusive',
      reason: 'Private secret@example.com needs a narrower case.',
      evidence_refs: ['ui_observation:map_first'],
      claim_refs: ['claim:map_presence'], map_records: [],
      verification_issue: 'overbroad_case', reviewer: 'quest-case-reviewer',
      recorded_at: '2026-12-29T12:00:30Z' }];
    const splitExport = await assembleHandoff({ ...data, rows: splitRows,
      inventory: { ...inventory, total: 2,
        counts: { observed_unmapped: 2, superseded: 1 } } });
    assert.equal(splitExport.inventory.total, 2);
    assert.equal(splitExport.inventory.recordsTotal, 3);
    assert.equal(splitExport.audit.caseLineage.splitCount, 1);
    assert.equal(splitExport.caseContracts[0].title, 'State for [email]');
    assert.equal(splitExport.caseContractReviews[0].reason,
      'Private [email] needs a narrower case.');
    assert.deepEqual(splitExport.audit.caseLineage.missingPriorReviewRecords, []);
    assert.deepEqual(splitExport.audit.caseLineage.invalidSplitRecords, []);
    assert.deepEqual(splitExport.audit.caseLineage.missingSplitRecords, []);
    assert.equal(splitExport.inventory.cases.find((item) =>
      item.id === 'coverage_case:disc_entry').supersededBy,
      'quest_case_split:split_fixture');
    assert.equal(splitExport.inventory.cases.find((item) =>
      item.id === 'coverage_case:disc_child_one').derivedFrom,
      'coverage_case:disc_entry');
    assert.equal(result.inventory.cases[0].label, 'Location for [email]');
    assert.equal(result.observations[0].routeKey, '/profile?tab=location');
    assert.match(result.observations[1].routeKey, /^\/learn\/:path_[a-f0-9]{10}$/);
    assert.equal(result.audit.unlinkedObservations, 1);
    assert.equal(result.audit.unlinkedInteractions, 1);
    assert.equal(result.claims[0].standing, 'candidate');
    assert.deepEqual(result.artifacts.map((item) => item.status), ['verified', 'verified']);
    assert.equal(result.audit.independentReview, 'no recorded claim review');
    assert.equal(result.audit.claimReview.activeByReviewer, 0);
    assert.equal(result.audit.evidenceReferencesComplete, false);
    assert.deepEqual(result.audit.evidenceReferences, {
      missingCaseEvidence: [],
      incompleteObservationCaptures: ['ui_observation:map_second'],
      missingInteractionReceipts: ['interaction_occurrence:map_action'],
      missingArtifactRecords: [],
      missingClaimRecords: [],
    });
    assert.equal((await assembleHandoff(data)).fingerprintSha256, result.fingerprintSha256);
    const encoded = JSON.stringify(result);
    assert.equal(encoded.includes('secret@example.com'), false);
    assert.equal(encoded.includes('sensitive-person'), false);
    assert.equal(encoded.includes('private screenshot bytes'), false);
    rows.claims[0].standing = 'active';
    rows.claims[0].history = [{ from: 'candidate', to: 'active',
      reason: 'Verified visible location for secret@example.com',
      by: { source: 'app_explorer', name: 'quest-reviewer' },
      at: '2026-12-29T12:00:00.000Z' }];
    inventory.frontier.controls = { status: 'verified_leads', routeCount: 1,
      routes: [{ key: '/profile?tab=location', controlCount: 1,
        capturesWithoutParsedControls: 0, controlsTruncated: false,
        attributedAttemptCount: 1, unattributedAttemptCount: 1,
        unattributedInteractionEvidenceIds: ['interaction_occurrence:map_legacy'],
        controls: [{ key: 'a'.repeat(20), role: 'button',
          label: 'Edit secret@example.com', disabled: false,
          riskHint: 'unknown_effect', evidenceIds: ['ui_observation:map_first'],
          attemptedReceiptCount: 1,
          attemptedReceiptEvidenceIds: ['interaction_occurrence:map_action'] }] }],
      attributedAttemptCount: 1, unattributedAttemptCount: 1,
      unattributedInteractions: [{ evidenceId: 'interaction_occurrence:map_legacy',
        routeKey: '/profile?tab=location',
        reason: 'control_not_attributable_from_before_capture' }],
      ambiguousInteractions: [], failures: { count: 0, sample: [] },
      observationsScanned: 1, observationsVerified: 1,
      sourceTruncated: true, sourceWindow: { observationLimit: 160,
        observationsOmittedAtLeast: 18, interactionLimit: 160,
        interactionsOmittedAtLeast: 0 }, snapshotCutoff: null,
      newerEvidenceDeferred: null, observedStateCount: 2,
      unrepresentedObservedStates: { count: 1,
        sample: ['/learn/:path_' + sha('/learn/sensitive-person').slice(0, 10)], more: false },
      outOfWindowInteractionCount: 1, outOfWindowInteractions: { count: 1,
        sample: [{ evidenceId: 'interaction_occurrence:map_action',
          endpointEvidenceIds: ['ui_observation:map_second'],
          reason: 'endpoint_outside_verified_window' }] },
      unparsedCaptureCount: 0, parsingIncomplete: false, truncated: true };
    rows.reviewDecisions = [{ id: 'quest_review_decision:review_fixture',
      application: 'application:fixture', scope: 'mapping_scope:disc_fixture',
      context: 'observation_context:disc_fixture', subject: 'claim:map_presence',
      outcome: 'inconclusive', reason: 'Could not verify secret@example.com from this capture.',
      evidence_refs: ['ui_observation:map_first'], evidence_verified: false,
      verification_issue: 'structural_review_incomplete',
      review_job_id: 'quest_review_fixture', reviewer: 'quest-reviewer',
      recorded_at: '2026-12-29T11:00:00.000Z' }];
    const reviewed = await assembleHandoff(data);
    assert.equal(reviewed.audit.independentReview, 'partial recorded claim review');
    assert.equal(reviewed.audit.claimReview.inconclusive, 1);
    assert.equal(reviewed.reviewDecisions[0].reason,
      'Could not verify [email] from this capture.');
    assert.deepEqual(reviewed.audit.claimReview.missingDecisionEvidence, []);
    assert.equal(reviewed.audit.claimReview.activeByReviewer, 1);
    assert.equal(reviewed.audit.claimReview.recordedReviewerEvents, 1);
    assert.equal(reviewed.claims[0].reviewerEvents[0].reason,
      'Verified visible location for [email]');
    assert.equal(reviewed.inventory.frontier.controls.routes[0].controls[0].label,
      'Edit [email]');
    assert.equal(reviewed.inventory.frontier.controls.attributedAttemptCount, 1);
    assert.equal(reviewed.inventory.frontier.controls.unattributedAttemptCount, 1);
    assert.equal(reviewed.inventory.frontier.controls.routes[0].controls[0].attemptedReceiptCount, 1);
    assert.deepEqual(reviewed.inventory.frontier.controls.routes[0].controls[0].attemptedReceiptEvidenceIds,
      ['interaction_occurrence:map_action']);
    assert.equal(reviewed.inventory.frontier.controls.unattributedInteractions[0].evidenceId,
      'interaction_occurrence:map_legacy');
    assert.equal(reviewed.inventory.frontier.controls.sourceTruncated, true);
    assert.deepEqual(reviewed.inventory.frontier.controls.sourceWindow, {
      observationLimit: 160, observationsOmittedAtLeast: 18,
      interactionLimit: 160, interactionsOmittedAtLeast: 0 });
    assert.equal(reviewed.inventory.frontier.controls.observedStateCount, 2);
    assert.equal(reviewed.inventory.frontier.controls.unrepresentedObservedStates.count, 1);
    assert.equal(reviewed.inventory.frontier.controls.outOfWindowInteractionCount, 1);
    assert.deepEqual(reviewed.inventory.frontier.controls.outOfWindowInteractions.sample[0], {
      evidenceId: 'interaction_occurrence:map_action',
      endpointEvidenceIds: ['ui_observation:map_second'],
      reason: 'endpoint_outside_verified_window',
    });
    assert.equal(reviewed.inventory.frontier.controls.failures.count, 0);
    assert.equal(JSON.stringify(reviewed).includes('secret@example.com'), false);
    // A narrow case contract is exported, with a separate stale-evidence audit.
    delete rows.reviewDecisions;
    const presenceId = 'claim:map_presence_' + 'a'.repeat(24);
    rows.claims[0].id = presenceId;
    rows.supports[0].in = presenceId;
    rows.covers[0].in = presenceId;
    rows.covers.push({ id: 'covers:map_classification', in: presenceId,
      out: 'instance_of:map_first', values: ['existence'] });
    rows.instanceOf = [{ id: 'instance_of:map_first',
      in: 'ui_observation:map_first', out: 'ui_state:map_first' }];
    rows.cases[0].status = 'reconciled';
    rows.cases[0].map_records = ['ui_state:map_first', 'instance_of:map_first'];
    rows.cases[0].reviewer = 'quest-case-reviewer';
    rows.cases[0].reason = 'Observed presence of Location for secret@example.com in this capture.';
    rows.cases[0].checked_at = '2026-12-29T12:01:00.000Z';
    const reconciled = await assembleHandoff(data);
    assert.equal(reconciled.inventory.cases[0].reviewer, 'quest-case-reviewer');
    assert.equal(reconciled.inventory.cases[0].reason,
      'Observed presence of Location for [email] in this capture.');
    assert.equal(reconciled.inventory.cases[0].checkedAt,
      '2026-12-29T12:01:00.000Z');
    assert.equal(reconciled.audit.caseReconciliation.narrowPresenceReviewed, 1);
    assert.deepEqual(reconciled.audit.caseReconciliation.needsRevalidation, []);
    rows.claims[0].standing = 'candidate';
    const stale = await assembleHandoff(data);
    assert.deepEqual(stale.audit.caseReconciliation.needsRevalidation,
      ['coverage_case:disc_entry']);
    rows.cases[0].status = 'observed_unmapped';
    rows.cases[0].map_records = [];
    delete rows.cases[0].reviewer;
    delete rows.cases[0].reason;
    delete rows.cases[0].checked_at;
    delete rows.claims[0].history;
    delete rows.reviewDecisions;
    delete inventory.frontier.controls;
    rows.captures.push({ id: 'captured_in:map_missing', in: 'interaction_occurrence:map_action',
      out: 'artifact:map_missing', position: 1 });
    rows.supports.push({ in: 'claim:map_missing', out: 'ui_observation:map_first' });
    rows.cases[0].evidence_refs.push('ui_observation:map_absent');
    const dangling = await assembleHandoff(data);
    assert.deepEqual(dangling.audit.evidenceReferences.missingArtifactRecords, ['artifact:map_missing']);
    assert.deepEqual(dangling.audit.evidenceReferences.missingClaimRecords, ['claim:map_missing']);
    assert.deepEqual(dangling.audit.evidenceReferences.missingCaseEvidence, ['ui_observation:map_absent']);
    await writeFile(screenshot, 'changed bytes');
    const changed = await artifactManifest(rows.artifacts, rows.captures, root);
    assert.equal(changed.find((item) => item.id === 'artifact:map_image').status, 'hash_mismatch');
    rows.artifacts[0].sha256 = null;
    const missingDigest = await artifactManifest(rows.artifacts, rows.captures, root);
    assert.equal(missingDigest.find((item) => item.id === 'artifact:map_image').status, 'missing_digest');
    rows.artifacts[0].reference = '/etc/passwd';
    const outside = await artifactManifest(rows.artifacts, rows.captures, root);
    assert.equal(outside.find((item) => item.id === 'artifact:map_image').status,
      'outside_root_or_unsafe_path');
    assert.equal(outside.find((item) => item.id === 'artifact:map_image').relativePath, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('proxy metadata audit verifies exact origin and keeps transport leads separate', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quest-caido-export-'));
  try {
    const filename = path.join(root, 'redacted.json');
    const metadata = {
      format: 'quest-caido-metadata-v1', origin: 'https://fixture.example',
      rawOmitted: true, caidoRequestId: '123', observedAt: '2026-01-01T00:00:00Z',
      method: 'GET', status: 200, pathShape: '/:segment',
    };
    const bytes = Buffer.from(JSON.stringify(metadata) + '\n');
    await writeFile(filename, bytes);
    const artifacts = [{ id: 'artifact:caido_123', application: 'application:fixture',
      source: 'caido', artifact_type: 'traffic metadata',
      reference: filename, sha256: sha(bytes) }];
    const empty = await caidoEvidenceAudit([], root, 'https://fixture.example', false);
    assert.equal(empty.status, 'no_scoped_metadata');
    assert.equal(empty.browserCorrelation, 'not established');
    const good = await caidoEvidenceAudit(artifacts, root, 'https://fixture.example', true);
    assert.equal(good.status, 'metadata_only');
    assert.equal(good.verifiedArtifacts, 1);
    assert.equal(good.sample[0].pathShape, '/:segment');
    assert.equal(good.sample[0].relativePath, 'redacted.json');
    assert.equal(JSON.stringify(good).includes('private request body'), false);
    const foreign = await caidoEvidenceAudit(artifacts, root, 'https://other.example');
    assert.equal(foreign.status, 'unverified_metadata');
    assert.equal(foreign.artifactStatus.invalid_or_changed_metadata, 1);
    await writeFile(filename, 'changed');
    const changed = await caidoEvidenceAudit(artifacts, root, 'https://fixture.example');
    assert.equal(changed.status, 'unverified_metadata');
    assert.equal(changed.artifactStatus.hash_mismatch, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('export passes a string SurrealDB URL to stage queue readers', async () => {
  const operator = {
    surreal: { url: 'http://127.0.0.1:8000', namespace: 'test', database: 'test',
      username: 'test', password: 'test', fetchImpl: async () => ({
        ok: true, json: async () => [{ status: 'OK', result: [] }],
      }) },
    browser: { evidenceRoot: os.tmpdir() },
  };
  const plan = { applicationId: 'fixture', environmentId: 'fixture',
    contextId: 'fixture', scopeId: 'fixture', bootstrapNeeded: false };
  const checkedQueue = async (config, domain, receivedPlan) => {
    assert.equal(domain, 'fixture.example');
    assert.equal(receivedPlan, plan);
    assert.equal(typeof config.url, 'string');
    assert.equal(new URL('sql', config.url.endsWith('/') ? config.url : config.url + '/').pathname, '/sql');
    return { domain, eligible: [], blockedCounts: {}, blockedCases: [],
      scannedComplete: true, inspectionFailures: 0 };
  };
  const result = await exportHandoff(operator, 'fixture.example', {
    resolveScope: async () => plan,
    inventoryReader: async () => ({ total: 0, counts: {}, coverage: {},
      gaps: { number: 0, sample: [] }, checkMap: {}, claimStanding: {}, frontier: {} }),
    gapReader: async () => ({ number: 0, items: [], byKind: [], scannedComplete: true }),
    proposalQueueReader: checkedQueue, contractQueueReader: checkedQueue,
  });
  assert.equal(result.format, 'quest.black-box.handoff.v1');
  assert.equal(result.inventory.caseDiagnostics.proposal.scannedComplete, true);
  assert.equal(result.inventory.caseDiagnostics.contractReview.scannedComplete, true);
  assert.equal(result.inventory.gapDiagnostics.scannedComplete, true);
  assert.deepEqual(result.inventory.gapDiagnostics.items, []);
});
