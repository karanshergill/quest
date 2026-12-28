import assert from 'node:assert/strict';
import test from 'node:test';
import { readScopeInventory } from '../scope-inventory.mjs';

const base = { url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
  username: 'root', password: 'fixture', applicationId: 'fixture',
  contextId: 'fixture', scopeId: 'fixture' };
const sqlReply = (results) => ({ ok: true, json: async () => results.map((result) =>
  ({ status: 'OK', result })) });

test('read-only inventory distinguishes missing bootstrap records from zero integrity gaps', async () => {
  const statements = [];
  const inventory = await readScopeInventory({ ...base, fetchImpl: async (_url, request) => {
    statements.push(request.body);
    return sqlReply([[], [], []]);
  } });
  assert.equal(inventory.bootstrapNeeded, true);
  assert.equal(inventory.bootstrapReason, 'application_missing');
  assert.equal(inventory.total, 0);
  assert.equal(inventory.checkMap.number, null);
  assert.equal(statements.length, 1);
  assert.match(statements[0], /SELECT id FROM application:fixture/);
});

test('inventory counts only claims supporting evidence linked to its scoped cases', async () => {
  const statements = [];
  const inventory = await readScopeInventory({ ...base, fetchImpl: async (_url, request) => {
    statements.push(request.body);
    if (statements.length === 1) return sqlReply([
      [{ id: 'application:fixture' }],
      [{ id: 'mapping_scope:fixture', application: 'application:fixture' }],
      [{ id: 'observation_context:fixture', application: 'application:fixture' }],
    ]);
    if (statements.length === 2) return sqlReply([
      [{ id: 'coverage_case:entry', source_id: 'entry.route', area: 'Entry', label: 'Entry page',
        context: 'identity unknown', status: 'observed_unmapped',
        observed_context: 'observation_context:fixture', evidence_refs: ['ui_observation:entry'] },
      { id: 'coverage_case:second', source_id: 'second.route', area: 'Second', label: 'Second page',
        context: 'identity unknown', status: 'unvisited', evidence_refs: [] }],
      { db_ready: false, total: 2 }, { number: 1, gaps: [{ gap: 'missing active support', id: 'ui_state:entry' }] },
      { number: 0, rules_checked: 14 },
    ]);
    if (statements.length === 3) return sqlReply([[
      { in: 'claim:entry', out: 'ui_observation:entry' },
      { in: 'claim:entry', out: 'ui_observation:entry' },
    ]]);
    if (statements.length === 4) return sqlReply([[
      { id: 'claim:entry', standing: 'candidate' },
    ]]);
    throw new Error('Unexpected inventory query');
  } });
  assert.equal(inventory.bootstrapNeeded, false);
  assert.deepEqual(inventory.counts, { reconciled: 0, observed_unmapped: 1,
    unvisited: 1, blocked: 0, excluded: 0 });
  assert.equal(inventory.checkMap.number, 0);
  assert.equal(inventory.gaps.number, 1);
  assert.equal(inventory.claimStanding.candidate, 1);
  assert.equal(inventory.claimStanding.active, 0);
  assert.equal(inventory.claimStanding.linkedEvidenceCount, 1);
  assert.match(statements[2], /supported_by WHERE out IN \[ui_observation:entry\]/);
});
