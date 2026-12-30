import assert from 'node:assert/strict';
import test from 'node:test';
import { readRecordedStatePage, readRecordedState } from '../state-page.mjs';

const base = { url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
  username: 'root', password: 'fixture', applicationId: 'fixture',
  contextId: 'fixture', scopeId: 'fixture', allowedOrigin: 'https://fixture.example' };
const cutoff = '2026-01-02T03:04:05.000Z';
const observations = Array.from({ length: 60 }, (_, i) => ({
  id: 'ui_observation:map_' + String(i).padStart(3, '0'),
  context: 'observation_context:fixture',
  address_shown: 'https://fixture.example/home?tab=t' + String(i).padStart(2, '0'),
}));
const source = () => ({
  observations, interactions: [], sourceTruncated: false,
  sourceWindow: { observationLimit: 4096, interactionLimit: 4096,
    observationsOmittedAtLeast: 0, interactionsOmittedAtLeast: 0 },
  newerEvidenceDeferred: false,
});
const opts = { now: () => cutoff, readEvidence: async () => source(),
  readCaseRows: async () => [
    { source_id: 'tab.last', evidence_refs: ['ui_observation:map_059'] },
  ] };

test('frozen state pages expose every scoped key beyond the first fifty', async () => {
  const first = await readRecordedStatePage(base, 'fixture.example', 'start', opts);
  const replay = await readRecordedStatePage(base, 'fixture.example', first.pageToken, opts);
  assert.deepEqual(replay.states, first.states);
  const second = await readRecordedStatePage(base, 'fixture.example', first.nextCursor, opts);
  const third = await readRecordedStatePage(base, 'fixture.example', second.nextCursor, opts);
  assert.equal(first.status, 'recorded_states');
  assert.equal(first.stateCount, 60);
  assert.deepEqual([first.returned, second.returned, third.returned], [25, 25, 10]);
  assert.equal(third.nextCursor, null);
  assert.equal(first.snapshotCutoff, second.snapshotCutoff);
  assert.equal(first.snapshotCutoff, third.snapshotCutoff);
  assert.equal(third.states.at(-1).key, '/home?tab=t59');
  assert.deepEqual(third.states.at(-1).caseSourceIds, ['tab.last']);
  const found = await readRecordedState(base, 'fixture.example', '/home?tab=t59', opts);
  assert.equal(found.key, '/home?tab=t59');
  assert.equal(await readRecordedState(base, 'fixture.example', '/invented', opts), null);
  assert.equal(JSON.stringify(third).includes('fixture.example/home'), false);
});

test('state cursor is bound to scope and unchanged frozen source', async () => {
  const first = await readRecordedStatePage(base, 'fixture.example', 'start', opts);
  await assert.rejects(readRecordedStatePage({ ...base, scopeId: 'other' },
    'fixture.example', first.nextCursor, opts), /another scoped context/);
  const changed = { ...opts, readEvidence: async () => ({
    ...source(), observations: observations.slice(0, 59),
  }) };
  const page = await readRecordedStatePage(base, 'fixture.example', first.nextCursor, changed);
  assert.equal(page.status, 'frontier_changed');
  assert.equal(page.restartCursor, 'start');
  assert.deepEqual(page.states, []);
});

test('incomplete source scan issues no state cursor or purported complete page', async () => {
  const incomplete = { ...opts, readEvidence: async () => ({
    ...source(), sourceTruncated: true,
    sourceCursor: { observations: 'ui_observation:map_059', interactions: null },
  }) };
  const page = await readRecordedStatePage(base, 'fixture.example', 'start', incomplete);
  assert.equal(page.status, 'source_incomplete');
  assert.equal(page.nextCursor, undefined);
  assert.deepEqual(page.states, []);
  await assert.rejects(readRecordedState(base, 'fixture.example',
    '/home?tab=t59', incomplete), /exceeds bounded scan/);
});

test('state keys never expose private route segments or arbitrary URL values', async () => {
  const rows = [
    { id: 'ui_observation:map_private', context: 'observation_context:fixture',
      address_shown: 'https://fixture.example/profile/secret-person?tab=details&email=a@example.com' },
    { id: 'ui_observation:map_other', context: 'observation_context:fixture',
      address_shown: 'https://else.example/home?tab=private' },
  ];
  const page = await readRecordedStatePage(base, 'fixture.example', 'start', {
    ...opts, readEvidence: async () => ({ ...source(), observations: rows }),
  });
  assert.equal(page.stateCount, 1);
  assert.match(page.states[0].key, /^\/profile\/:path_[a-f0-9]{10}\?tab=details$/);
  assert.equal(JSON.stringify(page).includes('secret-person'), false);
  assert.equal(JSON.stringify(page).includes('email='), false);
  assert.equal(JSON.stringify(page).includes('else.example'), false);
});

test('superseded parent links do not represent active case coverage', async () => {
  const page = await readRecordedStatePage(base, 'fixture.example', 'start', {
    ...opts,
    readCaseRows: async () => [
      { source_id: 'parent.aggregate', status: 'superseded',
        evidence_refs: ['ui_observation:map_000'] },
      { source_id: 'derived.first', status: 'observed_unmapped',
        evidence_refs: ['ui_observation:map_000'] },
    ],
  });
  assert.deepEqual(page.states[0].caseSourceIds, ['derived.first']);
});
