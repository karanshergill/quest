import assert from 'node:assert/strict';
import test from 'node:test';
import { assessCampaignStop } from '../campaign-stop.mjs';

const scoped = (overrides = {}) => ({ domain: 'fixture.example', inventory: {
  bootstrapNeeded: false, gaps: { number: 0, byKind: [] },
  counts: { observed_unmapped: 0, unvisited: 0, blocked: 0 },
  claimStanding: { candidate: 0 }, checkMap: { number: 0 },
  frontier: { states: [{ key: '/home', caseSourceIds: ['home'] }],
    unlinkedObservations: { count: 0 }, unlinkedInteractions: { count: 0 },
    controls: { status: 'verified_leads', routes: [{ key: '/home',
      controls: [{ key: 'one', disabled: false, attemptedReceiptCount: 1 }] }],
    failures: { count: 0 }, unrepresentedObservedStates: { count: 0 } } },
  ...overrides,
} });

test('review backlog is separate from current-context mapper leads', () => {
  const result = assessCampaignStop([scoped({ gaps: { number: 283,
    byKind: [{ kind: 'waiting for review', count: 283 }] },
  claimStanding: { candidate: 283 } })]);
  assert.equal(result.scopedWorkExhausted, false);
  assert.equal(result.reason, 'independent_review_backlog');
  assert.equal(result.domains[0].mapperLeadSignals, 0);
  assert.equal(result.domains[0].reviewBacklog, 283);
});

test('unsettled and unclassified gaps remain current-context leads', () => {
  const result = assessCampaignStop([scoped({ gaps: { number: 208,
    byKind: [{ kind: 'unsettled state', count: 61 },
      { kind: 'unclassified occurrence', count: 147 }] } })]);
  assert.equal(result.reason, 'current_context_mapper_leads');
  assert.equal(result.domains[0].leadCounts.unsettledStateGaps, 61);
  assert.equal(result.domains[0].leadCounts.unclassifiedOccurrenceGaps, 147);
});

test('verified source truncation prevents a resolved certificate', () => {
  const item = scoped();
  item.inventory.frontier.controls.routes[0].controls = [];
  item.inventory.frontier.controls.truncated = true;
  item.inventory.frontier.controls.verificationTruncated = true;
  const result = assessCampaignStop([item]);
  assert.equal(result.scopedWorkExhausted, false);
  assert.equal(result.reason, 'incomplete_evidence_source');
  assert.equal(result.domains[0].incompleteSources.controlFrontierTruncated, true);
});

test('bounded control display is not a failed source scan', () => {
  const item = scoped();
  Object.assign(item.inventory.frontier.controls, {
    moreControls: true, truncated: true, verificationTruncated: false,
    unattemptedVerifiedControlCount: 0,
  });
  const result = assessCampaignStop([item]);
  assert.equal(result.scopedWorkExhausted, true);
  assert.equal(result.domains[0].controlDisplayPaged, true);
  assert.equal(result.domains[0].incompleteSources.controlFrontierTruncated, false);
});

test('unshown verified controls remain mapper leads after the display cap', () => {
  const item = scoped();
  Object.assign(item.inventory.frontier.controls, {
    moreControls: true, truncated: true, verificationTruncated: false,
    unattemptedVerifiedControlCount: 3,
  });
  const result = assessCampaignStop([item]);
  assert.equal(result.scopedWorkExhausted, false);
  assert.equal(result.reason, 'current_context_mapper_leads');
  assert.equal(result.domains[0].leadCounts.unattemptedShownControls, 0);
  assert.equal(result.domains[0].leadCounts.unattemptedVerifiedControls, 3);
});

test('only a complete recorded scope can be exhausted', () => {
  const result = assessCampaignStop([scoped()]);
  assert.equal(result.scopedWorkExhausted, true);
  assert.equal(result.reason, 'scoped_evidence_exhausted');
  assert.match(result.boundary, /no whole-application completeness claim/);
});
