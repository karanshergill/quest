import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeGap, readGapDiagnostics, summarizeGapReport } from '../gap-diagnostics.mjs';

const config = { url: 'http://127.0.0.1:8000', namespace: 'quest',
  database: 'fixture', username: 'root', password: 'fixture',
  applicationId: 'fixture', scopeId: 'fixture' };
const reply = (result) => ({ ok: true, json: async () => [{ status: 'OK', result: [result] }] });
const rowsReply = (...results) => ({ ok: true, json: async () =>
  results.map((result) => ({ status: 'OK', result })) });

test('all scoped gap pages produce a complete per-gap diagnostic with finite reasons', async () => {
  const statements = [];
  const rows = [
    { gap: 'unsettled state', id: 'ui_state:one', would_close_it: 'private@example.com' },
    { gap: 'unclassified occurrence', id: 'ui_observation:two' },
    { gap: 'waiting for review', id: 'claim:three' },
    { gap: 'unsupported statement', id: 'ui_state:four',
      would_close_it: 'Private record value: 12345' },
    { gap: 'checklist item not met', id: 'feature:five' },
  ];
  const by_kind = [
    { gap: 'unsettled state', number: 1 },
    { gap: 'unclassified occurrence', number: 1 },
    { gap: 'waiting for review', number: 1 },
    { gap: 'unsupported statement', number: 1 },
    { gap: 'checklist item not met', number: 1 },
  ];
  const result = await readGapDiagnostics({ ...config, fetchImpl: async (_url, request) => {
    statements.push(request.body);
    if (request.body.includes('FROM coverage_case')) return rowsReply([
      { evidence_refs: ['ui_observation:three'] }], []);
    if (request.body.includes('FROM supported_by')) return rowsReply([
      { in: 'claim:three', out: 'ui_observation:three' }]);
    const from = statements.length === 1 ? 0 : statements.length === 2 ? 2 : 4;
    return reply({ number: 5, ...(from === 0 ? { by_kind } : {}),
      gaps: rows.slice(from, from + 2),
      more: from + 2 < rows.length ? { gaps: { from: from + 2, total: 5,
        list: 'a1b2c3d4' } } : {} });
  } }, { pageSize: 2 });
  assert.equal(result.scannedComplete, true);
  assert.equal(result.pagesRead, 3);
  assert.equal(result.items.length, 5);
  assert.equal(result.items[2].reasonCode, 'candidate_claim_pending');
  assert.equal(result.byKind.reduce((n, row) => n + row.count, 0), 5);
  assert.deepEqual(result.items.map((item) => item.disposition),
    ['mapper_followup', 'evidence_processing', 'review_backlog',
      'evidence_processing', 'mapping_backlog']);
  assert.match(result.items[0].reason, /timed no-action recapture/);
  assert.match(result.items[1].reason, /certain reviewed semantic instance link/);
  assert.equal(JSON.stringify(result).includes('private@example.com'), false);
  assert.equal(JSON.stringify(result).includes('Private record value'), false);
  assert.match(statements[0], /parts: \["gaps", "by_kind"\]/);
  assert.match(statements[1], /continue: \{ gaps: \{ from: 2, total: 5, list: "a1b2c3d4"/);
});

test('a changed gap snapshot never certifies complete paging', async () => {
  let calls = 0;
  const result = await readGapDiagnostics({ ...config, fetchImpl: async () => {
    calls++;
    if (calls === 1) return reply({ number: 2, by_kind: [
      { gap: 'unsettled state', number: 2 } ],
    gaps: [{ gap: 'unsettled state', id: 'ui_state:one' }],
    more: { gaps: { from: 1, total: 2, list: 'a1b2c3d4' } } });
    return reply({ number: 2, gaps: [{ gap: 'unsettled state', id: 'ui_state:two' }],
      changed_since: 'The map changed since the first request' });
  } }, { pageSize: 1 });
  assert.equal(result.scannedComplete, false);
  assert.equal(result.snapshotChanged, true);
  assert.equal(result.truncationReason, 'gap_view_changed');
  assert.equal(result.items.length, 1);
});

test('bounded gap export reports incomplete instead of silently dropping items', async () => {
  const result = await readGapDiagnostics({ ...config, fetchImpl: async () =>
    reply({ number: 3, by_kind: [{ gap: 'unsettled state', number: 3 }],
      gaps: [{ gap: 'unsettled state', id: 'ui_state:one' },
        { gap: 'unsettled state', id: 'ui_state:two' }],
      more: { gaps: { from: 2, total: 3, list: 'a1b2c3d4' } } }),
  }, { pageSize: 2, maxItems: 2 });
  assert.equal(result.scannedComplete, false);
  assert.equal(result.truncationReason, 'gap_item_budget_exceeded');
  assert.equal(result.number, 3);
  assert.equal(result.items.length, 2);
});

test('summary requires a matching by-kind denominator and marks first-page truncation', () => {
  const summary = summarizeGapReport({
    number: 2, by_kind: [{ gap: 'waiting for review', number: 2 }],
    gaps: [{ gap: 'waiting for review', id: 'claim:one' }],
    more: { gaps: { from: 1, total: 2, list: 'a1b2c3d4' } },
  });
  assert.equal(summary.scannedComplete, false);
  assert.equal(summary.more, true);
  assert.equal(summary.sample[0].reasonCode, 'candidate_claim_pending');
  assert.throws(() => summarizeGapReport({ number: 2, by_kind: [], gaps: [] }),
    /disagree/);
  assert.equal(normalizeGap({ gap: 'unsupported statement',
    id: 'ui_state:one', would_close_it: 'secret' }, 0).wouldCloseIt,
  'evidence and a claim that covers the statement');
  const checklist = normalizeGap({ gap: 'checklist item not met',
    id: 'feature:one', item: 'Operations', state: 'missing' }, 0);
  assert.equal(checklist.checklistItem, 'Operations');
  assert.match(checklist.wouldCloseIt, /operations of the feature/);
  assert.equal(normalizeGap({ gap: 'checklist item not met',
    id: 'feature:one', item: 'private@example.com', state: 'undetermined' }, 1)
    .checklistItem, null);
});

test('SurrealQL compact omits empty lists for a zero-gap scope', async () => {
  const report = { number: 0, view: 'list_mapping_gaps',
    nothing_recorded: ['gaps', 'by_kind'] };
  const summary = summarizeGapReport(report);
  assert.equal(summary.scannedComplete, true);
  assert.deepEqual(summary.byKind, []);
  const diagnostic = await readGapDiagnostics({ ...config,
    fetchImpl: async () => reply(report) });
  assert.equal(diagnostic.scannedComplete, true);
  assert.deepEqual(diagnostic.items, []);
});

test('waiting-review gaps identify unlinked claims and unresolved prior decisions', async () => {
  let calls = 0;
  const result = await readGapDiagnostics({ ...config, fetchImpl: async (_url, request) => {
    calls++;
    if (calls === 1) return reply({ number: 2, by_kind: [
      { gap: 'waiting for review', number: 2 } ],
    gaps: [{ gap: 'waiting for review', id: 'claim:one' },
      { gap: 'waiting for review', id: 'claim:two' }] });
    assert.match(request.body, /FROM coverage_case/);
    return rowsReply([], [
      { subject: 'claim:two', outcome: 'inconclusive' },
    ]);
  } });
  assert.equal(calls, 2);
  assert.deepEqual(result.items.map((item) => item.reasonCode),
    ['unlinked_claim_review_pending', 'prior_review_unresolved']);
  assert.deepEqual(result.items.map((item) => item.disposition),
    ['review_backlog', 'review_blocked']);
});
