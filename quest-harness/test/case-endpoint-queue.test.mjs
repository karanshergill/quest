import assert from 'node:assert/strict';
import test from 'node:test';
import { readEndpointClosureQueue, runEndpointClosureGoal } from '../case-endpoint-closure.mjs';

function fixture(count) {
  const rows = Array.from({ length: count }, (_, index) => ({
    source_id: 'job/case_' + String(index).padStart(5, '0'),
    observed_context: 'observation_context:fixture',
    evidence_refs: ['interaction_occurrence:fixture_' + index],
    derived_from: null, superseded_by: null, contract_ref: null, map_records: [],
  }));
  const statements = [];
  const surreal = { namespace: 'test', database: 'test',
    username: 'test', password: 'test', applicationId: 'fixture',
    scopeId: 'fixture', contextId: 'fixture', allowedOrigin: 'https://fixture.example',
    evidenceRoot: '/tmp', fetchImpl: async (_url, options) => {
      const body = options.body;
      statements.push(body);
      let result;
      if (body.includes('FROM coverage_case')) {
        const cursor = body.match(/source_id > "([^"]+)"/)?.[1] ?? '';
        result = rows.filter((item) => item.source_id > cursor).slice(0, 101);
      } else if (body.includes('FROM interaction_occurrence')) {
        result = [];
      } else throw new Error('Unexpected query');
      return { ok: true, json: async () => [{ status: 'OK', result }] };
    } };
  return { surreal, statements, rows };
}

test('endpoint queue pages past one hundred observed cases without dropping candidates', async () => {
  const { surreal, statements } = fixture(102);
  const queue = await readEndpointClosureQueue(surreal);
  assert.equal(queue.total, 102);
  assert.equal(queue.eligible.length, 102);
  assert.equal(queue.eligible.at(-1), 'job/case_00101');
  assert.equal(queue.scannedComplete, true);
  assert.equal(statements.filter((item) => item.includes('FROM coverage_case')).length, 2);
  assert.match(statements.find((item) => item.includes('source_id >')),
    /source_id > "job\/case_00099"/);
});

test('endpoint queue reports an honest partial scan at its bounded page ceiling', async () => {
  const { surreal } = fixture(1601);
  const queue = await readEndpointClosureQueue(surreal);
  assert.equal(queue.total, 1600);
  assert.equal(queue.eligible.length, 1600);
  assert.equal(queue.scannedComplete, false);
  const result = await runEndpointClosureGoal({
    goal: { domains: ['fixture.example'] }, surreal,
    browser: { evidenceRoot: '/tmp' },
  }, { resolveScope: async () => ({
    applicationId: 'fixture', scopeId: 'fixture', contextId: 'fixture',
  }), enrich: async () => ({ status: 'unchanged' }) });
  assert.equal(result.status, 'partial');
  assert.equal(result.results[0].scannedComplete, false);
});

test('endpoint queue does not silently skip duplicate IDs across a page boundary', async () => {
  const { surreal, rows } = fixture(101);
  rows[100].source_id = rows[99].source_id;
  const queue = await readEndpointClosureQueue(surreal);
  assert.equal(queue.total, 100);
  assert.equal(queue.scannedComplete, false);
});
