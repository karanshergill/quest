import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { obj, str } from "@earendil-works/pi-schema";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage, ToolResultEntry } from "@earendil-works/pi-durable";
import { createCoordinatorExtension, createGoalCoordinatorExtension, createGoalCaseFollowupExtension, createGoalReviewerCoordinatorExtension, createGoalCaidoCoordinatorExtension, CaidoJobDoc, ReviewerJobDoc, runMappingGoal, validateGoal, waitForGoalWithDeadline, GoalDeadlineExceeded } from "../coordinator.mjs";
import { createDynamicMapperExtension } from "../mapper-dynamic.mjs";

test("coordinator delegates once to an isolated mapper conversation", async () => {
  const context = BACKGROUND_CONTEXT;
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: "faux", modelId: faux.getModel().id };
  const job = {
    jobId: "fixture-one",
    target: "https://fixture.example/",
    scope: "current account",
    caseIds: ["home.route"],
  };
  let mapperWrites = 0;
  const mapper = defineExtension({
    name: "fixture-mapper",
    tools: [defineTool({
      name: "record_map_presence",
      description: "Fixture mapper database write",
      parameters: obj({}),
      execute: async () => {
        mapperWrites += 1;
        return { output: [{ type: "text", text: '{"claimStanding":"candidate","checkMap":0}' }] };
      },
    })],
  });
  const coordinator = createCoordinatorExtension({
    mapperExtensions: [mapper],
    mapperModel: model,
  });
  const registry = createRegistry();
  registry.install(mapper);
  registry.install(coordinator);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("delegate_mapping", job)], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("record_map_presence", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("Mapper wrote a candidate claim; workflow remains open.")]),
    fauxAssistantMessage([fauxText("Coordinator received the mapper report.")]),
  ]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const root = await harness.root(context, {
      agent: { model, extensions: [coordinator], instructions: "Delegate the fixture job." },
    });
    const request = { type: "input", content: "Map the fixture.", requestId: "fixture-one" };
    const settled = await (await root.submit(request, context)).wait(context);
    assert.equal(settled.status, "done");
    assert.equal(mapperWrites, 1);
    const entries = await root.entries({}, 100, undefined, context);
    const result = entries.items.find((entry) => ToolResultEntry.is(entry)
      && entry.model?.[0]?.toolName === "delegate_mapping");
    assert.ok(result, "root should receive a mapper tool result");
    const payload = JSON.parse(result.model[0].content.find((part) => part.type === "text").text);
    assert.equal(payload.jobId, job.jobId);
    assert.equal(payload.status, "done");
    assert.match(payload.report, /candidate claim/);
    assert.ok(payload.mapperConversationId);
    assert.notEqual(payload.mapperConversationId, root.id);
    await (await root.submit(request, context)).wait(context);
    assert.equal(mapperWrites, 1, "same request ID must not spawn a second mapper");
  } finally {
    await harness.close(context);
  }
});

test('main Pi coordinator chooses and delegates two distinct slices from scope inventory', async () => {
  const context = BACKGROUND_CONTEXT;
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const goal = validateGoal({ domains: ['fixture.example'] },
    { allowedOrigins: ['https://fixture.example'] }, { scopeId: 'fixture', contextId: 'fixture' }, 'fixture_goal');
  const cases = [{ sourceId: 'home.route' }, { sourceId: 'explore.route' }];
  const frontier = { states: [
    { key: '/home?tab=contracts', route: '/home', entryRoute: '/home', tab: 'contracts', observations: 3,
      linkedObservations: 0, caseSourceIds: ['home.route'] },
    { key: '/explore', route: '/explore', entryRoute: '/explore', tab: '', observations: 2,
      linkedObservations: 1, caseSourceIds: ['explore.route'] },
  ], unlinkedObservations: { sample: [
    { key: '/home?tab=contracts', sourceId: 'old-home-capture' },
  ] }, unlinkedInteractions: { sample: [
    { beforeKey: '/home?tab=contracts', afterKey: '/home?tab=contracts', sourceId: 'old-home-action' },
  ] }, controls: { routes: [
    { key: '/home?tab=contracts', controls: [{ key: 'filter1', role: 'button',
      label: 'Filter', disabled: false, riskHint: 'unknown_effect',
      evidenceIds: ['ui_observation:map_fixture'] }] },
  ], ambiguousInteractions: [{ routeKey: '/home?tab=contracts',
    evidenceId: 'interaction_occurrence:map_fixture', action: 'click', snapshotChanged: true }] } };
  let inspections = 0;
  const inspection = defineExtension({ name: 'fixture-scope-inspection', tools: [defineTool({
    name: 'inspect_mapping_scope', description: 'Fixture inventory', parameters: obj({}),
    execute: async () => {
      inspections++;
      return { output: [{ type: 'text', text: JSON.stringify({ cases, total: 2 }) }] };
    },
  })] });
  const writes = [];
  const fixtureMapper = (job) => defineExtension({ name: 'fixture-child-tools', tools: [defineTool({
    name: 'record_map_presence', description: 'Fixture evidence write', parameters: obj({}),
    execute: async () => {
      writes.push({ jobId: job.jobId, caseIds: job.caseIds, focusStates: job.focusStates });
      return { output: [{ type: 'text', text: JSON.stringify({ jobId: job.jobId, standing: 'candidate' }) }] };
    },
  })] });
  const dynamic = createDynamicMapperExtension({
    templateExtensions: [fixtureMapper({ jobId: 'template', caseIds: [] })],
    buildExtensions: (job) => [fixtureMapper(job)],
  });
  const coordinator = createGoalCoordinatorExtension({
    goal, inventoryReader: async () => ({ cases, frontier }), mapperExtension: dynamic,
    mapperModel: model,
  });
  const registry = createRegistry();
  for (const extension of [inspection, dynamic, coordinator]) registry.install(extension);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('inspect_mapping_scope', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_mapping', { sliceId: 'home-1', domain: 'fixture.example', caseIds: ['home.route'], focusKeys: ['/home?tab=contracts'] })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('record_map_presence', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Home captured as candidate.')]),
    fauxAssistantMessage([fauxToolCall('inspect_mapping_scope', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_mapping', { sliceId: 'explore-1', domain: 'fixture.example', caseIds: ['explore.route'], focusKeys: ['/explore'] })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('record_map_presence', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Explore captured as candidate.')]),
    fauxAssistantMessage([fauxToolCall('inspect_mapping_scope', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Two slices were observed; candidate claims remain unresolved.')]),
  ]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const root = await harness.root(context, {
      agent: { model, extensions: [inspection, coordinator], instructions: 'Inspect, plan, delegate, inspect.' },
    });
    const request = { type: 'input', content: JSON.stringify({ domains: goal.domains }), requestId: 'fixture-goal' };
    const settled = await (await root.submit(request, context)).wait(context);
    assert.equal(settled.status, 'done');
    assert.equal(inspections, 3);
    const entries = await root.entries({}, 100, undefined, context);
    const delegations = entries.items.filter((entry) => ToolResultEntry.is(entry) &&
      entry.model?.[0]?.toolName === 'delegate_mapping').map((entry) =>
      JSON.parse(entry.model[0].content.find((part) => part.type === 'text').text));
    assert.deepEqual(delegations.map((item) => item.status), ['done', 'done'],
      `Mapper delegation results: ${JSON.stringify(delegations)}`);
    assert.deepEqual(writes, [
      { jobId: 'fixture_goal.home-1', caseIds: ['home.route'], focusStates: [{
        ...frontier.states[0], unlinkedObservationSourceIds: ['old-home-capture'],
        unlinkedInteractionSourceIds: ['old-home-action'],
        controlLeads: frontier.controls.routes[0].controls,
        ambiguousActions: [{ evidenceId: 'interaction_occurrence:map_fixture',
          action: 'click', snapshotChanged: true }],
      }] },
      { jobId: 'fixture_goal.explore-1', caseIds: ['explore.route'], focusStates: [{
        ...frontier.states[1], unlinkedObservationSourceIds: [], unlinkedInteractionSourceIds: [],
        controlLeads: [], ambiguousActions: [],
      }] },
    ]);
    const children = delegations.map((item) => item.mapperConversationId);
    assert.equal(children.length, 2);
    assert.notEqual(children[0], children[1]);
    await (await root.submit(request, context)).wait(context);
    assert.equal(writes.length, 2, 'goal replay must not dispatch new children');
  } finally {
    await harness.close(context);
  }
});

test('case follow-up inspection is bound to validated domains before run ID creation', async () => {
  const extension = createGoalCaseFollowupExtension(
    { domains: ['fixture.example'] },
    async (domain) => ({ domain, observedUnmapped: 1, scannedComplete: true,
      routes: { proposal: { count: 1 } } }));
  const tool = extension.tools.find((item) => item.name === 'inspect_case_followups');
  assert.ok(tool);
  const result = await tool.execute({ domain: 'fixture.example' });
  const queue = JSON.parse(result.output[0].text);
  assert.equal(queue.domain, 'fixture.example');
  assert.equal(queue.routes.proposal.count, 1);
  await assert.rejects(tool.execute({ domain: 'outside.example' }), /outside the declared goal/);
});

test('domain-only goal bootstraps from browser evidence and then maps its discovered case', async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const observed = { scopeExists: false, caseStatus: null, capture: false,
    inspections: 0, delegations: [], closed: [] };
  const inventoryReader = async () => {
    observed.inspections++;
    return { bootstrapNeeded: !observed.scopeExists || !observed.caseStatus,
      total: observed.caseStatus ? 1 : 0,
      cases: observed.caseStatus ? [{ sourceId: 'entry.route', status: observed.caseStatus }] : [],
      counts: { unvisited: observed.caseStatus === 'unvisited' ? 1 : 0,
        observed_unmapped: observed.caseStatus === 'observed_unmapped' ? 1 : 0 },
      gaps: { number: observed.caseStatus === 'observed_unmapped' ? 1 : null },
      claimStanding: { active: 0, candidate: observed.caseStatus === 'observed_unmapped' ? 1 : 0 },
    };
  };
  const mapperExtensionsForJob = (job) => {
    const extension = defineExtension({
    name: 'fixture-domain-mapper', tools: [
      defineTool({ name: 'observe_page', description: 'Capture entry evidence', parameters: obj({}),
        replay: 'safe', execute: async () => {
          observed.capture = true;
          return { output: [{ type: 'text', text: '{"sourceId":"entry-before"}' }] };
        } }),
      defineTool({ name: 'bootstrap_domain_scope', description: 'Create evidence-backed scope',
        parameters: obj({}), replay: 'safe', execute: async () => {
          assert.equal(job.mode, 'discover');
          assert.equal(observed.capture, true);
          observed.scopeExists = true;
          return { output: [{ type: 'text', text: '{"scopeId":"mapping_scope:disc_fixture"}' }] };
        } }),
      defineTool({ name: 'register_discovered_case', description: 'Create observed case',
        parameters: obj({}), replay: 'safe', execute: async () => {
          assert.equal(job.mode, 'discover');
          observed.caseStatus = 'unvisited';
          return { output: [{ type: 'text', text: '{"caseSourceId":"entry.route","status":"unvisited"}' }] };
        } }),
      defineTool({ name: 'record_map_case_progress', description: 'Link independently captured evidence',
        parameters: obj({}), replay: 'safe', execute: async () => {
          assert.equal(job.mode, 'map');
          assert.deepEqual(job.caseIds, ['entry.route']);
          observed.caseStatus = 'observed_unmapped';
          observed.delegations.push({ jobId: job.jobId, mode: job.mode, caseIds: job.caseIds });
          return { output: [{ type: 'text', text: '{"status":"observed_unmapped"}' }] };
        } }),
    ],
    });
    Object.defineProperty(extension, 'close', { value: async () => observed.closed.push(job.jobId) });
    return [extension];
  };
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('inspect_mapping_scope', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_mapping',
      { sliceId: 'discover-1', domain: 'fixture.example', caseIds: [], focusKeys: [] })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('observe_page', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('bootstrap_domain_scope', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('register_discovered_case', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Entry case registered from captured page.')]),
    fauxAssistantMessage([fauxToolCall('inspect_mapping_scope', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_mapping',
      { sliceId: 'entry-1', domain: 'fixture.example', caseIds: ['entry.route'], focusKeys: [] })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('record_map_case_progress', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Entry case observed, candidate evidence remains unresolved.')]),
    fauxAssistantMessage([fauxToolCall('inspect_mapping_scope', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('One observed case; active claim count zero, one gap.')]),
  ]);
  const result = await runMappingGoal({
    domains: ['fixture.example'], model, browser: { interceptor: {}, evidenceRoot: '/tmp/quest-fixture' },
    surreal: { url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'test',
      username: 'root', password: 'fixture' },
  }, { models, storage: new MemoryStorage(),
    resolveScope: async (_config, domain) => {
      assert.equal(domain, 'fixture.example');
      return { applicationId: 'disc_fixture', contextId: 'disc_fixture', scopeId: 'disc_fixture' };
    },
    readInventory: inventoryReader, mapperExtensionsForJob,
    browserPreflight: async () => ({ status: 'ready', blockers: [], limitations: [] }) });
  assert.equal(result.status, 'done');
  assert.match(result.runId, /^quest_[a-f0-9]{24}$/);
  assert.equal(result.inventories[0].inventory.cases[0].status, 'observed_unmapped');
  assert.equal(observed.inspections, 6);
  assert.equal(observed.delegations.length, 1);
  assert.match(observed.delegations[0].jobId, /\.entry-1$/);
  assert.match(result.answer, /one gap/i);
  assert.ok(observed.closed.includes('quest_template'));
  assert.ok(observed.closed.some((jobId) => jobId.endsWith('.discover-1')));
  assert.ok(observed.closed.some((jobId) => jobId.endsWith('.entry-1')));
  assert.equal(new Set(observed.closed).size, observed.closed.length,
    'each child binding must be closed once');
});

test('goal coordinator delegates an unlinked feature candidate to an isolated reviewer child', async () => {
  const context = BACKGROUND_CONTEXT;
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const claimId = 'claim:map_feature_aaaaaaaaaaaaaaaaaaaaaaaa';
  const evidenceId = 'ui_observation:map_aaaaaaaaaaaaaaaaaaaaaaaa';
  const goal = validateGoal({ domains: ['fixture.example'] },
    { allowedOrigins: ['https://fixture.example'] }, {}, 'fixture_review_goal');
  const seen = [];
  const candidateReader = async () => ({ claimStanding: { candidateClaimIds: [] },
    reviewQueue: { candidateClaimIds: [claimId], count: 1, scannedComplete: true } });
  const fixtureReview = defineExtension({ name: 'fixture-review-tools', tools: [
    defineTool({ name: 'inspect_claim_evidence', description: 'Read verified fixture evidence',
      parameters: obj({ claimId: str() }), replay: 'safe',
      execute: async ({ claimId: requested }) => {
        seen.push('inspect:' + requested);
        return { output: [{ type: 'text', text: JSON.stringify({
          claimId: requested, evidenceIds: [evidenceId],
          previews: [{ evidenceId, snapshot: 'heading Home' }],
        }) }] };
      } }),
    defineTool({ name: 'accept_observed_claim', description: 'Accept reviewed fixture evidence',
      parameters: obj({ claimId: str() }), replay: 'safe',
      execute: async ({ claimId: requested }) => {
        seen.push('accept:' + requested);
        return { output: [{ type: 'text', text: '{"standing":"active"}' }] };
      } }),
  ] });
  const dynamic = createDynamicMapperExtension({
    templateExtensions: [fixtureReview], buildExtensions: async (job) => {
      assert.equal(job.domain, 'fixture.example');
      assert.equal(job.claimId, claimId);
      return [fixtureReview];
    },
    jobDoc: ReviewerJobDoc, extensionName: 'fixture-review-dynamic',
  });
  const coordinator = createGoalReviewerCoordinatorExtension({
    goal, inventoryReader: candidateReader, scopeForDomain: async () => 'mapping_scope:fixture',
    reviewerExtension: dynamic, reviewerModel: model, maxReviewsPerGoal: 1,
  });
  const registry = createRegistry();
  registry.install(dynamic);
  registry.install(coordinator);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('delegate_claim_review',
      { domain: 'fixture.example', claimId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('inspect_claim_evidence', { claimId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('accept_observed_claim', { claimId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Accepted the narrow visible presence claim.')]),
    fauxAssistantMessage([fauxText('Reviewer completed; one claim was accepted.')]),
  ]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const root = await harness.root(context, {
      agent: { model, extensions: [coordinator], instructions: 'Delegate a review.' },
    });
    const input = { type: 'input', content: 'Review the candidate.', requestId: 'fixture-review-1' };
    const settled = await (await root.submit(input, context)).wait(context);
    assert.equal(settled.status, 'done');
    assert.deepEqual(seen, ['inspect:' + claimId, 'accept:' + claimId]);
    const entries = await root.entries({}, 100, undefined, context);
    const result = entries.items.find((entry) => ToolResultEntry.is(entry)
      && entry.model?.[0]?.toolName === 'delegate_claim_review');
    assert.ok(result);
    const payload = JSON.parse(result.model[0].content.find((part) => part.type === 'text').text);
    assert.equal(payload.claimId, claimId);
    assert.equal(payload.status, 'done');
    assert.ok(payload.reviewerConversationId);
    assert.notEqual(payload.reviewerConversationId, root.id);
    await (await root.submit(input, context)).wait(context);
    assert.equal(seen.length, 2, 'replayed root input must not review twice');
  } finally {
    await harness.close(context);
  }
});

test('root delegates optional proxy collection to a separate bounded child', async () => {
  const context = BACKGROUND_CONTEXT;
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const goal = validateGoal({ domains: ['fixture.example'] },
    { allowedOrigins: ['https://fixture.example'] }, {}, 'fixture_proxy_goal');
  let calls = 0;
  const proxyTool = defineExtension({ name: 'fixture-proxy-tool', tools: [
    defineTool({ name: 'collect_proxy_evidence', description: 'Scoped proxy fixture',
      parameters: obj({ domain: str() }), replay: 'safe',
      execute: async ({ domain }) => {
        assert.equal(domain, 'fixture.example');
        calls++;
        return { output: [{ type: 'text', text: '{"status":"unavailable","acceptedClaims":0}' }] };
      } }),
  ] });
  const dynamic = createDynamicMapperExtension({
    templateExtensions: [proxyTool], buildExtensions: async () => [proxyTool],
    jobDoc: CaidoJobDoc, extensionName: 'fixture-proxy-dynamic',
  });
  const delegate = createGoalCaidoCoordinatorExtension({
    goal, inventoryReader: async () => ({ bootstrapNeeded: false, total: 1 }),
    scopeForDomain: async () => 'mapping_scope:fixture',
    caidoExtension: dynamic, caidoModel: model,
  });
  const registry = createRegistry();
  registry.install(dynamic);
  registry.install(delegate);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('delegate_proxy_collection',
      { domain: 'fixture.example' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('collect_proxy_evidence',
      { domain: 'fixture.example' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Caido project unavailable; network evidence remains open.')]),
    fauxAssistantMessage([fauxText('Proxy child reported unavailable.')]),
  ]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const root = await harness.root(context, {
      agent: { model, extensions: [delegate], instructions: 'Delegate proxy evidence.' },
    });
    const input = { type: 'input', content: 'Collect proxy evidence.', requestId: 'proxy-1' };
    const settled = await (await root.submit(input, context)).wait(context);
    assert.equal(settled.status, 'done');
    assert.equal(calls, 1);
    const entries = await root.entries({}, 100, undefined, context);
    const record = entries.items.find((entry) => ToolResultEntry.is(entry)
      && entry.model?.[0]?.toolName === 'delegate_proxy_collection');
    const payload = JSON.parse(record.model[0].content.find((part) => part.type === 'text').text);
    assert.equal(payload.status, 'done');
    assert.ok(payload.proxyConversationId);
    assert.notEqual(payload.proxyConversationId, root.id);
    await (await root.submit(input, context)).wait(context);
    assert.equal(calls, 1);
  } finally {
    await harness.close(context);
  }
});

test('goal blocks before Pi initialization when the Interceptor context is absent', async () => {
  let initialized = false;
  await assert.rejects(runMappingGoal({
    domains: ['fixture.example'], browser: { interceptor: {}, evidenceRoot: '/tmp/quest-fixture' },
    surreal: {},
  }, {
    browserPreflight: async () => ({ status: 'blocked', blockers: [{
      code: 'no_connected_context', detail: 'Interceptor has no connected Chromium context',
    }], limitations: [{ code: 'idle_cdp_not_configured' }] }),
    resolveScope: async () => { initialized = true; throw new Error('Should not resolve scope'); },
  }), (error) => {
    assert.equal(error.name, 'BrowserReadinessError');
    assert.equal(error.report.blockers[0].code, 'no_connected_context');
    return true;
  });
  assert.equal(initialized, false);
});


test('mapping deadline aborts the owned Pi work before reporting timeout', async () => {
  let abortStarted = false;
  let abortFinished = false;
  let settle;
  const waiting = new Promise((resolve) => { settle = resolve; });
  const root = { abort: async () => {
    abortStarted = true;
    await new Promise((resolve) => setTimeout(resolve, 20));
    abortFinished = true;
    settle({ status: 'unanswered' });
  } };
  await assert.rejects(waitForGoalWithDeadline(root,
    { wait: async () => waiting }, BACKGROUND_CONTEXT, 10),
  (error) => error instanceof GoalDeadlineExceeded && error.timeoutMs === 10);
  assert.equal(abortStarted, true);
  assert.equal(abortFinished, true);
});

test('completed mapping goal does not abort its Pi conversation', async () => {
  let aborted = false;
  const settled = await waitForGoalWithDeadline(
    { abort: async () => { aborted = true; } },
    { wait: async () => ({ status: 'done' }) }, BACKGROUND_CONTEXT, 1000);
  assert.equal(settled.status, 'done');
  assert.equal(aborted, false);
});
