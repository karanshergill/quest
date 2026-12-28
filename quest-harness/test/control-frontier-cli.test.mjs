import assert from 'node:assert/strict';
import test from 'node:test';
import { boundRecentEvidence } from '../control-frontier-cli.mjs';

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
