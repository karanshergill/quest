import assert from 'node:assert/strict';
import test from 'node:test';
import { boundRecentEvidence, readPagedScopedEvidence,
  scopedEvidenceStatements } from '../control-frontier-cli.mjs';

test('a growing scoped history yields a bounded recent window and explicit omission', () => {
  const observations = Array.from({ length: 201 }, (_, i) => ({ id: i }));
  const interactions = Array.from({ length: 202 }, (_, i) => ({ id: i }));
  const result = boundRecentEvidence(observations, interactions);
  assert.equal(result.observations.length, 200);
  assert.equal(result.interactions.length, 200);
  assert.equal(result.observations[0], observations[0]);
  assert.equal(result.observations.at(-1), observations[199]);
  assert.equal(result.sourceTruncated, true);
  assert.deepEqual(result.omittedAtLeast, { observations: 1, interactions: 2 });
  assert.throws(() => boundRecentEvidence(null, []), /malformed/);
});

test('frozen cutoff applies to both observations and interaction receipts', () => {
  const cutoff = '2026-01-01T00:00:00.000Z';
  const statements = scopedEvidenceStatements('observation_context:fixture', cutoff);
  assert.equal(statements.selected.length, 2);
  assert.ok(statements.selected.every((query) =>
    query.includes(`context = observation_context:fixture AND observed_at <= d'${cutoff}'`)));
  assert.ok(statements.deferred.every((query) =>
    query.includes(`context = observation_context:fixture AND observed_at > d'${cutoff}'`)));
  assert.equal(scopedEvidenceStatements('observation_context:fixture').deferred, null);
});

test('keyset pages traverse old scoped captures and report the precise deferred cursor', async () => {
  const context = 'observation_context:fixture';
  const cutoff = '2026-12-29T00:00:00.000Z';
  const observations = Array.from({ length: 260 }, (_, i) => ({
    id: `ui_observation:obs_${String(i).padStart(4, '0')}`, context,
    source_id: `job/obs_${i}`, address_shown: 'https://fixture.example/explore',
    observed_at: '2026-12-28T00:00:00.000Z',
  }));
  const interactions = [{ id: 'interaction_occurrence:action', context,
    before: observations[0].id, after: observations.at(-1).id,
    observed_at: '2026-12-28T00:00:00.000Z' }];
  const statements = [];
  const config = { url: 'http://127.0.0.1:8000', namespace: 'quest',
    database: 'fixture', username: 'root', password: 'fixture',
    fetchImpl: async (_url, request) => {
      const selected = request.body.split(';').map((s) => s.trim()).filter(Boolean);
      statements.push(...selected);
      return { ok: true, json: async () => selected.map((query) => {
        if (query.includes('observed_at >')) return { status: 'OK', result: [] };
        const rows = query.includes('FROM ui_observation') ? observations : interactions;
        const after = query.match(/AND id > ([a-z_]+:[a-z0-9_]+)/)?.[1] ?? '';
        const limit = Number(query.match(/LIMIT (\d+)/)?.[1]);
        return { status: 'OK', result: rows.filter((row) => row.id > after).slice(0, limit) };
      }) };
    } };
  const complete = await readPagedScopedEvidence(config, context,
    { snapshotCutoff: cutoff, pageSize: 100, scanLimit: 400 });
  assert.equal(complete.observations.length, 260);
  assert.equal(complete.interactions.length, 1);
  assert.equal(complete.sourceTruncated, false);
  assert.equal(complete.sourceCursor.observations, null);
  assert.ok(statements.some((query) => query.includes('id > ui_observation:obs_0199')));

  const bounded = await readPagedScopedEvidence(config, context,
    { snapshotCutoff: cutoff, pageSize: 100, scanLimit: 200 });
  assert.equal(bounded.observations.length, 200);
  assert.equal(bounded.sourceTruncated, true);
  assert.deepEqual(bounded.omittedAtLeast, { observations: 1, interactions: 0 });
  assert.equal(bounded.sourceCursor.observations, 'ui_observation:obs_0199');
  const resumed = await readPagedScopedEvidence(config, context, {
    snapshotCutoff: cutoff, pageSize: 100, scanLimit: 200,
    sourceAfter: bounded.sourceCursor,
  });
  assert.equal(resumed.observations.length, 60);
  assert.equal(resumed.observations[0].id, 'ui_observation:obs_0200');
  assert.equal(resumed.interactions.length, 0);
  assert.equal(resumed.sourceTruncated, false);
  assert.equal(resumed.sourceCursor.observations, null);
  await assert.rejects(readPagedScopedEvidence(config, context, {
    sourceAfter: bounded.sourceCursor,
  }), /frozen cutoff/);
});
