import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj } from '@earendil-works/pi-schema';
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage, ToolResultEntry } from '@earendil-works/pi-durable';
import { createGoalCoordinatorExtension, createGoalControlCoordinatorExtension,
  validateGoal } from '../coordinator.mjs';
import { createDynamicMapperExtension } from '../mapper-dynamic.mjs';
import { createGoalStatePageExtension } from '../state-page.mjs';

const domain = 'fixture.example';
const late = { key: '/home?tab=t59', route: '/home', entryRoute: '/home', tab: 't59',
  observations: 1, linkedObservations: 0, caseSourceIds: [] };
const early = Array.from({ length: 50 }, (_, i) => ({
  ...late, key: '/home?tab=t' + String(i).padStart(2, '0'),
  tab: 't' + String(i).padStart(2, '0'),
}));
const inventory = { cases: [], frontier: { states: early, stateCount: 60, moreStates: true,
  unlinkedObservations: { sample: [] }, unlinkedInteractions: { sample: [] },
  controls: { routes: [], ambiguousInteractions: [] } } };

test('Pi root pages a late observed state and delegates it to a mapper child', async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const goal = validateGoal({ domains: [domain] },
    { allowedOrigins: ['https://' + domain] }, { scopeId: 'fixture' }, 'fixture_state_goal');
  const jobs = [];
  const mapper = (job) => defineExtension({ name: 'fixture-late-state-mapper', tools: [
    defineTool({ name: 'record_visit', description: 'Observe verified fixture state',
      parameters: obj({}), replay: 'safe', execute: async () => {
        jobs.push(job);
        return { output: [{ type: 'text', text: '{"standing":"candidate"}' }] };
      } }),
  ] });
  const dynamic = createDynamicMapperExtension({
    templateExtensions: [mapper({ jobId: 'template' })],
    buildExtensions: (job) => [mapper(job)],
  });
  const inspection = createGoalStatePageExtension([domain], async (host, token) => {
    assert.equal(host, domain);
    assert.equal(token, 'start');
    return { status: 'recorded_states', states: [late], stateCount: 60,
      returned: 1, nextCursor: null };
  });
  const coordinator = createGoalCoordinatorExtension({
    goal, inventoryReader: async () => inventory,
    stateReader: async (host, key) => {
      assert.equal(host, domain);
      assert.equal(key, late.key);
      return late;
    },
    scopeForDomain: async () => 'mapping_scope:fixture',
    mapperExtension: dynamic, mapperModel: model,
  });
  const registry = createRegistry();
  for (const ext of [dynamic, inspection, coordinator]) registry.install(ext);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('inspect_state_page',
      { domain, pageToken: 'start' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_mapping',
      { sliceId: 'late-1', domain, caseIds: [], focusKeys: [late.key] })],
    { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('record_visit', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Captured the live late state.')]),
    fauxAssistantMessage([fauxText('Late state was delegated.')]),
  ]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  try {
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model, extensions: [inspection, coordinator],
        instructions: 'Inspect a state page and delegate its late state.' },
    });
    const settled = await (await root.submit({ type: 'input',
      content: JSON.stringify({ domains: [domain] }), requestId: 'state-page-1' },
    BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, 'done');
    assert.equal(jobs.length, 1);
    assert.deepEqual(jobs[0].focusStates.map((state) => state.key), [late.key]);
    assert.equal(jobs[0].focusStates[0].entryRoute, '/home');
    const entries = await root.entries({}, 100, undefined, BACKGROUND_CONTEXT);
    assert.ok(entries.items.some((entry) => ToolResultEntry.is(entry) &&
      entry.model?.[0]?.toolName === 'inspect_state_page'));
  } finally { await harness.close(BACKGROUND_CONTEXT); }
});

test('control-page inspection accepts a recorded route beyond the inventory display', async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const goal = validateGoal({ domains: [domain] }, undefined,
    { scopeId: 'fixture' }, 'fixture_control_late');
  let lookedUp = 0, pageReads = 0;
  const mapper = defineExtension({ name: 'fixture-unused-mapper', tools: [
    defineTool({ name: 'fixture_unused', description: 'No-op', parameters: obj({}),
      execute: async () => ({ output: [] }) }),
  ] });
  const coordinator = createGoalControlCoordinatorExtension({
    goal, inventoryReader: async () => inventory,
    stateReader: async (_host, key) => { lookedUp++; return key === late.key ? late : null; },
    readPage: async () => { pageReads++; return { status: 'recorded_leads',
      routeKey: late.key, controls: [] }; },
    mapperExtension: mapper, mapperModel: model,
    scopeForDomain: async () => 'mapping_scope:fixture',
  });
  const registry = createRegistry();
  registry.install(mapper);
  registry.install(coordinator);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('inspect_control_page',
      { domain, routeKey: late.key, pageToken: 'start' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Late route control page inspected.')]),
  ]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  try {
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model, extensions: [coordinator], instructions: 'Inspect a late control route.' },
    });
    const settled = await (await root.submit({ type: 'input', content: 'Inspect route.',
      requestId: 'late-control-1' }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, 'done');
    assert.equal(lookedUp, 1);
    assert.equal(pageReads, 1);
  } finally { await harness.close(BACKGROUND_CONTEXT); }
});
