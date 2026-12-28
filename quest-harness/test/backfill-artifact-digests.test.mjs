import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { verifyLegacyPair } from '../backfill-artifact-digests.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function fixture() {
  const evidenceRoot = await mkdtemp(path.join(tmpdir(), 'quest-digest-'));
  const jobId = 'quest_123.discover_1';
  const sourceId = 'home.1';
  const directory = path.join(evidenceRoot, 'job-' + digest(jobId).slice(0, 16));
  await mkdir(directory);
  const screenshotPath = path.join(directory, sourceId + '.png');
  const snapshotPath = path.join(directory, sourceId + '.snapshot.txt');
  const screenshot = Buffer.from('synthetic screenshot');
  const snapshot = Buffer.from('synthetic tree');
  await writeFile(screenshotPath, screenshot);
  await writeFile(snapshotPath, snapshot);
  const observation = {
    id: 'ui_observation:map_123', source_id: jobId + '/' + sourceId,
    address_shown: 'https://work.example/home', title: 'Synthetic Home',
    observed_at: '2026-01-01T00:00:00.000Z',
  };
  const manifest = {
    sourceId, url: observation.address_shown, title: observation.title,
    capturedAt: observation.observed_at,
    screenshotPath, screenshotSha256: digest(screenshot),
    snapshotPath, snapshotSha256: digest(snapshot),
  };
  const manifestPath = path.join(directory, sourceId + '.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  const captures = [
    { in: observation.id, out: 'artifact:map_img', position: 'screenshot' },
    { in: observation.id, out: 'artifact:map_text', position: 'accessibility snapshot' },
  ];
  const artifacts = new Map([
    ['artifact:map_img', { id: 'artifact:map_img', application: 'application:app',
      reference: screenshotPath }],
    ['artifact:map_text', { id: 'artifact:map_text', application: 'application:app',
      reference: snapshotPath }],
  ]);
  return { evidenceRoot, observation, manifest, manifestPath, captures, artifacts,
    origin: 'https://work.example', application: 'application:app' };
}

test('verifies a complete same-job capture pair before filling missing digests', async () => {
  const input = await fixture();
  try {
    const result = await verifyLegacyPair(input);
    assert.deepEqual(result.map((item) => item.sha256),
      [input.manifest.screenshotSha256, input.manifest.snapshotSha256]);
    assert.ok(result.every((item) => item.missing));
    input.artifacts.get('artifact:map_img').sha256 = 'f'.repeat(64);
    await assert.rejects(verifyLegacyPair(input), /db_digest_conflict/);
  } finally { await rm(input.evidenceRoot, { recursive: true, force: true }); }
});

test('rejects a manifest from a different capture and a partial pair', async () => {
  const input = await fixture();
  try {
    input.manifest.url = 'https://work.example/elsewhere';
    await writeFile(input.manifestPath, JSON.stringify(input.manifest));
    await assert.rejects(verifyLegacyPair(input), /manifest_observation_mismatch/);
    input.manifest.url = input.observation.address_shown;
    await writeFile(input.manifestPath, JSON.stringify(input.manifest));
    input.captures.pop();
    await assert.rejects(verifyLegacyPair(input), /capture_pair_missing/);
  } finally { await rm(input.evidenceRoot, { recursive: true, force: true }); }
});

test('rejects modified capture bytes', async () => {
  const input = await fixture();
  try {
    await writeFile(input.manifest.snapshotPath, 'modified tree');
    await assert.rejects(verifyLegacyPair(input), /capture_hash_mismatch/);
  } finally { await rm(input.evidenceRoot, { recursive: true, force: true }); }
});
