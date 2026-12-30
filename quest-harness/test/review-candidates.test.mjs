import assert from 'node:assert/strict';
import test from 'node:test';
import { readScopedReviewCandidates } from '../review-candidates.mjs';

const config = { applicationId: 'fixture', scopeId: 'fixture', contextId: 'fixture' };
const presence = 'claim:map_presence_' + 'a'.repeat(24);
const navigation = 'claim:map_transition_' + 'b'.repeat(24);

test('scoped review queue includes direct observed claims without case linkage', async () => {
  const result = await readScopedReviewCandidates(config, {
    readGaps: async (_config, options) => {
      assert.equal(options.kind, 'waiting for review');
      return { number: 3, scannedComplete: true, items: [
        { kind: 'waiting for review', id: presence, reasonCode: 'unlinked_claim_review_pending' },
        { kind: 'waiting for review', id: navigation, reasonCode: 'candidate_claim_pending' },
        { kind: 'waiting for review', id: 'claim:other', reasonCode: 'candidate_claim_pending' },
      ] };
    },
  });
  assert.deepEqual(result.candidateClaimIds, [presence, navigation].sort());
  assert.equal(result.unlinkedCandidateCount, 1);
  assert.equal(result.unsupportedClaimCount, 1);
  assert.equal(result.scannedComplete, true);
});

test('scoped review queue refuses partial or changed gap pages', async () => {
  await assert.rejects(() => readScopedReviewCandidates(config, {
    readGaps: async () => ({ number: 2, scannedComplete: false, items: [
      { kind: 'waiting for review', id: presence },
    ] }),
  }), /incomplete or changed/);
  await assert.rejects(() => readScopedReviewCandidates(config, {
    readGaps: async () => ({ number: 1, scannedComplete: true, items: [
      { kind: 'unclassified occurrence', id: presence },
    ] }),
  }), /incomplete or changed/);
});
