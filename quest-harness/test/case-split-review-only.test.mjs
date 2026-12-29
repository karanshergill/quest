import assert from 'node:assert/strict';
import test from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool, MemoryStorage } from '@earendil-works/pi-durable';
import { runCaseSplitGoal } from '../case-review-only.mjs';
import { createCaseSplitReviewExtension } from '../case-split.mjs';

test('domain-only Pi split coordinator delegates one exact parent to an independent child', async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const caseSourceId = 'fixture.aggregate';
  const seen = { inspected: 0, split: 0, jobs: [] };
  const extension = defineExtension({ name: 'fixture-case-split-review', tools: [
    defineTool({ name: 'inspect_case_split', replay: 'safe',
      description: 'Inspect verified fixture aggregate', parameters: obj({ parentSourceId: str() }),
      execute: async ({ parentSourceId }) => {
        assert.equal(parentSourceId, caseSourceId); seen.inspected++;
        return { output: [{ type: 'text', text: JSON.stringify({ eligible: true,
          parentSourceId, evidenceIds: ['ui_observation:first', 'ui_observation:second'],
          suggestedChildren: [{ kind: 'path', observationIds: ['ui_observation:first'] },
            { kind: 'path', observationIds: ['ui_observation:second'] }] }) }] };
      } }),
    defineTool({ name: 'record_case_split', replay: 'safe',
      description: 'Partition exact fixture evidence', parameters: obj({ parentSourceId: str() }),
      execute: async ({ parentSourceId }) => {
        assert.equal(parentSourceId, caseSourceId); seen.split++;
        return { output: [{ type: 'text', text: '{"status":"split"}' }] };
      } }),
  ] });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('inspect_case_review_queue', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_split_case_review',
      { domain: 'fixture.example', caseSourceId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('inspect_case_split',
      { parentSourceId: caseSourceId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('record_case_split',
      { parentSourceId: caseSourceId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('The fixture parent retained its evidence and has open children.')]),
    fauxAssistantMessage([fauxText('Other cases remain open.')]),
  ]);
  const result = await runCaseSplitGoal({
    domains: ['fixture.example'], model, maxCasesPerSplitGoal: 1,
    browser: { evidenceRoot: '/tmp/quest-fixture-evidence' },
    surreal: { url: 'http://127.0.0.1:8000', namespace: 'quest',
      database: 'fixture', username: 'root', password: 'fixture' },
  }, { models, storage: new MemoryStorage(),
    resolveScope: async () => ({ applicationId: 'fixture',
      contextId: 'fixture', scopeId: 'fixture' }),
    readQueue: async () => ({ domain: 'fixture.example', casesTotal: 2,
      eligible: [{ caseSourceId, evidenceCount: 2 }],
      blockedCounts: {}, scannedComplete: true }),
    reviewerExtensionsForJob: (job) => { seen.jobs.push(job); return [extension]; },
  });
  assert.equal(result.status, 'done');
  assert.equal(result.reviewsDelegated, 1);
  assert.equal(seen.inspected, 1);
  assert.equal(seen.split, 1);
  assert.ok(seen.jobs.some((job) => /\.case_[a-f0-9]{20}$/.test(job.jobId)));
});

test('split reviewer cannot inspect or mutate a parent outside its delegation', async () => {
  const extension = createCaseSplitReviewExtension({
    url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
    username: 'root', password: 'fixture', applicationId: 'fixture',
    contextId: 'fixture', scopeId: 'fixture', allowedOrigin: 'https://fixture.example',
    evidenceRoot: '/tmp/quest-fixture-evidence',
    reviewJobId: 'quest_' + 'a'.repeat(24) + '.case_' + 'b'.repeat(20),
    delegatedParentSourceId: 'fixture.aggregate',
    fetchImpl: async () => { throw new Error('No query should be reached'); },
  });
  for (const tool of extension.tools) {
    await assert.rejects(tool.execute({ parentSourceId: 'foreign.case' }),
      /outside the split reviewer delegation|not scoped to this exact parent/);
  }
});

test('domain-only split startup builds the real default reviewer without a target case', async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const result = await runCaseSplitGoal({
    domains: ['fixture.example'], model,
    browser: { evidenceRoot: '/tmp/quest-fixture-evidence' },
    surreal: { url: 'http://127.0.0.1:8000', namespace: 'quest',
      database: 'fixture', username: 'root', password: 'fixture' },
  }, { models, storage: new MemoryStorage(),
    resolveScope: async () => ({ applicationId: 'fixture',
      contextId: 'fixture', scopeId: 'fixture' }),
    readQueue: async () => ({ domain: 'fixture.example', casesTotal: 0,
      eligible: [], blockedCounts: {}, scannedComplete: true }),
  });
  assert.equal(result.status, 'done');
  assert.equal(result.reviewsDelegated, 0);
});
