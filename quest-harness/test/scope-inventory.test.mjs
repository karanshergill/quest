import assert from 'node:assert/strict';
import test from 'node:test';
import { readScopeInventory } from '../scope-inventory.mjs';

const base = { url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
  username: 'root', password: 'fixture', applicationId: 'fixture',
  contextId: 'fixture', scopeId: 'fixture' };
const sqlReply = (results) => ({ ok: true, json: async () => results.map((result) =>
  ({ status: 'OK', result })) });

test('read-only inventory distinguishes missing bootstrap records from zero integrity gaps', async () => {
  const statements = [];
  const inventory = await readScopeInventory({ ...base, fetchImpl: async (_url, request) => {
    statements.push(request.body);
    return sqlReply([[], [], []]);
  } });
  assert.equal(inventory.bootstrapNeeded, true);
  assert.equal(inventory.bootstrapReason, 'application_missing');
  assert.equal(inventory.total, 0);
  assert.equal(inventory.checkMap.number, null);
  assert.equal(statements.length, 1);
  assert.match(statements[0], /SELECT id FROM application:fixture/);
});

test('inventory counts only claims supporting evidence linked to its scoped cases', async () => {
  const statements = [];
  const inventory = await readScopeInventory({ ...base, fetchImpl: async (_url, request) => {
    statements.push(request.body);
    if (statements.length === 1) return sqlReply([
      [{ id: 'application:fixture' }],
      [{ id: 'mapping_scope:fixture', application: 'application:fixture' }],
      [{ id: 'observation_context:fixture', application: 'application:fixture' }],
    ]);
    if (statements.length === 2) return sqlReply([
      [{ id: 'coverage_case:entry', source_id: 'entry.route', area: 'Entry', label: 'Entry page',
        context: 'identity unknown', status: 'observed_unmapped',
        observed_context: 'observation_context:fixture', evidence_refs: ['ui_observation:entry'] },
      { id: 'coverage_case:second', source_id: 'second.route', area: 'Second', label: 'Second page',
        context: 'identity unknown', status: 'unvisited', evidence_refs: [] }],
      { db_ready: false, total: 2 }, { number: 1, by_kind: [{ gap: 'unclassified occurrence', number: 1 }], gaps: [{ gap: 'unclassified occurrence', id: 'ui_observation:entry' }] },
      { number: 0, rules_checked: 14 },
    ]);
    if (statements.length === 3) return sqlReply([[
      { in: 'claim:entry', out: 'ui_observation:entry' },
      { in: 'claim:entry', out: 'ui_observation:entry' },
    ]]);
    if (statements.length === 4) return sqlReply([[
      { id: 'claim:entry', standing: 'candidate' },
    ]]);
    if (statements.length === 5) return sqlReply([
      [{ id: 'ui_observation:entry', context: 'observation_context:fixture', source_id: 'job/entry',
        address_shown: 'https://fixture.example/home?tab=contracts&secret=ignored' },
      { id: 'ui_observation:extra', context: 'observation_context:fixture', source_id: 'job/extra',
        address_shown: 'https://fixture.example/explore/123?search=private' }],
      [{ id: 'interaction_occurrence:extra', context: 'observation_context:fixture', source_id: 'job/open-extra',
        before: 'ui_observation:entry', after: 'ui_observation:extra' }],
    ]);
    if (statements.length === 6) return sqlReply([[], []]);
    throw new Error('Unexpected inventory query');
  } });
  assert.equal(inventory.bootstrapNeeded, false);
  assert.deepEqual(inventory.counts, { reconciled: 0, observed_unmapped: 1,
    unvisited: 1, blocked: 0, excluded: 0, superseded: 0 });
  assert.equal(inventory.checkMap.number, 0);
  assert.equal(inventory.gaps.number, 1);
  assert.deepEqual(inventory.gaps.byKind, [{ kind: 'unclassified occurrence', count: 1 }]);
  assert.equal(inventory.gaps.scannedComplete, true);
  assert.equal(inventory.claimStanding.candidate, 1);
  assert.equal(inventory.claimStanding.active, 0);
  assert.equal(inventory.claimStanding.linkedEvidenceCount, 1);
  assert.equal(inventory.frontier.observationsTotal, 2);
  assert.equal(inventory.frontier.linkedObservations, 1);
  assert.equal(inventory.frontier.unlinkedObservations.count, 1);
  assert.equal(inventory.frontier.unlinkedInteractions.count, 1);
  assert.match(inventory.frontier.states[0].key, /^\/explore\/:path_[a-f0-9]{10}$/);
  assert.equal(inventory.frontier.states[0].entryRoute, '/explore');
  assert.equal(inventory.frontier.states[1].key, '/home?tab=contracts');
  assert.deepEqual(inventory.frontier.states[1].caseSourceIds, ['entry.route']);
  assert.equal(inventory.frontier.unlinkedInteractions.sample[0].afterKey,
    inventory.frontier.states[0].key);
  assert.match(statements[2], /supported_by WHERE out IN \[ui_observation:entry\]/);
});

test('frontier includes only the declared origin and strips arbitrary URL values', async () => {
  let calls = 0;
  const inventory = await readScopeInventory({ ...base, allowedOrigin: 'https://fixture.example',
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return sqlReply([
        [{ id: 'application:fixture' }],
        [{ id: 'mapping_scope:fixture', application: 'application:fixture' }],
        [{ id: 'observation_context:fixture', application: 'application:fixture' }],
      ]);
      if (calls === 2) return sqlReply([[], { db_ready: false, total: 0 },
        { number: 0, by_kind: [], gaps: [] }, { number: 0, rules_checked: 1 }]);
      if (calls === 3) return sqlReply([
        [{ id: 'ui_observation:one', context: 'observation_context:fixture', source_id: 'job/one',
          address_shown: 'https://fixture.example/profile/jane-doe?tab=availability&email=a@example.com' },
        { id: 'ui_observation:two', context: 'observation_context:fixture', source_id: 'job/two',
          address_shown: 'https://else.example/home?tab=contracts' }],
        [{ id: 'interaction_occurrence:one', context: 'observation_context:fixture', source_id: 'job/one-click',
          before: 'ui_observation:one', after: 'ui_observation:one' },
        { id: 'interaction_occurrence:two', context: 'observation_context:fixture', source_id: 'job/two-click',
          before: 'ui_observation:two', after: 'ui_observation:two' }],
      ]);
      if (calls === 4) return sqlReply([[], []]);
      throw new Error('Unexpected query');
    } });
  assert.equal(inventory.bootstrapNeeded, true);
  assert.equal(inventory.frontier.observationsTotal, 1);
  assert.equal(inventory.frontier.interactionsTotal, 1);
  assert.equal(inventory.frontier.controls.observedStateCount, 1);
  assert.deepEqual(inventory.frontier.controls.unrepresentedObservedStates,
    { count: 1, sample: [inventory.frontier.states[0].key], more: false });
  assert.equal(inventory.frontier.controls.truncated, true);
  assert.match(inventory.frontier.states[0].key,
    /^\/profile\/:path_[a-f0-9]{10}\?tab=availability$/);
  assert.equal(JSON.stringify(inventory.frontier).includes('jane-doe'), false);
  assert.equal(JSON.stringify(inventory.frontier).includes('email='), false);
  assert.equal(JSON.stringify(inventory.frontier).includes('else.example'), false);
});

test('integrity leads expose only scoped record IDs and observed safe focus keys', async () => {
  const calls = [];
  const address = 'https://fixture.example/explore/jane-doe?tab=privacy&email=alice@example.com';
  const inventory = await readScopeInventory({ ...base,
    allowedOrigin: 'https://fixture.example',
    fetchImpl: async (_url, request) => {
      calls.push(request.body);
      if (calls.length === 1) return sqlReply([
        [{ id: 'application:fixture' }],
        [{ id: 'mapping_scope:fixture', application: 'application:fixture' }],
        [{ id: 'observation_context:fixture', application: 'application:fixture' }],
      ]);
      if (calls.length === 2) return sqlReply([
        [], { db_ready: false, total: 0 }, { number: 0, by_kind: [], gaps: [] },
        { number: 2, rules_checked: 51, problems: [
          { rule: 'value without claim', id: 'ui_state:map_target',
            record: 'ui-state:alice@example.com', problem: 'No claim covers private details' },
          { rule: 'value without claim', id: 'ui_state:bad;DROP',
            record: 'private@example.com', problem: 'private@example.com' },
        ] },
      ]);
      if (calls.length === 3) return sqlReply([
        [{ id: 'ui_observation:map_before', context: 'observation_context:fixture',
          source_id: 'job/before', address_shown: address }],
        [],
      ]);
      if (calls.length === 4) return sqlReply([[], []]);
      if (calls.length === 5) return sqlReply([[
        { in: 'ui_observation:map_before', out: 'ui_state:map_target',
          observation_context: 'observation_context:fixture', address_shown: address },
        { in: 'ui_observation:foreign', out: 'ui_state:map_target',
          observation_context: 'observation_context:other',
          address_shown: 'https://else.example/private' },
      ]]);
      throw new Error('Unexpected integrity query');
    },
  });
  assert.equal(inventory.checkMap.number, 2);
  assert.equal(inventory.checkMap.rulesChecked, 51);
  assert.equal(inventory.checkMap.unsupportedIdCount, 1);
  assert.equal(inventory.checkMap.problems[0].id, 'ui_state:map_target');
  assert.match(inventory.checkMap.problems[0].focusKeys[0],
    /^\/explore\/:path_[a-f0-9]{10}\?tab=privacy$/);
  assert.equal(inventory.checkMap.problems[1].id, null);
  assert.deepEqual(inventory.checkMap.problems[1].focusKeys, []);
  assert.match(calls[4], /instance_of WHERE out IN \[ui_state:map_target\]/);
  const sanitized = JSON.stringify(inventory.checkMap);
  assert.doesNotMatch(sanitized, /alice@example|jane-doe|private details|DROP|else\.example/);
});



test('review queue includes unlinked same-context mapper evidence but never accepts it', async () => {
  const suffix = 'a'.repeat(24);
  const presence = 'claim:map_presence_' + suffix;
  const feature = 'claim:map_feature_' + 'b'.repeat(24);
  const transition = 'claim:map_transition_' + 'c'.repeat(24);
  const foreign = 'claim:map_presence_' + 'd'.repeat(24);
  const artifactOnly = 'claim:map_presence_' + 'e'.repeat(24);
  const calls = [];
  const inventory = await readScopeInventory({ ...base, fetchImpl: async (_url, request) => {
    calls.push(request.body);
    if (calls.length === 1) return sqlReply([
      [{ id: 'application:fixture' }],
      [{ id: 'mapping_scope:fixture', application: 'application:fixture' }],
      [{ id: 'observation_context:fixture', application: 'application:fixture' }],
    ]);
    if (calls.length === 2) return sqlReply([
      [], { db_ready: false, total: 0 },
      { number: 1, by_kind: [{ gap: 'unclassified occurrence', number: 1 }],
        gaps: [{ gap: 'unclassified occurrence', id: 'ui_observation:unlinked' }] },
      { number: 0, rules_checked: 1 },
      [presence, feature, transition, foreign, artifactOnly].map((id) => ({ id })),
    ]);
    if (calls.length === 3) return sqlReply([[
      { in: presence, out: 'ui_observation:unlinked' },
      { in: feature, out: 'ui_observation:unlinked' },
      { in: transition, out: 'ui_observation:unlinked' },
      { in: foreign, out: 'ui_observation:foreign' },
      { in: artifactOnly, out: 'artifact:proof' },
    ]]);
    if (calls.length === 4) return sqlReply([[
      { id: 'ui_observation:unlinked', application: 'application:fixture',
        context: 'observation_context:fixture', source: 'app_explorer' },
      { id: 'ui_observation:foreign', application: 'application:fixture',
        context: 'observation_context:other', source: 'app_explorer' },
    ]]);
    if (calls.length === 5) return sqlReply([[
      { id: 'ui_observation:unlinked', context: 'observation_context:fixture',
        source_id: 'job/unlinked', address_shown: 'https://fixture.example/home' },
    ], []]);
    if (calls.length === 6) return sqlReply([[], []]);
    throw new Error('Unexpected review inventory query');
  } });
  assert.equal(inventory.claimStanding.candidate, 0);
  assert.equal(inventory.claimStanding.linkedEvidenceCount, 0);
  assert.deepEqual(inventory.reviewQueue.candidateClaimIds,
    [presence, feature, transition].sort());
  assert.equal(inventory.reviewQueue.count, 3);
  assert.equal(inventory.reviewQueue.scannedComplete, true);
  assert.match(calls[1], /source = 'app_explorer'/);
  assert.match(calls[2], /supported_by WHERE in IN/);
  assert.match(calls[3], /ui_observation WHERE id IN/);
});
