import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { inspectObservedClaim, acceptObservedClaim, recordReviewDecision } from '../mapper-review.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const claimId = 'claim:map_presence_aaaaaaaaaaaaaaaaaaaaaaaa';
const observationId = 'ui_observation:map_aaaaaaaaaaaaaaaaaaaaaaaa';
const stateId = 'ui_state:map_aaaaaaaaaaaaaaaaaaaaaaaa';
const classificationId = 'instance_of:map_aaaaaaaaaaaaaaaaaaaaaaaa';
const app = 'application:fixture';
const context = 'observation_context:review';
const scope = 'mapping_scope:review';
const url = 'https://fixture.example/profile?tab=location';
const capturedAt = '2026-12-29T12:00:00.000Z';

async function fixture() {
  const evidenceRoot = await mkdtemp(path.join(tmpdir(), 'quest-review-'));
  const jobId = 'review_fixture_01';
  const dir = path.join(evidenceRoot, `job-${sha(jobId).slice(0, 16)}`);
  await mkdir(dir);
  const screenshotPath = path.join(dir, 'view1.png');
  const snapshotPath = path.join(dir, 'view1.txt');
  const screenshot = Buffer.from('fixture image bytes');
  const snapshot = Buffer.from('heading Work Authorization\nbutton Edit location');
  await writeFile(screenshotPath, screenshot);
  await writeFile(snapshotPath, snapshot);
  await writeFile(path.join(dir, 'view1.json'), JSON.stringify({
    sourceId: 'view1', url, title: 'Location', capturedAt,
    screenshotPath, screenshotSha256: sha(screenshot),
    snapshotPath, snapshotSha256: sha(snapshot),
  }));
  const base = {
    url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
    username: 'root', password: 'fixture', applicationId: 'fixture',
    contextId: 'review', scopeId: 'review', allowedOrigin: 'https://fixture.example', evidenceRoot,
  };
  const inspection = [
    [[{ id: claimId, application: app, basis: 'observed', source: 'app_explorer',
      standing: 'candidate', missing: null, history: [] }],
    [{ out: stateId, values: ['existence'] }, { out: classificationId, values: ['existence'] }],
    [{ out: observationId }],
    [{ id: 'coverage_case:review', status: 'observed_unmapped',
      observed_context: context, evidence_refs: [observationId] }],
    [{ id: context, application: app }], [{ id: scope, application: app }]],
    [[{ id: observationId, application: app, context, source: 'app_explorer',
      source_id: `${jobId}/view1`, address_shown: url, observed_at: capturedAt }], [], [
      { in: observationId, out: 'artifact:image', position: 'screenshot' },
      { in: observationId, out: 'artifact:tree', position: 'accessibility snapshot' },
    ]],
    [[{ id: 'artifact:image', application: app, source: 'app_explorer',
      reference: screenshotPath, sha256: sha(screenshot), availability: 'available' },
      { id: 'artifact:tree', application: app, source: 'app_explorer',
        reference: snapshotPath, sha256: sha(snapshot), availability: 'available' }]],
    [[{ id: classificationId, in: observationId, out: stateId }],
      [{ id: stateId, parent: 'screen:fixture', name: 'Location view' }]],
  ];
  function withReplies(replies) {
    const queue = [...replies];
    const statements = [];
    return { ...base, statements, fetchImpl: async (_endpoint, request) => {
      statements.push(request.body);
      const batch = queue.shift();
      assert.ok(batch, 'unexpected reviewer query');
      return { ok: true, json: async () => batch.map((result) => ({ status: 'OK', result })) };
    } };
  }
  return { base, inspection, withReplies, snapshotPath, evidenceRoot,
    cleanup: () => rm(evidenceRoot, { recursive: true, force: true }) };
}

test('reviewer exposes verified narrow evidence without activating a claim', async () => {
  const f = await fixture();
  try {
    const config = f.withReplies(f.inspection);
    const review = await inspectObservedClaim(config, claimId);
    assert.equal(review.kind, 'presence');
    assert.deepEqual(review.evidenceIds, [observationId]);
    assert.match(review.previews[0].snapshot, /Work Authorization/);
    assert.equal(review.previews[0].screenshotSha256, sha(Buffer.from('fixture image bytes')));
    assert.equal(review.previews[0].snapshotSha256,
      sha(Buffer.from('heading Work Authorization\nbutton Edit location')));
    assert.match(review.previews[0].manifestSha256, /^[a-f0-9]{64}$/);
    assert.equal(config.statements.some((statement) => statement.includes('UPDATE claim')), false);
  } finally { await f.cleanup(); }
});

test('acceptance requires a concrete quote in verified UI evidence', async () => {
  const f = await fixture();
  try {
    const config = f.withReplies(f.inspection);
    await assert.rejects(() => acceptObservedClaim(config, {
      claimId, reviewedEvidenceIds: [observationId],
      observationAnchors: [{ evidenceId: observationId, quote: 'Something not captured' }],
      reason: 'Verified the visible location heading in the recorded UI capture.',
    }), /Visible anchor is absent/);
    assert.equal(config.statements.some((statement) => statement.includes('standing_change')), false);
  } finally { await f.cleanup(); }
});

test('acceptance uses its own observed source and checks the exact change', async () => {
  const f = await fixture();
  try {
    const reason = 'Verified the visible Work Authorization heading in this capture.';
    const config = f.withReplies([...f.inspection,
      [[], [], [], []],
      [[{ id: claimId, standing: 'active', history: [{ by: { source: 'app_explorer', name: 'quest-reviewer' }, reason }] }],
        { number: 0 }, { number: 5 }],
    ]);
    const result = await acceptObservedClaim(config, {
      claimId, reviewedEvidenceIds: [observationId],
      observationAnchors: [{ evidenceId: observationId, quote: 'Work Authorization' }], reason,
    });
    assert.equal(result.standing, 'active');
    assert.equal(result.checkMap, 0);
    assert.match(config.statements.at(-2), /fn::standing_change/);
    assert.match(config.statements.at(-2), /'app_explorer', 'quest-reviewer'/);
  } finally { await f.cleanup(); }
});

test('changed capture bytes are refused before mutation', async () => {
  const f = await fixture();
  try {
    await writeFile(f.snapshotPath, 'a changed accessibility tree');
    await assert.rejects(() => inspectObservedClaim(f.withReplies(f.inspection), claimId), /SHA-256 mismatch/);
  } finally { await f.cleanup(); }
});

test('same-context unlinked presence can be reviewed with verified capture', async () => {
  const f = await fixture();
  try {
    const unlinked = structuredClone(f.inspection);
    unlinked[0][3][0].evidence_refs = [];
    const inspected = await inspectObservedClaim(f.withReplies(unlinked), claimId);
    assert.equal(inspected.caseLinkedEvidenceCount, 0);
    assert.deepEqual(inspected.evidenceIds, [observationId]);
    const reason = 'Verified the visible Work Authorization heading in this capture.';
    const config = f.withReplies([...unlinked,
      [[], [], [], []],
      [[{ id: claimId, standing: 'active', history: [{ by: { source: 'app_explorer', name: 'quest-reviewer' }, reason }] }],
        { number: 0 }, { number: 5 }],
    ]);
    const accepted = await acceptObservedClaim(config, {
      claimId, reviewedEvidenceIds: [observationId],
      observationAnchors: [{ evidenceId: observationId, quote: 'Work Authorization' }], reason,
    });
    assert.equal(accepted.standing, 'active');
  } finally { await f.cleanup(); }
});

test('reviewer refuses another context and inferred claims', async () => {
  const f = await fixture();
  try {
    const wrongContext = f.inspection.map((part) => structuredClone(part));
    wrongContext[1][0][0].context = 'observation_context:other';
    await assert.rejects(() => inspectObservedClaim(f.withReplies(wrongContext), claimId),
      /another application\/context/);
    const inferred = f.inspection.map((part) => structuredClone(part));
    inferred[0][0][0].basis = 'inferred';
    await assert.rejects(() => inspectObservedClaim(f.withReplies(inferred), claimId),
      /not a narrow observed candidate/);
  } finally { await f.cleanup(); }
});

test('exact reviewer replay returns active without another standing change', async () => {
  const f = await fixture();
  try {
    const reason = 'Verified the visible Work Authorization heading in this capture.';
    const active = f.inspection.map((part) => structuredClone(part));
    active[0][0][0].standing = 'active';
    active[0][0][0].history = [{ by: { source: 'app_explorer', name: 'quest-reviewer' }, reason }];
    const config = f.withReplies(active);
    const result = await acceptObservedClaim(config, { claimId, reason });
    assert.equal(result.replay, true);
    assert.equal(config.statements.some((statement) => statement.includes('standing_change')), false);
  } finally { await f.cleanup(); }
});

async function navigationFixture() {
  const evidenceRoot = await mkdtemp(path.join(tmpdir(), 'quest-review-nav-'));
  const jobId = 'review_navigation_01';
  const dir = path.join(evidenceRoot, `job-${sha(jobId).slice(0, 16)}`);
  await mkdir(dir);
  const beforeId = 'ui_observation:map_bbbbbbbbbbbbbbbbbbbbbbbb';
  const afterId = 'ui_observation:map_cccccccccccccccccccccccc';
  const interactionId = 'interaction_occurrence:map_dddddddddddddddddddddddd';
  const actionId = 'action:map_bbbbbbbbbbbbbbbbbbbbbbbb';
  const beforeState = 'ui_state:map_bbbbbbbbbbbbbbbbbbbbbbbb';
  const afterState = 'ui_state:map_cccccccccccccccccccccccc';
  const offerId = 'offers:map_bbbbbbbbbbbbbbbbbbbbbbbb';
  const leadId = 'leads_to:map_bbbbbbbbbbbbbbbbbbbbbbbb';
  const navClaim = 'claim:map_transition_bbbbbbbbbbbbbbbbbbbbbbbb';
  const beforeUrl = 'https://fixture.example/home?tab=contracts';
  const afterUrl = 'https://fixture.example/home?tab=offers';
  const beforeAt = '2026-12-29T12:00:00.000Z';
  const performedAt = '2026-12-29T12:00:01.000Z';
  const afterAt = '2026-12-29T12:00:02.000Z';
  const artifacts = [];
  const captures = [];
  for (const [sourceId, observationId, address, at, heading] of [
    ['before', beforeId, beforeUrl, beforeAt, 'heading Contracts tab'],
    ['after', afterId, afterUrl, afterAt, 'heading Offers tab'],
  ]) {
    const screenshotPath = path.join(dir, `${sourceId}.png`);
    const snapshotPath = path.join(dir, `${sourceId}.txt`);
    const imageBytes = Buffer.from(`image ${sourceId}`);
    const textBytes = Buffer.from(heading);
    await writeFile(screenshotPath, imageBytes);
    await writeFile(snapshotPath, textBytes);
    await writeFile(path.join(dir, `${sourceId}.json`), JSON.stringify({
      sourceId, url: address, title: sourceId, capturedAt: at,
      screenshotPath, screenshotSha256: sha(imageBytes),
      snapshotPath, snapshotSha256: sha(textBytes),
    }));
    for (const [kind, filename, bytes, position] of [
      ['image', screenshotPath, imageBytes, 'screenshot'],
      ['tree', snapshotPath, textBytes, 'accessibility snapshot'],
    ]) {
      const artifactId = `artifact:${sourceId}_${kind}`;
      artifacts.push({ id: artifactId, application: app, source: 'app_explorer',
        reference: filename, sha256: sha(bytes), availability: 'available' });
      captures.push({ in: observationId, out: artifactId, position });
    }
  }
  const receiptPath = path.join(dir, 'click-offers.interaction.json');
  const receipt = Buffer.from(JSON.stringify({
    interactionId: 'click-offers', status: 'performed', action: 'click',
    url: beforeUrl, resultUrl: afterUrl, performedAt,
  }));
  await writeFile(receiptPath, receipt);
  artifacts.push({ id: 'artifact:receipt', application: app, source: 'app_explorer',
    reference: receiptPath, sha256: sha(receipt), availability: 'available' });
  captures.push({ in: interactionId, out: 'artifact:receipt', position: 1,
    content: { sha256: sha(receipt) } });

  const inspection = [
    [[{ id: navClaim, application: app, basis: 'observed', source: 'app_explorer',
      standing: 'candidate', missing: null, history: [] }],
    [actionId, offerId, leadId, beforeState, afterState].map((out) => ({ out, values: ['existence'] })),
    [beforeId, interactionId, afterId].map((out) => ({ out })),
    [{ id: 'coverage_case:review', status: 'observed_unmapped',
      observed_context: context, evidence_refs: [beforeId, interactionId, afterId] }],
    [{ id: context, application: app }], [{ id: scope, application: app }]],
    [[
      { id: beforeId, application: app, context, source: 'app_explorer',
        source_id: `${jobId}/before`, address_shown: beforeUrl, observed_at: beforeAt },
      { id: afterId, application: app, context, source: 'app_explorer',
        source_id: `${jobId}/after`, address_shown: afterUrl, observed_at: afterAt },
    ], [{ id: interactionId, application: app, context, source: 'app_explorer',
      source_id: `${jobId}/click-offers`, kind: 'ui', origin: 'normal',
      before: beforeId, after: afterId, observed_at: performedAt }], captures],
    [artifacts],
    [[{ in: beforeState, out: afterState, cause: actionId }],
      [{ in: beforeState, out: actionId }], [{ id: actionId, application: app, name: 'Open offers' }],
      [{ in: beforeId, out: beforeState }, { in: afterId, out: afterState },
        { in: interactionId, out: actionId }],
      [{ id: beforeState, name: 'Contracts view' }, { id: afterState, name: 'Offers view' }]],
  ];
  const base = { url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
    username: 'root', password: 'fixture', applicationId: 'fixture', contextId: 'review',
    scopeId: 'review', allowedOrigin: 'https://fixture.example', evidenceRoot };
  function withReplies(replies) {
    const queue = [...replies];
    return { ...base, fetchImpl: async () => {
      const batch = queue.shift();
      assert.ok(batch, 'unexpected reviewer query');
      return { ok: true, json: async () => batch.map((result) => ({ status: 'OK', result })) };
    } };
  }
  return { inspection, withReplies, receiptPath, navClaim, beforeId, afterId, interactionId,
    cleanup: () => rm(evidenceRoot, { recursive: true, force: true }) };
}

test('navigation review verifies before/action/after and a matching receipt', async () => {
  const f = await navigationFixture();
  try {
    const review = await inspectObservedClaim(f.withReplies(f.inspection), f.navClaim);
    assert.equal(review.kind, 'navigation');
    assert.equal(review.action.action, 'click');
    assert.equal(review.action.receiptSha256, sha(await readFile(f.receiptPath)));
    assert.ok(review.previews.every((item) => /^[a-f0-9]{64}$/.test(item.manifestSha256)));
    assert.ok(review.previews.every((item) => /^[a-f0-9]{64}$/.test(item.snapshotSha256)));
    assert.equal(review.action.beforeUrl, 'https://fixture.example/home?tab=contracts');
    assert.equal(review.action.afterUrl, 'https://fixture.example/home?tab=offers');
    assert.deepEqual(review.evidenceIds,
      [f.interactionId, f.beforeId, f.afterId].sort());
  } finally { await f.cleanup(); }
});

test('navigation review refuses receipt tamper and unbracketed action', async () => {
  const f = await navigationFixture();
  try {
    await writeFile(f.receiptPath, 'changed receipt bytes');
    await assert.rejects(() => inspectObservedClaim(f.withReplies(f.inspection), f.navClaim),
      /SHA-256 mismatch/);
    const unbracketed = f.inspection.map((part) => structuredClone(part));
    unbracketed[1][1][0].observed_at = '2026-12-29T12:00:03.000Z';
    await assert.rejects(() => inspectObservedClaim(f.withReplies(unbracketed), f.navClaim),
      /does not bracket/);
  } finally { await f.cleanup(); }
});

test('declined review is scoped, evidence-linked, immutable, and never promotes a claim', async () => {
  const f = await fixture();
  try {
    const reviewJobId = 'quest_' + 'a'.repeat(24) + '.review_' + 'b'.repeat(20);
    const decisionId = 'quest_review_decision:review_' + sha(reviewJobId + '/' + claimId).slice(0, 24);
    const reason = 'The verified visible heading does not support the proposed label.';
    const basis = [f.inspection[0][0], [{ out: observationId }],
      f.inspection[0][3], f.inspection[0][4], f.inspection[0][5]];
    const evidence = [[f.inspection[1][0][0]], []];
    const decision = { id: decisionId, application: app, scope, context,
      subject: claimId, outcome: 'declined', reason,
      evidence_refs: [observationId], evidence_verified: true,
      verification_issue: null, review_job_id: reviewJobId, reviewer: 'quest-reviewer' };
    const config = f.withReplies([[[]], ...f.inspection, basis, evidence,
      [[], [], [], []], [[decision]]]);
    config.reviewJobId = reviewJobId;
    const result = await recordReviewDecision(config, { claimId, outcome: 'declined', reason });
    assert.equal(result.decisionId, decisionId);
    assert.equal(result.claimStanding, 'candidate');
    assert.equal(result.evidenceVerified, true);
    assert.deepEqual(result.evidenceRefs, [observationId]);
    assert.ok(config.statements.some((statement) => statement.includes('INSERT IGNORE INTO quest_review_decision')));
    assert.equal(config.statements.some((statement) => statement.includes('standing_change')), false);
    const replayConfig = f.withReplies([[[decision]]]);
    replayConfig.reviewJobId = reviewJobId;
    const replay = await recordReviewDecision(replayConfig, { claimId, outcome: 'declined', reason });
    assert.equal(replay.replay, true);
    assert.equal(replayConfig.statements.length, 1);
  } finally { await f.cleanup(); }
});

test('inconclusive review records exact scoped support when artifact verification fails', async () => {
  const f = await fixture();
  try {
    await writeFile(f.snapshotPath, 'tampered bytes');
    const reviewJobId = 'quest_' + 'c'.repeat(24) + '.review_' + 'd'.repeat(20);
    const decisionId = 'quest_review_decision:review_' + sha(reviewJobId + '/' + claimId).slice(0, 24);
    const reason = 'The snapshot bytes no longer match the stored digest.';
    const basis = [f.inspection[0][0], [{ out: observationId }],
      f.inspection[0][3], f.inspection[0][4], f.inspection[0][5]];
    const decision = { id: decisionId, application: app, scope, context,
      subject: claimId, outcome: 'inconclusive', reason,
      evidence_refs: [observationId], evidence_verified: false,
      verification_issue: 'artifact_or_capture_verification_failed',
      review_job_id: reviewJobId, reviewer: 'quest-reviewer' };
    const config = f.withReplies([[[]], ...f.inspection.slice(0, 3), basis,
      [[f.inspection[1][0][0]], []], [[], [], [], []], [[decision]]]);
    config.reviewJobId = reviewJobId;
    const result = await recordReviewDecision(config, { claimId, outcome: 'inconclusive', reason });
    assert.equal(result.evidenceVerified, false);
    assert.equal(result.verificationIssue, 'artifact_or_capture_verification_failed');
    assert.equal(result.claimStanding, 'candidate');
  } finally { await f.cleanup(); }
});

test('partial case linkage remains candidate and records a scoped inconclusive decision', async () => {
  const f = await fixture();
  try {
    const extraId = 'ui_observation:map_bbbbbbbbbbbbbbbbbbbbbbbb';
    const reviewJobId = 'quest_' + '1'.repeat(24) + '.review_' + '2'.repeat(20);
    const decisionId = 'quest_review_decision:review_' + sha(reviewJobId + '/' + claimId).slice(0, 24);
    const reason = 'Only one of two direct supports was linked to a scoped case.';
    const firstBatch = structuredClone(f.inspection[0]);
    firstBatch[2].push({ out: extraId });
    const basis = [firstBatch[0], firstBatch[2], firstBatch[3], firstBatch[4], firstBatch[5]];
    const extra = { ...f.inspection[1][0][0], id: extraId,
      source_id: 'another_job/extra' };
    const decision = { id: decisionId, application: app, scope, context,
      subject: claimId, outcome: 'inconclusive', reason,
      evidence_refs: [observationId, extraId], evidence_verified: false,
      verification_issue: 'structural_review_incomplete',
      review_job_id: reviewJobId, reviewer: 'quest-reviewer' };
    const config = f.withReplies([[[]], firstBatch, basis,
      [[f.inspection[1][0][0], extra], []], [[], [], [], []], [[decision]]]);
    config.reviewJobId = reviewJobId;
    const result = await recordReviewDecision(config, { claimId, outcome: 'inconclusive', reason });
    assert.equal(result.claimStanding, 'candidate');
    assert.deepEqual(result.evidenceRefs, [observationId, extraId]);
    assert.deepEqual(result.caseLinkedEvidenceRefs, [observationId]);
    assert.equal(result.verificationIssue, 'structural_review_incomplete');
    assert.equal(config.statements.some((statement) => statement.includes('standing_change')), false);
  } finally { await f.cleanup(); }
});
