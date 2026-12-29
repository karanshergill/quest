import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readVerifiedControlPage } from '../control-page.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');

test('new captures are deferred while a frozen route cursor advances', async () => {
  const initial = '2026-01-01T00:00:00.000Z';
  const later = '2026-01-01T00:00:01.000Z';
  let appended = false;
  const readFrontier = async (_operator, _domain, options) => {
    const count = appended && options.snapshotCutoff >= later ? 28 : 27;
    const all = Array.from({ length: count }, (_, i) => ({
      key: i.toString(16).padStart(20, '0'), role: 'button',
      label: `Control ${i}`, disabled: false, riskHint: 'unknown_effect',
      evidenceIds: ['ui_observation:map_fixture'], captureSourceIds: ['job/first'],
    }));
    const cursorIndex = options.controlAfterKey
      ? all.findIndex((item) => item.key === options.controlAfterKey) : -1;
    const start = cursorIndex + 1;
    const controls = all.slice(start, start + options.maxControls);
    return { scopeId: 'mapping_scope:fixture', snapshotCutoff: options.snapshotCutoff,
      newerEvidenceDeferred: appended && options.snapshotCutoff < later,
      observationsVerified: count, failures: [], ambiguousInteractions: [],
      routes: [{ key: '/explore', controls, controlCount: count,
        controlsFingerprint: hash(JSON.stringify(all.map((item) =>
          [item.key, item.evidenceIds]))),
        cursorValid: !options.controlAfterKey || cursorIndex >= 0,
        moreControlsAfter: start + controls.length < count,
        capturesWithoutParsedControls: 0, parsedControlsTruncated: false }] };
  };
  const base = { operator: {}, domain: 'fixture.example', routeKey: '/explore', readFrontier };
  const first = await readVerifiedControlPage({ ...base, pageToken: 'start', now: () => initial });
  assert.equal(first.returned, 12);
  assert.equal(first.snapshotCutoff, initial);
  appended = true;
  const second = await readVerifiedControlPage({
    ...base, pageToken: first.nextCursor, now: () => later,
  });
  assert.equal(second.status, 'verified_leads');
  assert.equal(second.snapshotCutoff, initial);
  assert.equal(second.controlCount, 27);
  assert.equal(second.verification.newerEvidenceDeferred, true);
  assert.equal(new Set([...first.controls, ...second.controls].map((item) => item.key)).size, 24);
  const fresh = await readVerifiedControlPage({ ...base, pageToken: 'start', now: () => later });
  assert.equal(fresh.controlCount, 28);
  assert.equal(fresh.verification.newerEvidenceDeferred, false);
});

test('a budget-limited source scan never issues a complete control cursor', async () => {
  const result = await readVerifiedControlPage({
    operator: {}, domain: 'fixture.example', routeKey: '/explore',
    now: () => '2026-01-01T00:00:00.000Z',
    readFrontier: async () => ({
      scopeId: 'mapping_scope:fixture', sourceTruncated: true,
      sourceWindow: { observationLimit: 4096, observationsOmittedAtLeast: 1 },
      sourceCursor: { observations: 'ui_observation:obs_4095', interactions: null },
      routes: [],
    }),
  });
  assert.equal(result.status, 'source_incomplete');
  assert.deepEqual(result.controls, []);
  assert.equal(result.restartCursor, 'start');
  assert.equal(result.sourceCursor.observations, 'ui_observation:obs_4095');
});
