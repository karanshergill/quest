import assert from 'node:assert/strict';
import test from 'node:test';
import { proposeFeatureScreen, readFeatureOpportunities } from '../mapper-feature.mjs';

const base = {
  applicationId: 'mercor', contextId: 'disc_abc', scopeId: 'disc_abc',
  jobId: 'quest_abc.mapper_123', namespace: 'quest', database: 'pilot',
  username: 'root', password: 'test', url: 'http://127.0.0.1:8000',
  allowedOrigin: 'https://work.mercor.com', evidenceRoot: '/tmp/evidence',
};

test('feature proposal rejects invented or private labels before any database call', async () => {
  let called = false;
  const config = { ...base, fetchImpl: async () => { called = true; throw new Error('unexpected'); } };
  const good = { featureSlug: 'earnings', name: 'Earnings', purpose: 'View earnings',
    visibleQuote: 'Earnings', screenId: 'earnings',
    observationId: 'ui_observation:map_' + 'a'.repeat(24),
    presenceClaimId: 'claim:map_presence_' + 'a'.repeat(24) };
  await assert.rejects(proposeFeatureScreen(config, { ...good, name: 'Unsupported' }), /match the visible UI anchor/);
  await assert.rejects(proposeFeatureScreen(config, { ...good, name: 'person@example.com', visibleQuote: 'person@example.com' }), /generic UI text/);
  await assert.rejects(proposeFeatureScreen(config, { ...good, screenId: '../foreign' }), /exact scoped IDs/);
  assert.equal(called, false);
});

test('feature opportunity reader keeps only active same-context mapper presence leads', async () => {
  const state = 'ui_state:map_' + 'b'.repeat(24);
  const claim = 'claim:map_presence_' + 'a'.repeat(24);
  const obs = 'ui_observation:map_' + 'a'.repeat(24);
  const foreign = 'ui_observation:map_' + 'c'.repeat(24);
  let call = 0;
  const results = [
    [[{ id: 'screen:earnings', application: 'application:mercor' }], [{ id: state }], []],
    [[{ in: claim, out: state }]],
    [[{ in: claim, out: obs }, { in: claim, out: foreign }]],
    [[{ id: obs, context: 'observation_context:disc_abc' },
      { id: foreign, context: 'observation_context:other' }]],
  ];
  const fetchImpl = async (_url, request) => {
    assert.match(request.body, /SELECT|FROM/);
    const result = results[call++];
    assert.ok(result);
    return { ok: true, json: async () => result.map((value) => ({ status: 'OK', result: value })) };
  };
  const answer = await readFeatureOpportunities({ ...base, fetchImpl }, 'earnings');
  assert.deepEqual(answer.activePresence, [{ stateId: state, observationId: obs,
    presenceClaimId: claim }]);
  assert.equal(answer.moreActivePresence, false);
  assert.equal(call, 4);
});
