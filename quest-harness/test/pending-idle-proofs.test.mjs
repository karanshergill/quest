import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { readPendingIdleProofs } from '../pending-idle-proofs.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const short = (value) => hash(value).slice(0, 24);
const reply = (...results) => ({ ok: true, json: async () =>
  results.map((result) => ({ status: 'OK', result })) });

async function fixture() {
  const root = await mkdtemp(path.join(process.cwd(), 'quest-idle-queue-'));
  const sourceJobId = 'quest_' + 'a'.repeat(24) + '.map_one';
  const dir = path.join(root, 'job-' + hash(sourceJobId).slice(0, 16));
  await mkdir(dir);
  const url = 'https://fixture.example/home';
  const shot = Buffer.from('same screenshot');
  const tree = Buffer.from('heading Fixture');
  const capture = async (sourceId) => {
    const screenshotPath = path.join(dir, sourceId + '.png');
    const snapshotPath = path.join(dir, sourceId + '.snapshot.txt');
    await writeFile(screenshotPath, shot);
    await writeFile(snapshotPath, tree);
    const manifest = { sourceId, url, browserBackend: 'interceptor',
      fullUrlSha256: hash(url), screenshotPath,
      screenshotSha256: hash(shot), snapshotPath, snapshotSha256: hash(tree) };
    const bytes = Buffer.from(JSON.stringify(manifest));
    await writeFile(path.join(dir, sourceId + '.json'), bytes);
    return { manifest, sha: hash(bytes) };
  };
  const before = await capture('before_one');
  const after = await capture('after_one');
  await writeFile(path.join(dir, 'idle_one.idle-start.png'), shot);
  const startedAt = new Date(Date.now() - 12_000).toISOString();
  const afterCapturedAt = new Date(Date.parse(startedAt) + 6000).toISOString();
  const proof = { sourceJobId, idleId: 'idle_one',
    beforeSourceId: 'before_one', afterSourceId: 'after_one', url,
    startedAt, afterCapturedAt, unchangedForMs: 6000, requestOpen: false,
    domMutations: 0, userEvents: 0, beforeSnapshotSha256: hash(tree),
    afterSnapshotSha256: hash(tree), startScreenshotSha256: hash(shot),
    afterScreenshotSha256: hash(shot),
    beforeManifestSha256: before.sha, afterManifestSha256: after.sha,
    browserBackend: 'interceptor', fullUrlSha256: hash(url) };
  const proofPath = path.join(dir, 'idle_one.idle.json');
  await writeFile(proofPath, JSON.stringify(proof));
  const beforeKey = short('fixture/app_explorer/' + sourceJobId + '/before_one');
  const afterKey = short('fixture/app_explorer/' + sourceJobId + '/after_one');
  const beforeClaimId = 'claim:map_presence_' + beforeKey;
  const afterClaimId = 'claim:map_presence_' + afterKey;
  const beforeObservationId = 'ui_observation:map_' + beforeKey;
  const afterObservationId = 'ui_observation:map_' + afterKey;
  return { root, dir, proof, proofPath, sourceJobId,
    beforeClaimId, afterClaimId, beforeObservationId, afterObservationId };
}

test('a reviewed, scoped and byte-verified proof is resumable after mapper exit', async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const config = { applicationId: 'fixture', scopeId: 'fixture',
      contextId: 'fixture', allowedOrigin: 'https://fixture.example',
      evidenceRoot: f.root, url: 'http://127.0.0.1:8000',
      namespace: 'quest', database: 'fixture', username: 'root', password: 'fixture',
      fetchImpl: async (_url, request) => {
        calls++;
        if (calls === 1) return reply(
          [{ id: f.beforeClaimId, application: 'application:fixture', standing: 'active' },
            { id: f.afterClaimId, application: 'application:fixture', standing: 'active' }],
          [{ id: f.beforeObservationId, context: 'observation_context:fixture',
            source_id: f.sourceJobId + '/before_one' },
          { id: f.afterObservationId, context: 'observation_context:fixture',
            source_id: f.sourceJobId + '/after_one', at_rest: false }],
          [{ id: 'instance_of:map_' + f.beforeObservationId.slice('ui_observation:map_'.length),
            in: f.beforeObservationId, out: 'ui_state:fixture' },
          { id: 'instance_of:map_' + f.afterObservationId.slice('ui_observation:map_'.length),
            in: f.afterObservationId, out: 'ui_state:fixture' }],
          [{ in: f.beforeClaimId, out: f.beforeObservationId },
            { in: f.afterClaimId, out: f.afterObservationId }]);
        assert.match(request.body, /"unsettled state"/);
        return reply([{ number: 1,
          by_kind: [{ gap: 'unsettled state', number: 1 }],
          gaps: [{ gap: 'unsettled state', id: 'ui_state:fixture' }] }]);
      } };
    const queue = await readPendingIdleProofs(config);
    assert.equal(queue.scannedComplete, true);
    assert.equal(queue.count, 1);
    assert.equal(calls, 2);
    assert.deepEqual(queue.items[0], {
      sourceJobId: f.sourceJobId, idleId: 'idle_one',
      beforeSourceId: 'before_one', afterSourceId: 'after_one',
      stateId: 'ui_state:fixture', idleProofPath: f.proofPath,
      idleProofSha256: hash(Buffer.from(JSON.stringify(f.proof))),
      beforeClaimId: f.beforeClaimId, afterClaimId: f.afterClaimId,
    });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a modified receipt cannot be queued as reviewed proof', async () => {
  const f = await fixture();
  try {
    await writeFile(f.proofPath, JSON.stringify({ ...f.proof,
      afterManifestSha256: '0'.repeat(64) }));
    const queue = await readPendingIdleProofs({
      applicationId: 'fixture', scopeId: 'fixture', contextId: 'fixture',
      allowedOrigin: 'https://fixture.example', evidenceRoot: f.root,
      namespace: 'quest', database: 'fixture', username: 'root', password: 'fixture',
      fetchImpl: async () => { throw new Error('No DB query expected'); },
    });
    assert.equal(queue.count, 0);
    assert.equal(queue.verificationFailures.count, 1);
    assert.equal(queue.verificationFailures.byReason.manifest_digest_mismatch, 1);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
