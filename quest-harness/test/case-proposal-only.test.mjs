import assert from 'node:assert/strict';
import test from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool, MemoryStorage } from '@earendil-works/pi-durable';
import { readCaseProposalQueue, runCaseProposalGoal } from '../case-proposal-only.mjs';

const scope = { applicationId: 'fixture', contextId: 'fixture', scopeId: 'fixture' };
const surreal = { url: 'http://127.0.0.1:8000', namespace: 'quest',
  database: 'fixture', username: 'root', password: 'fixture' };
const browser = { evidenceRoot: '/tmp/quest-fixture-evidence' };

test('proposal queue inspects only open cases without contracts and admits only structurally feasible evidence', async () => {
  const inspected = [];
  const fetchImpl = async (_url, { body }) => {
    assert.match(body, /FROM coverage_case/);
    assert.match(body, /FROM quest_case_contract/);
    assert.match(body, /application:fixture/);
    assert.match(body, /mapping_scope:fixture/);
    const evidence = ['ui_observation:first'];
    const cases = [
      { id: 'coverage_case:fixture_good', source_id: 'fixture.good',
        status: 'observed_unmapped', evidence_refs: evidence, map_records: [] },
      { id: 'coverage_case:fixture_blocked', source_id: 'fixture.blocked',
        status: 'observed_unmapped', evidence_refs: evidence, map_records: [] },
      { id: 'coverage_case:fixture_shape', source_id: 'fixture.shape',
        status: 'observed_unmapped', evidence_refs: [
          'ui_observation:first', 'interaction_occurrence:click'], map_records: [] },
      { id: 'coverage_case:fixture_proposed', source_id: 'fixture.proposed',
        status: 'observed_unmapped', evidence_refs: evidence, map_records: [] },
      { id: 'coverage_case:fixture_done', source_id: 'fixture.done',
        status: 'reconciled', evidence_refs: evidence, map_records: [] },
    ];
    const contracts = [{ source_id: 'fixture.proposed' }];
    return { ok: true, json: async () => [
      { status: 'OK', result: cases }, { status: 'OK', result: contracts },
    ] };
  };
  const queue = await readCaseProposalQueue({
    ...surreal, ...browser, fetchImpl,
  }, 'fixture.example', scope, {
    inspectInputs: async (config, sourceId) => {
      inspected.push(sourceId);
      assert.equal(config.applicationId, 'fixture');
      assert.equal(config.contextId, 'fixture');
      assert.equal(config.scopeId, 'fixture');
      assert.equal(config.allowedOrigin, 'https://fixture.example');
      assert.deepEqual(config.caseIds, [sourceId]);
      return { caseId: 'coverage_case:' + sourceId.replace('.', '_'),
        caseSourceId: sourceId, evidenceIds: ['ui_observation:first'],
        evidenceCounts: { observations: 1, actions: 0 },
        proposalFeasible: sourceId === 'fixture.good',
        blockers: sourceId === 'fixture.blocked' ?
          ['evidence_not_one_state_action_path'] : [] };
    },
  });
  assert.deepEqual(inspected.sort(), ['fixture.blocked', 'fixture.good']);
  assert.deepEqual(queue.eligible.map((item) => item.caseSourceId), ['fixture.good']);
  assert.equal(queue.blockedCounts.evidence_not_one_state_action_path, 2);
  assert.equal(queue.blockedCounts.already_proposed, 1);
  assert.equal(queue.scannedComplete, true);
  assert.deepEqual(queue.blockedCases.map((item) =>
    [item.caseSourceId, item.blockers]), [
    ['fixture.blocked', ['evidence_not_one_state_action_path']],
    ['fixture.proposed', ['already_proposed']],
    ['fixture.shape', ['evidence_not_one_state_action_path']],
  ]);
});

test('domain-only Pi coordinator delegates one exact proposal to a child with only two proposal tools', async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: 'faux', modelId: faux.getModel().id };
  const caseSourceId = 'fixture.good';
  const seen = { inspected: 0, proposed: 0, jobs: [] };
  const extension = defineExtension({ name: 'fixture-contract-proposal', tools: [
    defineTool({ name: 'read_case_contract_inputs', replay: 'safe',
      description: 'Read exact fixture evidence', parameters: obj({ caseSourceId: str() }),
      execute: async ({ caseSourceId: actual }) => {
        assert.equal(actual, caseSourceId);
        seen.inspected++;
        return { output: [{ type: 'text', text: JSON.stringify({
          caseSourceId, proposalFeasible: true, blockers: [],
          states: [{ observationId: 'ui_observation:first',
            stateId: 'ui_state:first', claimId: 'claim:map_presence_' + 'a'.repeat(24),
            suggestedQuote: 'Fixture visible state' }],
          actions: [], suggestedOrder: {
            observationIds: ['ui_observation:first'], interactionIds: [] },
        }) }] };
      } }),
    defineTool({ name: 'propose_case_contract', replay: 'safe',
      description: 'Propose exact fixture case', parameters: obj({
        caseSourceId: str(), title: str(), boundary: str(),
      }), execute: async ({ caseSourceId: actual }) => {
        assert.equal(actual, caseSourceId);
        seen.proposed++;
        return { output: [{ type: 'text', text: '{"status":"proposed"}' }] };
      } }),
  ] });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('inspect_case_proposal_queue', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('delegate_case_proposal',
      { domain: 'fixture.example', caseSourceId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('read_case_contract_inputs',
      { caseSourceId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('propose_case_contract',
      { caseSourceId, title: 'Fixture visible state',
        boundary: 'Only the one recorded visible fixture state in this actor context.' })],
    { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Proposed one narrow visible state.')]),
    fauxAssistantMessage([fauxText('The case remains open for independent review.')]),
  ]);
  const result = await runCaseProposalGoal({
    domains: ['fixture.example'], model, maxCasesPerProposalGoal: 1, browser, surreal,
  }, { models, storage: new MemoryStorage(),
    resolveScope: async () => scope,
    readQueue: async () => ({ domain: 'fixture.example', casesTotal: 1,
      eligible: [{ caseSourceId, evidenceCounts: { observations: 1, actions: 0 } }],
      blockedCounts: {}, scannedComplete: true }),
    proposalExtensionsForJob: (job) => {
      seen.jobs.push(job);
      assert.deepEqual(extension.tools.map((tool) => tool.name),
        ['read_case_contract_inputs', 'propose_case_contract']);
      return [extension];
    },
  });
  assert.equal(result.status, 'done');
  assert.equal(result.proposalsDelegated, 1);
  assert.equal(seen.inspected, 1);
  assert.equal(seen.proposed, 1);
  assert.ok(seen.jobs.some((job) => /^quest_[a-f0-9]{24}\.proposal_[a-f0-9]{20}$/.test(job.jobId) &&
    job.caseSourceId === caseSourceId && job.caseIds.length === 1 &&
    job.caseIds[0] === caseSourceId));
});

test('domain-only proposal startup builds the default child extension without supplied case IDs', async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const result = await runCaseProposalGoal({
    domains: ['fixture.example'],
    model: { provider: 'faux', modelId: faux.getModel().id },
    browser, surreal,
  }, { models, storage: new MemoryStorage(),
    resolveScope: async () => scope,
    readQueue: async () => ({ domain: 'fixture.example', casesTotal: 0,
      eligible: [], blockedCounts: {}, scannedComplete: true }),
  });
  assert.equal(result.status, 'done');
  assert.equal(result.proposalsDelegated, 0);
});

