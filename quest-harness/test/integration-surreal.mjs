import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMapContext, recordMapPresence } from '../mapper-db.mjs';
import { recordMapUiTransition } from '../mapper-transition.mjs';
import { recordMapCaseProgress } from '../mapper-case.mjs';
import { bootstrapDomainScope, registerDiscoveredCase, resolveDomainScope } from '../mapper-bootstrap.mjs';
import { importCaidoMetadata } from '../caido-network.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const password = 'quest-fixture-only';
const namespace = 'quest';
const database = 'mapper_fixture';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function query(base, text) {
  const response = await fetch(`${base}/sql`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`root:${password}`).toString('base64')}`,
      'Surreal-NS': namespace,
      'Surreal-DB': database,
      Accept: 'application/json',
      'Content-Type': 'text/plain',
    },
    body: text,
  });
  if (!response.ok) throw new Error(`SurrealDB HTTP ${response.status}: ${await response.text()}`);
  const rows = await response.json();
  const bad = rows.filter((row) => row.status !== 'OK');
  assert.equal(bad.length, 0, JSON.stringify(bad.slice(0, 3)));
  return rows.map((row) => row.result);
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const temp = await mkdtemp(path.join(os.tmpdir(), 'quest-mapper-surreal-'));
let log = '';
const server = spawn('surreal', [
  'start', 'memory', '--bind', `127.0.0.1:${port}`, '--user', 'root', '--pass', password,
], { stdio: ['ignore', 'pipe', 'pipe'] });
server.stdout.on('data', (chunk) => { log = (log + chunk).slice(-4000); });
server.stderr.on('data', (chunk) => { log = (log + chunk).slice(-4000); });

try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw new Error(`SurrealDB exited: ${log}`);
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) { ready = true; break; }
    } catch { /* Server is starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!ready) throw new Error(`SurrealDB did not start: ${log}`);

  await query(base, await readFile(path.join(project, 'application_mapping_schema.surql'), 'utf8'));
  await query(base, await readFile(path.join(project, 'application_mapping_views.surql'), 'utf8'));
  await query(base, await readFile(path.join(project, 'application_mapping_coverage.surql'), 'utf8'));
  for (const file of ['review-decisions.surql', 'case-contracts.surql', 'case-splits.surql']) {
    await query(base, await readFile(path.join(project, 'quest-harness', file), 'utf8'));
  }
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

  const jobId = 'fixture-job';
  const jobDir = path.join(temp, 'job-' + sha(jobId).slice(0, 16));
  await mkdir(jobDir);
  const screenshot = Buffer.from('fixture screenshot bytes');
  const snapshot = Buffer.from('- heading "Fixture"\n');
  const screenshotPath = path.join(jobDir, 'fixture.png');
  const snapshotPath = path.join(jobDir, 'fixture.snapshot.txt');
  await writeFile(screenshotPath, screenshot);
  await writeFile(snapshotPath, snapshot);
  const config = {
    url: base, namespace, database, username: 'root', password,
    applicationId: 'fixture', contextId: 'fixture', scopeId: 'fixture',
    jobId, caseIds: ['fixture.view1'],
    evidenceRoot: temp, allowedOrigin: 'https://fixture.invalid', requireManifest: true,
  };
  const observation = {
    sourceId: 'fixture.view1', url: 'https://fixture.invalid/view', title: 'Fixture',
    capturedAt: new Date().toISOString(), screenId: 'fixture', stateSlug: 'captured', stateName: 'Captured fixture',
    screenshotPath, screenshotSha256: sha(screenshot), snapshotPath, snapshotSha256: sha(snapshot),
  };
  await writeFile(path.join(jobDir, observation.sourceId + '.json'), JSON.stringify(observation));
  const before = await readMapContext(config);
  assert.equal(before.screens.some((screen) => screen.id === 'screen:fixture'), true);
  assert.equal(before.states.length, 0);
  assert.equal(before.coverageCases.length, 1);
  assert.equal(before.coverageCases[0].status, 'unvisited');
  assert.equal(typeof before.gaps.number, 'number');
  const first = await recordMapPresence(config, observation);
  const second = await recordMapPresence(config, observation);
  const after = await readMapContext(config);
  assert.equal(after.states.some((state) => state.id === first.state), true);
  assert.equal(after.coverageCases.length, 1);
  assert.equal(after.gaps.number, first.openGaps);
  assert.equal(first.standing, 'candidate');
  assert.equal(first.observation, second.observation);
  assert.equal(first.claim, second.claim);
  const [observations, claims, candidateCount, artifacts] = await query(base, `
    SELECT id FROM ui_observation WHERE source_id = 'fixture-job/fixture.view1';
    SELECT id, standing FROM ${first.claim};
    SELECT count() AS number FROM claim WHERE application = application:fixture AND standing = 'candidate' GROUP ALL;
    SELECT id, sha256 FROM artifact WHERE id IN [${first.artifacts.join(', ')}];
  `);
  assert.equal(observations.length, 1);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].standing, 'candidate');
  assert.equal(candidateCount[0].number, 1);
  assert.equal(artifacts.length, 2);
  assert.deepEqual(new Set(artifacts.map((item) => item.sha256)),
    new Set([observation.screenshotSha256, observation.snapshotSha256]));
  // An older imported artifact with no digest is backfilled only after its
  // current bytes are reverified; replay never replaces a different digest.
  await query(base, `UPDATE ONLY ${first.artifacts[0]} SET sha256 = NONE;`);
  await recordMapPresence(config, observation);
  const [backfilled] = await query(base, `SELECT sha256 FROM ${first.artifacts[0]};`);
  assert.equal(backfilled[0].sha256, observation.screenshotSha256);
  // An older partial claim can leave the fixed state note without coverage.
  // A new verified capture of the same state restores a candidate note claim.
  const firstShort = first.claim.split('map_presence_')[1];
  await query(base, 'UPDATE ONLY covers:map_' + firstShort +
    '_state SET values = ["existence"];');
  const [orphan] = await query(base,
    'RETURN fn::check_map(NONE, { scope: mapping_scope:fixture });');
  assert.equal(orphan.number, 1);
  const image2 = Buffer.from('second fixture screenshot');
  const tree2 = Buffer.from('- heading "Fixture again"\n');
  const image2Path = path.join(jobDir, 'fixture-again.png');
  const tree2Path = path.join(jobDir, 'fixture-again.snapshot.txt');
  await writeFile(image2Path, image2);
  await writeFile(tree2Path, tree2);
  const recaptureInput = {
    ...observation, sourceId: 'fixture.view2', capturedAt: new Date().toISOString(),
    screenshotPath: image2Path, screenshotSha256: sha(image2),
    snapshotPath: tree2Path, snapshotSha256: sha(tree2),
  };
  await writeFile(path.join(jobDir, recaptureInput.sourceId + '.json'), JSON.stringify(recaptureInput));
  const recaptured = await recordMapPresence(config, recaptureInput);
  assert.equal(recaptured.state, first.state);
  assert.equal(recaptured.checkMap, 0);
  const [noteClaims] = await query(base,
    'SELECT values FROM covers WHERE in = ' + recaptured.claim + ' AND out = ' + first.state + ';');
  assert.deepEqual(noteClaims[0].values, ['existence', 'recognition_note']);
  const started = Date.now() - 12000;
  async function capture(sourceId, route, slug, offset) {
    const picture = Buffer.from('fixture image for ' + sourceId);
    const tree = Buffer.from('- heading "' + slug + '"\n');
    const picturePath = path.join(jobDir, sourceId + '.png');
    const treePath = path.join(jobDir, sourceId + '.snapshot.txt');
    await writeFile(picturePath, picture);
    await writeFile(treePath, tree);
    const input = {
      sourceId, url: 'https://fixture.invalid' + route, title: slug,
      capturedAt: new Date(started + offset).toISOString(),
      screenId: 'fixture', stateSlug: slug, stateName: slug,
      screenshotPath: picturePath, screenshotSha256: sha(picture),
      snapshotPath: treePath, snapshotSha256: sha(tree),
    };
    await writeFile(path.join(jobDir, sourceId + '.json'), JSON.stringify(input));
    return recordMapPresence(config, input);
  }
  const startView = await capture('before-view', '/start', 'start', 1000);
  const detailView = await capture('after-view', '/detail', 'detail', 9000);
  const receipt = {
    interactionId: 'open-detail', beforeSourceId: 'before-view', status: 'performed',
    url: 'https://fixture.invalid/start', resultUrl: 'https://fixture.invalid/detail',
    action: 'click', selector: 'button.detail', startedAt: new Date(started + 3000).toISOString(),
    performedAt: new Date(started + 5000).toISOString(),
  };
  const receiptPath = path.join(jobDir, 'open-detail.interaction.json');
  const receiptBytes = Buffer.from(JSON.stringify(receipt));
  await writeFile(receiptPath, receiptBytes);
  const transitionArgs = {
    interactionId: receipt.interactionId, beforeSourceId: 'before-view', afterSourceId: 'after-view',
    beforeObservationId: startView.observation.split(':')[1],
    afterObservationId: detailView.observation.split(':')[1],
    beforeStateId: startView.state.split(':')[1], afterStateId: detailView.state.split(':')[1],
    actionSlug: 'open-detail', actionName: 'Open detail',
    interactionReceiptPath: receiptPath, interactionReceiptSha256: sha(receiptBytes),
  };
  const transition = await recordMapUiTransition(config, transitionArgs);
  const repeatedTransition = await recordMapUiTransition(config, transitionArgs);
  assert.equal(transition.standing, 'candidate');
  assert.equal(transition.checkMap, 0);
  assert.equal(transition.interaction, repeatedTransition.interaction);
  const [interactions, navigation, transitionClaims, receiptArtifacts] = await query(base, [
    "SELECT id FROM interaction_occurrence WHERE source_id = 'fixture-job/open-detail'",
    'SELECT id, cause FROM ' + transition.leadsTo,
    'SELECT id, standing FROM ' + transition.claim,
    'SELECT id, sha256 FROM ' + transition.receiptArtifact,
  ].join(';\n') + ';');
  assert.equal(interactions.length, 1);
  assert.equal(navigation.length, 1);
  assert.equal(transitionClaims[0].standing, 'candidate');
  assert.equal(receiptArtifacts[0].sha256, transitionArgs.interactionReceiptSha256);
  // A verified replay can backfill a legacy receipt without a stored digest.
  await query(base, `UPDATE ONLY ${transition.receiptArtifact} SET sha256 = NONE;`);
  await recordMapUiTransition(config, transitionArgs);
  const [backfilledReceipt] = await query(base,
    `SELECT sha256 FROM ${transition.receiptArtifact};`);
  assert.equal(backfilledReceipt[0].sha256, transitionArgs.interactionReceiptSha256);
  const caseProgress = await recordMapCaseProgress(config, {
    caseSourceId: 'fixture.view1', evidenceIds: [first.observation, transition.interaction],
  });
  const repeatedProgress = await recordMapCaseProgress(config, {
    caseSourceId: 'fixture.view1', evidenceIds: [first.observation, transition.interaction],
  });
  assert.equal(caseProgress.status, 'observed_unmapped');
  assert.equal(caseProgress.observedContext, 'observation_context:fixture');
  assert.equal(caseProgress.evidenceRefs.length, 4);
  assert.equal(caseProgress.evidenceRefs.includes(startView.observation), true);
  assert.equal(caseProgress.evidenceRefs.includes(detailView.observation), true);
  assert.equal(repeatedProgress.addedEvidenceRefs.length, 0);
  assert.equal(caseProgress.checkMap, 0);
  const [caseRows] = await query(base, 'SELECT status, observed_context, evidence_refs FROM coverage_case:fixture_view;');
  assert.equal(caseRows[0].status, 'observed_unmapped');
  assert.equal(caseRows[0].evidence_refs.length, 4);

  // A fresh autonomous run starts from an exact domain and a same-job capture.
  // It does not import the manually seeded fixture scope or its case queue.
  const bootstrapJobId = 'fixture-domain-job';
  const bootstrapRoot = path.join(temp, 'job-' + sha(bootstrapJobId).slice(0, 16));
  await mkdir(bootstrapRoot);
  async function bootstrapCapture(sourceId, captureUrl) {
    const screenshot = Buffer.from('captured browser screenshot for ' + sourceId);
    const snapshot = Buffer.from('- heading "Entry"\n');
    const screenshotPath = path.join(bootstrapRoot, sourceId + '.png');
    const snapshotPath = path.join(bootstrapRoot, sourceId + '.snapshot.txt');
    await writeFile(screenshotPath, screenshot);
    await writeFile(snapshotPath, snapshot);
    await writeFile(path.join(bootstrapRoot, sourceId + '.json'), JSON.stringify({
      sourceId, url: captureUrl, title: 'Entry', capturedAt: new Date().toISOString(),
      screenshotPath, screenshotSha256: sha(screenshot),
      snapshotPath, snapshotSha256: sha(snapshot),
    }));
  }
  const bootstrapConfig = {
    url: base, namespace, database, username: 'root', password,
    jobId: bootstrapJobId, evidenceRoot: temp,
    allowedOrigins: ['https://fresh.example.test', 'https://fixture.example.test'],
  };
  await bootstrapCapture('wrong-origin', 'https://fixture.example.test/');
  await assert.rejects(
    bootstrapDomainScope(bootstrapConfig, 'fresh.example.test', 'wrong-origin'),
    /origin does not match/,
  );
  const beforeBootstrap = await resolveDomainScope(bootstrapConfig, 'fresh.example.test');
  assert.equal(beforeBootstrap.bootstrapNeeded, true);
  await bootstrapCapture('fresh-entry', 'https://fresh.example.test/');
  const fresh = await bootstrapDomainScope(bootstrapConfig, 'fresh.example.test', 'fresh-entry');
  const repeatedFresh = await bootstrapDomainScope(bootstrapConfig, 'fresh.example.test', 'fresh-entry');
  assert.equal(fresh.bootstrapNeeded, false);
  assert.equal(fresh.provisional, true);
  assert.equal(fresh.contextId, repeatedFresh.contextId);
  assert.equal(fresh.entryCase.caseId, repeatedFresh.entryCase.caseId);
  assert.equal(fresh.entryCase.status, 'unvisited');
  const [freshContext, freshCases, freshRelation] = await query(base, [
    `SELECT identity, release, settings FROM observation_context:${fresh.contextId}`,
    `SELECT source_id, status, discovered_job_id, discovered_capture_source_id, discovered_capture_sha256 FROM coverage_case WHERE scope = mapping_scope:${fresh.scopeId}`,
    `SELECT id FROM served_by:${fresh.servedById}`,
  ].join(';\n') + ';');
  assert.equal(freshContext[0].identity, 'unknown');
  assert.equal(freshContext[0].release, 'unknown');
  assert.equal(freshContext[0].settings, 'unknown');
  assert.equal(freshCases.length, 1);
  assert.equal(freshCases[0].discovered_job_id, bootstrapJobId);
  assert.equal(freshCases[0].discovered_capture_source_id, 'fresh-entry');
  assert.equal(freshCases[0].discovered_capture_sha256,
    sha(await readFile(path.join(bootstrapRoot, 'fresh-entry.json'))));
  assert.equal(freshRelation.length, 1);
  const entryManifest = JSON.parse(await readFile(path.join(bootstrapRoot, 'fresh-entry.json'), 'utf8'));
  const autonomousConfig = {
    ...bootstrapConfig, applicationId: fresh.applicationId, contextId: fresh.contextId,
    scopeId: fresh.scopeId, allowedOrigin: fresh.origin, caseIds: [], requireManifest: true,
  };
  const entryPresence = await recordMapPresence(autonomousConfig, {
    ...entryManifest, screenId: fresh.entryCase.screenId.split(':')[1],
    stateSlug: 'observed-entry', stateName: 'Observed entry',
  });
  const entryProgress = await recordMapCaseProgress(autonomousConfig, {
    caseSourceId: fresh.entryCase.caseSourceId, evidenceIds: [entryPresence.observation],
  });
  assert.equal(entryProgress.status, 'observed_unmapped');
  assert.equal(entryProgress.observedContext, `observation_context:${fresh.contextId}`);
  await bootstrapCapture('fresh-detail', 'https://fresh.example.test/detail');
  const detailInput = {
    domain: 'fresh.example.test', captureSourceId: 'fresh-detail',
    caseSourceId: 'detail.view', area: 'detail', label: 'Detail view',
    screenSlug: 'detail', screenName: 'Detail',
  };
  const discovered = await registerDiscoveredCase(bootstrapConfig, detailInput);
  const repeatedDiscovery = await registerDiscoveredCase(bootstrapConfig, detailInput);
  assert.equal(discovered.caseId, repeatedDiscovery.caseId);
  assert.match(discovered.screenId, /^screen:/);
  await bootstrapCapture('fresh-detail-other', 'https://fresh.example.test/detail');
  await assert.rejects(registerDiscoveredCase(bootstrapConfig, {
    ...detailInput, captureSourceId: 'fresh-detail-other',
  }), /provenance differs/);

  // An existing app/site/host is reused while its manually seeded scope and
  // account context remain separate from autonomous browser discovery.
  await query(base, `
    CREATE site:fixture_host SET application=application:fixture, slug='fixture.example.test', name='Fixture host';
    CREATE host:fixture_host SET hostname='fixture.example.test', port=443;
    INSERT RELATION IGNORE INTO served_by { id: served_by:fixture_host, in: site:fixture_host,
      out: host:fixture_host, environment: environment:fixture };
  `);
  await bootstrapCapture('existing-entry', 'https://fixture.example.test/');
  const existing = await bootstrapDomainScope(bootstrapConfig, 'fixture.example.test', 'existing-entry');
  assert.equal(existing.applicationId, 'fixture');
  assert.equal(existing.siteId, 'fixture_host');
  assert.equal(existing.environmentId, 'fixture');
  assert.notEqual(existing.contextId, 'fixture');
  assert.notEqual(existing.scopeId, 'fixture');
  const [seededScopeCases, autonomousScopeCases] = await query(base, [
    'SELECT id FROM coverage_case WHERE scope = mapping_scope:fixture',
    `SELECT id FROM coverage_case WHERE scope = mapping_scope:${existing.scopeId}`,
  ].join(';\n') + ';');
  assert.equal(seededScopeCases.length, 1);
  assert.equal(autonomousScopeCases.length, 1);
  // Caido traffic is stored as redacted, unclassified transport evidence.
  // It must not inherit the mapper browser's signed-in observation context.
  const caidoPair = { request: {
    id: '42', host: 'fresh.example.test', port: 443, isTls: true,
    method: 'GET', path: '/api/items/123', query: 'token=hidden',
    createdAt: new Date(Date.now() - 1000).toISOString(),
    raw: 'Authorization: Bearer hidden',
  }, response: { id: '43', statusCode: 200, raw: 'private response' } };
  const caidoClient = { request: { list: () => ({
    filter() { return this; }, includeRaw() { return this; },
    descending() { return this; },
    async first() { return { edges: [{ node: caidoPair }], pageInfo: { hasNextPage: false } }; },
  }) } };
  const caidoOptions = {
    client: caidoClient, domain: 'fresh.example.test',
    projectKey: 'fixture-project', instanceKey: 'fixture-instance',
    surreal: { url: base, namespace, database, username: 'root', password },
    evidenceRoot: temp, apply: true,
  };
  const imported = await importCaidoMetadata(caidoOptions);
  const importedAgain = await importCaidoMetadata(caidoOptions);
  assert.equal(imported.verifiedRows, 1);
  assert.equal(importedAgain.verifiedRows, 1);
  const [proxyRows, proxyArtifacts, proxyScope] = await query(base, [
    "SELECT id, context, context.environment AS environment, kind, origin, endpoint, status FROM interaction_occurrence WHERE source = 'caido'",
    "SELECT id, sha256, reference FROM artifact WHERE source = 'caido'",
    "SELECT sources FROM mapping_scope:" + fresh.scopeId,
  ].join(';\n') + ';');
  assert.equal(proxyRows.length, 1);
  assert.equal(proxyRows[0].kind, 'network');
  assert.equal(proxyRows[0].origin, 'unknown');
  assert.equal(proxyRows[0].endpoint == null, true);
  assert.equal(proxyRows[0].environment, 'unknown');
  assert.equal(proxyRows[0].status, 200);
  assert.equal(proxyArtifacts.length, 1);
  assert.match(proxyArtifacts[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal((await readFile(proxyArtifacts[0].reference, 'utf8')).includes('hidden'), false);
  assert.equal(proxyScope[0].sources.includes('caido'), true);

  console.log(JSON.stringify({ status: 'passed', observation: first.observation,
    claim: first.claim, standing: first.standing, transition: transition.leadsTo,
    checkMap: caseProgress.checkMap, openGaps: transition.openGaps, caseStatus: caseProgress.status }));
} finally {
  server.kill('SIGTERM');
  await new Promise((resolve) => server.once('exit', resolve));
  await rm(temp, { recursive: true, force: true });
}
