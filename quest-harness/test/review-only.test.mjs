import assert from 'node:assert/strict';
import test from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool, MemoryStorage } from '@earendil-works/pi-durable';
import { proposedCaseClaimPriorities, runReviewGoal, runReviewSweep, selectReviewCandidates } from '../review-only.mjs';

test('domain-only review launches no browser or mapper and delegates existing evidence', async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const claimId = 'claim:map_presence_aaaaaaaaaaaaaaaaaaaaaaaa';
  const secondClaimId = 'claim:map_presence_bbbbbbbbbbbbbbbbbbbbbbbb';
  const thirdClaimId = 'claim:map_presence_cccccccccccccccccccccccc';
  const candidates = [claimId, secondClaimId, thirdClaimId];
  const observed = { inspected: 0, accepted: 0, queueReads: 0, jobIds: [] };
  const fixtureReview = defineExtension({ name: 'fixture-review-only', tools: [
    defineTool({ name: 'inspect_claim_evidence', description: 'Read fixture capture',
      parameters: obj({ claimId: str() }), replay: 'safe',
      execute: async ({ claimId: selected }) => {
        assert.ok(candidates.includes(selected)); observed.inspected++;
        return { output: [{ type: 'text', text: JSON.stringify({
          claimId: selected, evidenceIds: ['ui_observation:map_fixture'],
          previews: [{ snapshot: 'heading Existing state',
            screenshotSha256: 'a'.repeat(64), snapshotSha256: 'b'.repeat(64) }],
        }) }] };
      } }),
    defineTool({ name: 'accept_observed_claim', description: 'Accept verified fixture',
      parameters: obj({ claimId: str() }), replay: 'safe',
      execute: async ({ claimId: selected }) => {
        assert.ok(candidates.includes(selected)); observed.accepted++;
        return { output: [{ type: 'text', text: '{"standing":"active"}' }] };
      } }),
    defineTool({ name: 'record_review_decision', description: 'Record nonacceptance fixture',
      parameters: obj({ claimId: str() }), replay: 'safe',
      execute: async () => { throw new Error('Unexpected nonacceptance'); } }),
  ] });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('inspect_mapping_scope', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_claim_review',
      { domain: 'fixture.example', claimId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('inspect_claim_evidence', { claimId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('accept_observed_claim', { claimId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Accepted existing visible evidence.')]),
    fauxAssistantMessage([fauxToolCall('inspect_mapping_scope', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('One reviewed claim; no browser opened.')]),
    fauxAssistantMessage([fauxToolCall('inspect_mapping_scope', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_claim_review',
      { domain: 'fixture.example', claimId: secondClaimId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('inspect_claim_evidence',
      { claimId: secondClaimId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('accept_observed_claim',
      { claimId: secondClaimId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Accepted a second existing claim.')]),
    fauxAssistantMessage([fauxText('Two reviewed claims; no browser opened.')]),
  ]);
  const result = await runReviewGoal({
    domains: ['fixture.example'], model,
    reviewExcludedClaimIds: [thirdClaimId],
    browser: { evidenceRoot: '/tmp/quest-review-fixture' },
    surreal: { url: 'http://127.0.0.1:8000', namespace: 'quest',
      database: 'fixture', username: 'root', password: 'fixture' },
  }, { models, storage: new MemoryStorage(),
    resolveScope: async () => ({ applicationId: 'fixture',
      contextId: 'fixture', scopeId: 'fixture' }),
    readInventory: async () => ({ cases: [], total: 0,
      claimStanding: { candidate: 1, candidateClaimIds: [claimId] } }),
    readCandidates: async () => ({ scannedComplete: true,
      candidateClaimIds: candidates, waitingGapCount: 3,
      unsupportedClaimCount: 0, unlinkedCandidateCount: 2,
      source: 'fixture_scoped_gaps' }),
    readDecisions: async () => { observed.queueReads++; return new Set(); },
    readPriorities: async () => [claimId],
    reviewerExtensionsForJob: (job) => {
      observed.jobIds.push(job.jobId);
      return [fixtureReview];
    },
  });
  assert.equal(result.status, 'done');
  assert.equal(observed.inspected, 2);
  assert.equal(observed.accepted, 2);
  assert.equal(result.reviewsDelegated, 2);
  assert.equal(result.rounds, 2);
  assert.ok(observed.jobIds.some((id) => /\.review_[a-f0-9]{20}$/.test(id)));
  assert.ok(observed.queueReads >= 2);
  assert.match(result.answer, /no browser opened/i);
  assert.equal(result.inventories[0].inventory.reviewQueue.eligible, 0);
  assert.equal(result.inventories[0].inventory.reviewQueue.delegatedThisGoal, 2);
  assert.equal(result.inventories[0].inventory.reviewQueue.deferredFromPriorGoals, 1);
  assert.deepEqual(result.delegatedClaimIds, [claimId, secondClaimId]);
});


test('proposed-case priorities constrain review choice, then fall back to other candidates', () => {
  const p = 'claim:map_transition_' + 'a'.repeat(24);
  const general = 'claim:map_presence_' + 'b'.repeat(24);
  const declined = 'claim:map_presence_' + 'c'.repeat(24);
  const candidates = [general, declined, p];
  const first = selectReviewCandidates(candidates, new Set([declined]), new Set(), [p]);
  assert.deepEqual(first.eligible, [p]);
  assert.deepEqual(first.priorityEligible, [p]);
  assert.equal(first.allEligibleCount, 2);
  const second = selectReviewCandidates(candidates, new Set([declined]), new Set([p]), [p]);
  assert.deepEqual(second.eligible, [general]);
  assert.deepEqual(second.priorityEligible, []);
  assert.equal(second.allEligibleCount, 1);
});

test('priority reader requires exact scoped unreconciled cases and never promotes unrelated claims', async () => {
  const claim = 'claim:map_transition_' + 'a'.repeat(24);
  const other = 'claim:map_presence_' + 'b'.repeat(24);
  const app = 'application:fixture', scope = 'mapping_scope:fixture';
  const context = 'observation_context:fixture';
  const caseId = 'coverage_case:map_fixture';
  const contractId = 'quest_case_contract:proposal_fixture';
  const contract = { id: contractId, application: app, scope, context,
    coverage_case: caseId, claim_refs: [claim, other] };
  const linked = { id: caseId, application: app, scope, observed_context: context,
    status: 'observed_unmapped', contract_ref: null };
  let query = '';
  const config = { url: 'http://127.0.0.1:8000', namespace: 'quest',
    database: 'fixture', username: 'root', password: 'fixture',
    fetchImpl: async (_url, options) => {
      query = options.body;
      return { ok: true, json: async () => [
        { status: 'OK', result: [contract] },
        { status: 'OK', result: [linked] },
        { status: 'OK', result: [] },
      ] };
    },
  };
  assert.deepEqual(await proposedCaseClaimPriorities(config,
    'fixture', 'fixture', 'fixture'), [other, claim].sort());
  assert.match(query, /quest_case_contract WHERE application = application:fixture AND scope = mapping_scope:fixture AND context = observation_context:fixture/);
  assert.match(query, /coverage_case WHERE application = application:fixture AND scope = mapping_scope:fixture/);
  linked.status = 'superseded';
  assert.deepEqual(await proposedCaseClaimPriorities(config,
    'fixture', 'fixture', 'fixture'), []);
  linked.status = 'observed_unmapped';
  contract.application = 'application:other';
  await assert.rejects(() => proposedCaseClaimPriorities(config,
    'fixture', 'fixture', 'fixture'), /scope or shape mismatch/);
});

test('bounded review sweep carries dispatch exclusions between fresh Pi goals', async () => {
  const first = 'claim:map_presence_' + 'a'.repeat(24);
  const second = 'claim:map_transition_' + 'b'.repeat(24);
  const prior = 'claim:map_presence_' + 'c'.repeat(24);
  const seen = [];
  const result = await runReviewSweep({ domains: ['fixture.example'],
    reviewExcludedClaimIds: [prior] }, {
    maxGoals: 4, runGoal: async (config) => {
      seen.push(config.reviewExcludedClaimIds);
      return seen.length === 1 ?
        { status: 'done', runId: 'goal_one', reviewsDelegated: 1,
          delegatedClaimIds: [first], inventories: [
            { domain: 'fixture.example', inventory: { reviewQueue: { eligible: 1, delegatedThisGoal: 1, deferredFromPriorGoals: 0,
              candidatesTotal: 2, allEligibleCount: 1, priorityEligible: 0,
              previouslyDecided: 0 } } }] } :
        { status: 'done', runId: 'goal_two', reviewsDelegated: 1,
          delegatedClaimIds: [second], inventories: [
            { domain: 'fixture.example', inventory: { reviewQueue: { eligible: 0, delegatedThisGoal: 1, deferredFromPriorGoals: 1,
              candidatesTotal: 2, allEligibleCount: 0, priorityEligible: 0,
              previouslyDecided: 0 } } }] };
    },
  });
  assert.deepEqual(seen, [[prior], [prior, first]]);
  assert.equal(result.status, 'queue_exhausted_or_deferred');
  assert.equal(result.goals.length, 2);
  assert.equal(result.dispatchesUnique, 2);
  assert.deepEqual(result.dispatchedClaimIds, [first, second]);
  assert.equal(result.remainingEligible, 0);
  assert.equal(result.deferredCandidateCount, 2);
  assert.equal(result.goals[1].queues[0].deferredFromPriorGoals, 1);
});

test('review sweep stops on repeated idle and rejects an invalid dispatch ledger', async () => {
  let calls = 0;
  const idle = await runReviewSweep({ domains: ['fixture.example'] }, {
    runGoal: async () => {
      calls++;
      return { status: 'done', reviewsDelegated: 0, delegatedClaimIds: [],
        inventories: [{ inventory: { reviewQueue: { eligible: 3 } } }] };
    },
  });
  assert.equal(idle.status, 'stalled');
  assert.equal(calls, 2);
  assert.equal(idle.remainingEligible, 3);
  await assert.rejects(() => runReviewSweep({}, { runGoal: async () => ({
    status: 'done', reviewsDelegated: 1, delegatedClaimIds: ['claim:other'],
    inventories: [{ inventory: { reviewQueue: { eligible: 2 } } }],
  }) }), /invalid dispatch ledger/);
  const repeated = 'claim:map_presence_' + 'a'.repeat(24);
  await assert.rejects(() => runReviewSweep({ reviewExcludedClaimIds: [repeated] }, {
    runGoal: async () => ({ status: 'done', reviewsDelegated: 1,
      delegatedClaimIds: [repeated],
      inventories: [{ inventory: { reviewQueue: { eligible: 1 } } }] }),
  }), /invalid dispatch ledger/);
});
