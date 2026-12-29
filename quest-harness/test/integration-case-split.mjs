import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordMapPresence } from '../mapper-db.mjs';
import { recordMapUiTransition } from '../mapper-transition.mjs';
import { recordMapCaseProgress } from '../mapper-case.mjs';
import { inspectCaseSplit, recordCaseSplit, readCaseSplitQueue } from '../case-split.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const password = 'quest-split-fixture-only';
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
    'Surreal-NS': 'quest', 'Surreal-DB': 'case_split_fixture',
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body: statement });
  if (!response.ok) throw new Error('SurrealDB HTTP ' + response.status);
  const rows = await response.json();
  assert.equal(rows.filter((row) => row.status !== 'OK').length, 0,
    JSON.stringify(rows.filter((row) => row.status !== 'OK').slice(0, 2)));
  return rows.map((row) => row.result);
}
const temp = await mkdtemp(path.join(os.tmpdir(), 'quest-case-split-'));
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
    'quest-harness/case-splits.surql']) {
    await query(await readFile(path.join(project, file), 'utf8'));
  }
  await query([
    "CREATE application:fixture SET slug='fixture', name='Fixture'",
    "CREATE environment:fixture SET application=application:fixture, slug='fixture', name='Fixture'",
    "CREATE identity:fixture SET environment=environment:fixture, name='Fixture account'",
    "CREATE observation_context:fixture SET application=application:fixture, environment=environment:fixture, release='unknown', identity=identity:fixture, settings=[]",
    "CREATE feature:fixture SET application=application:fixture, slug='fixture', name='Fixture', purpose='Split check'",
    "CREATE screen:fixture SET application=application:fixture, slug='fixture', name='Fixture screen'",
    "RELATE feature:fixture->has_screen->screen:fixture SET role='primary'",
    "CREATE mapping_scope:fixture SET application=application:fixture, name='Fixture scope', features=[feature:fixture], contexts={environment:[environment:fixture], release:'unknown', actor:[identity:fixture], settings:[]}, sources=['app_explorer']",
    "CREATE coverage_case:fixture_aggregate SET application=application:fixture, scope=mapping_scope:fixture, source_id='fixture.aggregate', area='fixture', label='Several fixture states', context='Fixture account', status='unvisited'",
    "CREATE coverage_case:fixture_unknown SET application=application:fixture, scope=mapping_scope:fixture, source_id='fixture.unknown', area='fixture', label='An unseen branch', context='Fixture account', status='unvisited'",
  ].join(';\n') + ';');
  const jobId = 'fixture-split-job', jobDir = path.join(temp, 'job-' + sha(jobId).slice(0, 16));
  await mkdir(jobDir);
  const config = { url: base, namespace: 'quest', database: 'case_split_fixture',
    username: 'root', password, applicationId: 'fixture', contextId: 'fixture',
    scopeId: 'fixture', jobId, caseIds: ['fixture.aggregate'], evidenceRoot: temp,
    allowedOrigin: 'https://fixture.invalid', requireManifest: true };
  const captures = [], manifests = [];
  const now = Date.now();
  for (let n = 1; n <= 3; n++) {
    const sourceId = 'state-' + n, heading = 'Fixture state number ' + n;
    const screenshot = Buffer.from('fixture screenshot ' + n);
    const snapshot = Buffer.from('- heading "' + heading + '"\n');
    const screenshotPath = path.join(jobDir, sourceId + '.png');
    const snapshotPath = path.join(jobDir, sourceId + '.snapshot.txt');
    await writeFile(screenshotPath, screenshot);
    await writeFile(snapshotPath, snapshot);
    const manifest = { sourceId, url: 'https://fixture.invalid/state-' + n,
      title: heading, capturedAt: new Date(now - (n === 1 ? 20000 : n === 2 ? 10000 : 5000)).toISOString(),
      screenshotPath, screenshotSha256: sha(screenshot),
      snapshotPath, snapshotSha256: sha(snapshot) };
    await writeFile(path.join(jobDir, sourceId + '.json'), JSON.stringify(manifest));
    manifests.push(manifest);
    captures.push(await recordMapPresence(config, { ...manifest,
      screenId: 'fixture', stateSlug: 'state-' + n, stateName: heading }));
  }
  const transitions = [];
  for (let n = 2; n <= 3; n++) {
    const interactionId = 'open-state-' + n;
    const receipt = { interactionId, beforeSourceId: 'state-1',
      status: 'performed', action: 'click', selector: 'button.state-' + n,
      url: manifests[0].url, resultUrl: manifests[n - 1].url,
      performedAt: new Date(now - (n === 2 ? 15000 : 12000)).toISOString() };
    const bytes = Buffer.from(JSON.stringify(receipt));
    const receiptPath = path.join(jobDir, interactionId + '.interaction.json');
    await writeFile(receiptPath, bytes);
    transitions.push(await recordMapUiTransition(config, {
      interactionId, beforeSourceId: 'state-1', afterSourceId: 'state-' + n,
      beforeObservationId: captures[0].observation.split(':')[1],
      afterObservationId: captures[n - 1].observation.split(':')[1],
      beforeStateId: captures[0].state.split(':')[1],
      afterStateId: captures[n - 1].state.split(':')[1],
      actionSlug: interactionId, actionName: 'Open fixture state ' + n,
      interactionReceiptPath: receiptPath, interactionReceiptSha256: sha(bytes),
    }));
  }
  const evidenceIds = [...captures.map((row) => row.observation),
    ...transitions.map((row) => row.interaction)];
  await recordMapCaseProgress(config, { caseSourceId: 'fixture.aggregate', evidenceIds });
  const plan = { applicationId: 'fixture', scopeId: 'fixture', contextId: 'fixture' };
  const queue = await readCaseSplitQueue({ ...config }, 'fixture.invalid', plan);
  assert.equal(queue.eligible.some((row) => row.caseSourceId === 'fixture.aggregate'), true);
  const reviewConfig = { ...config, reviewJobId: 'quest_' + 'a'.repeat(24) +
    '.case_' + 'b'.repeat(20), delegatedParentSourceId: 'fixture.aggregate' };
  const firstScreenshot = path.join(jobDir, 'state-1.png');
  await writeFile(firstScreenshot, Buffer.from('tampered fixture capture'));
  const tampered = await inspectCaseSplit(reviewConfig, 'fixture.aggregate');
  assert.equal(tampered.eligible, false);
  assert.match(tampered.blockers.join(' '), /SHA-256/);
  await writeFile(firstScreenshot, Buffer.from('fixture screenshot 1'));
  const inspected = await inspectCaseSplit(reviewConfig, 'fixture.aggregate');
  assert.equal(inspected.eligible, true, JSON.stringify(inspected.blockers));
  assert.equal(inspected.verifiedArtifactCount, 8);
  assert.equal(inspected.suggestedChildren.length, 2);
  assert.equal(inspected.suggestedChildren.every((child) => child.observationIds[0] === captures[0].observation), true);
  const children = inspected.suggestedChildren.map((child, index) => ({
    ...child, label: 'Observed fixture state number ' + (index + 1),
  }));
  const input = { parentSourceId: 'fixture.aggregate',
    reason: 'The original aggregate combined three separately observed fixture states into one case.',
    reviewedEvidenceIds: inspected.evidenceIds,
    expectedArtifactFingerprint: inspected.artifactFingerprint, children };
  await assert.rejects(recordCaseSplit(reviewConfig, {
    ...input, reviewedEvidenceIds: evidenceIds.slice(1),
  }), /complete verified parent evidence/);
  const unassignedObservation = captures.map((row) => row.observation)
    .find((value) => !children[0].observationIds.includes(value));
  await assert.rejects(recordCaseSplit(reviewConfig, {
    ...input, children: [children[0], { kind: 'path', label: 'Observed other fixture state',
      observationIds: [unassignedObservation], interactionIds: [], evidenceIds: [] }],
  }), /account for every parent evidence/);
  const result = await recordCaseSplit(reviewConfig, input);
  assert.equal(result.status, 'split');
  assert.equal(result.childCaseIds.length, 2);
  const repeat = await recordCaseSplit(reviewConfig, input);
  assert.equal(repeat.status, 'already_split');
  const [parentRows, childRows, splitRows, reportRows, checks] = await query(
    'SELECT status, superseded_by, evidence_refs FROM coverage_case:fixture_aggregate;' +
    'SELECT status, derived_from, evidence_refs FROM coverage_case WHERE derived_from = coverage_case:fixture_aggregate;' +
    'SELECT parent, children, evidence_refs, assignment_sha256 FROM ' + result.splitId + ';' +
    'RETURN fn::coverage_report(application:fixture, mapping_scope:fixture);' +
    'RETURN fn::check_map(NONE, { scope: mapping_scope:fixture });');
  assert.equal(parentRows[0].status, 'superseded');
  assert.equal(String(parentRows[0].superseded_by), result.splitId);
  assert.equal(parentRows[0].evidence_refs.length, 5);
  assert.equal(childRows.length, 2);
  assert.equal(childRows.every((row) => row.status === 'observed_unmapped' &&
    String(row.derived_from) === 'coverage_case:fixture_aggregate'), true);
  assert.equal(splitRows[0].children.length, 2);
  assert.equal(splitRows[0].evidence_refs.length, 5);
  const report = Array.isArray(reportRows) ? reportRows[0] : reportRows;
  assert.equal(report.total, 3);
  assert.equal(report.total_records, 4);
  assert.equal(report.superseded, 1);
  assert.equal(report.observed_unmapped, 2);
  assert.equal(report.unvisited, 1);
  assert.equal(report.db_ready, false);
  assert.equal((Array.isArray(checks) ? checks[0] : checks).number, 0);
  process.stdout.write('Disposable case split lineage integration passed\n');
} finally {
  server.kill('SIGTERM');
  await rm(temp, { recursive: true, force: true });
}
