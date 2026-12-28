import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectPresenceCase, reconcilePresenceCase } from '../case-reconcile.mjs';

const app = 'application:fixture';
const scope = 'mapping_scope:fixture';
const context = 'observation_context:fixture';
const caseId = 'coverage_case:fixture';
const observationId = 'ui_observation:map_fixture';
const claimId = 'claim:map_presence_aaaaaaaaaaaaaaaaaaaaaaaa';
const stateId = 'ui_state:map_fixture';
const classificationId = 'instance_of:map_fixture';
const mapRecords = [classificationId, stateId].sort();
const caseRow = { id: caseId, application: app, scope, source_id: 'amendments-empty',
  label: 'Amendments empty state', status: 'observed_unmapped',
  observed_context: context, evidence_refs: [observationId], map_records: [] };
const claimRow = { id: claimId, application: app, basis: 'observed',
  source: 'app_explorer', standing: 'active', missing: null,
  history: [{ from: 'candidate', to: 'active',
    by: { source: 'app_explorer', name: 'quest-reviewer' } }] };
const review = { kind: 'presence', standing: 'active', evidenceIds: [observationId],
  coveredIds: mapRecords, definitions: [{ id: stateId, name: 'Amendments empty state' }],
  previews: [{ evidenceId: observationId, snapshot: 'heading Amendments empty state',
    screenshotSha256: 'a'.repeat(64), snapshotSha256: 'b'.repeat(64) }] };
const args = { caseSourceId: 'amendments-empty', caseId, claimId,
  evidenceId: observationId, stateId, visibleQuote: 'Amendments empty state',
  scopeStatement: 'Observed presence of Amendments empty state in this recorded context.' };

function config(replies) {
  const queue = [...replies];
  const statements = [];
  return { url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
    username: 'root', password: 'fixture', applicationId: 'fixture',
    contextId: 'fixture', scopeId: 'fixture', allowedOrigin: 'https://fixture.example',
    evidenceRoot: '/tmp/quest-case-fixture', statements,
    fetchImpl: async (_endpoint, request) => {
      statements.push(request.body);
      const batch = queue.shift();
      assert.ok(batch, 'unexpected case review query');
      return { ok: true, json: async () =>
        batch.map((result) => ({ status: 'OK', result })) };
    } };
}
const inspectionReplies = () => [
  [[structuredClone(caseRow)]],
  [[{ in: claimId }], []],
  [[structuredClone(claimRow)], []],
];

test('single-observation presence case is only eligible after independent claim review', async () => {
  const c = config(inspectionReplies());
  const result = await inspectPresenceCase(c, 'amendments-empty',
    { inspectClaim: async () => structuredClone(review) });
  assert.equal(result.eligible, true);
  assert.deepEqual(result.evidenceIds, [observationId]);
  assert.deepEqual(result.mapRecords, mapRecords);
  assert.equal(c.statements.some((statement) => statement.includes('UPDATE ONLY ' + caseId)), false);

  const candidate = inspectionReplies();
  candidate[2][0][0].standing = 'candidate';
  const blocked = await inspectPresenceCase(config(candidate), 'amendments-empty',
    { inspectClaim: async () => { throw new Error('must not inspect candidate'); } });
  assert.equal(blocked.eligible, false);
  assert.ok(blocked.blockers.includes('claim_not_independently_accepted'));

  const action = inspectionReplies();
  action[1][1] = [{ id: 'interaction_occurrence:map_fixture' }];
  const ambiguous = await inspectPresenceCase(config(action), 'amendments-empty');
  assert.equal(ambiguous.eligible, false);
  assert.ok(ambiguous.blockers.includes('observation_has_action_ambiguity'));
});

test('case reconciliation uses exact visible anchor and atomic standing guards', async () => {
  const statement = args.scopeStatement + ' Only this recorded state presence is reconciled; other controls and outcomes remain unverified.';
  const after = { ...caseRow, status: 'reconciled', map_records: mapRecords,
    reviewer: 'quest-case-reviewer', reason: statement };
  const c = config([...inspectionReplies(), [[]],
    [[after]]]);
  const result = await reconcilePresenceCase(c, args,
    { inspectClaim: async () => structuredClone(review) });
  assert.equal(result.status, 'reconciled');
  assert.deepEqual(result.mapRecords, mapRecords);
  const mutation = c.statements.at(-2);
  assert.match(mutation, /Claim changed during review/);
  assert.match(mutation, /Claim support or covers changed/);
  assert.match(mutation, /status = "reconciled"/);
  assert.match(mutation, /quest-case-reviewer/);

  const bad = config(inspectionReplies());
  await assert.rejects(() => reconcilePresenceCase(bad,
    { ...args, visibleQuote: 'Something not shown in capture' },
    { inspectClaim: async () => structuredClone(review) }), /anchor is absent/);
  assert.equal(bad.statements.some((query) => query.includes('UPDATE ONLY ' + caseId)), false);
  await assert.rejects(() => reconcilePresenceCase(config(inspectionReplies()),
    { ...args, visibleQuote: '[long value]' },
    { inspectClaim: async () => ({ ...structuredClone(review),
      previews: [{ ...review.previews[0], snapshot: 'heading [long value] shown' }] }) }),
  /anchor is absent/);
  await assert.rejects(() => reconcilePresenceCase(config(inspectionReplies()),
    { ...args, scopeStatement: 'Observed presence of Amendments empty state for secret@example.com' },
    { inspectClaim: async () => structuredClone(review) }),
  /private values/);
});
