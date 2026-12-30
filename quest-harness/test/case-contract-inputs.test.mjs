import assert from 'node:assert/strict';
import test from 'node:test';
import { readCaseContractInputs, suggestVerifiedVisibleQuote } from '../case-contract.mjs';
import { accessibilityTreePreview } from '../mapper-review.mjs';

const claimId = 'claim:map_presence_' + 'a'.repeat(24);
const observationId = 'ui_observation:map_' + 'a'.repeat(24);
const stateId = 'ui_state:map_' + 'a'.repeat(24);
const caseSourceId = 'fixture.one';

function fixture({ edges = [{ in: claimId, out: observationId }], inspectClaim } = {}) {
  const replies = [
    [[{ id: 'coverage_case:fixture_one', application: 'application:fixture',
      scope: 'mapping_scope:fixture', source_id: caseSourceId,
      label: 'Fixture observed UI', status: 'observed_unmapped',
      observed_context: 'observation_context:fixture',
      evidence_refs: [observationId], map_records: [] }]],
    [edges, []],
  ];
  const config = { url: 'http://127.0.0.1:8000', namespace: 'quest',
    database: 'fixture', username: 'root', password: 'fixture',
    applicationId: 'fixture', contextId: 'fixture', scopeId: 'fixture',
    allowedOrigin: 'https://fixture.example', evidenceRoot: '/tmp/quest-fixture',
    jobId: 'quest_inputs_fixture', caseIds: [caseSourceId],
    fetchImpl: async () => {
      const batch = replies.shift();
      assert.ok(batch, 'unexpected case input query');
      return { ok: true, json: async () =>
        batch.map((result) => ({ status: 'OK', result })) };
    },
  };
  const review = { kind: 'presence', evidenceIds: [observationId],
    coveredIds: [stateId], definitions: [{ id: stateId,
      name: 'Generated state title absent from the capture' }],
    previews: [{ snapshot: '- button "Search all jobs"\n- textbox "user@example.com"',
      snapshotSha256: 'b'.repeat(64), screenshotSha256: 'c'.repeat(64) }],
    standing: 'candidate' };
  return { config, inspectClaim: inspectClaim ?? (async () => review) };
}

test('suggested quote is a verbatim, generic accessible name from a verified snapshot', () => {
  const snapshot = '- heading "Applications overview"\n- textbox "user@example.com"';
  assert.equal(suggestVerifiedVisibleQuote(snapshot, 'Applications overview'),
    'Applications overview');
  const fallback = '- button "Search all jobs"\n- textbox "user@example.com"';
  const quote = suggestVerifiedVisibleQuote(fallback, 'Generated state title');
  assert.equal(quote, 'Search all jobs');
  assert.ok(fallback.includes(quote));
  assert.equal(suggestVerifiedVisibleQuote(fallback, 'Imaginary dashboard'), quote);
});

test('suggested quote accepts ID-prefixed accessibility role lines', () => {
  const heading = '[e12] heading "Applications overview"';
  const button = '- [e8] button "Search all jobs"';
  assert.equal(suggestVerifiedVisibleQuote(heading, 'Different generated title'),
    'Applications overview');
  assert.equal(suggestVerifiedVisibleQuote(button, 'Different generated title'),
    'Search all jobs');
  const mixed = '[e11] textbox "Candidate Jane Smith profile"\n' + button;
  assert.equal(suggestVerifiedVisibleQuote(mixed, null), 'Search all jobs');
});

test('suggested quote fails closed on private or unverified looking content', () => {
  assert.equal(suggestVerifiedVisibleQuote(
    '- heading "Candidate Jane Smith 1234567890"\n- textbox "user@example.com"',
    'Candidate Jane Smith 1234567890'), null);
  assert.equal(suggestVerifiedVisibleQuote('- textbox "user@example.com"',
    'Email address visible state'), null);
  assert.equal(suggestVerifiedVisibleQuote('- button "12345678901234567890"',
    'Synthetic state'), null);
  assert.equal(suggestVerifiedVisibleQuote('- heading "Candidate Jane Smith profile"',
    'Candidate Jane Smith profile'), null);
  assert.equal(suggestVerifiedVisibleQuote('- heading "Applications overview"',
    'APPLICATIONS OVERVIEW'), 'Applications overview');
});

test('case inputs can propose a narrow generic quote without a matching state name', async () => {
  const f = fixture();
  const inputs = await readCaseContractInputs(f.config, caseSourceId,
    { inspectClaim: f.inspectClaim });
  assert.equal(inputs.proposalFeasible, true, JSON.stringify(inputs.blockers));
  assert.equal(inputs.states[0].suggestedQuote, 'Search all jobs');
  assert.deepEqual(inputs.claimInspectionIssues, []);
  assert.deepEqual(inputs.suggestedOrder,
    { observationIds: [observationId], interactionIds: [] });
});

test('claim inspection failure remains distinct from absent direct claim without leaking details', async () => {
  const privateMessage = 'Private failure detail for user@example.com in /tmp/secret';
  const f = fixture({ inspectClaim: async () => { throw new Error(privateMessage); } });
  const inputs = await readCaseContractInputs(f.config, caseSourceId,
    { inspectClaim: f.inspectClaim });
  assert.equal(inputs.proposalFeasible, false);
  assert.deepEqual(inputs.claimInspectionIssues,
    [{ claimId, reason: 'inspection_unavailable' }]);
  assert.ok(inputs.blockers.includes('claim_inspection_unavailable:' + claimId));
  assert.equal(inputs.blockers.some((value) =>
    value.startsWith('missing_direct_presence_claim:')), false);
  assert.equal(JSON.stringify(inputs).includes(privateMessage), false);
  assert.equal(JSON.stringify(inputs).includes('user@example.com'), false);
});

test('changed artifact bytes are classified as unverified, never proposed', async () => {
  const f = fixture({ inspectClaim: async () => {
    throw new Error('SHA-256 mismatch for /tmp/private-snapshot');
  } });
  const inputs = await readCaseContractInputs(f.config, caseSourceId,
    { inspectClaim: f.inspectClaim });
  assert.equal(inputs.proposalFeasible, false);
  assert.deepEqual(inputs.claimInspectionIssues,
    [{ claimId, reason: 'artifact_or_receipt_unverified' }]);
  assert.ok(inputs.blockers.includes('claim_artifacts_or_receipt_unverified:' + claimId));
  assert.equal(JSON.stringify(inputs).includes('/tmp/private-snapshot'), false);
});

test('missing direct claim has a separate structural blocker', async () => {
  const f = fixture({ edges: [] });
  const inputs = await readCaseContractInputs(f.config, caseSourceId,
    { inspectClaim: f.inspectClaim });
  assert.equal(inputs.proposalFeasible, false);
  assert.deepEqual(inputs.claimInspectionIssues, []);
  assert.ok(inputs.blockers.includes('missing_direct_presence_claim:' + observationId));
});

test('JSON snapshot preview uses verified tree field and ignores private text field', () => {
  const raw = JSON.stringify({ tree:
    '[e12] heading "Applications overview"\n- [e8] button "Search all jobs"\n' +
    '- textbox "user@example.com"',
  text: 'Private free-form body value of a logged-in user' });
  const preview = accessibilityTreePreview(Buffer.from(raw));
  assert.equal(preview.includes('Private free-form'), false);
  assert.equal(preview.includes('user@example.com'), false);
  assert.equal(preview.includes('[email]'), true);
  assert.equal(suggestVerifiedVisibleQuote(preview, 'Generated state title'),
    'Applications overview');
  assert.equal(accessibilityTreePreview(
    '- heading "Applications overview"\n'), '- heading "Applications overview"\n');
  assert.equal(accessibilityTreePreview('{"tree":'), '');
  assert.equal(accessibilityTreePreview('{"text":"private"}'), '');
});
