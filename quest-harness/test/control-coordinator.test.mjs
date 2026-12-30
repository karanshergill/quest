import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj } from '@earendil-works/pi-schema';
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage, ToolResultEntry } from '@earendil-works/pi-durable';
import { createGoalControlCoordinatorExtension, validateGoal } from '../coordinator.mjs';
import { createDynamicMapperExtension } from '../mapper-dynamic.mjs';

test('root delegates only the inspected verified page to an isolated mapper', async () => {
  const context = BACKGROUND_CONTEXT;
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const goal = validateGoal({ domains: ['fixture.example'] }, {}, {}, 'fixture_control');
  const lead = { key: 'a'.repeat(20), role: 'button', label: 'Filter',
    riskHint: 'unknown_effect', evidenceIds: ['ui_observation:map_fixture'],
    captureSourceIds: ['job/first'] };
  const page = { status: 'verified_leads', domain: 'fixture.example', routeKey: '/explore',
    pageToken: 'bound-token', nextCursor: 'next-token',
    snapshotCutoff: '2026-01-01T00:00:00.000Z', controlCount: 27,
    returned: 1, controls: [lead], ambiguousActions: [],
    verification: { observationsVerified: 2, failures: 0 } };
  const inventory = { cases: [], frontier: { states: [{ key: '/explore',
    route: '/explore', entryRoute: '/explore', tab: '', observations: 2,
    linkedObservations: 1, caseSourceIds: [] }] } };
  const captured = [];
  const fixtureMapper = (job) => defineExtension({ name: 'fixture-page-mapper',
    tools: [defineTool({ name: 'record_map_presence', description: 'Fixture write',
      parameters: obj({}), execute: async () => {
        captured.push(job);
        return { output: [{ type: 'text', text: '{"claimStanding":"candidate"}' }] };
      } })] });
  const dynamic = createDynamicMapperExtension({
    templateExtensions: [fixtureMapper({ jobId: 'template', caseIds: [] })],
    buildExtensions: (job) => [fixtureMapper(job)],
  });
  const ext = createGoalControlCoordinatorExtension({
    goal, inventoryReader: async () => inventory,
    scopeForDomain: async () => 'mapping_scope:fixture',
    readPage: async (_domain, _route, token) => token === 'start' || token === 'bound-token'
      ? page : { status: 'frontier_changed', controls: [] },
    mapperExtension: dynamic, mapperModel: model,
  });
  const registry = createRegistry();
  registry.install(dynamic);
  registry.install(ext);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('inspect_control_page',
      { domain: 'fixture.example', routeKey: '/explore', pageToken: 'start' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_control_page',
      { sliceId: 'explore-page-1', domain: 'fixture.example',
        routeKey: '/explore', pageToken: 'bound-token' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('record_map_presence', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Captured a candidate.')]),
    fauxAssistantMessage([fauxText('Page delegated once.')]),
  ]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const root = await harness.root(context, { agent: {
      model, extensions: [ext], instructions: 'Inspect and delegate one verified page.',
    } });
    const request = { type: 'input', content: 'Inspect controls', requestId: 'control-page-1' };
    const settled = await (await root.submit(request, context)).wait(context);
    assert.equal(settled.status, 'done');
    const diagnosticEntries = await root.entries({}, 100, undefined, context);
    const diagnostic = diagnosticEntries.items.filter((entry) => ToolResultEntry.is(entry))
      .map((entry) => ({ name: entry.model?.[0]?.toolName,
        text: entry.model?.[0]?.content?.find((part) => part.type === 'text')?.text }));
    assert.equal(captured.length, 1, JSON.stringify(diagnostic));
    assert.equal(captured[0].mode, 'discover');
    assert.deepEqual(captured[0].focusStates[0].controlLeads, [lead]);
    assert.equal(captured[0].focusStates[0].controlPage.nextCursor, 'next-token');
    const entries = await root.entries({}, 100, undefined, context);
    const delegation = entries.items.find((entry) => ToolResultEntry.is(entry) &&
      entry.model?.[0]?.toolName === 'delegate_control_page');
    assert.ok(delegation);
    const payload = JSON.parse(delegation.model[0].content.find((part) => part.type === 'text').text);
    assert.notEqual(payload.mapperConversationId, root.id);
    assert.deepEqual(payload.controlPageOutcome.selectedControlKeys, [lead.key]);
    assert.equal(payload.controlPageOutcome.status, 'no_recorded_action_evidence');
    assert.equal(payload.controlPageOutcome.newRecordedActions, 0);
    assert.equal(payload.controlPageOutcome.nextCursor, 'next-token');
    await (await root.submit(request, context)).wait(context);
    assert.equal(captured.length, 1);
  } finally {
    await harness.close(context);
  }
  await assert.rejects(ext.tools.find((tool) => tool.name === 'delegate_control_page')
    .execute({ sliceId: 'stale', domain: 'fixture.example', routeKey: '/explore',
      pageToken: 'old-token' }, {}, context), /Inspect a current nonempty verified page/);
});
