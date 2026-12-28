import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeDomain, resolveDomainScope } from '../mapper-bootstrap.mjs';

test('domain input keeps an exact origin and rejects implicit expansion', () => {
  assert.deepEqual(normalizeDomain('work.example.test'), {
    origin: 'https://work.example.test', hostname: 'work.example.test', port: 443,
  });
  for (const value of [
    '*.example.test', 'example.test/path', 'https://example.test?token=x',
    'https://user:pass@example.test', 'ftp://example.test',
  ]) assert.throws(() => normalizeDomain(value));
});

test('a host shared by multiple site bindings cannot be attributed from its domain alone', async () => {
  const statements = [];
  const fetchImpl = async (_url, options) => {
    statements.push(options.body);
    const rows = options.body.includes('FROM host WHERE')
      ? [[{ id: 'host:shared', hostname: 'shared.example.test', port: 443 }]]
      : [[
        { id: 'served_by:first', in: 'site:first', out: 'host:shared', environment: 'environment:first' },
        { id: 'served_by:second', in: 'site:second', out: 'host:shared', environment: 'environment:second' },
      ]];
    return { ok: true, json: async () => rows.map((result) => ({ status: 'OK', result })) };
  };
  const config = {
    url: 'http://127.0.0.1:8000', namespace: 'test', database: 'test',
    username: 'root', password: 'test-password',
    allowedOrigins: ['https://shared.example.test'], fetchImpl,
  };
  await assert.rejects(resolveDomainScope(config, 'shared.example.test'), /Ambiguous host/);
  assert.equal(statements.length, 2);
  assert.equal(statements.some((statement) => /INSERT|UPDATE|CREATE/i.test(statement)), false);
  await assert.rejects(resolveDomainScope(config, 'other.example.test'), /outside the configured scope/);
  assert.equal(statements.length, 2);
});
