import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deriveControlFrontier } from '../control-frontier.mjs';
import { readVerifiedControlPage } from '../control-page.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');

test('verified cursor visits controls beyond the first page and restarts on new evidence', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quest-control-page-'));
  const jobId = 'quest_fixture.depth';
  const dir = path.join(root, `job-${hash(jobId).slice(0, 16)}`);
  const sourceId = 'first';
  const url = 'https://fixture.example/explore';
  const snapshotPath = path.join(dir, 'first.snapshot.txt');
  const screenshotPath = path.join(dir, 'first.png');
  const observation = { evidenceId: 'ui_observation:map_fixture',
    sourceId: `${jobId}/${sourceId}`, url, snapshotPath, screenshotPath };
  const makeCapture = async (count) => {
    const snapshot = Buffer.from(JSON.stringify({ tree:
      Array.from({ length: count }, (_, i) => `- button "Control ${String(i).padStart(2, '0')}"`).join('\n') }));
    const screenshot = Buffer.from('image');
    await writeFile(snapshotPath, snapshot);
    await writeFile(screenshotPath, screenshot);
    observation.snapshotSha256 = hash(snapshot);
    observation.screenshotSha256 = hash(screenshot);
    await writeFile(path.join(dir, 'first.json'), JSON.stringify({
      sourceId, url, snapshotPath, screenshotPath,
      snapshotSha256: observation.snapshotSha256,
      screenshotSha256: observation.screenshotSha256,
    }));
  };
  try {
    await mkdir(dir);
    await makeCapture(27);
    let scopeId = 'mapping_scope:fixture';
    const reader = async (_operator, _domain, options) => ({
      ...(await deriveControlFrontier({
        origin: 'https://fixture.example', evidenceRoot: root,
        observations: [observation], ...options,
      })),
      scopeId,
    });
    const args = { operator: {}, domain: 'fixture.example',
      routeKey: '/explore', readFrontier: reader };
    let cursor = 'start';
    const keys = [];
    let firstPage;
    while (cursor) {
      const page = await readVerifiedControlPage({ ...args, pageToken: cursor });
      assert.equal(page.status, 'verified_leads');
      assert.ok(page.returned <= 12);
      assert.equal(page.controlCount, 27);
      assert.ok(page.controls.every((item) =>
        item.captureSourceIds.includes(`${jobId}/${sourceId}`) &&
        item.evidenceIds.includes(observation.evidenceId)));
      if (!firstPage) firstPage = page;
      keys.push(...page.controls.map((item) => item.key));
      cursor = page.nextCursor;
    }
    assert.equal(keys.length, 27);
    assert.equal(new Set(keys).size, 27);
    assert.deepEqual(keys, [...keys].sort());
    await makeCapture(28);
    const changed = await readVerifiedControlPage({
      ...args, pageToken: firstPage.nextCursor,
    });
    assert.equal(changed.status, 'frontier_changed');
    assert.deepEqual(changed.controls, []);
    await makeCapture(27);
    scopeId = 'mapping_scope:another';
    const changedScope = await readVerifiedControlPage({
      ...args, pageToken: firstPage.nextCursor,
    });
    assert.equal(changedScope.status, 'frontier_changed');
    await assert.rejects(readVerifiedControlPage({
      ...args, routeKey: '/learn', pageToken: firstPage.pageToken,
    }), /another route or scope/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
