import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordMapPresence } from '../mapper-db.mjs';
import { recordMapCaseProgress } from '../mapper-case.mjs';
import { acceptObservedClaim, inspectObservedClaim } from '../mapper-review.mjs';
import { inspectPresenceCase, reconcilePresenceCase } from '../case-reconcile.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const password = 'quest-fixture-only';
const namespace = 'quest';
const database = 'case_reconcile_fixture';
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function query(base, statement) {
  const response = await fetch(base + '/sql', { method: 'POST', headers: {
    Authorization: 'Basic ' + Buffer.from('root:' + password).toString('base64'),
    'Surreal-NS': namespace, 'Surreal-DB': database,
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body: statement });
  if (!response.ok) throw new Error('SurrealDB HTTP ' + response.status);
  const rows = await response.json();
  assert.equal(rows.filter((row) => row.status !== 'OK').length, 0,
    JSON.stringify(rows.filter((row) => row.status !== 'OK').slice(0, 2)));
  return rows.map((row) => row.result);
}
const port = await freePort();
const base = 'http://127.0.0.1:' + port;
const temp = await mkdtemp(path.join(os.tmpdir(), 'quest-case-reconcile-'));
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
    'application_mapping_views.surql', 'application_mapping_coverage.surql']) {
    await query(base, await readFile(path.join(project, file), 'utf8'));
  }
  await query(base, await readFile(path.join(project, 'quest-harness/review-decisions.surql'), 'utf8'));
  await query(base, await readFile(path.join(project, 'quest-harness/case-contracts.surql'), 'utf8'));
  await query(base, await readFile(path.join(project, 'quest-harness/case-splits.surql'), 'utf8'));
  await query(base, `
    CREATE application:fixture SET slug='fixture', name='Fixture';
    CREATE environment:fixture SET application=application:fixture, slug='fixture', name='Fixture';
    CREATE identity:fixture SET environment=environment:fixture, name='Fixture account';
    CREATE observation_context:fixture SET application=application:fixture,
      environment=environment:fixture, release='unknown', identity=identity:fixture, settings=[];
    CREATE feature:fixture SET application=application:fixture, slug='fixture', name='Fixture', purpose='Integration check';
    CREATE screen:fixture SET application=application:fixture, slug='fixture', name='Fixture screen';
    RELATE feature:fixture->has_screen->screen:fixture SET role='primary';
    CREATE mapping_scope:fixture SET application=application:fixture, name='Fixture scope',
      features=[feature:fixture], contexts={environment:[environment:fixture], release:'unknown', actor:[identity:fixture], settings:[]},
      sources=['app_explorer'];
    CREATE coverage_case:fixture_view SET application=application:fixture, scope=mapping_scope:fixture,
      source_id='fixture.view1', area='fixture', label='Fixture view', context='Fixture account', status='unvisited';
  `);
  const jobId = 'fixture-case-job';
  const jobDir = path.join(temp, 'job-' + sha(jobId).slice(0, 16));
  await mkdir(jobDir);
  const screenshot = Buffer.from('fixture screenshot bytes');
  const snapshot = Buffer.from('- heading "Fixture empty state"\n');
  const screenshotPath = path.join(jobDir, 'fixture-view.png');
  const snapshotPath = path.join(jobDir, 'fixture-view.snapshot.txt');
  await writeFile(screenshotPath, screenshot);
  await writeFile(snapshotPath, snapshot);
  const capturedAt = new Date().toISOString();
  const manifest = {
    sourceId: 'fixture-view', url: 'https://fixture.invalid/view', title: 'Fixture',
    capturedAt, screenshotPath, screenshotSha256: sha(screenshot),
    snapshotPath, snapshotSha256: sha(snapshot),
  };
  await writeFile(path.join(jobDir, 'fixture-view.json'), JSON.stringify(manifest));
  const config = { url: base, namespace, database, username: 'root', password,
    applicationId: 'fixture', contextId: 'fixture', scopeId: 'fixture',
    jobId, caseIds: ['fixture.view1'], evidenceRoot: temp,
    allowedOrigin: 'https://fixture.invalid', requireManifest: true };
  const presence = await recordMapPresence(config, {
    ...manifest, screenId: 'fixture', stateSlug: 'fixture-empty',
    stateName: 'Fixture empty state',
  });
  await recordMapCaseProgress(config,
    { caseSourceId: 'fixture.view1', evidenceIds: [presence.observation] });
  const first = await inspectObservedClaim(config, presence.claim);
  assert.equal(first.standing, 'candidate');
  await acceptObservedClaim(config, { claimId: presence.claim,
    reviewedEvidenceIds: [presence.observation],
    observationAnchors: [{ evidenceId: presence.observation, quote: 'Fixture empty state' }],
    reason: 'Observed presence of the fixture empty state heading in this capture.' });
  const eligible = await inspectPresenceCase(config, 'fixture.view1');
  assert.equal(eligible.eligible, true, JSON.stringify(eligible.blockers));
  assert.deepEqual(eligible.evidenceIds, [presence.observation]);
  const result = await reconcilePresenceCase(config, {
    caseSourceId: 'fixture.view1', caseId: eligible.caseId,
    claimId: presence.claim, evidenceId: presence.observation,
    stateId: presence.state, visibleQuote: 'Fixture empty state',
    scopeStatement: 'Observed presence of Fixture empty state in this recorded context.',
  });
  assert.equal(result.status, 'reconciled');
  const [caseRows, report] = await query(base,
    'SELECT status, map_records, reason, reviewer FROM coverage_case:fixture_view; RETURN fn::check_map(NONE, { scope: mapping_scope:fixture });');
  assert.equal(caseRows[0].status, 'reconciled');
  assert.equal(caseRows[0].reviewer, 'quest-case-reviewer');
  assert.deepEqual(caseRows[0].map_records.map(String).sort(), eligible.mapRecords);
  assert.equal((Array.isArray(report) ? report[0] : report)?.number, 0);
  process.stdout.write('Disposable case reconciliation integration passed\n');
} finally {
  server.kill('SIGTERM');
  await rm(temp, { recursive: true, force: true });
}
