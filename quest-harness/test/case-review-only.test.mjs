import assert from 'node:assert/strict';
import test from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool, MemoryStorage } from '@earendil-works/pi-durable';
import { readCaseContractQueue, runCaseReviewGoal } from '../case-review-only.mjs';
import { createPresenceCaseReviewExtension } from '../case-reconcile.mjs';

test('domain-only Pi root delegates a bounded independent case reviewer without a browser', async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const caseSourceId = 'fixture.empty';
  const observed = { inspected: 0, reconciled: 0, jobs: [], queueReads: 0 };
  const extension = defineExtension({ name: 'fixture-independent-case-review', tools: [
    defineTool({ name: 'inspect_presence_case', replay: 'safe',
      description: 'Read stored verified fixture evidence', parameters: obj({ caseSourceId: str() }),
      execute: async ({ caseSourceId: selected }) => {
        assert.equal(selected, caseSourceId); observed.inspected++;
        return { output: [{ type: 'text', text: JSON.stringify({ eligible: true,
          caseSourceId, label: 'Fixture empty state',
          evidenceIds: ['ui_observation:fixture'], claimId: 'claim:fixture',
          preview: { snapshot: 'heading Fixture empty state',
            screenshotSha256: 'a'.repeat(64), snapshotSha256: 'b'.repeat(64) } }) }] };
      } }),
    defineTool({ name: 'reconcile_presence_case', replay: 'safe',
      description: 'Record exact fixture review', parameters: obj({ caseSourceId: str() }),
      execute: async ({ caseSourceId: selected }) => {
        assert.equal(selected, caseSourceId); observed.reconciled++;
        return { output: [{ type: 'text', text: '{"status":"reconciled"}' }] };
      } }),
  ] });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('inspect_case_review_queue', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_presence_case_review',
      { domain: 'fixture.example', caseSourceId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('inspect_presence_case', { caseSourceId })],
      { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('reconcile_presence_case', { caseSourceId })],
      { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('This one state presence was independently reconciled.')]),
    fauxAssistantMessage([fauxText('One narrow case; all other coverage remains unknown.')]),
  ]);
  const result = await runCaseReviewGoal({
    domains: ['fixture.example'], model, maxCasesPerReviewGoal: 1,
    browser: { evidenceRoot: '/tmp/quest-fixture-evidence' },
    surreal: { url: 'http://127.0.0.1:8000', namespace: 'quest',
      database: 'fixture', username: 'root', password: 'fixture' },
  }, { models, storage: new MemoryStorage(),
    resolveScope: async () => ({ applicationId: 'fixture',
      contextId: 'fixture', scopeId: 'fixture' }),
    readQueue: async () => {
      observed.queueReads++;
      return { domain: 'fixture.example', casesTotal: 2, observedUnmapped: 2,
        eligible: [{ caseSourceId, caseId: 'coverage_case:fixture' }],
        blockedCounts: { requires_exactly_one_ui_observation: 1 },
        scannedComplete: true };
    },
    reviewerExtensionsForJob: (job) => {
      observed.jobs.push(job);
      return [extension];
    },
  });
  assert.equal(result.status, 'done');
  assert.equal(result.reviewsDelegated, 1);
  assert.equal(observed.inspected, 1);
  assert.equal(observed.reconciled, 1);
  assert.ok(observed.queueReads >= 2);
  assert.ok(observed.jobs.some((job) => /\.case_[a-f0-9]{20}$/.test(job.jobId)));
  assert.equal(result.queues[0].eligible.length, 0);
  assert.equal(result.queues[0].blockedCounts.requires_exactly_one_ui_observation, 1);
});

test('case reviewer extension cannot inspect or reconcile outside delegated case', async () => {
  const extension = createPresenceCaseReviewExtension({
    url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
    username: 'root', password: 'fixture', applicationId: 'fixture',
    contextId: 'fixture', scopeId: 'fixture', allowedOrigin: 'https://fixture.example',
    evidenceRoot: '/tmp/quest-fixture-evidence', delegatedCaseSourceId: 'fixture.empty',
    fetchImpl: async () => { throw new Error('No query should be reached'); },
  });
  const inspect = extension.tools.find((tool) => tool.name === 'inspect_presence_case');
  const reconcile = extension.tools.find((tool) => tool.name === 'reconcile_presence_case');
  await assert.rejects(inspect.execute({ caseSourceId: 'other.case' }),
    /outside the independent review delegation/);
  await assert.rejects(reconcile.execute({ caseSourceId: 'other.case' }),
    /outside the independent review delegation/);
});

test('contract review queue preserves a finite blocker for each unresolved case', async () => {
  const rows = [
    { id: 'coverage_case:one', source_id: 'fixture.one', status: 'observed_unmapped' },
    { id: 'coverage_case:two', source_id: 'fixture.two', status: 'observed_unmapped' },
    { id: 'coverage_case:three', source_id: 'fixture.three', status: 'observed_unmapped' },
  ];
  const queue = await readCaseContractQueue({
    url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
    username: 'root', password: 'fixture', fetchImpl: async () => ({
      ok: true, json: async () => [{ status: 'OK', result: rows }] }),
  }, 'fixture.example', { applicationId: 'fixture', contextId: 'fixture',
    scopeId: 'fixture' }, { inspectCase: async (_config, sourceId) => {
    if (sourceId === 'fixture.two') throw new Error('private inspection detail');
    if (sourceId === 'fixture.three') return { eligible: false,
      blockers: ['inspection_unavailable'] };
    return { eligible: false, blockers: ['claim_has_unresolved_review_decision:secret'] };
  } });
  assert.deepEqual(queue.blockedCases, [
    { caseSourceId: 'fixture.one', caseId: 'coverage_case:one',
      blockers: ['claim_has_unresolved_review_decision'] },
    { caseSourceId: 'fixture.two', caseId: 'coverage_case:two',
      blockers: ['input_inspection_failed'] },
    { caseSourceId: 'fixture.three', caseId: 'coverage_case:three',
      blockers: ['inspection_unavailable'] },
  ]);
  assert.equal(queue.inspectionFailures, 2);
  assert.equal(queue.scannedComplete, false);
  assert.equal(JSON.stringify(queue).includes('private inspection detail'), false);
});

