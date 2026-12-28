import assert from 'node:assert/strict';
import test from 'node:test';
import { boundRecentEvidence, scopedEvidenceStatements } from '../control-frontier-cli.mjs';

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
