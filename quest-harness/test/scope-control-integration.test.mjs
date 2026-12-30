import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readControlLeads } from '../scope-inventory.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');

test('scoped control join reads Surreal string receipt position and verifies same-route action', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quest-scope-control-'));
  const jobId = 'quest_fixture.slice';
  const dir = path.join(root, 'job-' + sha(jobId).slice(0, 16));
  const origin = 'https://fixture.example';
  const url = origin + '/explore';
  const observations = [];
  const artifacts = [];
  const links = [];
  try {
    await mkdir(dir);
    for (const [part, tree, at] of [
      ['before', '[e1] button "Filter"', '2026-12-29T12:00:00.000Z'],
      ['after', Array.from({ length: 14 }, (_, index) =>
        '[e' + (index + 1) + '] button "Action ' + index + '"').join('\n'),
        '2026-12-29T12:00:02.000Z'],
    ]) {
      const observationId = 'ui_observation:map_' + part;
      const screenshot = Buffer.from('image-' + part);
      const snapshot = Buffer.from(JSON.stringify({ tree, text: '' }));
      const screenshotPath = path.join(dir, part + '.png');
      const snapshotPath = path.join(dir, part + '.snapshot.txt');
      await writeFile(screenshotPath, screenshot);
      await writeFile(snapshotPath, snapshot);
      await writeFile(path.join(dir, part + '.json'), JSON.stringify({
        sourceId: part, url, screenshotPath, snapshotPath,
        screenshotSha256: sha(screenshot), snapshotSha256: sha(snapshot),
      }));
      const imageId = 'artifact:' + part + '_image';
      const treeId = 'artifact:' + part + '_tree';
      for (const [id, reference, digest, position] of [
        [imageId, screenshotPath, sha(screenshot), 'screenshot'],
        [treeId, snapshotPath, sha(snapshot), 'accessibility snapshot'],
      ]) {
        artifacts.push({ id, application: 'application:fixture', source: 'app_explorer',
          reference, sha256: digest, availability: 'available' });
        links.push({ in: observationId, out: id, position });
      }
      observations.push({ id: observationId, context: 'observation_context:fixture',
        source_id: jobId + '/' + part,
        address_shown: url, observed_at: at });
    }
    const receipt = Buffer.from(JSON.stringify({ status: 'performed', action: 'click',
      interactionId: 'filter', beforeSourceId: 'before', url, resultUrl: url }));
    const receiptPath = path.join(dir, 'filter.interaction.json');
    await writeFile(receiptPath, receipt);
    const interactionId = 'interaction_occurrence:map_filter';
    const receiptId = 'artifact:filter_receipt';
    artifacts.push({ id: receiptId, application: 'application:fixture', source: 'app_explorer',
      reference: receiptPath, sha256: sha(receipt), availability: 'available' });
    links.push({ in: interactionId, out: receiptId, position: '1',
      content: { sha256: sha(receipt) } });
    const interactions = [{ id: interactionId, source_id: jobId + '/filter',
      before: observations[0].id, after: observations[1].id,
      observed_at: '2026-12-29T12:00:01.000Z' }];
    const config = { url: new URL('http://127.0.0.1:8000'), namespace: 'quest',
      database: 'fixture', username: 'root', password: 'fixture',
      applicationId: 'fixture', contextId: 'fixture', allowedOrigin: origin, evidenceRoot: root,
      fetchImpl: async (_endpoint, request) => {
        const ids = new Set((request.body.match(/ IN \[([^\]]*)\]/)?.[1] ?? '').split(','));
        const result = request.body.includes('FROM ui_observation') ?
          observations.filter((row) => ids.has(row.id)) :
          request.body.includes('FROM captured_in') ?
            links.filter((row) => ids.has(row.in)) :
            artifacts.filter((row) => ids.has(row.id));
        return { ok: true, json: async () => [{ status: 'OK', result }] };
      } };
    const result = await readControlLeads(config, observations, interactions);
    assert.equal(result.status, 'verified_leads');
    assert.equal(result.observationsVerified, 2);
    assert.equal(result.routeCount, 1);
    assert.equal(result.ambiguousInteractionCount, 1);
    assert.equal(result.failures.count, 0);
    assert.equal(result.unparsedCaptureCount, 0);
    assert.ok(result.routes[0].controlCount > 12);
    assert.equal(result.routes[0].controls.length, 12);
    assert.equal(result.moreControls, true);
    assert.equal(result.truncated, true);
    assert.equal(result.sourceTruncated, false);
    assert.equal(result.outOfWindowInteractionCount, 0);

    // A later capture must not evict an older receipt endpoint from verification.
    const afterLinks = links.filter((item) => item.in === observations[1].id);
    const screenshot = artifacts.find((item) => item.id === 'artifact:after_image');
    const snapshot = artifacts.find((item) => item.id === 'artifact:after_tree');
    for (let index = 0; index < 159; index++) {
      const part = 'extra_' + index;
      const id = 'ui_observation:extra_' + index;
      await writeFile(path.join(dir, part + '.json'), JSON.stringify({
        sourceId: part, url, screenshotPath: screenshot.reference,
        snapshotPath: snapshot.reference, screenshotSha256: screenshot.sha256,
        snapshotSha256: snapshot.sha256,
      }));
      observations.push({ id, context: 'observation_context:fixture',
        source_id: jobId + '/' + part,
        address_shown: url,
        observed_at: new Date(Date.parse('2026-12-29T12:01:00.000Z') + index * 1000).toISOString() });
      links.push(...afterLinks.map((item) => ({ ...item, in: id })));
    }
    const windowed = await readControlLeads(config, observations.slice(1), interactions);
    assert.equal(windowed.observationsScanned, 161);
    assert.equal(windowed.observationsVerified, 161);
    assert.equal(windowed.sourceTruncated, false);
    assert.equal(windowed.sourceWindow.observationsOmittedAtLeast, 0);
    assert.equal(windowed.outOfWindowInteractionCount, 0);
    assert.equal(windowed.ambiguousInteractionCount, 1);
    assert.equal(windowed.failures.count, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
