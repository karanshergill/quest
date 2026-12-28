import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { recordMapCaseProgress } from '../mapper-case.mjs';

const observation = 'ui_observation:map_one';
const claim = 'claim:map_presence_one';
const caseId = 'coverage_case:explore_search';
const jobId = 'job-one';
const session = 'exploration_session:map_' + createHash('sha256')
  .update('mercor/app_explorer/' + jobId).digest('hex').slice(0, 24);

function fixture(standing = 'candidate') {
  const calls = [];
  let status = 'unvisited';
  let evidenceRefs = [];
  const config = {
    url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
    username: 'root', password: 'fixture-only', applicationId: 'mercor',
    contextId: 'pilot', scopeId: 'pilot', jobId, caseIds: ['explore.search'], author: 'quest-mapper',
    fetchImpl: async (_url, request) => {
      calls.push(request.body);
      let result;
      if (request.body.includes('FROM coverage_case WHERE')) {
        result = [
          [{ id: caseId, application: 'application:mercor', scope: 'mapping_scope:pilot',
            source_id: 'explore.search', status, observed_context: null, evidence_refs: evidenceRefs }],
          [{ id: 'observation_context:pilot', application: 'application:mercor' }],
          [{ id: 'mapping_scope:pilot', application: 'application:mercor' }],
          [{ id: session, application: 'application:mercor', source: 'app_explorer',
            source_id: jobId, context: 'observation_context:pilot' }],
          [{ id: observation, application: 'application:mercor', source: 'app_explorer',
            source_id: jobId + '/before', context: 'observation_context:pilot', session }],
          [],
          [{ in: observation, out: 'artifact:one' }, { in: observation, out: 'artifact:two' }],
          [{ in: claim, out: observation }],
        ];
      } else if (request.body.includes('FROM claim WHERE')) {
        result = [[{ id: claim, application: 'application:mercor', source: 'app_explorer',
          author: 'quest-mapper', standing }]];
      } else if (request.body.startsWith('BEGIN')) {
        status = 'observed_unmapped';
        evidenceRefs = [observation];
        result = [[], [], [], []];
      } else if (request.body.includes('fn::coverage_report')) {
        result = [
          [{ id: caseId, status, observed_context: 'observation_context:pilot', evidence_refs: evidenceRefs }],
          { total: 48, observed_unmapped: 26, unvisited: 13, unresolved: Array(42).fill(null) },
          { number: 0 },
        ];
      } else throw new Error('Unexpected SQL batch');
      return { ok: true, json: async () => result.map((row) => ({ status: 'OK', result: row })) };
    },
  };
  return { config, calls };
}

test('case progress links verified same-job evidence but leaves coverage unresolved', async () => {
  const { config, calls } = fixture();
  const result = await recordMapCaseProgress(config, {
    caseSourceId: 'explore.search', evidenceIds: [observation],
  });
  assert.equal(result.status, 'observed_unmapped');
  assert.equal(result.observedContext, 'observation_context:pilot');
  assert.deepEqual(result.evidenceRefs, [observation]);
  assert.equal(result.checkMap, 0);
  assert.equal(result.coverage.unresolved, 42);
  const transaction = calls.find((body) => body.startsWith('BEGIN'));
  assert.match(transaction, /status = 'observed_unmapped'/);
  assert.doesNotMatch(transaction, /status = 'reconciled'/);
  assert.match(transaction, /observed_context = observation_context:pilot/);
});

test('withdrawn evidence cannot advance the inventory', async () => {
  const { config, calls } = fixture('withdrawn');
  await assert.rejects(recordMapCaseProgress(config, {
    caseSourceId: 'explore.search', evidenceIds: [observation],
  }), /no live claim/);
  assert.equal(calls.some((body) => body.startsWith('BEGIN')), false);
});

test('a case outside the delegated queue cannot be marked observed', async () => {
  const { config, calls } = fixture();
  await assert.rejects(recordMapCaseProgress(config, {
    caseSourceId: 'profile.account', evidenceIds: [observation],
  }), /outside this job queue/);
  assert.equal(calls.length, 0);
});
