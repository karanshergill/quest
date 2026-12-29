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
import { acceptObservedClaim } from '../mapper-review.mjs';
import { readCaseContractInputs, proposeCaseContract, inspectCaseContract,
  acceptCaseContract } from '../case-contract.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const password = 'quest-contract-fixture-only';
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
    'Surreal-NS': 'quest', 'Surreal-DB': 'case_contract_fixture',
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body: statement });
  if (!response.ok) throw new Error('SurrealDB HTTP ' + response.status);
  const rows = await response.json();
  assert.equal(rows.filter((row) => row.status !== 'OK').length, 0,
    JSON.stringify(rows.filter((row) => row.status !== 'OK').slice(0, 2)));
  return rows.map((row) => row.result);
}
const temp = await mkdtemp(path.join(os.tmpdir(), 'quest-case-contract-'));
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
  await query(`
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
    CREATE coverage_case:fixture_flow SET application=application:fixture, scope=mapping_scope:fixture,
      source_id='fixture.flow', area='fixture', label='Open fixture detail', context='Fixture account', status='unvisited';
    CREATE coverage_case:fixture_unvisited SET application=application:fixture, scope=mapping_scope:fixture,
      source_id='fixture.unvisited', area='fixture', label='Another unknown branch', context='Fixture account', status='unvisited';
  `);
  const jobId = 'fixture-contract-job';
  const jobDir = path.join(temp, 'job-' + sha(jobId).slice(0, 16));
  await mkdir(jobDir);
  const now = Date.now();
  async function capture(sourceId, route, heading, capturedAt) {
    const screenshot = Buffer.from('fixture screenshot ' + sourceId);
    const snapshot = Buffer.from(JSON.stringify({ tree:
      '[e1] heading "' + heading + '"\n', text: 'Private fixture body user@example.com' }));
    const screenshotPath = path.join(jobDir, sourceId + '.png');
    const snapshotPath = path.join(jobDir, sourceId + '.snapshot.txt');
    await writeFile(screenshotPath, screenshot);
    await writeFile(snapshotPath, snapshot);
    const manifest = { sourceId, url: 'https://fixture.invalid' + route,
      title: heading, capturedAt: new Date(capturedAt).toISOString(),
      screenshotPath, screenshotSha256: sha(screenshot),
      snapshotPath, snapshotSha256: sha(snapshot) };
    await writeFile(path.join(jobDir, sourceId + '.json'), JSON.stringify(manifest));
    return manifest;
  }
  const config = { url: base, namespace: 'quest', database: 'case_contract_fixture',
    username: 'root', password, applicationId: 'fixture', contextId: 'fixture',
    scopeId: 'fixture', jobId, caseIds: ['fixture.flow'], evidenceRoot: temp,
    allowedOrigin: 'https://fixture.invalid', requireManifest: true };
  const beforeManifest = await capture('before-view', '/start',
    'Start overview', now - 20000);
  const afterManifest = await capture('after-view', '/detail',
    'Detail overview', now - 5000);
  const before = await recordMapPresence(config, { ...beforeManifest,
    screenId: 'fixture', stateSlug: 'start', stateName: 'Start overview' });
  const after = await recordMapPresence(config, { ...afterManifest,
    screenId: 'fixture', stateSlug: 'detail', stateName: 'Detail overview' });
  const receipt = { interactionId: 'open-detail', beforeSourceId: 'before-view',
    status: 'performed', action: 'click', selector: 'button.detail',
    url: beforeManifest.url, resultUrl: afterManifest.url,
    performedAt: new Date(now - 10000).toISOString() };
  const receiptBytes = Buffer.from(JSON.stringify(receipt));
  const receiptPath = path.join(jobDir, 'open-detail.interaction.json');
  await writeFile(receiptPath, receiptBytes);
  const transition = await recordMapUiTransition(config, {
    interactionId: 'open-detail', beforeSourceId: 'before-view', afterSourceId: 'after-view',
    beforeObservationId: before.observation.split(':')[1],
    afterObservationId: after.observation.split(':')[1],
    beforeStateId: before.state.split(':')[1], afterStateId: after.state.split(':')[1],
    actionSlug: 'open-detail', actionName: 'Open fixture detail',
    interactionReceiptPath: receiptPath, interactionReceiptSha256: sha(receiptBytes),
  });
  await recordMapCaseProgress(config, { caseSourceId: 'fixture.flow',
    evidenceIds: [before.observation, transition.interaction, after.observation] });
  const inputs = await readCaseContractInputs(config, 'fixture.flow');
  assert.equal(inputs.proposalFeasible, true, JSON.stringify(inputs.blockers));
  assert.deepEqual(inputs.suggestedOrder.observationIds,
    [before.observation, after.observation]);
  assert.deepEqual(inputs.suggestedOrder.interactionIds, [transition.interaction]);
  assert.equal(inputs.states.every((state) => state.suggestedQuote), true);
  const proposal = await proposeCaseContract(config, { caseSourceId: 'fixture.flow',
    title: 'Open fixture detail',
    boundary: 'Observed a click from the fixture start view to the fixture detail view in this one recorded account context.',
    states: [
      { observationId: before.observation, stateId: before.state,
        claimId: before.claim, visibleQuote: 'Start overview' },
      { observationId: after.observation, stateId: after.state,
        claimId: after.claim, visibleQuote: 'Detail overview' },
    ],
    actions: [{ interactionId: transition.interaction, actionId: transition.action,
      claimId: transition.claim, beforeObservationId: before.observation,
      afterObservationId: after.observation, actionKind: 'click' }],
  });
  const stillCandidate = await inspectCaseContract(config, 'fixture.flow');
  assert.equal(stillCandidate.eligible, false);
  assert.ok(stillCandidate.blockers.includes('claim_not_independently_accepted'));
  for (const [claimId, evidenceIds, anchors] of [
    [before.claim, [before.observation], [{ evidenceId: before.observation, quote: 'Start overview' }]],
    [after.claim, [after.observation], [{ evidenceId: after.observation, quote: 'Detail overview' }]],
    [transition.claim, [before.observation, transition.interaction, after.observation],
      [{ evidenceId: before.observation, quote: 'Start overview' },
        { evidenceId: after.observation, quote: 'Detail overview' }]],
  ]) {
    await acceptObservedClaim(config, { claimId, reviewedEvidenceIds: evidenceIds,
      observationAnchors: anchors,
      reason: 'Observed only the listed fixture UI capture and action navigation.' });
  }
  const reviewed = await inspectCaseContract(config, 'fixture.flow');
  assert.equal(reviewed.eligible, true, JSON.stringify(reviewed.blockers));
  assert.equal(reviewed.states.length, 2);
  assert.equal(reviewed.actions.length, 1);
  const reviewerConfig = { ...config,
    reviewJobId: 'quest_' + 'a'.repeat(24) + '.case_' + 'b'.repeat(20) };
  const acceptance = {
    caseSourceId: 'fixture.flow', caseId: reviewed.caseId,
    contractId: proposal.contractId, proposalSha256: proposal.proposalSha256,
    reviewedEvidenceIds: reviewed.evidenceIds, reviewedClaimIds: reviewed.claimIds,
    reviewedActionIds: [transition.interaction],
    observationAnchors: [
      { observationId: before.observation, quote: 'Start overview' },
      { observationId: after.observation, quote: 'Detail overview' },
    ],
    reason: 'Observed a click from the start view to the detail view in this recorded fixture context.',
  };
  await assert.rejects(acceptCaseContract(reviewerConfig,
    { ...acceptance, reviewedActionIds: [] }), /Reviewed action receipts/);
  await assert.rejects(acceptCaseContract(reviewerConfig,
    { ...acceptance, observationAnchors: [{ observationId: before.observation,
      quote: 'Imaginary heading absent from capture' }, acceptance.observationAnchors[1]] }),
  /anchor is absent/);
  const result = await acceptCaseContract(reviewerConfig, acceptance);
  assert.equal(result.status, 'reconciled');
  const [cases, decisions, report, coverage] = await query(
    'SELECT status, contract_ref, map_records FROM coverage_case:fixture_flow;' +
    'SELECT outcome, contract, evidence_refs FROM quest_case_contract_review;' +
    'RETURN fn::check_map(NONE, { scope: mapping_scope:fixture });' +
    'RETURN fn::coverage_report(application:fixture, mapping_scope:fixture);');
  assert.equal(cases[0].status, 'reconciled');
  assert.equal(String(cases[0].contract_ref), proposal.contractId);
  assert.equal(decisions[0].outcome, 'accepted');
  assert.equal(String(decisions[0].contract), proposal.contractId);
  assert.equal((Array.isArray(report) ? report[0] : report)?.number, 0);
  assert.equal((Array.isArray(coverage) ? coverage[0] : coverage)?.db_ready, false);
  assert.equal((Array.isArray(coverage) ? coverage[0] : coverage)?.unvisited, 1);
  // A performed action can leave the same UI state classified on both sides.
  // Both observations and the receipt must still verify independently.
  await query("CREATE coverage_case:fixture_same SET application=application:fixture, " +
    "scope=mapping_scope:fixture, source_id='fixture.same', area='fixture', " +
    "label='Repeat same view action', context='Fixture account', status='unvisited';");
  const sameConfig = { ...config, caseIds: ['fixture.same'] };
  const sameBeforeManifest = await capture('same-before', '/same',
    'Start overview', now - 40000);
  const sameAfterManifest = await capture('same-after', '/same',
    'Start overview', now - 30000);
  const sameBefore = await recordMapPresence(sameConfig, { ...sameBeforeManifest,
    screenId: 'fixture', stateSlug: 'same', stateName: 'Start overview' });
  const sameAfter = await recordMapPresence(sameConfig, { ...sameAfterManifest,
    screenId: 'fixture', stateSlug: 'same', stateName: 'Start overview' });
  assert.equal(sameBefore.state, sameAfter.state);
  const sameReceipt = { interactionId: 'repeat-same-view',
    beforeSourceId: 'same-before', status: 'performed', action: 'click',
    selector: 'button.repeat', url: sameBeforeManifest.url,
    resultUrl: sameAfterManifest.url,
    performedAt: new Date(now - 35000).toISOString() };
  const sameReceiptBytes = Buffer.from(JSON.stringify(sameReceipt));
  const sameReceiptPath = path.join(jobDir, 'repeat-same-view.interaction.json');
  await writeFile(sameReceiptPath, sameReceiptBytes);
  const sameTransition = await recordMapUiTransition(sameConfig, {
    interactionId: 'repeat-same-view', beforeSourceId: 'same-before',
    afterSourceId: 'same-after',
    beforeObservationId: sameBefore.observation.split(':')[1],
    afterObservationId: sameAfter.observation.split(':')[1],
    beforeStateId: sameBefore.state.split(':')[1],
    afterStateId: sameAfter.state.split(':')[1],
    actionSlug: 'repeat-same-view', actionName: 'Repeat same view action',
    interactionReceiptPath: sameReceiptPath,
    interactionReceiptSha256: sha(sameReceiptBytes),
  });
  await recordMapCaseProgress(sameConfig, { caseSourceId: 'fixture.same',
    evidenceIds: [sameBefore.observation, sameTransition.interaction,
      sameAfter.observation] });
  const sameInputs = await readCaseContractInputs(sameConfig, 'fixture.same');
  assert.equal(sameInputs.proposalFeasible, true, JSON.stringify(sameInputs.blockers));
  assert.deepEqual(sameInputs.suggestedOrder.observationIds,
    [sameBefore.observation, sameAfter.observation]);
  assert.deepEqual(sameInputs.suggestedOrder.interactionIds,
    [sameTransition.interaction]);
  process.stdout.write('Disposable multi-evidence case contract integration passed\n');
} finally {
  server.kill('SIGTERM');
  await rm(temp, { recursive: true, force: true });
}
