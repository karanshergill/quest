import assert from 'node:assert/strict';
import test from 'node:test';
import { structuralSignature, evidenceEffortSignature, mappingEvidenceCounts,
  summarizeCampaignInventories, runMappingCampaign } from '../mapping-campaign.mjs';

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
  surreal: { namespace: 'fixture' }, campaignEndpointClosure: false,
  campaignSplitReview: false, campaignProposal: false };

test('structural signature ignores duplicate raw evidence and candidate volume', () => {
  const first = inventory();
  const second = inventory();
  first.inventory.frontier.observationsTotal = 2;
  second.inventory.frontier.observationsTotal = 200;
  second.inventory.claimStanding.candidate = 90;
  assert.equal(structuralSignature([first]), structuralSignature([second]));
  assert.equal(summarizeCampaignInventories([first])[0].candidateClaims, 1);
});

test('structural signature includes late state page fingerprint', () => {
  const first = inventory();
  const second = inventory();
  first.inventory.frontier.stateCount = 60;
  second.inventory.frontier.stateCount = 60;
  first.inventory.frontier.stateFingerprint = 'a'.repeat(64);
  second.inventory.frontier.stateFingerprint = 'b'.repeat(64);
  assert.notEqual(structuralSignature([first]), structuralSignature([second]));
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

test('campaign orders claim review, endpoint closure, split, proposal, and contract review', async () => {
  const calls = [];
  const current = inventory();
  const result = await runMappingCampaign({ ...config,
    maxMappingRounds: 1, campaignEndpointClosure: true,
    campaignSplitReview: true, campaignProposal: true }, {
    map: async () => { calls.push('map'); return { status: 'done', inventories: [current] }; },
    review: async () => { calls.push('claim'); return { status: 'done' }; },
    endpointClosure: async () => { calls.push('endpoints'); return { status: 'done', results: [
      { enriched: 2, endpointsAdded: 3, blocked: 0 },
    ] }; },
    splitReview: async () => { calls.push('split'); return { status: 'done', reviewsDelegated: 1 }; },
    propose: async () => { calls.push('proposal'); return { status: 'done', proposalsDelegated: 1 }; },
    caseReview: async () => { calls.push('case'); return { status: 'done' }; },
    readInventories: async () => [current],
  });
  assert.deepEqual(calls, ['map', 'claim', 'endpoints', 'split', 'proposal', 'case']);
  assert.equal(result.rounds[0].endpointCasesEnriched, 2);
  assert.equal(result.rounds[0].endpointRefsAdded, 3);
  assert.equal(result.rounds[0].splitReviewsDelegated, 1);
  assert.equal(result.rounds[0].proposalsDelegated, 1);
  assert.equal(result.status, 'budget_exhausted');
});

test('endpoint closure reports blocked cases and still lets independent reviewers inspect eligible cases', async () => {
  const calls = [];
  const current = inventory();
  const result = await runMappingCampaign({ ...config, maxMappingRounds: 1,
    campaignEndpointClosure: true, campaignSplitReview: true, campaignProposal: true }, {
    map: async () => ({ status: 'done', inventories: [current] }),
    review: async () => ({ status: 'done' }),
    endpointClosure: async () => ({ status: 'partial', results: [
      { enriched: 1, endpointsAdded: 1, blocked: 2 },
    ] }),
    splitReview: async () => { calls.push('split'); return { status: 'done' }; },
    propose: async () => { calls.push('proposal'); return { status: 'done' }; },
    caseReview: async () => { calls.push('case'); return { status: 'done' }; },
    readInventories: async () => [current],
  });
  assert.deepEqual(calls, ['split', 'proposal', 'case']);
  assert.equal(result.rounds[0].endpointClosureStatus, 'partial');
  assert.equal(result.rounds[0].endpointCasesBlocked, 2);
  assert.equal(result.status, 'budget_exhausted');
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


test('distinct attempted controls count as effort while repeat captures cannot extend the campaign', async () => {
  let mapped = 0;
  let current = inventory('observed_unmapped', 0);
  const baseline = evidenceEffortSignature([current]);
  const result = await runMappingCampaign({ ...config,
    maxMappingRounds: 4, maxIdleMappingRounds: 1,
    campaignReview: false, campaignCaseReview: false }, {
    map: async () => {
      mapped++;
      if (mapped === 1) {
        current = inventory('observed_unmapped', 0);
        current.inventory.cases[0].evidenceCount = 2;
        current.inventory.frontier.linkedInteractions = 1;
        current.inventory.frontier.interactionsTotal = 1;
        current.inventory.frontier.controls = {
          routeCount: 1, attemptedVerifiedControlCount: 1,
          routes: [{ key: '/', controlCount: 1,
            controls: [{ key: 'open', attemptedReceiptCount: 1 }] }],
        };
      } else {
        current.inventory.cases[0].evidenceCount++;
        current.inventory.frontier.linkedInteractions++;
        current.inventory.frontier.interactionsTotal++;
      }
      return { status: 'done', inventories: [current] };
    },
    readInventories: async () => [current],
  });
  assert.notEqual(evidenceEffortSignature([current]), baseline);
  assert.equal(result.status, 'stalled');
  assert.equal(mapped, 2);
  assert.equal(result.rounds[0].structuralProgress, false);
  assert.equal(result.rounds[0].evidenceEffortProgress, true);
  assert.equal(result.rounds[1].evidenceEffortProgress, false);
});

test('raw captures and ambiguous receipts do not change the distinct effort signature', () => {
  const first = inventory('observed_unmapped', 0);
  const second = structuredClone(first);
  second.inventory.cases[0].evidenceCount = 17;
  second.inventory.frontier.linkedObservations = 10;
  second.inventory.frontier.linkedInteractions = 10;
  second.inventory.frontier.interactionsTotal = 20;
  second.inventory.frontier.controls.ambiguousInteractionCount = 8;
  assert.equal(evidenceEffortSignature([first]), evidenceEffortSignature([second]));
});

test('campaign records a safe closure error code without exposing query details', async () => {
  const current = inventory('observed_unmapped', 0);
  const progress = [];
  const result = await runMappingCampaign({ ...config,
    campaignEndpointClosure: true, campaignReview: false }, {
    map: async () => ({ status: 'done', inventories: [current] }),
    endpointClosure: async () => {
      throw new Error('Scoped endpoint queue exceeds bounded pass');
    },
    readInventories: async () => [current],
    onProgress: (event) => progress.push(event),
  });
  assert.equal(result.status, 'endpoint_closure_error');
  assert.equal(result.rounds[0].errorCode, 'endpoint_queue_capacity');
  assert.equal(progress.find((item) => item.phase === 'endpoint_closure' &&
    item.status === 'error')?.errorCode, 'endpoint_queue_capacity');
  assert.equal(JSON.stringify(progress).includes('Scoped endpoint queue'), false);
});

test('interrupted mapper refreshes inventory after partial database writes', async () => {
  let current = inventory();
  const result = await runMappingCampaign(config, {
    map: async () => {
      current = inventory('reconciled', 0);
      return { status: 'paused', runId: 'partial' };
    },
    readInventories: async () => [current],
  });
  assert.equal(result.status, 'mapping_interrupted');
  assert.equal(result.rounds[0].inventoryRefresh, 'fresh');
  assert.equal(result.inventory[0].statuses.reconciled, 1);
});

test('timed out mapping aborts the campaign and refreshes partial evidence', async () => {
  let current = inventory();
  let reviewed = false;
  const result = await runMappingCampaign(config, {
    map: async () => {
      current = inventory('reconciled', 0);
      return { status: 'timed_out', runId: 'aborted-goal' };
    },
    review: async () => { reviewed = true; },
    readInventories: async () => [current],
  });
  assert.equal(result.status, 'mapping_timeout');
  assert.equal(result.rounds[0].mappingStatus, 'timed_out');
  assert.equal(result.rounds[0].inventoryRefresh, 'fresh');
  assert.equal(result.inventory[0].statuses.reconciled, 1);
  assert.equal(reviewed, false);
});

test('review exception yields a bounded partial campaign summary', async () => {
  let current = inventory();
  const result = await runMappingCampaign(config, {
    map: async () => ({ status: 'done', inventories: [current] }),
    review: async () => {
      current = inventory('reconciled', 0);
      throw new Error('fixture review failure');
    },
    readInventories: async () => [current],
  });
  assert.equal(result.status, 'claim_review_error');
  assert.equal(result.rounds[0].errorType, 'Error');
  assert.equal(result.rounds[0].inventoryRefresh, 'fresh');
  assert.equal(result.inventory[0].statuses.reconciled, 1);
});

test('review-only residual drains without another mapper browser dispatch', async () => {
  const current = inventory('reconciled', 1);
  current.inventory.gaps = { number: 1,
    byKind: [{ kind: 'waiting for review', count: 1 }] };
  current.inventory.checkMap = { number: 0 };
  current.inventory.frontier.controls.status = 'empty';
  let maps = 0, reviews = 0;
  const result = await runMappingCampaign({ ...config, maxMappingRounds: 2,
    maxIdleMappingRounds: 1 }, {
    readInventories: async () => [current],
    map: async () => { maps++; return { status: 'done', inventories: [current] }; },
    review: async () => { reviews++; return { status: 'done', reviewsDelegated: 0 }; },
    caseReview: async () => ({ status: 'done' }),
  });
  assert.equal(maps, 0);
  assert.equal(reviews, 1);
  assert.equal(result.rounds[0].mappingStatus, 'skipped_review_backlog');
  assert.equal(result.stopAssessment.reason, 'independent_review_backlog');
});

test('new inconclusive review decisions still advance a bounded review backlog', async () => {
  const current = inventory('reconciled', 1);
  current.inventory.gaps = { number: 1,
    byKind: [{ kind: 'waiting for review', count: 1 }] };
  current.inventory.checkMap = { number: 0 };
  current.inventory.frontier.controls.status = 'empty';
  let reviews = 0;
  const result = await runMappingCampaign({ ...config, maxMappingRounds: 2,
    maxIdleMappingRounds: 1 }, {
    readInventories: async () => [current],
    map: async () => { throw new Error('Review-only work must not browse'); },
    review: async () => ({ status: 'done', reviewsDelegated: 1,
      inventories: [{ domain: 'fixture.example', inventory: {
        reviewQueue: { previouslyDecided: ++reviews },
      } }] }),
  });
  assert.equal(reviews, 2);
  assert.equal(result.rounds.length, 2);
  assert.equal(result.rounds[0].reviewQueueProgress, true);
  assert.equal(result.status, 'budget_exhausted');
});



test('campaign progress reports only bounded phase and round status', async () => {
  const events = [];
  const current = inventory();
  await runMappingCampaign({ ...config, maxMappingRounds: 1,
    campaignReview: false, campaignCaseReview: false }, {
    map: async () => ({ status: 'done', inventories: [current] }),
    readInventories: async () => [current],
    onProgress: (event) => events.push(event),
  });
  assert.deepEqual(events.slice(0, 4), [
    { round: 0, phase: 'inventory', status: 'started' },
    { round: 0, phase: 'inventory', status: 'done' },
    { round: 1, phase: 'round', status: 'started' },
    { round: 1, phase: 'mapping', status: 'started' },
  ]);
  assert.equal(events.at(-1).phase, 'campaign');
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ['phase', 'round', 'status']);
  }
});

test('two control-focused goals without recorded actions stop with an explicit blocker', async () => {
  const current = inventory('observed_unmapped', 0);
  current.inventory.gaps = { number: 1,
    byKind: [{ kind: 'untried controls', count: 1 }] };
  current.inventory.checkMap = { number: 0 };
  current.inventory.frontier.observationsTotal = 2;
  current.inventory.frontier.interactionsTotal = 0;
  current.inventory.frontier.controls = { status: 'verified_leads',
    routeCount: 1, truncated: true, routes: [{ key: '/', controls: [{
      key: 'control_1', disabled: false, attemptedReceiptCount: 0,
    }] }] };
  assert.deepEqual(mappingEvidenceCounts([current]),
    { observations: 2, actions: 0 });
  const focus = [];
  const result = await runMappingCampaign({ ...config,
    maxMappingRounds: 5, maxIdleMappingRounds: 4,
    maxControlFocusMisses: 2, campaignReview: false,
    campaignCaseReview: false }, {
    map: async (settings) => {
      focus.push(settings.controlFocus);
      return { status: 'done', inventories: [current] };
    },
    readInventories: async () => [current],
  });
  assert.deepEqual(focus, [false, true, true]);
  assert.equal(result.status, 'control_followup_blocked');
  assert.equal(result.stopAssessment.scopedWorkExhausted, false);
  assert.deepEqual(result.rounds.map((round) => round.newRecordedActions), [0, 0, 0]);
  assert.equal(result.rounds[1].controlFollowupBlocker, 'no_new_recorded_action_evidence');
  assert.equal(result.rounds[2].controlFollowupBlocker, 'no_new_recorded_action_evidence');
});

test('a recorded action clears the control follow-up miss counter', async () => {
  let current = inventory('observed_unmapped', 0);
  current.inventory.gaps = { number: 1,
    byKind: [{ kind: 'untried controls', count: 1 }] };
  current.inventory.checkMap = { number: 0 };
  current.inventory.frontier.controls = { status: 'verified_leads',
    routeCount: 1, truncated: true, routes: [{ key: '/', controls: [{
      key: 'control_1', disabled: false, attemptedReceiptCount: 0,
    }] }] };
  const focus = [];
  const result = await runMappingCampaign({ ...config,
    maxMappingRounds: 2, maxIdleMappingRounds: 2,
    campaignReview: false, campaignCaseReview: false }, {
    map: async (settings) => {
      focus.push(settings.controlFocus);
      if (focus.length === 2) {
        const next = structuredClone(current);
        next.inventory.frontier.interactionsTotal = 1;
        next.inventory.frontier.controls.attemptedVerifiedControlCount = 1;
        next.inventory.frontier.controls.routes[0].controls[0].attemptedReceiptCount = 1;
        current = next;
      }
      return { status: 'done', inventories: [current] };
    },
    readInventories: async () => [current],
  });
  assert.deepEqual(focus, [false, true]);
  assert.equal(result.rounds[1].newRecordedActions, 1);
  assert.equal(result.rounds[1].evidenceEffortProgress, true);
  assert.equal(result.rounds[1].controlFollowupBlocker, null);
  assert.equal(result.status, 'budget_exhausted');
});

test('campaign reports browser preflight blockers with a fresh inventory and no Pi rounds spent', async () => {
  let maps = 0;
  const report = { backend: 'interceptor', status: 'blocked',
    blockers: [{ code: 'no_connected_context',
      detail: 'Interceptor has no connected Chromium context' }],
    limitations: [{ code: 'idle_cdp_not_configured',
      detail: 'Timed idle proof is unavailable' }] };
  const result = await runMappingCampaign(config, {
    map: async () => {
      maps++;
      const error = new Error('Browser preflight blocked');
      error.name = 'BrowserReadinessError';
      error.report = report;
      throw error;
    },
    readInventories: async () => [inventory()],
  });
  assert.equal(maps, 1);
  assert.equal(result.status, 'browser_blocked');
  assert.equal(result.rounds.length, 1);
  assert.equal(result.rounds[0].mappingStatus, 'blocked');
  assert.equal(result.rounds[0].mappingRunId, null);
  assert.deepEqual(result.rounds[0].browserReadiness, report);
  assert.equal(result.rounds[0].inventoryRefresh, 'fresh');
});

test('new or reclassified gaps do not count as structural progress', async () => {
  let current = inventory('observed_unmapped', 0);
  current.inventory.gaps = { number: 1,
    byKind: [{ kind: 'unsettled state', count: 1 }] };
  let mapped = 0;
  const result = await runMappingCampaign({ ...config,
    maxMappingRounds: 5, maxIdleMappingRounds: 2,
    campaignReview: false, campaignCaseReview: false }, {
    map: async () => {
      mapped++;
      current.inventory.gaps = mapped === 1 ?
        { number: 2, byKind: [{ kind: 'unsettled state', count: 2 }] } :
        { number: 2, byKind: [{ kind: 'unclassified occurrence', count: 2 }] };
      return { status: 'done', inventories: [current] };
    },
    readInventories: async () => [current],
  });
  assert.equal(result.status, 'stalled');
  assert.equal(mapped, 2);
  assert.deepEqual(result.rounds.map((round) => round.structuralProgress),
    [false, false]);
  assert.deepEqual(result.rounds.map((round) => round.gapCountChange), [1, 0]);
});

test('verified net gap closure permits another bounded campaign round', async () => {
  let current = inventory('observed_unmapped', 0);
  current.inventory.gaps = { number: 2,
    byKind: [{ kind: 'unsettled state', count: 2 }] };
  let mapped = 0;
  const result = await runMappingCampaign({ ...config,
    maxMappingRounds: 3, maxIdleMappingRounds: 1,
    campaignReview: false, campaignCaseReview: false }, {
    map: async () => {
      mapped++;
      if (mapped === 1) current.inventory.gaps = { number: 1,
        byKind: [{ kind: 'unsettled state', count: 1 }] };
      return { status: 'done', inventories: [current] };
    },
    readInventories: async () => [current],
  });
  assert.equal(result.status, 'stalled');
  assert.equal(mapped, 2);
  assert.equal(result.rounds[0].gapCountChange, -1);
  assert.equal(result.rounds[0].gapClosureProgress, true);
  assert.equal(result.rounds[0].structuralProgress, true);
  assert.equal(result.rounds[1].structuralProgress, false);
});

