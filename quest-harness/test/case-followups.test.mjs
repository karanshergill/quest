import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveCaseFollowups } from '../case-followups.mjs';

const names = ['review-ready', 'proposal-ready', 'claim-pending', 'path-broken',
  'capture-broken', 'decision-blocked', 'negative-review'];
const inventory = { cases: names.map((sourceId) => ({ sourceId, status: 'observed_unmapped' })),
  frontier: { states: [{ key: '/jobs', entryRoute: '/jobs',
    caseSourceIds: ['capture-broken'] }] } };
const proposal = { domain: 'work.example.com', observedUnmapped: names.length,
  scannedComplete: true, inspectionFailures: 0,
  eligible: [{ caseSourceId: 'proposal-ready' }], blockedCases: [
    { caseSourceId: 'review-ready', blockers: ['already_proposed'] },
    { caseSourceId: 'claim-pending', blockers: ['already_proposed'] },
    { caseSourceId: 'path-broken', blockers: ['evidence_not_one_state_action_path'] },
    { caseSourceId: 'capture-broken', blockers: ['claim_artifacts_or_receipt_unverified'] },
    { caseSourceId: 'decision-blocked', blockers: ['already_proposed'] },
    { caseSourceId: 'negative-review', blockers: ['already_proposed'] },
  ] };
const review = { domain: proposal.domain, observedUnmapped: names.length,
  scannedComplete: true, inspectionFailures: 0,
  eligible: [{ caseSourceId: 'review-ready' }], blockedCases: [
    { caseSourceId: 'proposal-ready', blockers: ['no_case_contract_proposal'] },
    { caseSourceId: 'claim-pending', blockers: ['claim_not_independently_accepted'] },
    { caseSourceId: 'path-broken', blockers: ['no_case_contract_proposal'] },
    { caseSourceId: 'capture-broken', blockers: ['no_case_contract_proposal'] },
    { caseSourceId: 'decision-blocked', blockers: ['claim_has_unresolved_review_decision'] },
    { caseSourceId: 'negative-review', blockers: ['case_contract_already_reviewed'] },
  ] };

test('routes exact case blockers without treating recapture as an in-place repair', () => {
  const result = deriveCaseFollowups(proposal.domain, inventory, proposal, review);
  assert.equal(result.observedUnmapped, 7);
  for (const route of ['contract_review', 'proposal', 'claim_review', 'split_review']) {
    assert.equal(result.routes[route].count, 1);
  }
  assert.equal(result.routes.evidence_repair.count, 1);
  assert.equal(result.routes.decision_resolution.count, 2);
  assert.deepEqual(result.routes.evidence_repair.cases[0].focusKeys, ['/jobs']);
  assert.equal(result.routes.evidence_repair.cases[0].sameCaseRecaptureIsRepair, false);
});

test('rejects incomplete or cross-scope diagnostic queues', () => {
  assert.throws(() => deriveCaseFollowups('other.example.com', inventory, proposal, review),
    /Invalid exact/);
  assert.throws(() => deriveCaseFollowups(proposal.domain, inventory,
    { ...proposal, blockedCases: proposal.blockedCases.slice(1) }, review), /incomplete/);
});
