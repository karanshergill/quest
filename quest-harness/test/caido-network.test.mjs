import test from 'node:test';
import assert from 'node:assert/strict';

import { collectCaidoMetadata, projectCaidoPair } from '../caido-network.mjs';

const target = 'example.test';
const pair = (id, extra = {}) => ({ request: {
  id: String(id), host: target, port: 443, isTls: true,
  method: 'GET', path: `/api/users/${id}`, query: 'token=secret&sort=recent',
  createdAt: '2026-01-01T00:00:00Z',
  raw: 'Authorization: Bearer SECRET',
  ...extra,
}, response: { id: `r${id}`, statusCode: 200, raw: 'private response' } });

test('metadata projection excludes bodies, headers, path values, and query values', () => {
  const row = projectCaidoPair(pair(7), target, 'private-project', 'local-instance');
  assert.equal(row.metadata.pathShape, '/:segment/:segment/:segment');
  assert.deepEqual(row.metadata.queryKeys, ['sort', 'token']);
  assert.equal(row.metadata.status, 200);
  assert.equal(row.metadata.rawOmitted, true);
  const serialized = row.bytes.toString();
  for (const value of ['SECRET', 'secret', '/api/users/7', 'private response', 'Bearer']) {
    assert.equal(serialized.includes(value), false);
  }
  assert.match(row.contentSha256, /^[a-f0-9]{64}$/);
});

test('exact HTTPS host is required even when Caido query is broad', () => {
  assert.equal(projectCaidoPair(pair(1, { host: 'sub.example.test' }), target, 'p', 'i').skip, 'other_host');
  assert.equal(projectCaidoPair(pair(1, { isTls: false }), target, 'p', 'i').skip, 'origin_unverified');
  assert.equal(projectCaidoPair(pair(1, { isTls: undefined }), target, 'p', 'i').skip, 'origin_unverified');
  assert.equal(projectCaidoPair(pair(1, { port: 8443 }), target, 'p', 'i').skip, 'origin_unverified');
});

test('collection uses read-only metadata query with bounded pagination', async () => {
  const calls = [];
  let next = 0;
  const pages = [
    { edges: [{ node: pair(1) }, { node: pair(2) }], pageInfo: { hasNextPage: true }, next: async () => pages[++next] },
    { edges: [{ node: pair(3) }, { node: pair(4) }], pageInfo: { hasNextPage: false }, next: async () => undefined },
  ];
  const chain = {
    filter(value) { calls.push(['filter', value]); return this; },
    includeRaw(value) { calls.push(['includeRaw', value]); return this; },
    descending(...args) { calls.push(['descending', ...args]); return this; },
    async first(value) { calls.push(['first', value]); return pages[0]; },
  };
  const result = await collectCaidoMetadata({ request: { list: () => chain } }, {
    domain: target, projectKey: 'p', instanceKey: 'i', limit: 3,
  });
  assert.deepEqual(calls, [
    ['filter', 'req.host.eq:"example.test"'], ['includeRaw', false],
    ['descending', 'req', 'created_at'], ['first', 4],
  ]);
  assert.equal(result.rows.length, 3);
  assert.equal(result.truncated, true);
});
