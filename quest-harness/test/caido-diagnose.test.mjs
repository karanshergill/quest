import test from 'node:test';
import assert from 'node:assert/strict';

import { diagnoseCaido } from '../caido-diagnose.mjs';

const domain = 'example.test';
const configured = { url: 'http://127.0.0.1:8080', patFile: '/private/pat',
  maxRequests: 3 };
const connection = { client: { request: {} }, projectKey: 'private-project',
  instanceKey: 'local-instance' };

test('missing private Caido setup is an explicit transport blocker', async () => {
  const result = await diagnoseCaido({ domain, caido: undefined,
    connect: () => { throw new Error('must not connect'); } });
  assert.deepEqual({ status: result.status, reasonCode: result.reasonCode,
    imported: result.imported }, { status: 'unavailable',
    reasonCode: 'caido_not_configured', imported: false });
});

test('connection failures have bounded codes and never echo private errors', async () => {
  const result = await diagnoseCaido({ domain, caido: configured,
    connect: async () => { throw new Error('Bearer SECRET and local project path'); } });
  assert.equal(result.reasonCode, 'caido_connection_unavailable');
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  const missing = await diagnoseCaido({ domain, caido: configured,
    connect: async () => { throw Object.assign(new Error('private path'), {
      code: 'ERR_MODULE_NOT_FOUND' }); } });
  assert.equal(missing.reasonCode, 'caido_sdk_unavailable');
});

test('a verified project gets only bounded exact-domain metadata counts', async () => {
  let args;
  const result = await diagnoseCaido({ domain, caido: configured,
    connect: async () => connection,
    collect: async (_client, options) => {
      args = options;
      return { scanned: 3, rows: [{ bytes: Buffer.from('private') }],
        skipped: { origin_unverified: 2 }, truncated: true };
    } });
  assert.deepEqual(args, { domain, projectKey: 'private-project',
    instanceKey: 'local-instance', limit: 3 });
  assert.deepEqual({ status: result.status, reasonCode: result.reasonCode,
    scanned: result.scanned, eligible: result.eligible, truncated: result.truncated },
  { status: 'eligible', reasonCode: 'metadata_available',
    scanned: 3, eligible: 1, truncated: true });
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal(result.browserCorrelation, 'not_established');
  assert.equal(result.imported, false);
});

test('empty history is distinct from rejected origin and invalid list', async () => {
  const base = { domain, caido: configured, connect: async () => connection };
  const empty = await diagnoseCaido({ ...base, collect: async () =>
    ({ scanned: 0, rows: [], skipped: {}, truncated: false }) });
  assert.equal(empty.reasonCode, 'no_scoped_history');
  const rejected = await diagnoseCaido({ ...base, collect: async () =>
    ({ scanned: 2, rows: [], skipped: { origin_unverified: 2 }, truncated: false }) });
  assert.equal(rejected.reasonCode, 'no_eligible_scoped_history');
  const invalid = await diagnoseCaido({ ...base, collect: async () =>
    ({ scanned: 2, rows: [{}, {}, {}], truncated: false }) });
  assert.equal(invalid.reasonCode, 'caido_request_list_invalid');
});
