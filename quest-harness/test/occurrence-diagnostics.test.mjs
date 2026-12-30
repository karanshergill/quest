import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyOccurrence, exactRecordId, readOccurrenceBlockers } from '../occurrence-diagnostics.mjs';

const UI = 'ui_observation:map_a';
const NETWORK = 'interaction_occurrence:net_a';
const LINK = 'instance_of:map_a';
const STATE = 'ui_state:map_a';
const CLAIM = 'claim:map_presence_aaaaaaaaaaaaaaaaaaaaaaaa';

function facts(record, {
  edge = null, stateParent = 'screen:home', claim = null, supports = true,
  capture = true, endpoint = 'endpoint:api', origin = 'normal',
} = {}) {
  return {
    occurrences: new Map([[record, record.startsWith('ui_observation:') ?
      { id: record } : { id: record, origin, endpoint }]]),
    captures: new Map(capture ? [[record, [{ in: record, out: 'artifact:capture' }]]] : []),
    edges: new Map(edge ? [[record, [{ id: LINK, in: record, out: edge }]]] : []),
    states: new Map([[STATE, { id: STATE, parent: stateParent }]]),
    coverage: new Map(claim ? [[LINK, [{ in: CLAIM, out: LINK }]]] : []),
    claims: new Map(claim ? [[CLAIM, { id: CLAIM, standing: claim,
      source: 'app_explorer', basis: 'observed' }]] : []),
    support: new Map(supports ? [[CLAIM, [{ in: CLAIM, out: record }]]] : []),
  };
}

test('candidate mapper presence waits for independent review', () => {
  const item = classifyOccurrence(UI, facts(UI, { edge: STATE, claim: 'candidate' }));
  assert.equal(item.reasonCode, 'presence_review_pending');
  assert.deepEqual(item.candidateClaimIds, [CLAIM]);
});

test('a candidate without direct support is not called review ready', () => {
  const item = classifyOccurrence(UI, facts(UI, {
    edge: STATE, claim: 'candidate', supports: false,
  }));
  assert.equal(item.reasonCode, 'candidate_support_incomplete');
});

test('a state of an area does not resolve a screen-level page gap', () => {
  const item = classifyOccurrence(UI, facts(UI, {
    edge: STATE, stateParent: 'area:menu', claim: 'candidate',
  }));
  assert.equal(item.reasonCode, 'screen_level_classification_missing');
});

test('captured pages with no semantic link need classification', () => {
  const item = classifyOccurrence(UI, facts(UI));
  assert.equal(item.reasonCode, 'ui_classification_missing');
});

test('capture references are required before semantic review', () => {
  const item = classifyOccurrence(UI, facts(UI, {
    edge: STATE, claim: 'candidate', capture: false,
  }));
  assert.equal(item.reasonCode, 'capture_missing');
});

test('network endpoint is not proof of an operation or event', () => {
  const item = classifyOccurrence(NETWORK, facts(NETWORK));
  assert.equal(item.reasonCode, 'operation_or_event_unverified');
});

test('unknown network origin remains a provenance blocker', () => {
  const item = classifyOccurrence(NETWORK, facts(NETWORK, { origin: 'unknown' }));
  assert.equal(item.reasonCode, 'network_origin_unverified');
});

test('active claim still reported by gap view needs context reconciliation', () => {
  const item = classifyOccurrence(UI, facts(UI, { edge: STATE, claim: 'active' }));
  assert.equal(item.reasonCode, 'accepted_link_not_certain');
});

test('an unclaimed imported link still reported by gap view is inconsistent', () => {
  const item = classifyOccurrence(UI, facts(UI, { edge: STATE }));
  assert.equal(item.reasonCode, 'uncovered_link_inconsistent');
});

test('scoped read reports the exact gap without accepting a claim', async () => {
  const replies = [
    [{ status: 'OK', result: { number: 1,
      gaps: [{ gap: 'unclassified occurrence', id: UI }] } }],
    [{ status: 'OK', result: [{ id: UI, application: 'application:fixture' }] },
      { status: 'OK', result: [] }, { status: 'OK', result: [] },
      { status: 'OK', result: [{ in: UI, out: 'artifact:capture' }] }],
    [{ status: 'OK', result: [] }, { status: 'OK', result: [] }],
    [{ status: 'OK', result: [] }, { status: 'OK', result: [] }],
    [{ status: 'OK', result: { number: 1,
      gaps: [{ gap: 'unclassified occurrence', id: UI }] } }],
  ];
  const statements = [];
  const report = await readOccurrenceBlockers({
    applicationId: 'fixture', scopeId: 'fixture', namespace: 'quest',
    database: 'fixture', username: 'root', password: 'test',
    fetchImpl: async (_url, request) => {
      statements.push(request.body);
      return { ok: true, json: async () => replies.shift() };
    },
  });
  assert.equal(report.number, 1);
  assert.equal(report.scannedComplete, true);
  assert.equal(report.blockers[0].reasonCode, 'ui_classification_missing');
  assert.deepEqual(report.byReason, [{ reasonCode: 'ui_classification_missing', count: 1 }]);
  assert.equal(replies.length, 0);
  assert.match(statements[0], /mapping_scope:fixture/);
  assert.ok(statements.every((text) => !/\b(?:INSERT|UPDATE|DELETE)\b/.test(text)));
});

test('numeric and escaped Surreal record IDs are accepted as data', () => {
  assert.equal(exactRecordId({ tb: 'instance_of', id: 42 }, 'instance_of', 'link.id'),
    'instance_of:42');
  assert.equal(exactRecordId('ui_state:⟨open-state⟩', 'ui_state', 'state.id'),
    'ui_state:⟨open-state⟩');
  assert.equal(exactRecordId('claim:' + String.fromCharCode(96) + 'case-review' +
    String.fromCharCode(96), 'claim', 'claim.id'),
    'claim:' + String.fromCharCode(96) + 'case-review' + String.fromCharCode(96));
  assert.throws(() => exactRecordId('claim:42', 'ui_state', 'state[2].id'),
    /Wrong record table at state\[2\]\.id \(expected=ui_state, actual=claim\)/);
  assert.throws(() => exactRecordId('claim:42; DELETE claim', 'claim', 'claim[2].id'),
    /Unsupported record key at claim\[2\]\.id/);
});

test('scoped reads use parsed record literals for numeric relation IDs', async () => {
  const state = 'ui_state:⟨open-state⟩';
  const link = 'instance_of:42';
  const claim = 'claim:77';
  const page = { number: 1,
    gaps: [{ gap: 'unclassified occurrence', id: { tb: 'ui_observation', id: 42 } }] };
  const ok = (result) => ({ status: 'OK', result });
  const replies = [
    [ok(page)],
    [ok([{ id: 'ui_observation:42', application: 'application:fixture' }]),
      ok([]), ok([{ id: link, in: 'ui_observation:42', out: state }]),
      ok([{ in: 'ui_observation:42', out: 'artifact:91' }])],
    [ok([{ id: state, parent: 'screen:home' }]),
      ok([{ in: claim, out: link }])],
    [ok([{ id: claim, application: 'application:fixture',
      standing: 'candidate', basis: 'observed', source: 'caido' }]),
    ok([{ in: claim, out: 'ui_observation:42' }])],
    [ok(page)],
  ];
  const statements = [];
  const report = await readOccurrenceBlockers({
    applicationId: 'fixture', scopeId: 'fixture', namespace: 'quest',
    database: 'fixture', username: 'root', password: 'test',
    fetchImpl: async (_url, request) => {
      statements.push(request.body);
      return { ok: true, json: async () => replies.shift() };
    },
  });
  assert.equal(report.scannedComplete, true);
  assert.equal(report.blockers[0].reasonCode, 'specialist_review_pending');
  assert.deepEqual(report.blockers[0].candidateClaimIds, [claim]);
  assert.match(statements[1], /type::record\("ui_observation:42"\)/);
  assert.match(statements[2], /type::record\("instance_of:42"\)/);
  assert.match(statements[2], /type::record\("ui_state:⟨open-state⟩"\)/);
  assert.equal(replies.length, 0);
});

test('malformed gap IDs fail with field context and without echoing the key', async () => {
  const invalid = 'ui_observation:unsafe; DELETE claim';
  await assert.rejects(readOccurrenceBlockers({
    applicationId: 'fixture', scopeId: 'fixture', namespace: 'quest',
    database: 'fixture', username: 'root', password: 'test',
    fetchImpl: async () => ({ ok: true, json: async () => [
      { status: 'OK', result: { number: 1,
        gaps: [{ gap: 'unclassified occurrence', id: invalid }] } },
    ] }),
  }), (error) => /gaps\[0\]\.id/.test(error.message) &&
    !error.message.includes(invalid));
});
