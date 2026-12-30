import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj } from '@earendil-works/pi-schema';
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { createGoalIdleConfirmationExtension, validateGoal } from '../coordinator.mjs';
import { createDynamicMapperExtension } from '../mapper-dynamic.mjs';

test('root passes an exact prior-job proof to a browser-free confirmation child', async () => {
  const context = BACKGROUND_CONTEXT;
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const goal = validateGoal({ domains: ['fixture.example'] }, undefined,
    { scopeId: 'fixture', contextId: 'fixture' }, 'fixture_goal');
  const sourceJobId = 'quest_' + 'a'.repeat(24) + '.map_one';
  const rootPath = '/tmp/quest-fixture-evidence';
  const dir = 'job-' + createHash('sha256').update(sourceJobId).digest('hex').slice(0, 16);
  const packageArgs = { sliceId: 'confirm_one', domain: 'fixture.example',
    sourceJobId, idleId: 'idle_one', beforeSourceId: 'before_one',
    afterSourceId: 'after_one', stateId: 'ui_state:fixture',
    idleProofPath: rootPath + '/' + dir + '/idle_one.idle.json',
    idleProofSha256: 'b'.repeat(64),
    beforeClaimId: 'claim:map_presence_' + 'c'.repeat(24),
    afterClaimId: 'claim:map_presence_' + 'd'.repeat(24) };
  const jobs = [];
  const bound = (job) => defineExtension({ name: 'fixture-idle-child', tools: [
    defineTool({ name: 'confirm_map_idle', description: 'Confirm fixture proof',
      parameters: obj({}), execute: async () => {
        jobs.push(job);
        return { output: [{ type: 'text', text: '{"confirmed":true}' }] };
      } }),
  ] });
  const dynamic = createDynamicMapperExtension({
    templateExtensions: [bound({ jobId: 'template', caseIds: [] })],
    buildExtensions: async (job) => [bound(job)],
    extensionName: 'fixture-idle-dynamic',
  });
  const coordinator = createGoalIdleConfirmationExtension({
    goal, inventoryReader: async () => ({ bootstrapNeeded: false, total: 1 }),
    scopeForDomain: async () => 'mapping_scope:fixture',
    idleExtension: dynamic, model, evidenceRoot: rootPath,
  });
  const registry = createRegistry();
  registry.install(dynamic);
  registry.install(coordinator);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('delegate_idle_confirmation', packageArgs)],
      { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('confirm_map_idle', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Proof confirmed for one observed state.')]),
    fauxAssistantMessage([fauxText('Confirmation child returned.')]),
  ]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const root = await harness.root(context, { agent: {
      model, extensions: [coordinator], instructions: 'Confirm exact prior proof.',
    } });
    const settled = await (await root.submit({ type: 'input',
      content: 'Confirm fixture proof', requestId: 'fixture-idle-confirm' }, context)).wait(context);
    assert.equal(settled.status, 'done');
    assert.equal(jobs.length, 1);
    assert.deepEqual(jobs[0].caseIds, []);
    assert.equal(jobs[0].idleConfirmation.sourceJobId, sourceJobId);
    assert.equal(jobs[0].idleConfirmation.idleProofSha256, 'b'.repeat(64));
    assert.equal(jobs[0].mode, 'idle_confirmation');
  } finally { await harness.close(context); }
});
