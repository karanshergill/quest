import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recordMapUiTransition } from '../mapper-transition.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('candidate navigation requires a matching, bracketing browser receipt', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quest-transition-'));
  const t = Date.now();
  const receipt = {
    interactionId: 'open-detail', beforeSourceId: 'before-view', status: 'performed',
    action: 'click', selector: 'button.detail', url: 'https://fixture.invalid/start',
    resultUrl: 'https://fixture.invalid/detail', performedAt: new Date(t - 5000).toISOString(),
  };
  const file = path.join(root, 'open-detail.interaction.json');
  const bytes = Buffer.from(JSON.stringify(receipt));
  await writeFile(file, bytes);
  const queries = [];
  const source = (result) => ({ status: 'OK', result });
  const fetchImpl = async (_url, options) => {
    queries.push(options.body);
    const index = queries.length;
    let rows;
    if (index === 1 || index === 5 || index === 9) {
      rows = [
        [{ id: 'application:fixture' }],
        [{ id: 'observation_context:fixture', application: 'application:fixture' }],
        [{ id: 'mapping_scope:fixture', application: 'application:fixture' }],
        [{ id: 'ui_observation:before', source: 'app_explorer', source_id: 'job-1/before-view',
          context: 'observation_context:fixture', observed_at: new Date(t - 10000).toISOString(),
          address_shown: 'https://fixture.invalid/start' }],
        [{ id: 'ui_observation:after', source: 'app_explorer', source_id: 'job-1/after-view',
          context: 'observation_context:fixture', observed_at: new Date(t - 1000).toISOString(),
          address_shown: 'https://fixture.invalid/detail' }],
        [{ id: 'instance_of:before' }], [{ id: 'instance_of:after' }],
        [{ id: 'captured_in:before' }], [{ id: 'captured_in:after' }],
        [], [], index === 1 ? [] : [{ reference: file,
          sha256: index === 9 ? 'f'.repeat(64) : hash(bytes) }], [],
      ];
    } else if (index === 2 || index === 6) rows = [[], [], []];
    else if (index === 3 || index === 7) rows = [[]];
    else rows = [{ view: 'check_map', number: 0 }, { view: 'mapping_gaps', number: 5 },
      [{ standing: 'candidate' }]];
    return { ok: true, json: async () => rows.map(source) };
  };
  const config = {
    url: 'http://127.0.0.1:8000', namespace: 'quest', database: 'fixture',
    username: 'root', password: 'fixture', applicationId: 'fixture',
    contextId: 'fixture', scopeId: 'fixture', jobId: 'job-1',
    evidenceRoot: root, allowedOrigin: 'https://fixture.invalid', fetchImpl,
  };
  const args = {
    interactionId: 'open-detail', beforeSourceId: 'before-view', afterSourceId: 'after-view',
    beforeObservationId: 'before', afterObservationId: 'after',
    beforeStateId: 'start', afterStateId: 'detail',
    actionSlug: 'open-detail', actionName: 'Open detail',
    interactionReceiptPath: file, interactionReceiptSha256: hash(bytes),
  };
  try {
    const first = await recordMapUiTransition(config, args);
    const second = await recordMapUiTransition(config, args);
    assert.equal(first.standing, 'candidate');
    assert.equal(first.checkMap, 0);
    assert.equal(first.leadsTo, second.leadsTo);
    assert.match(queries[2], /INSERT RELATION IGNORE INTO leads_to/);
    assert.match(queries[2], new RegExp('sha256: "' + hash(bytes) + '"'));
    assert.match(queries[2], /UPDATE ONLY artifact:map_.* SET sha256 =/);
    assert.doesNotMatch(queries[2], /standing_change/);
    await assert.rejects(
      recordMapUiTransition(config, { ...args, interactionReceiptSha256: '0'.repeat(64) }),
      /hash mismatch/,
    );
    await assert.rejects(recordMapUiTransition(config, args), /receipt artifact digest differs/);
    assert.equal(queries.length, 9);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
