import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { controlsFromSnapshot, deriveControlFrontier } from '../control-frontier.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const origin = 'https://fixture.example';

test('extracts interactive roles without arbitrary page text', () => {
  const parsed = controlsFromSnapshot(JSON.stringify({ tree:
    '- heading "Welcome"\n- button "Filter"\n- tab "Unread"\n- button "Start application"\n- button "Delete" [disabled]\n- paragraph: private name' }));
  assert.deepEqual(parsed.controls.map(({ role, label, disabled }) => [role, label, disabled]), [
    ['button', 'Filter', false], ['tab', 'Unread', false],
    ['button', 'Start application', false], ['button', 'Delete', true],
  ]);
});

test('extracts indented Interceptor read tree refs without retaining their labels as IDs', () => {
  const snapshot = JSON.stringify({
    tree: 'main\n  complementary\n    section\n      navigation\n        [e1] link "Home"\n        [e2] link "Explore"\n      [e3] button "Filter"\n      [e4] button "Delete" disabled\n      [e5] textbox "Email secret@example.com"',
    text: 'An account value that is not a control',
  });
  const parsed = controlsFromSnapshot(snapshot);
  assert.deepEqual(parsed.controls.map((item) => [item.role, item.label, item.disabled]), [
    ['link', 'Home', false], ['link', 'Explore', false],
    ['button', 'Filter', false], ['button', 'Delete', true],
    ['textbox', 'Email [email]', false],
  ]);
  assert.equal(JSON.stringify(parsed).includes('e1'), false);
  assert.equal(JSON.stringify(parsed).includes('secret@example.com'), false);
});

test('verified same-route controls and actions remain leads, not safe or completed effects', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quest-control-'));
  const jobId = 'quest_fixture.slice';
  const dir = path.join(root, `job-${hash(jobId).slice(0, 16)}`);
  await mkdir(dir);
  const observations = [];
  try {
    for (const [index, tree] of [
      ['one', { tree: '[e1] button "Filter"\n[e2] tab "Unread"\n[e3] button "Start application"\n[e4] button "Delete" [disabled]', text: 'secret@example.com' }],
      ['two', { tree: '[e1] button "Filter"\n[e2] tab "Unread"\n[e3] button "Start application"\n[e4] button "Delete" [disabled]' }],
    ]) {
      const snapshot = Buffer.from(JSON.stringify(tree));
      const screenshot = Buffer.from(`image-${index}`);
      const snapshotPath = path.join(dir, `${index}.snapshot.txt`);
      const screenshotPath = path.join(dir, `${index}.png`);
      const url = `${origin}/explore?tab=list&secret=hidden`;
      await writeFile(snapshotPath, snapshot);
      await writeFile(screenshotPath, screenshot);
      const manifest = { sourceId: index, url, snapshotPath, screenshotPath,
        snapshotSha256: hash(snapshot), screenshotSha256: hash(screenshot) };
      await writeFile(path.join(dir, `${index}.json`), JSON.stringify(manifest));
      observations.push({ evidenceId: `ui_observation:map_${index}`, sourceId: `${jobId}/${index}`,
        url, snapshotPath, screenshotPath,
        snapshotSha256: manifest.snapshotSha256, screenshotSha256: manifest.screenshotSha256 });
    }
    const receipt = { interactionId: 'filter', beforeSourceId: 'one', status: 'performed',
      url: observations[0].url, resultUrl: observations[1].url, action: 'click', selector: 'ref:e1' };
    const receiptPath = path.join(dir, 'filter.interaction.json');
    const receiptBytes = Buffer.from(JSON.stringify(receipt));
    await writeFile(receiptPath, receiptBytes);
    const interaction = { evidenceId: 'interaction_occurrence:map_filter',
      sourceId: `${jobId}/filter`, beforeEvidenceId: observations[0].evidenceId,
      afterEvidenceId: observations[1].evidenceId,
      receiptPath, receiptSha256: hash(receiptBytes) };
    const result = await deriveControlFrontier({ origin, evidenceRoot: root,
      observations, interactions: [interaction] });
    assert.equal(result.observationsVerified, 2);
    assert.equal(result.routes.length, 1);
    assert.equal(result.routes[0].key, '/explore?tab=list');
    assert.equal(result.routes[0].controls.length, 4);
    assert.deepEqual(result.routes[0].controls.map((control) => control.riskHint).sort(),
      ['consequential', 'disabled', 'unknown_effect', 'unknown_effect']);
    assert.ok(result.routes[0].controls.every((control) => control.evidenceIds.length === 2));
    assert.deepEqual(result.ambiguousInteractions.map((item) => [item.action, item.snapshotChanged, item.effect]),
      [['click', true, 'requires_review']]);
    const filter = result.routes[0].controls.find((item) => item.label === 'Filter');
    assert.equal(result.ambiguousInteractions[0].attemptedControlKey, filter.key);
    assert.equal(result.routes[0].attributedAttemptCount, 1);
    assert.equal(result.routes[0].attemptedControlCount, 1);
    assert.equal(result.routes[0].unattemptedControlCount, 2);
    assert.equal(result.routes[0].unattributedAttemptCount, 0);
    const paged = await deriveControlFrontier({ origin, evidenceRoot: root,
      observations, interactions: [interaction], maxControls: 1 });
    assert.equal(paged.routes[0].controls.length, 1);
    assert.equal(paged.routes[0].attemptedControlCount, 1);
    assert.equal(paged.routes[0].unattemptedControlCount, 2);
    assert.equal(filter.attemptedReceiptCount, 1);
    assert.deepEqual(filter.attemptedReceiptEvidenceIds, [interaction.evidenceId]);
    assert.ok(result.routes[0].controls.every((item) => !Object.hasOwn(item, 'ref')));
    assert.equal(JSON.stringify(result).includes('secret@example.com'), false);
    assert.equal(JSON.stringify(result).includes('hidden'), false);
    const windowed = await deriveControlFrontier({ origin, evidenceRoot: root,
      observations: [observations[1]], interactions: [interaction],
      knownObservationIds: observations.map((item) => item.evidenceId) });
    assert.equal(windowed.observationsVerified, 1);
    assert.deepEqual(windowed.failures, []);
    assert.deepEqual(windowed.outOfWindowInteractions.map((item) => item.reason),
      ['endpoint_outside_verified_window']);
    assert.deepEqual(windowed.outOfWindowInteractions[0].endpointEvidenceIds,
      [observations[0].evidenceId]);
    const dangling = await deriveControlFrontier({ origin, evidenceRoot: root,
      observations: [observations[1]], interactions: [interaction],
      knownObservationIds: [observations[1].evidenceId] });
    assert.deepEqual(dangling.failures.map((item) => item.reason),
      ['missing_verified_endpoints']);
    assert.deepEqual(dangling.outOfWindowInteractions, []);
    observations[0].snapshotSha256 = '0'.repeat(64);
    const tampered = await deriveControlFrontier({ origin, evidenceRoot: root,
      observations, interactions: [interaction] });
    assert.equal(tampered.observationsVerified, 1);
    assert.deepEqual(tampered.failures.map((item) => item.reason),
      ['hash_mismatch', 'missing_verified_endpoints']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('route-changing CSS action is attributed only with a verified target ref; legacy CSS stays unknown', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quest-control-attribution-'));
  const jobId = 'quest_fixture.attribution';
  const dir = path.join(root, `job-${hash(jobId).slice(0, 16)}`);
  await mkdir(dir);
  const observations = [];
  try {
    for (const [part, url, tree] of [
      ['before', `${origin}/explore`, '[e1] link "Explore"\n[e2] button "Next"'],
      ['after', `${origin}/destination`, '[e1] link "Home"'],
    ]) {
      const snapshotPath = path.join(dir, `${part}.snapshot.txt`);
      const screenshotPath = path.join(dir, `${part}.png`);
      const snapshot = Buffer.from(JSON.stringify({ tree }));
      const screenshot = Buffer.from(`image-${part}`);
      await writeFile(snapshotPath, snapshot);
      await writeFile(screenshotPath, screenshot);
      const manifest = { sourceId: part, url, snapshotPath, screenshotPath,
        snapshotSha256: hash(snapshot), screenshotSha256: hash(screenshot) };
      await writeFile(path.join(dir, `${part}.json`), JSON.stringify(manifest));
      observations.push({ evidenceId: `ui_observation:map_${part}`,
        sourceId: `${jobId}/${part}`, url, snapshotPath, screenshotPath,
        snapshotSha256: manifest.snapshotSha256, screenshotSha256: manifest.screenshotSha256 });
    }
    const interactions = [];
    for (const [part, selector, targetRef] of [
      ['current', '#next', 'e2'], ['legacy', '#next', undefined],
      ['mismatch', 'ref:e1', 'e2'],
    ]) {
      const receipt = { interactionId: part, beforeSourceId: 'before',
        status: 'performed', url: observations[0].url,
        resultUrl: observations[1].url, action: 'click', selector,
        ...(targetRef ? { targetRef } : {}) };
      const receiptPath = path.join(dir, `${part}.interaction.json`);
      const bytes = Buffer.from(JSON.stringify(receipt));
      await writeFile(receiptPath, bytes);
      interactions.push({ evidenceId: `interaction_occurrence:map_${part}`,
        sourceId: `${jobId}/${part}`,
        beforeEvidenceId: observations[0].evidenceId,
        afterEvidenceId: observations[1].evidenceId,
        receiptPath, receiptSha256: hash(bytes) });
    }
    const result = await deriveControlFrontier({ origin, evidenceRoot: root,
      observations, interactions });
    const sourceRoute = result.routes.find((route) => route.key === '/explore');
    const next = sourceRoute.controls.find((control) => control.label === 'Next');
    assert.equal(sourceRoute.attributedAttemptCount, 1);
    assert.equal(sourceRoute.unattributedAttemptCount, 1);
    assert.deepEqual(next.attemptedReceiptEvidenceIds, ['interaction_occurrence:map_current']);
    assert.equal(next.attemptedReceiptCount, 1);
    assert.deepEqual(sourceRoute.unattributedInteractionEvidenceIds,
      ['interaction_occurrence:map_legacy']);
    assert.deepEqual(result.unattributedInteractions.map((item) => item.reason),
      ['control_not_attributable_from_before_capture']);
    assert.deepEqual(result.ambiguousInteractions, []);
    assert.deepEqual(result.failures.map((item) => item.reason), ['unverified_receipt']);
    assert.equal(JSON.stringify(result).includes('#next'), false);
    const withoutActions = await deriveControlFrontier({ origin, evidenceRoot: root,
      observations, interactions: [] });
    assert.notEqual(sourceRoute.controlsFingerprint,
      withoutActions.routes.find((route) => route.key === '/explore').controlsFingerprint);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
