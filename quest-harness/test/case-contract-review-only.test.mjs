import assert from 'node:assert/strict';
import test from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool, MemoryStorage } from '@earendil-works/pi-durable';
import { runContractReviewGoal } from '../case-review-only.mjs';
import { createCaseContractReviewExtension } from '../case-contract.mjs';

test('domain-only Pi coordinator delegates one exact contract to an independent child', async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const caseSourceId = 'fixture.flow';
  const seen = { inspected: 0, accepted: 0, jobs: [] };
  const extension = defineExtension({ name: 'fixture-case-contract-review', tools: [
    defineTool({ name: 'inspect_case_contract', replay: 'safe',
      description: 'Inspect verified fixture contract', parameters: obj({ caseSourceId: str() }),
      execute: async ({ caseSourceId: selected }) => {
        assert.equal(selected, caseSourceId); seen.inspected++;
        return { output: [{ type: 'text', text: JSON.stringify({ eligible: true,
          caseSourceId, contractId: 'quest_case_contract:fixture',
          states: [{ observationId: 'ui_observation:before' },
            { observationId: 'ui_observation:after' }],
          actions: [{ interactionId: 'interaction_occurrence:click' }] }) }] };
      } }),
    defineTool({ name: 'accept_case_contract', replay: 'safe',
      description: 'Accept one exact fixture case', parameters: obj({ caseSourceId: str() }),
      execute: async ({ caseSourceId: selected }) => {
        assert.equal(selected, caseSourceId); seen.accepted++;
        return { output: [{ type: 'text', text: '{"status":"reconciled"}' }] };
      } }),
  ] });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('inspect_case_review_queue', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_case_contract_review',
      { domain: 'fixture.example', caseSourceId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('inspect_case_contract', { caseSourceId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('accept_case_contract', { caseSourceId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('The exact fixture sequence was reviewed.')]),
    fauxAssistantMessage([fauxText('Other app areas remain open.')]),
  ]);
  const result = await runContractReviewGoal({
    domains: ['fixture.example'], model, maxCasesPerReviewGoal: 1,
    browser: { evidenceRoot: '/tmp/quest-fixture-evidence' },
    surreal: { url: 'http://127.0.0.1:8000', namespace: 'quest',
      database: 'fixture', username: 'root', password: 'fixture' },
  }, { models, storage: new MemoryStorage(),
    resolveScope: async () => ({ applicationId: 'fixture',
      contextId: 'fixture', scopeId: 'fixture' }),
    readQueue: async () => ({ domain: 'fixture.example', casesTotal: 2,
      observedUnmapped: 2, eligible: [{ caseSourceId, caseId: 'coverage_case:fixture' }],
      blockedCounts: { no_case_contract_proposal: 1 }, scannedComplete: true }),
    reviewerExtensionsForJob: (job) => { seen.jobs.push(job); return [extension]; },
  });
  assert.equal(result.status, 'done');
  assert.equal(result.reviewsDelegated, 1);
  assert.equal(seen.inspected, 1);
  assert.equal(seen.accepted, 1);
  assert.ok(seen.jobs.some((job) => /\.case_[a-f0-9]{20}$/.test(job.jobId)));
});

test('case contract reviewer cannot cross its delegated case boundary', async () => {
  const extension = createCaseContractReviewExtension({
    url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
    username: 'root', password: 'fixture', applicationId: 'fixture',
    contextId: 'fixture', scopeId: 'fixture', allowedOrigin: 'https://fixture.example',
    evidenceRoot: '/tmp/quest-fixture-evidence', delegatedCaseSourceId: 'fixture.flow',
    fetchImpl: async () => { throw new Error('No query should be reached'); },
  });
  for (const tool of extension.tools) {
    await assert.rejects(tool.execute({ caseSourceId: 'foreign.case' }),
      /outside the independent review delegation/);
  }
});
