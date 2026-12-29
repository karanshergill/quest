import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordMapPresence } from '../mapper-db.mjs';
import { recordMapUiTransition } from '../mapper-transition.mjs';
import { recordMapCaseProgress } from '../mapper-case.mjs';
import { enrichCaseEndpoints, endpointBlockerCode, readEndpointClosureQueue } from '../case-endpoint-closure.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const password = 'quest-endpoint-fixture-only';
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
const port = await freePort(), base = 'http://127.0.0.1:' + port;
async function query(statement) {
  const response = await fetch(base + '/sql', { method: 'POST', headers: {
    Authorization: 'Basic ' + Buffer.from('root:' + password).toString('base64'),
    'Surreal-NS': 'quest', 'Surreal-DB': 'case_endpoint_fixture',
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body: statement });
  if (!response.ok) throw new Error('SurrealDB HTTP ' + response.status);
  const rows = await response.json();
  assert.equal(rows.filter((row) => row.status !== 'OK').length, 0,
    JSON.stringify(rows.filter((row) => row.status !== 'OK').slice(0, 2)));
  return rows.map((row) => row.result);
}
const temp = await mkdtemp(path.join(os.tmpdir(), 'quest-case-endpoints-'));
let log = '';
const server = spawn('surreal', ['start', 'memory', '--bind', '127.0.0.1:' + port,
  '--user', 'root', '--pass', password], { stdio: ['ignore', 'pipe', 'pipe'] });
server.stdout.on('data', (chunk) => { log = (log + chunk).slice(-4000); });
server.stderr.on('data', (chunk) => { log = (log + chunk).slice(-4000); });
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw new Error('SurrealDB exited: ' + log);
    try { if ((await fetch(base + '/health')).ok) { ready = true; break; } }
    catch { /* start pending */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!ready) throw new Error('SurrealDB did not start: ' + log);
  for (const file of ['application_mapping_schema.surql',
    'application_mapping_views.surql', 'application_mapping_coverage.surql',
    'quest-harness/review-decisions.surql', 'quest-harness/case-contracts.surql',
    'quest-harness/case-splits.surql', 'quest-harness/case-endpoint-enrichments.surql']) {
    await query(await readFile(path.join(project, file), 'utf8'));
  }
  await query([
    "CREATE application:fixture SET slug='fixture', name='Fixture'",
    "CREATE environment:fixture SET application=application:fixture, slug='fixture', name='Fixture'",
    "CREATE identity:fixture SET environment=environment:fixture, name='Fixture account'",
    "CREATE observation_context:fixture SET application=application:fixture, environment=environment:fixture, release='unknown', identity=identity:fixture, settings=[]",
    "CREATE feature:fixture SET application=application:fixture, slug='fixture', name='Fixture', purpose='Endpoint check'",
    "CREATE screen:fixture SET application=application:fixture, slug='fixture', name='Fixture screen'",
    "RELATE feature:fixture->has_screen->screen:fixture SET role='primary'",
    "CREATE mapping_scope:fixture SET application=application:fixture, name='Fixture scope', features=[feature:fixture], contexts={environment:[environment:fixture], release:'unknown', actor:[identity:fixture], settings:[]}, sources=['app_explorer']",
    "CREATE coverage_case:fixture_old SET application=application:fixture, scope=mapping_scope:fixture, source_id='fixture.old', area='fixture', label='Historic partial action', context='Fixture account', status='unvisited'",
    "CREATE coverage_case:fixture_future SET application=application:fixture, scope=mapping_scope:fixture, source_id='fixture.future', area='fixture', label='Future action write', context='Fixture account', status='unvisited'",
  ].join(';\n') + ';');
  const jobId = 'fixture-endpoint-job';
  const jobDir = path.join(temp, 'job-' + sha(jobId).slice(0, 16));
  await mkdir(jobDir);
  const config = { url: base, namespace: 'quest', database: 'case_endpoint_fixture',
    username: 'root', password, applicationId: 'fixture', contextId: 'fixture',
    scopeId: 'fixture', jobId, caseIds: ['fixture.old', 'fixture.future'],
    evidenceRoot: temp, allowedOrigin: 'https://fixture.invalid', requireManifest: true };
  const now = Date.now(), observations = [], manifests = [];
  for (let n = 1; n <= 2; n++) {
    const sourceId = 'state-' + n, title = 'Fixture state number ' + n;
    const screenshot = Buffer.from('fixture screenshot ' + n);
    const snapshot = Buffer.from('- heading "' + title + '"\n');
    const screenshotPath = path.join(jobDir, sourceId + '.png');
    const snapshotPath = path.join(jobDir, sourceId + '.snapshot.txt');
    await writeFile(screenshotPath, screenshot);
    await writeFile(snapshotPath, snapshot);
    const manifest = { sourceId, url: 'https://fixture.invalid/state-' + n,
      title, capturedAt: new Date(now - (n === 1 ? 20000 : 5000)).toISOString(),
      screenshotPath, screenshotSha256: sha(screenshot),
      snapshotPath, snapshotSha256: sha(snapshot) };
    await writeFile(path.join(jobDir, sourceId + '.json'), JSON.stringify(manifest));
    manifests.push(manifest);
    observations.push(await recordMapPresence(config, { ...manifest,
      screenId: 'fixture', stateSlug: 'state-' + n, stateName: title }));
  }
  const interactionId = 'open-state-2';
  const receipt = { interactionId, beforeSourceId: 'state-1', status: 'performed',
    action: 'click', selector: 'button.state-2', url: manifests[0].url,
    resultUrl: manifests[1].url, performedAt: new Date(now - 12000).toISOString() };
  const bytes = Buffer.from(JSON.stringify(receipt));
  const receiptPath = path.join(jobDir, interactionId + '.interaction.json');
  await writeFile(receiptPath, bytes);
  const transition = await recordMapUiTransition(config, {
    interactionId, beforeSourceId: 'state-1', afterSourceId: 'state-2',
    beforeObservationId: observations[0].observation.split(':')[1],
    afterObservationId: observations[1].observation.split(':')[1],
    beforeStateId: observations[0].state.split(':')[1],
    afterStateId: observations[1].state.split(':')[1],
    actionSlug: interactionId, actionName: 'Open fixture state two',
    interactionReceiptPath: receiptPath, interactionReceiptSha256: sha(bytes),
  });
  // Deliberately seed the historic 1O/1I shape, without using the fixed writer.
  await query('UPDATE coverage_case:fixture_old SET status = "observed_unmapped", ' +
    'observed_context = observation_context:fixture, evidence_refs = [' +
    observations[0].observation + ',' + transition.interaction + '];');
  const queue = await readEndpointClosureQueue(config);
  assert.deepEqual(queue.eligible, ['fixture.old']);
  await query('UPDATE ONLY ' + transition.receiptArtifact + ' SET sha256 = NONE;');
  const inspected = await enrichCaseEndpoints(config, 'fixture.old', { inspectOnly: true });
  assert.equal(inspected.status, 'verified');
  assert.equal(inspected.added, 1);
  assert.equal((await query('SELECT id FROM quest_case_endpoint_enrichment;'))[0].length, 0);
  assert.equal((await query('SELECT sha256 FROM ' + transition.receiptArtifact + ';'))[0][0].sha256 ?? null, null);
  await writeFile(receiptPath, Buffer.from('tampered fixture receipt'));
  await assert.rejects(enrichCaseEndpoints(config, 'fixture.old'), (error) => {
    assert.equal(endpointBlockerCode(error), 'artifact_digest_mismatch');
    return true;
  });
  const [beforeRows, beforeAudit] = await query(
    'SELECT status, evidence_refs FROM coverage_case:fixture_old;' +
    'SELECT id FROM quest_case_endpoint_enrichment;');
  assert.equal(beforeRows[0].evidence_refs.length, 2);
  assert.equal(beforeAudit.length, 0);
  await writeFile(receiptPath, bytes);
  const enriched = await enrichCaseEndpoints(config, 'fixture.old');
  assert.equal(enriched.status, 'enriched');
  assert.equal(enriched.added, 1);
  assert.equal((await enrichCaseEndpoints(config, 'fixture.old')).status, 'unchanged');
  const [oldRows, auditRows] = await query(
    'SELECT status, evidence_refs, map_records FROM coverage_case:fixture_old;' +
    'SELECT old_evidence_refs, added_evidence_refs, new_evidence_refs, digest_added_artifact_refs, ' +
    'verified_artifact_sha256, verified_manifest_sha256 FROM quest_case_endpoint_enrichment;');
  assert.equal(oldRows[0].status, 'observed_unmapped');
  assert.equal(oldRows[0].evidence_refs.length, 3);
  assert.equal(oldRows[0].map_records.length, 0);
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].old_evidence_refs.length, 2);
  assert.deepEqual(auditRows[0].added_evidence_refs.map(String),
    [observations[1].observation]);
  assert.equal(auditRows[0].new_evidence_refs.length, 3);
  assert.deepEqual(auditRows[0].digest_added_artifact_refs.map(String),
    [transition.receiptArtifact]);
  assert.match(auditRows[0].verified_artifact_sha256, /^[a-f0-9]{64}$/);
  assert.match(auditRows[0].verified_manifest_sha256, /^[a-f0-9]{64}$/);
  assert.equal((await query('SELECT sha256 FROM ' + transition.receiptArtifact + ';'))[0][0].sha256,
    sha(bytes));
  // The fixed future writer receives 1O/1I, verifies the same evidence, and
  // includes the recorded second endpoint and restores a missing receipt
  // digest within its guarded transaction.
  await query('UPDATE ONLY ' + transition.receiptArtifact + ' SET sha256 = NONE;');
  const future = await recordMapCaseProgress(config, { caseSourceId: 'fixture.future',
    evidenceIds: [observations[0].observation, transition.interaction] });
  assert.deepEqual(future.evidenceRefs,
    [observations[0].observation, transition.interaction, observations[1].observation]);
  assert.equal(future.status, 'observed_unmapped');
  assert.equal((await query('SELECT sha256 FROM ' + transition.receiptArtifact + ';'))[0][0].sha256,
    sha(bytes));
  const [claimRows, audits] = await query(
    'SELECT standing FROM ' + transition.claim + ';' +
    'SELECT id FROM quest_case_endpoint_enrichment;');
  assert.equal(claimRows[0].standing, 'candidate');
  assert.equal(audits.length, 1);
  process.stdout.write('Disposable endpoint closure integration passed\n');
} finally {
  server.kill('SIGTERM');
  await rm(temp, { recursive: true, force: true });
}
