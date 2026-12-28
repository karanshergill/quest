import assert from 'node:assert/strict';
import test from 'node:test';

import { createCaidoEvidenceExtension } from '../caido-phase.mjs';

function tool(overrides = {}) {
  const extension = createCaidoEvidenceExtension({
    domain: 'example.test', caido: { maxRequests: 5 },
    surreal: { password: 'fixture' }, evidenceRoot: '/private/evidence',
    ...overrides,
  });
  return extension.tools.find((item) => item.name === 'collect_proxy_evidence');
}

function body(result) { return JSON.parse(result.output[0].text); }

test('proxy child is bound to one exact domain and returns only aggregate metadata', async () => {
  let called;
  const t = tool({
    connect: async () => ({ client: {}, projectKey: 'project-id', instanceKey: 'local' }),
    importer: async (args) => {
      called = args;
      return { scanned: 2, eligible: 1, verifiedRows: 1, skipped: { origin_unverified: 1 } };
    },
  });
  await assert.rejects(t.execute({ domain: 'other.test' }), /outside/);
  const report = body(await t.execute({ domain: 'example.test' }));
  assert.equal(called.apply, true);
  assert.equal(called.limit, 5);
  assert.equal(called.projectKey, 'project-id');
  assert.equal(report.status, 'recorded');
  assert.equal(report.acceptedClaims, 0);
  assert.equal(report.browserCorrelation, 'not established');
});

test('missing local Caido is a bounded unavailable result', async () => {
  const t = tool({ connect: async () => { throw new Error('secret token in upstream error'); } });
  const report = body(await t.execute({ domain: 'example.test' }));
  assert.equal(report.status, 'unavailable');
  assert.equal(JSON.stringify(report).includes('secret token'), false);
});
