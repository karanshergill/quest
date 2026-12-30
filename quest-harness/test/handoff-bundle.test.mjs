import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHandoffBundle, verifyHandoffBundle, traceBundleRecord,
  bundleRecordIndex, bundleControlCoverage, bundleGraph, bundleGapDiagnostics } from '../handoff-bundle.mjs';
import { renderMapReport, REPORT_RENDERER } from '../map-report.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const at = '2026-01-01T00:00:00.000Z';

function handoff(root, image, snapshot) {
  const body = {
    format: 'quest.black-box.handoff.v1', domain: 'fixture.example',
    origin: 'https://fixture.example', application: 'application:fixture',
    environment: 'environment:fixture', context: 'observation_context:fixture',
    scope: 'mapping_scope:fixture',
    boundary: { identity: 'unknown unless independently verified',
      otherRoles: 'not observed', completeness: 'not asserted' },
    inventory: { total: 1, counts: { observed_unmapped: 1 },
      checkMap: { number: 0, rulesChecked: 51 },
      gaps: { number: 2, sample: [{ kind: 'unmapped', id: 'coverage_case:entry' }] },
      claimStanding: { candidate: 1 },
      cases: [{ id: 'coverage_case:entry', sourceId: 'home.unknown', area: 'home',
        label: 'Private person secret@example.com', status: 'observed_unmapped',
        evidenceRefs: ['ui_observation:first'], mapRecords: [] }], frontier: {} },
    definitions: { features: [{ id: 'feature:home', name: 'Home' }],
      screens: [], states: [], actions: [] },
    graph: { instanceOf: [], hasScreen: [], offers: [], leadsTo: [] },
    observations: [{ id: 'ui_observation:first', sourceId: '[long value]/first',
      routeKey: '/home', observedAt: at, linkedToCase: true }], interactions: [],
    captures: [{ id: 'captured_in:image', in: 'ui_observation:first',
      out: 'artifact:image', position: 'screenshot', content: { sha256: sha(image) } },
    { id: 'captured_in:tree', in: 'ui_observation:first', out: 'artifact:tree',
      position: 'accessibility snapshot', content: null }],
    artifacts: [{ id: 'artifact:image', relativePath: 'job/first.png',
      expectedSha256: sha(image), actualSha256: sha(image), status: 'verified' },
    { id: 'artifact:tree', relativePath: 'job/first.snapshot.txt',
      expectedSha256: sha(snapshot), actualSha256: sha(snapshot), status: 'verified' }],
    claims: [{ id: 'claim:presence', standing: 'candidate',
      evidenceRefs: ['ui_observation:first'] }], reviewDecisions: [],
    audit: { artifactStatus: { verified: 2 }, evidenceReferencesComplete: true,
      linkedObservations: 1, unlinkedObservations: 0,
      linkedInteractions: 0, unlinkedInteractions: 0,
      independentReview: 'no recorded claim review',
      claimReview: { activeByReviewer: 0, candidatesRemaining: 1 },
      networkEvidence: { status: 'no_scoped_metadata', sample: [] } },
  };
  return { ...body, fingerprintSha256: sha(Buffer.from(JSON.stringify(body))) };
}

async function fixture({ tree = null } = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), 'quest-bundle-'));
  const root = path.join(temp, 'evidence');
  const job = path.join(root, 'job');
  await mkdir(job, { recursive: true, mode: 0o700 });
  const image = Buffer.from('synthetic screenshot bytes');
  const snapshot = Buffer.from(tree ?? 'button "Private person secret@example.com"\nlink "Next"\n');
  const imagePath = path.join(job, 'first.png');
  const snapshotPath = path.join(job, 'first.snapshot.txt');
  await writeFile(imagePath, image, { mode: 0o600 });
  await writeFile(snapshotPath, snapshot, { mode: 0o600 });
  await writeFile(path.join(job, 'first.json'), JSON.stringify({
    sourceId: 'first', url: 'https://fixture.example/home', capturedAt: at,
    screenshotPath: imagePath, screenshotSha256: sha(image),
    snapshotPath, snapshotSha256: sha(snapshot), browserBackend: 'interceptor',
  }), { mode: 0o600 });
  return { temp, root, image, snapshot, handoff: handoff(root, image, snapshot),
    destination: path.join(temp, 'private.bundle.gz') };
}

test('blind reviewer verifies exact captures, graph, boundaries, and uncertainty without the browser or source directory', async () => {
  const fx = await fixture();
  try {
    const made = await createHandoffBundle({ handoff: fx.handoff, evidenceRoot: fx.root,
      destination: fx.destination, domain: 'fixture.example' });
    assert.equal(made.manifest.artifactCount, 2);
    assert.equal(made.manifest.sidecarCount, 1);
    assert.equal(made.manifest.captureLinksWithoutDigest, 1);
    assert.equal((await stat(fx.destination)).mode & 0o777, 0o600);
    await rm(fx.root, { recursive: true });
    const review = await verifyHandoffBundle(fx.destination);
    assert.equal(review.manifest.completeness, 'not asserted');
    assert.equal(review.handoff.inventory.cases[0].status, 'observed_unmapped');
    assert.equal(review.handoff.claims[0].standing, 'candidate');
    assert.equal(review.handoff.definitions.features[0].id, 'feature:home');
    assert.equal(review.handoff.boundary.otherRoles, 'not observed');
    assert.deepEqual(Buffer.from(review.assets.get('artifact:tree').bytes, 'base64'), fx.snapshot);
    assert.deepEqual(review.manifest.roleOutlines[0].roles, { button: 1, link: 1 });
    assert.equal(bundleRecordIndex(review).claims[0].id, 'claim:presence');
    assert.equal(bundleControlCoverage(review).controlCount, 2);
    assert.equal(bundleControlCoverage(review).truncated, false);
    assert.ok(bundleControlCoverage(review).controls.every((item) => item.status === 'seen_only'));
    assert.doesNotMatch(JSON.stringify(bundleControlCoverage(review)), /Private person|secret@example/);
    const trace = traceBundleRecord(review, 'claim:presence');
    assert.equal(trace.evidence[0].captures[1].artifactId, 'artifact:tree');
    assert.equal(trace.status, 'candidate');
    assert.throws(() => traceBundleRecord(review, 'claim:missing'), /Unknown/);
    assert.doesNotMatch(review.report, /Private person|secret@example\.com/);
    assert.match(review.report, /Coverage is not asserted/);
    const original = JSON.parse(gunzipSync(await readFile(fx.destination)).toString('utf8'));
    original.assets.find((item) => item.id === 'artifact:tree').bytes = Buffer.from('tampered').toString('base64');
    const modified = path.join(fx.temp, 'modified.bundle.gz');
    await writeFile(modified, gzipSync(Buffer.from(JSON.stringify(original))));
    await assert.rejects(verifyHandoffBundle(modified), /SHA-256 verification/);
  } finally { await rm(fx.temp, { recursive: true, force: true }); }
});

test('blind reviewer reconstructs a two-state action and open blocker from the bundle alone', async () => {
  const fx = await fixture({ tree: '[e1] link "Next"\n' });
  try {
    const atAction = '2026-01-01T00:00:01.000Z';
    const atAfter = '2026-01-01T00:00:02.000Z';
    const image = Buffer.from('synthetic second screenshot');
    const snapshot = Buffer.from('heading "Details"\n');
    const receipt = Buffer.from(JSON.stringify({ status: 'performed', action: 'click',
      interactionId: 'next', beforeSourceId: 'first', selector: 'ref:e1',
      url: 'https://fixture.example/home', resultUrl: 'https://fixture.example/details',
      performedAt: atAction }));
    const job = path.join(fx.root, 'job');
    const imagePath = path.join(job, 'second.png');
    const snapshotPath = path.join(job, 'second.snapshot.txt');
    await writeFile(imagePath, image, { mode: 0o600 });
    await writeFile(snapshotPath, snapshot, { mode: 0o600 });
    await writeFile(path.join(job, 'second.json'), JSON.stringify({
      sourceId: 'second', url: 'https://fixture.example/details', capturedAt: atAfter,
      screenshotPath: imagePath, screenshotSha256: sha(image),
      snapshotPath, snapshotSha256: sha(snapshot), browserBackend: 'interceptor',
    }), { mode: 0o600 });
    await writeFile(path.join(job, 'next.interaction.json'), receipt, { mode: 0o600 });
    fx.handoff.inventory.cases[0].reason = 'Awaiting independent case review';
    fx.handoff.inventory.gaps = { number: 1, sample: [] };
    fx.handoff.inventory.gapDiagnostics = { number: 1,
      byKind: [{ kind: 'unclassified occurrence', count: 1 }],
      items: [{ key: 'gap_next', kind: 'unclassified occurrence',
        id: 'interaction_occurrence:next', reasonCode: 'review_pending',
        disposition: 'needs_review', reason: 'Action classification is awaiting review',
        wouldCloseIt: 'Independent supported classification of recorded action' }],
      scannedComplete: true, pagesRead: 1, snapshotChanged: false };
    fx.handoff.inventory.caseDiagnostics = {
      proposal: { scannedComplete: true, inspectionFailures: 0, eligible: [],
        blockedCases: [{ caseId: 'coverage_case:entry', caseSourceId: 'home.unknown',
          blockers: ['claim_review_pending'] }] },
      contractReview: { scannedComplete: false, inspectionFailures: 1, eligible: [],
        blockedCases: [{ caseId: 'coverage_case:entry', caseSourceId: 'home.unknown',
          blockers: ['input_inspection_failed'] }] },
    };
    fx.handoff.inventory.cases[0].context = 'current account';
    fx.handoff.inventory.cases[0].evidenceRefs =
      ['ui_observation:second', 'interaction_occurrence:next', 'ui_observation:first'];
    fx.handoff.observations.push({ id: 'ui_observation:second', sourceId: 'job/second',
      routeKey: '/details', observedAt: atAfter, linkedToCase: true });
    fx.handoff.interactions.push({ id: 'interaction_occurrence:next', sourceId: 'job/next',
      summary: 'Click Next', before: 'ui_observation:first', after: 'ui_observation:second',
      observedAt: atAction, linkedToCase: true });
    fx.handoff.captures.push(
      { id: 'captured_in:image2', in: 'ui_observation:second',
        out: 'artifact:image2', position: 'screenshot', content: { sha256: sha(image) } },
      { id: 'captured_in:tree2', in: 'ui_observation:second',
        out: 'artifact:tree2', position: 'accessibility snapshot', content: { sha256: sha(snapshot) } },
      { id: 'captured_in:receipt', in: 'interaction_occurrence:next',
        out: 'artifact:receipt', position: '1', content: { sha256: sha(receipt) } });
    fx.handoff.artifacts.push(
      { id: 'artifact:image2', relativePath: 'job/second.png',
        expectedSha256: sha(image), actualSha256: sha(image), status: 'verified' },
      { id: 'artifact:tree2', relativePath: 'job/second.snapshot.txt',
        expectedSha256: sha(snapshot), actualSha256: sha(snapshot), status: 'verified' },
      { id: 'artifact:receipt', relativePath: 'job/next.interaction.json',
        expectedSha256: sha(receipt), actualSha256: sha(receipt), status: 'verified' });
    fx.handoff.graph.leadsTo.push({ in: 'ui_state:home', out: 'ui_state:details',
      cause: 'interaction_occurrence:next' });
    fx.handoff.audit.artifactStatus.verified = 5;
    fx.handoff.audit.linkedObservations = 2;
    fx.handoff.audit.linkedInteractions = 1;
    const { fingerprintSha256: ignored, ...body } = fx.handoff;
    fx.handoff.fingerprintSha256 = sha(Buffer.from(JSON.stringify(body)));
    await createHandoffBundle({ handoff: fx.handoff, evidenceRoot: fx.root,
      destination: fx.destination, domain: 'fixture.example' });
    await rm(fx.root, { recursive: true });
    const review = await verifyHandoffBundle(fx.destination);
    const trace = traceBundleRecord(review, 'coverage_case:entry');
    assert.deepEqual(trace.timeline.map((item) => item.id),
      ['ui_observation:first', 'interaction_occurrence:next', 'ui_observation:second']);
    assert.equal(trace.timeline[1].beforeRouteKey, '/home');
    assert.equal(trace.timeline[1].afterRouteKey, '/details');
    assert.equal(trace.timeline[1].actionSummary, 'Click Next');
    assert.equal(trace.caseSummary.reason, 'Awaiting independent case review');
    assert.deepEqual(trace.blockerCertificate.proposal.blockers, ['claim_review_pending']);
    assert.deepEqual(trace.blockerCertificate.contractReview.blockers,
      ['input_inspection_failed']);
    assert.equal(trace.blockerCertificate.contractReview.scannedComplete, false);
    assert.equal(bundleGapDiagnostics(review).indexed, 1);
    assert.equal(bundleGapDiagnostics(review).items[0].id, 'interaction_occurrence:next');
    const actionTrace = traceBundleRecord(review, 'interaction_occurrence:next');
    assert.equal(actionTrace.kind, 'interaction');
    assert.equal(actionTrace.evidence[0].captures[0].artifactId, 'artifact:receipt');
    assert.deepEqual(actionTrace.evidence[0].endpoints.map((item) => item.routeKey),
      ['/home', '/details']);
    assert.equal(actionTrace.evidence[0].endpoints[1].captures[1].artifactId, 'artifact:tree2');
    assert.deepEqual(actionTrace.linkedCases.map((item) => item.id), ['coverage_case:entry']);
    assert.equal(actionTrace.relatedGaps[0].reasonCode, 'review_pending');
    const observationTrace = traceBundleRecord(review, 'ui_observation:first');
    assert.equal(observationTrace.kind, 'observation');
    assert.equal(observationTrace.evidence[0].captures[1].artifactId, 'artifact:tree');
    assert.deepEqual(observationTrace.linkedClaims.map((item) => item.id), ['claim:presence']);
    assert.deepEqual(observationTrace.linkedCases.map((item) => item.id), ['coverage_case:entry']);
    const cliGaps = JSON.parse(execFileSync(process.execPath,
      [fileURLToPath(new URL('../handoff-bundle.mjs', import.meta.url)),
        'gaps', '--bundle', fx.destination], { encoding: 'utf8' }));
    assert.equal(cliGaps.indexed, 1);
    assert.equal(cliGaps.items[0].id, 'interaction_occurrence:next');
    const cliTrace = JSON.parse(execFileSync(process.execPath,
      [fileURLToPath(new URL('../handoff-bundle.mjs', import.meta.url)),
        'trace', '--bundle', fx.destination, '--id', cliGaps.items[0].id], { encoding: 'utf8' }));
    assert.equal(cliTrace.relatedGaps[0].key, 'gap_next');
    assert.match(review.report, /unclassified occurrence/);
    assert.match(review.report, /handoff-bundle\.mjs trace --bundle/);
    assert.equal(trace.boundaries.identity, 'unknown unless independently verified');
    assert.deepEqual(bundleRecordIndex(review).cases[0].routes, ['/details', '/home']);
    assert.equal(bundleGraph(review).counts.leadsTo, 1);
    assert.equal(review.manifest.completeness, 'not asserted');
  } finally { await rm(fx.temp, { recursive: true, force: true }); }
});

test('a diagnostic-only ID has an explicit blocker trace without invented evidence', async () => {
  const fx = await fixture();
  const missingId = 'ui_observation:coverage_global_notifications';
  try {
    fx.handoff.inventory.gaps = { number: 1, sample: [] };
    fx.handoff.inventory.gapDiagnostics = { number: 1,
      byKind: [{ kind: 'unclassified occurrence', count: 1 }],
      items: [{ key: 'gap_unexported', kind: 'unclassified occurrence', id: missingId,
        reasonCode: 'occurrence_unclassified', disposition: 'evidence_processing',
        reason: 'A reviewed semantic instance link is required',
        wouldCloseIt: 'the state of a screen that it shows' }],
      scannedComplete: true, pagesRead: 1, snapshotChanged: false };
    const { fingerprintSha256: ignored, ...body } = fx.handoff;
    fx.handoff.fingerprintSha256 = sha(Buffer.from(JSON.stringify(body)));
    await createHandoffBundle({ handoff: fx.handoff, evidenceRoot: fx.root,
      destination: fx.destination, domain: 'fixture.example' });
    await rm(fx.root, { recursive: true });
    const review = await verifyHandoffBundle(fx.destination);
    const traced = traceBundleRecord(review, missingId);
    assert.equal(traced.kind, 'gap_subject');
    assert.equal(traced.status, 'unresolved');
    assert.deepEqual(traced.evidence, []);
    assert.deepEqual(traced.timeline, []);
    assert.deepEqual(traced.linkedCases, []);
    assert.deepEqual(traced.linkedClaims, []);
    assert.equal(traced.relatedGaps[0].key, 'gap_unexported');
    assert.equal(traced.relatedGaps[0].reasonCode, 'occurrence_unclassified');
    assert.equal(traced.underlyingRecord.status, 'not_exported');
    assert.equal(traced.underlyingRecord.captureStatus, 'unavailable');
    assert.doesNotMatch(JSON.stringify(traced), /artifact:image|artifact:tree/);
    const cliTrace = JSON.parse(execFileSync(process.execPath,
      [fileURLToPath(new URL('../handoff-bundle.mjs', import.meta.url)),
        'trace', '--bundle', fx.destination, '--id', missingId], { encoding: 'utf8' }));
    assert.equal(cliTrace.underlyingRecord.status, 'not_exported');
    assert.deepEqual(cliTrace.evidence, []);
    assert.throws(() => traceBundleRecord(review, 'ui_observation:not_in_diagnostics'), /Unknown/);
    assert.match(review.report, /gap-only trace/);
  } finally { await rm(fx.temp, { recursive: true, force: true }); }
});

test('frozen prior report renderers remain verifiable without relaxing bundle integrity', async () => {
  const fx = await fixture();
  const currentGuide = 'Use `node handoff-bundle.mjs index --bundle /private/review.bundle.gz` and `trace --bundle /private/review.bundle.gz --id RECORD:ID` to follow a case, claim, observation, or interaction to exact capture IDs. If a diagnostic ID has no exported record, trace gives its gap reason and explicitly reports that no capture is available in this handoff.';
  const oldGuides = {
    'evidence-trace-v1': 'Use `node handoff-bundle.mjs index --bundle /private/review.bundle.gz` and `trace --bundle /private/review.bundle.gz --id RECORD:ID` to follow a case, claim, observation, or interaction to exact capture IDs. Gap diagnostics include record IDs that can be traced this way.',
    'initial-v1': 'Use `node handoff-bundle.mjs index --bundle /private/review.bundle.gz` and `trace --bundle /private/review.bundle.gz --id claim:ID` to follow case or claim evidence to artifact IDs.',
  };
  try {
    await createHandoffBundle({ handoff: fx.handoff, evidenceRoot: fx.root,
      destination: fx.destination, domain: 'fixture.example' });
    const frozen = JSON.parse(gunzipSync(await readFile(fx.destination)).toString('utf8'));
    assert.equal(frozen.manifest.reportRenderer, REPORT_RENDERER);
    assert.ok(frozen.reviewGuide.includes(currentGuide));
    await rm(fx.root, { recursive: true });
    for (const [renderer, oldGuide] of Object.entries(oldGuides)) {
      const old = structuredClone(frozen);
      delete old.manifest.reportRenderer;
      old.report = renderMapReport(old.handoff, { renderer });
      old.manifest.reportSha256 = sha(Buffer.from(old.report));
      old.reviewGuide = old.reviewGuide.replace(currentGuide, oldGuide);
      const oldPath = path.join(fx.temp, renderer + '.bundle.gz');
      await writeFile(oldPath, gzipSync(Buffer.from(JSON.stringify(old))));
      const verified = await verifyHandoffBundle(oldPath);
      assert.equal(verified.report, old.report);
      assert.equal(verified.manifest.reportSha256, sha(Buffer.from(old.report)));
      const altered = structuredClone(old);
      altered.report += '\nAn unverified coverage claim';
      altered.manifest.reportSha256 = sha(Buffer.from(altered.report));
      const alteredPath = path.join(fx.temp, renderer + '-altered.bundle.gz');
      await writeFile(alteredPath, gzipSync(Buffer.from(JSON.stringify(altered))));
      await assert.rejects(verifyHandoffBundle(alteredPath), /Redacted report disagrees/);
    }
    const unknown = structuredClone(frozen);
    unknown.manifest.reportRenderer = 'unrecognized-v9';
    const unknownPath = path.join(fx.temp, 'unknown.bundle.gz');
    await writeFile(unknownPath, gzipSync(Buffer.from(JSON.stringify(unknown))));
    await assert.rejects(verifyHandoffBundle(unknownPath), /Redacted report disagrees/);
  } finally { await rm(fx.temp, { recursive: true, force: true }); }
});

test('rejects foreign domain, changed bytes, unsafe path, and absent sidecar evidence boundaries', async () => {
  const fx = await fixture();
  try {
    await assert.rejects(createHandoffBundle({ handoff: fx.handoff, evidenceRoot: fx.root,
      destination: fx.destination, domain: 'other.example' }), /domain differs/);
    await writeFile(path.join(fx.root, 'job', 'first.png'), 'changed');
    await assert.rejects(createHandoffBundle({ handoff: fx.handoff, evidenceRoot: fx.root,
      destination: fx.destination }), /SHA-256 changed/);
    const unsafe = structuredClone(fx.handoff);
    unsafe.artifacts[0].relativePath = '../elsewhere';
    const { fingerprintSha256, ...body } = unsafe;
    unsafe.fingerprintSha256 = sha(Buffer.from(JSON.stringify(body)));
    await assert.rejects(createHandoffBundle({ handoff: unsafe, evidenceRoot: fx.root,
      destination: fx.destination }), /Unsafe/);
    const conflicting = structuredClone(fx.handoff);
    conflicting.captures[1].content = { sha256: '0'.repeat(64) };
    const { fingerprintSha256: old, ...conflictingBody } = conflicting;
    conflicting.fingerprintSha256 = sha(Buffer.from(JSON.stringify(conflictingBody)));
    await assert.rejects(createHandoffBundle({ handoff: conflicting, evidenceRoot: fx.root,
      destination: fx.destination }), /Capture edge lacks a matching/);
    await writeFile(path.join(fx.root, 'job', 'first.png'), fx.image);
    const sidecar = path.join(fx.root, 'job', 'first.json');
    const altered = JSON.parse(await readFile(sidecar, 'utf8'));
    altered.snapshotSha256 = '0'.repeat(64);
    await writeFile(sidecar, JSON.stringify(altered));
    await assert.rejects(createHandoffBundle({ handoff: fx.handoff, evidenceRoot: fx.root,
      destination: fx.destination }), /sidecar digest differs/);
    await rm(sidecar);
    const made = await createHandoffBundle({ handoff: fx.handoff, evidenceRoot: fx.root,
      destination: fx.destination });
    assert.deepEqual(made.manifest.sidecarsUnavailable, ['ui_observation:first']);
    const withoutSidecar = await verifyHandoffBundle(fx.destination);
    assert.equal(withoutSidecar.manifest.sidecarCount, 0);
    assert.equal(withoutSidecar.controlCoverage.truncated, true);
    assert.equal(withoutSidecar.controlCoverage.omissions.skippedCaptureCount, 1);
  } finally { await rm(fx.temp, { recursive: true, force: true }); }
});

test('offline case index and trace preserve split lineage', () => {
  const review = { handoff: {
    domain: 'fixture.example', scope: 'mapping_scope:fixture',
    boundary: { completeness: 'not asserted' },
    inventory: { cases: [
      { id: 'coverage_case:parent', sourceId: 'parent', status: 'superseded',
        evidenceRefs: [], supersededBy: 'quest_case_split:split_fixture' },
      { id: 'coverage_case:child', sourceId: 'parent.part_01_abcdef12',
        status: 'observed_unmapped', evidenceRefs: ['artifact:direct'],
        derivedFrom: 'coverage_case:parent' },
    ] },
    caseSplits: [{ id: 'quest_case_split:split_fixture',
      parent: 'coverage_case:parent', children: ['coverage_case:child'],
      assignmentSha256: 'a'.repeat(64) }],
    caseContracts: [{ id: 'quest_case_contract:contract_fixture',
      caseId: 'coverage_case:child', proposalSha256: 'b'.repeat(64),
      statePath: [], actionPath: [], evidenceRefs: [], claimRefs: [] }],
    caseContractReviews: [{ id: 'quest_case_contract_review:review_fixture',
      contractId: 'quest_case_contract:contract_fixture',
      outcome: 'inconclusive', evidenceRefs: [], verificationIssue: 'missing_quote' }],
    claims: [], observations: [], interactions: [], captures: [],
    artifacts: [{ id: 'artifact:direct', relativePath: 'capture.json',
      expectedSha256: 'c'.repeat(64) }],
  } };
  const index = bundleRecordIndex(review);
  assert.equal(index.cases[0].supersededBy, 'quest_case_split:split_fixture');
  assert.equal(index.cases[1].derivedFrom, 'coverage_case:parent');
  const trace = traceBundleRecord(review, 'coverage_case:child');
  assert.equal(trace.lineage.split.parent, 'coverage_case:parent');
  assert.equal(trace.lineage.sourceId, 'parent.part_01_abcdef12');
  assert.equal(trace.evidence[0].kind, 'artifact');
  assert.equal(trace.evidence[0].captures[0].artifactId, 'artifact:direct');
  assert.equal(index.contracts[0].reviewOutcome, 'inconclusive');
  assert.equal(trace.contracts[0].reviews[0].id,
    'quest_case_contract_review:review_fixture');
});

test('offline control index covers controls beyond preview and separates attempted from seen', async () => {
  const tree = Array.from({ length: 30 }, (_, i) =>
    '[e' + (i + 1) + '] button "Control ' + i + '"').join('\n');
  const fx = await fixture({ tree });
  try {
    for (const [part, targetRef] of [['act', 'e17'], ['legacy', null]]) {
      const body = { interactionId: part, beforeSourceId: 'first', status: 'performed',
        url: 'https://fixture.example/home', resultUrl: 'https://fixture.example/home',
        action: 'click', selector: '#control', ...(targetRef ? { targetRef } : {}) };
      const bytes = Buffer.from(JSON.stringify(body));
      const id = 'interaction_occurrence:' + part;
      await writeFile(path.join(fx.root, 'job', part + '.interaction.json'), bytes);
      fx.handoff.interactions.push({ id, sourceId: 'job/' + part,
        before: 'ui_observation:first', after: 'ui_observation:first',
        observedAt: at, linkedToCase: false });
      fx.handoff.captures.push({ id: 'captured_in:' + part, in: id,
        out: 'artifact:' + part, position: '1', content: { sha256: sha(bytes) } });
      fx.handoff.artifacts.push({ id: 'artifact:' + part,
        relativePath: 'job/' + part + '.interaction.json',
        expectedSha256: sha(bytes), actualSha256: sha(bytes), status: 'verified' });
    }
    fx.handoff.audit.artifactStatus.verified = 4;
    fx.handoff.audit.unlinkedInteractions = 2;
    const { fingerprintSha256: ignored, ...body } = fx.handoff;
    fx.handoff.fingerprintSha256 = sha(Buffer.from(JSON.stringify(body)));
    await createHandoffBundle({ handoff: fx.handoff, evidenceRoot: fx.root,
      destination: fx.destination });
    await rm(fx.root, { recursive: true });
    const review = await verifyHandoffBundle(fx.destination);
    const coverage = bundleControlCoverage(review);
    assert.equal(coverage.controlCount, 30);
    assert.equal(coverage.routeCount, 1);
    assert.equal(coverage.attributedAttemptCount, 1);
    assert.equal(coverage.unattributedAttemptCount, 1);
    assert.equal(coverage.truncated, false);
    assert.equal(coverage.omissions.seenEvidenceIds, 0);
    assert.equal(coverage.controls.filter((item) => item.status === 'attempt_receipt').length, 1);
    assert.deepEqual(coverage.controls.find((item) => item.status === 'attempt_receipt')
      .attemptedReceiptEvidenceIds, ['interaction_occurrence:act']);
    assert.equal(coverage.controls.filter((item) => item.status === 'seen_only').length, 29);
    assert.deepEqual(coverage.unattributedActions.map((item) => item.evidenceId),
      ['interaction_occurrence:legacy']);
    assert.equal(bundleRecordIndex(review).controlCoverage.controlCount, 30);
    assert.doesNotMatch(JSON.stringify(coverage), /Control 16|#control/);
    const changed = JSON.parse(gunzipSync(await readFile(fx.destination)).toString('utf8'));
    changed.controlCoverage.controls[0].status = 'attempt_receipt';
    const tampered = path.join(fx.temp, 'tampered-control.bundle.gz');
    await writeFile(tampered, gzipSync(Buffer.from(JSON.stringify(changed))));
    await assert.rejects(verifyHandoffBundle(tampered), /Offline control index disagrees/);
  } finally { await rm(fx.temp, { recursive: true, force: true }); }
});

