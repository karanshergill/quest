import assert from 'node:assert/strict';
import test from 'node:test';
import { structuralSignature, summarizeCampaignInventories,
  runMappingCampaign } from '../mapping-campaign.mjs';

function inventory(status = 'observed_unmapped', candidate = 1) {
  return { domain: 'fixture.example', inventory: {
    total: 1, cases: [{ sourceId: 'home.visible', status }],
    counts: { observed_unmapped: status === 'observed_unmapped' ? 1 : 0,
      reconciled: status === 'reconciled' ? 1 : 0 },
    claimStanding: { candidate, active: candidate ? 0 : 1 },
    frontier: { stateCount: 1, states: [
      { key: '/', caseSourceIds: ['home.visible'] },
    ], controls: { routeCount: 1 } },
  } };
}

const config = { goal: { domains: ['fixture.example'] },
  browser: { allowedOrigins: ['https://fixture.example'],
    evidenceRoot: '/tmp/fixture-evidence' },
  surreal: { namespace: 'fixture' } };

test('structural signature ignores duplicate raw evidence and candidate volume', () => {
  const first = inventory();
  const second = inventory();
  first.inventory.frontier.observationsTotal = 2;
  second.inventory.frontier.observationsTotal = 200;
  second.inventory.claimStanding.candidate = 90;
  assert.equal(structuralSignature([first]), structuralSignature([second]));
  assert.equal(summarizeCampaignInventories([first])[0].candidateClaims, 1);
});

test('campaign delegates bounded Pi mapping and browser-free reviews from domains alone', async () => {
  let mapped = 0, claims = 0, cases = 0, reads = 0;
  let current = inventory();
  const result = await runMappingCampaign({ ...config, maxMappingRounds: 5 }, {
    map: async (settings) => {
      assert.deepEqual(settings.goal.domains, ['fixture.example']);
      mapped++;
      if (mapped === 1) current = inventory('observed_unmapped', 1);
      return { status: 'done', runId: 'goal_' + mapped, inventories: [current] };
    },
    review: async () => { claims++; return { status: 'done', reviewsDelegated: 1 }; },
    caseReview: async () => {
      cases++;
      if (cases === 1) current = inventory('reconciled', 0);
      return { status: 'done', reviewsDelegated: 1 };
    },
    readInventories: async () => { reads++; return [current]; },
  });
  assert.equal(result.status, 'stalled');
  assert.equal(mapped, 3);
  assert.equal(claims, 1);
  assert.equal(cases, 1);
  assert.equal(reads, 4);
  assert.equal(result.rounds[0].structuralProgress, true);
  assert.equal(result.rounds[2].structuralProgress, false);
  assert.equal(result.inventory[0].statuses.reconciled, 1);
  assert.match(result.coverageClaim, /provisional/);
});

test('campaign reports an interrupted Pi goal without calling reviewers', async () => {
  let reviewCalled = false;
  const result = await runMappingCampaign(config, {
    map: async () => ({ status: 'failed' }),
    review: async () => { reviewCalled = true; },
    caseReview: async () => { reviewCalled = true; },
    readInventories: async () => [inventory()],
  });
  assert.equal(result.status, 'mapping_interrupted');
  assert.equal(result.rounds.length, 1);
  assert.equal(reviewCalled, false);
});
