import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { inspectCaseContract } from '../case-contract.mjs';

const app = 'application:fixture', scope = 'mapping_scope:fixture';
const context = 'observation_context:fixture';
const before = 'ui_observation:before', after = 'ui_observation:after';
const interaction = 'interaction_occurrence:click';
const beforeClaim = 'claim:map_presence_' + 'a'.repeat(24);
const afterClaim = 'claim:map_presence_' + 'b'.repeat(24);
const actionClaim = 'claim:map_transition_' + 'c'.repeat(24);
const stateBefore = 'ui_state:before', stateAfter = 'ui_state:after';
const actionId = 'action:open_detail', leadId = 'leads_to:click', offerId = 'offers:click';
const proposal = {
  version: 1, title: 'Open fixture detail',
  boundary: 'Observed a click from start view to detail view in this one recorded fixture actor context.',
  states: [
    { observationId: before, stateId: stateBefore,
      claimId: beforeClaim, visibleQuote: 'Fixture start view' },
    { observationId: after, stateId: stateAfter,
      claimId: afterClaim, visibleQuote: 'Fixture detail view' },
  ],
  actions: [{ interactionId: interaction, actionId, claimId: actionClaim,
    beforeObservationId: before, afterObservationId: after, actionKind: 'click',
    observedOutcome: 'after_state_visible' }],
  limit: 'Only the listed visible states and performed UI actions in this recorded context',
};
const hash = createHash('sha256').update(JSON.stringify(proposal)).digest('hex');
const history = [{ to: 'active', by: { source: 'app_explorer', name: 'quest-reviewer' } }];
const preview = (evidenceId, heading) => ({ evidenceId,
  snapshot: '- heading "' + heading + '"', screenshotSha256: 'a'.repeat(64),
  snapshotSha256: 'b'.repeat(64) });
const claims = new Map([
  [beforeClaim, { kind: 'presence', standing: 'active', history,
    evidenceIds: [before], coveredIds: [stateBefore, 'instance_of:before'],
    definitions: [{ id: stateBefore, name: 'Fixture start view' }],
    previews: [preview(before, 'Fixture start view')] }],
  [afterClaim, { kind: 'presence', standing: 'active', history,
    evidenceIds: [after], coveredIds: [stateAfter, 'instance_of:after'],
    definitions: [{ id: stateAfter, name: 'Fixture detail view' }],
    previews: [preview(after, 'Fixture detail view')] }],
  [actionClaim, { kind: 'navigation', standing: 'active', history,
    evidenceIds: [before, interaction, after],
    coveredIds: [actionId, leadId, offerId, 'ui_state:other', stateAfter],
    definitions: [{ id: actionId, name: 'Open detail' }],
    previews: [preview(before, 'Fixture start view'), preview(after, 'Fixture detail view')],
    action: { evidenceId: interaction, action: 'click', receiptSha256: 'c'.repeat(64) } }],
]);

test('case contract refuses transition whose accepted states differ from presence states', async () => {
  const responses = [
    [
      [{ id: 'coverage_case:fixture', application: app, scope,
        source_id: 'fixture.flow', label: 'Open fixture detail',
        status: 'observed_unmapped', observed_context: context,
        evidence_refs: [before, after, interaction], map_records: [] }],
      [{ id: 'quest_case_contract:contract_' + 'd'.repeat(24), application: app,
        scope, context, coverage_case: 'coverage_case:fixture',
        source_id: 'fixture.flow', proposer: 'quest-mapper', proposal,
        proposal_sha256: hash, evidence_refs: [before, after, interaction],
        claim_refs: [beforeClaim, afterClaim, actionClaim] }],
    ],
    [[], []],
    [[{ in: 'ui_state:other', out: stateAfter, cause: actionId }],
      [{ in: 'ui_state:other', out: actionId }]],
  ];
  const statements = [];
  const config = { url: 'http://127.0.0.1:8000', namespace: 'quest',
    database: 'fixture', username: 'root', password: 'fixture',
    applicationId: 'fixture', scopeId: 'fixture', contextId: 'fixture',
    allowedOrigin: 'https://fixture.example',
    evidenceRoot: '/tmp/quest-fixture-evidence',
    fetchImpl: async (_url, request) => {
      statements.push(request.body);
      const batch = responses.shift();
      assert.ok(batch, 'unexpected database query');
      return { ok: true, json: async () => batch.map((result) =>
        ({ status: 'OK', result })) };
    } };
  const result = await inspectCaseContract(config, 'fixture.flow',
    { inspectClaim: async (_config, claimId) => claims.get(claimId) });
  assert.equal(result.eligible, false);
  assert.ok(result.blockers.includes('transition_states_do_not_match_proposed_presence_states'));
  assert.equal(responses.length, 0);
  assert.equal(statements.some((body) => body.includes('UPDATE ONLY')), false);
});
