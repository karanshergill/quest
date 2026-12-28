import assert from 'node:assert/strict';
import test from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool, MemoryStorage } from '@earendil-works/pi-durable';
import { runReviewGoal } from '../review-only.mjs';

test('domain-only review launches no browser or mapper and delegates existing evidence', async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const claimId = 'claim:map_presence_aaaaaaaaaaaaaaaaaaaaaaaa';
  const secondClaimId = 'claim:map_presence_bbbbbbbbbbbbbbbbbbbbbbbb';
  const candidates = [claimId, secondClaimId];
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
    browser: { evidenceRoot: '/tmp/quest-review-fixture' },
    surreal: { url: 'http://127.0.0.1:8000', namespace: 'quest',
      database: 'fixture', username: 'root', password: 'fixture' },
  }, { models, storage: new MemoryStorage(),
    resolveScope: async () => ({ applicationId: 'fixture',
      contextId: 'fixture', scopeId: 'fixture' }),
    readInventory: async () => ({ cases: [], total: 0,
      claimStanding: { candidate: 2, candidateClaimIds: candidates } }),
    readDecisions: async () => { observed.queueReads++; return new Set(); },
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
});
