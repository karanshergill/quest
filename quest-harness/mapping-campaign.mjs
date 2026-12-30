import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMappingGoal, validateGoal } from './coordinator.mjs';
import { runReviewGoal } from './review-only.mjs';
import { runContractReviewGoal, runCaseSplitGoal } from './case-review-only.mjs';
import { runCaseProposalGoal } from './case-proposal-only.mjs';
import { runEndpointClosureGoal } from './case-endpoint-closure.mjs';
import { resolveDomainScope } from './mapper-bootstrap.mjs';
import { readScopeInventory } from './scope-inventory.mjs';
import { assessCampaignStop } from './campaign-stop.mjs';

function bounded(value, fallback, name, max) {
  const number = value === undefined ? fallback : value;
  if (!Number.isInteger(number) || number < 1 || number > max) {
    throw new Error(name + ' must be an integer from 1 to ' + max);
  }
  return number;
}

/** Stable failure categories without logging SQL, URLs, captures or credentials. */
export function safeCampaignErrorCode(error) {
  const message = String(error?.message ?? '');
  const exact = {
    'Scoped endpoint queue exceeds bounded pass': 'endpoint_queue_capacity',
    'Scoped interaction queue exceeds bounded pass': 'interaction_queue_capacity',
    'Scoped interaction queue is ambiguous': 'interaction_queue_ambiguous',
    'Scoped endpoint queue cannot advance its exact source cursor': 'endpoint_queue_cursor',
    'No existing exact domain scope for endpoint closure': 'endpoint_scope_missing',
    'Incomplete SurrealDB settings': 'surreal_config_incomplete',
  };
  if (Object.hasOwn(exact, message)) return exact[message];
  if (message.startsWith('SurrealDB endpoint closure query rejected:')) {
    return 'endpoint_query_rejected';
  }
  if (/^SurrealDB HTTP [0-9]{3}$/.test(message)) return 'surreal_http';
  if (message === 'fetch failed') return 'surreal_transport';
  return 'phase_exception';
}

/** Structural coverage comparison. Raw recaptures and candidate volume are not novelty. */
export function structuralSignature(inventories) {
  return JSON.stringify(inventories.map(({ domain, inventory }) => ({
    domain,
    bootstrapNeeded: Boolean(inventory.bootstrapNeeded),
    cases: (inventory.cases ?? []).map((item) => [item.sourceId, item.status])
      .sort((a, b) => a[0].localeCompare(b[0])),
    stateCount: inventory.frontier?.stateCount ?? 0,
    stateFingerprint: inventory.frontier?.stateFingerprint ?? null,
    states: (inventory.frontier?.states ?? []).map((item) => item.key).sort(),
    activeClaims: inventory.claimStanding?.active ?? 0,
    integrityProblems: inventory.checkMap?.number ?? null,
    controlRoutes: inventory.frontier?.controls?.routeCount ?? 0,
  })).sort((a, b) => a.domain.localeCompare(b.domain)));
}

/** Net gap closure is useful progress; opening or reclassifying gaps is not. */
function knownGapTotal(inventories) {
  let total = 0;
  for (const { inventory } of inventories) {
    const value = inventory.gaps?.number;
    if (!Number.isInteger(value) || value < 0) return null;
    total += value;
  }
  return total;
}

/** Distinct verified control coverage; raw recaptures do not extend a campaign. */
export function evidenceEffortSignature(inventories) {
  return JSON.stringify(inventories.map(({ domain, inventory }) => {
    const frontier = inventory.frontier ?? {};
    const controls = frontier.controls ?? {};
    const shownAttempts = (controls.routes ?? []).reduce((total, route) =>
      total + (route.controls ?? []).filter((item) =>
        !item.disabled && (item.attemptedReceiptCount ?? 0) > 0).length, 0);
    return {
      domain,
      attemptedVerifiedControls: controls.attemptedVerifiedControlCount ?? shownAttempts,
      controlCounts: (controls.routes ?? []).map((route) =>
        [route.key, route.controlCount ?? 0,
          (route.controls ?? []).map((item) => item.key).sort()])
        .sort((a, b) => a[0].localeCompare(b[0])),
    };
  }).sort((a, b) => a.domain.localeCompare(b.domain)));
}

/** Counts only recorded browser evidence; a model's "done" is not an action. */
export function mappingEvidenceCounts(inventories) {
  return (inventories ?? []).reduce((counts, { inventory }) => {
    const frontier = inventory?.frontier ?? {};
    const observations = frontier.observationsTotal;
    const actions = frontier.interactionsTotal;
    counts.observations += Number.isInteger(observations) && observations > 0 ? observations : 0;
    counts.actions += Number.isInteger(actions) && actions > 0 ? actions : 0;
    return counts;
  }, { observations: 0, actions: 0 });
}

export function summarizeCampaignInventories(inventories) {
  return inventories.map(({ domain, inventory }) => {
    const frontier = inventory.frontier ?? {};
    const controls = frontier.controls ?? {};
    return {
      domain, cases: inventory.total ?? 0, statuses: inventory.counts ?? {},
      gaps: inventory.gaps?.number ?? null,
       gapsByKind: inventory.gaps?.byKind ?? [], checkMap: inventory.checkMap?.number ?? null,
      states: frontier.stateCount ?? 0, statesShown: frontier.states?.length ?? 0,
      observedStatesWithoutCase: (frontier.states ?? [])
        .filter((state) => !(state.caseSourceIds ?? []).length).map((state) => state.key),
      observations: frontier.observationsTotal ?? 0,
      interactions: frontier.interactionsTotal ?? 0,
      linkedObservations: frontier.linkedObservations ?? 0,
      linkedInteractions: frontier.linkedInteractions ?? 0,
      activeClaims: inventory.claimStanding?.active ?? 0,
      candidateClaims: inventory.claimStanding?.candidate ?? 0,
      controlRoutes: controls.routeCount ?? 0,
      controlSourceTruncated: Boolean(controls.sourceTruncated),
      controlFrontierTruncated: Boolean(controls.truncated),
      controlVerificationFailures: controls.failures?.count ?? 0,
      pendingIdleConfirmations: inventory.pendingIdleProofs?.count ?? 0,
      pendingIdleProofScanComplete: Boolean(inventory.pendingIdleProofs?.scannedComplete),
      pendingIdleProofVerificationFailures:
        inventory.pendingIdleProofs?.verificationFailures?.count ?? 0,
      controlOutOfWindowInteractions: controls.outOfWindowInteractionCount ?? 0,
      unrepresentedObservedStates: controls.unrepresentedObservedStates?.count ?? 0,
      frontierTruncated: Boolean(frontier.truncated || frontier.moreStates),
      blockers: {
        unlinkedActions: frontier.unlinkedInteractions?.count ?? 0,
        ambiguousActions: controls.ambiguousInteractionCount ?? 0,
        capturesWithoutParsedControls: controls.unparsedCaptureCount ?? 0,
      },
    };
  });
}

export async function readCampaignInventories(config) {
  const domains = validateGoal(config.goal ?? { domains: config.domains }, config.browser).domains;
  return Promise.all(domains.map(async (domain) => {
    const origin = 'https://' + domain;
    const plan = await resolveDomainScope({
      ...config.surreal, allowedOrigins: [origin],
    }, domain);
    const inventory = await readScopeInventory({
      ...config.surreal, applicationId: plan.applicationId,
      contextId: plan.contextId, scopeId: plan.scopeId,
      allowedOrigin: origin, evidenceRoot: config.browser.evidenceRoot,
    });
    return { domain, inventory };
  }));
}

/**
 * A bounded campaign: the Pi root owns each mapping round and deploys mapper
 * children. Independent browser-free agents then review stored claims and cases.
 * This scheduler decides only whether another root goal is worth starting.
 */
export async function runMappingCampaign(config, {
  map = runMappingGoal,
  review = runReviewGoal,
  endpointClosure = runEndpointClosureGoal,
  splitReview = runCaseSplitGoal,
  propose = runCaseProposalGoal,
  caseReview = runContractReviewGoal,
  readInventories = readCampaignInventories,
  onProgress = () => {},
} = {}) {
  const goal = validateGoal(config.goal ?? { domains: config.domains }, config.browser);
  if (!config.surreal || !config.browser?.evidenceRoot) {
    throw new Error('Private SurrealDB and browser evidence settings are required');
  }
  const settings = { ...config, goal: { domains: goal.domains } };
  // Only phase, round and status are reported; never capture or target content.
  const emit = (event) => { try { onProgress(event); } catch { /* Telemetry is advisory. */ } };
  const runPhase = async (round, phase, action) => {
    emit({ round, phase, status: 'started' });
    try {
      const result = await action(settings);
      emit({ round, phase, status: result?.status ?? 'done' });
      return result;
    } catch (error) {
      emit({ round, phase, status: 'error',
        errorType: String(error?.name ?? 'Error').slice(0, 80),
        errorCode: safeCampaignErrorCode(error) });
      throw error;
    }
  };
  const maxRounds = bounded(config.maxMappingRounds, 32, 'maxMappingRounds', 64);
  const maxIdle = bounded(config.maxIdleMappingRounds, 2, 'maxIdleMappingRounds', 4);
  const maxControlFocusMisses = bounded(config.maxControlFocusMisses, 2,
    'maxControlFocusMisses', 4);
  let controlFocusNext = false;
  let consecutiveControlFocusMisses = 0;
  let inventories = await runPhase(0, 'inventory', readInventories);
  let signature = structuralSignature(inventories);
  let previousGapTotal = knownGapTotal(inventories);
  let effort = evidenceEffortSignature(inventories);
  let idle = 0;
  let previouslyDecidedReviews = 0;
  let status = 'budget_exhausted';
  const rounds = [];
  let stopAssessment = assessCampaignStop(inventories);
  for (let number = 1; number <= maxRounds && !stopAssessment.scopedWorkExhausted; number++) {
    const round = { number, mappingStatus: 'not_run',
      mappingRunId: null, claimReviewStatus: 'not_run',
      endpointClosureStatus: 'not_run', splitReviewStatus: 'not_run', proposalStatus: 'not_run',
      caseReviewStatus: 'not_run', structuralProgress: false,
      gapCountChange: null, gapClosureProgress: false,
      evidenceEffortProgress: false, reviewQueueProgress: false,
      controlFocusRequested: false, newObservations: 0, newRecordedActions: 0,
      controlFollowupBlocker: null };
    emit({ round: number, phase: 'round', status: 'started' });
    const refreshAfterInterruption = async () => {
      try {
        inventories = await runPhase(number, 'inventory', readInventories);
        round.inventoryRefresh = 'fresh';
      } catch {
        round.inventoryRefresh = 'unavailable';
      }
    };
    const beforeMapping = mappingEvidenceCounts(inventories);
    const hasControlLeads = (assessment) => (assessment.domains ?? []).some((item) =>
      (item.leadCounts?.unattemptedVerifiedControls ??
        item.leadCounts?.unattemptedShownControls ?? 0) > 0 ||
      item.incompleteSources?.controlFrontierTruncated);
    const controlFocusRequested = controlFocusNext && hasControlLeads(stopAssessment);
    round.controlFocusRequested = controlFocusRequested;
    let mapped;
    if (stopAssessment.reason === 'independent_review_backlog') {
      // The current context has no mapper lead. Drain bounded independent
      // review without dispatching another browser child for the same pages.
      mapped = { status: 'done', inventories };
      round.mappingStatus = 'skipped_review_backlog';
    } else {
      try { mapped = await runPhase(number, 'mapping',
        (phaseSettings) => map({ ...phaseSettings, controlFocus: controlFocusRequested })); }
      catch (error) {
        const browserBlocked = error?.name === 'BrowserReadinessError' &&
          error.report?.status === 'blocked';
        round.mappingStatus = browserBlocked ? 'blocked' : 'error';
        round.errorType = String(error?.name ?? 'Error').slice(0, 80);
        if (browserBlocked) round.browserReadiness = error.report;
        status = browserBlocked ? 'browser_blocked' : 'mapping_error';
        await refreshAfterInterruption();
        rounds.push(round);
        break;
      }
      round.mappingStatus = mapped.status;
      if (mapped.browserReadiness) round.browserReadiness = mapped.browserReadiness;
    }
    round.mappingRunId = mapped.runId ?? null;
    if (mapped.status !== 'done') {
      status = mapped.status === 'timed_out' ? 'mapping_timeout' : 'mapping_interrupted';
      await refreshAfterInterruption();
      rounds.push(round);
      break;
    }
    try { inventories = mapped.inventories ?? await runPhase(number, 'inventory', readInventories); }
    catch (error) {
      round.errorType = String(error?.name ?? 'Error').slice(0, 80);
      status = 'inventory_error';
      await refreshAfterInterruption();
      rounds.push(round);
      break;
    }
    const afterMapping = mappingEvidenceCounts(inventories);
    round.newObservations = Math.max(0, afterMapping.observations - beforeMapping.observations);
    round.newRecordedActions = Math.max(0, afterMapping.actions - beforeMapping.actions);
    const controlLeadsRemain = hasControlLeads(assessCampaignStop(inventories));
    controlFocusNext = controlLeadsRemain && round.newRecordedActions === 0;
    if (controlFocusRequested && controlFocusNext) {
      consecutiveControlFocusMisses++;
      round.controlFollowupBlocker = 'no_new_recorded_action_evidence';
    } else if (!controlLeadsRemain || round.newRecordedActions > 0) {
      consecutiveControlFocusMisses = 0;
    }
    if (config.campaignReview !== false && inventories.some((item) =>
      (item.inventory.claimStanding?.candidate ?? 0) > 0)) {
      let reviewed;
      try { reviewed = await runPhase(number, 'claim_review', review); }
      catch (error) {
        round.claimReviewStatus = 'error';
        round.errorType = String(error?.name ?? 'Error').slice(0, 80);
        status = 'claim_review_error';
        await refreshAfterInterruption();
        rounds.push(round);
        break;
      }
      round.claimReviewStatus = reviewed.status;
      round.claimReviewsDelegated = reviewed.reviewsDelegated ?? 0;
      const decided = (reviewed.inventories ?? []).reduce((sum, item) =>
        sum + (item.inventory?.reviewQueue?.previouslyDecided ?? 0), 0);
      round.reviewQueueProgress = decided > previouslyDecidedReviews &&
        round.claimReviewsDelegated > 0;
      previouslyDecidedReviews = Math.max(previouslyDecidedReviews, decided);
      if (reviewed.status !== 'done') {
        status = 'claim_review_interrupted';
        await refreshAfterInterruption();
        rounds.push(round);
        break;
      }
    }
    if (config.campaignEndpointClosure !== false && inventories.some((item) =>
      (item.inventory.counts?.observed_unmapped ?? 0) > 0)) {
      let closed;
      try { closed = await runPhase(number, 'endpoint_closure', endpointClosure); }
      catch (error) {
        round.endpointClosureStatus = 'error';
        round.errorType = String(error?.name ?? 'Error').slice(0, 80);
        round.errorCode = safeCampaignErrorCode(error);
        status = 'endpoint_closure_error';
        await refreshAfterInterruption();
        rounds.push(round);
        break;
      }
      round.endpointClosureStatus = closed.status;
      round.endpointCasesEnriched = (closed.results ?? [])
        .reduce((total, item) => total + (item.enriched ?? 0), 0);
      round.endpointRefsAdded = (closed.results ?? [])
        .reduce((total, item) => total + (item.endpointsAdded ?? 0), 0);
      round.endpointCasesBlocked = (closed.results ?? [])
        .reduce((total, item) => total + (item.blocked ?? 0), 0);
      round.endpointQueueIncomplete = (closed.results ?? [])
        .some((item) => item.scannedComplete === false);
      if (!['done', 'partial'].includes(closed.status)) {
        status = 'endpoint_closure_interrupted';
        await refreshAfterInterruption();
        rounds.push(round);
        break;
      }
      // A verified case may proceed even when a different case remains
      // blocked. The split/proposal reviewers reread exact evidence.
    }
    if (config.campaignSplitReview !== false && inventories.some((item) =>
      (item.inventory.counts?.observed_unmapped ?? 0) > 0)) {
      let reviewed;
      try { reviewed = await runPhase(number, 'split_review', splitReview); }
      catch (error) {
        round.splitReviewStatus = 'error';
        round.errorType = String(error?.name ?? 'Error').slice(0, 80);
        status = 'split_review_error';
        await refreshAfterInterruption();
        rounds.push(round);
        break;
      }
      round.splitReviewStatus = reviewed.status;
      round.splitReviewsDelegated = reviewed.reviewsDelegated ?? 0;
      if (reviewed.status !== 'done') {
        status = 'split_review_interrupted';
        await refreshAfterInterruption();
        rounds.push(round);
        break;
      }
    }
    if (config.campaignProposal !== false && inventories.some((item) =>
      (item.inventory.counts?.observed_unmapped ?? 0) > 0)) {
      let proposed;
      try { proposed = await runPhase(number, 'proposal', propose); }
      catch (error) {
        round.proposalStatus = 'error';
        round.errorType = String(error?.name ?? 'Error').slice(0, 80);
        status = 'proposal_error';
        await refreshAfterInterruption();
        rounds.push(round);
        break;
      }
      round.proposalStatus = proposed.status;
      round.proposalsDelegated = proposed.proposalsDelegated ?? proposed.reviewsDelegated ?? 0;
      if (proposed.status !== 'done') {
        status = 'proposal_interrupted';
        await refreshAfterInterruption();
        rounds.push(round);
        break;
      }
    }
    if (config.campaignCaseReview !== false && inventories.some((item) =>
      (item.inventory.counts?.observed_unmapped ?? 0) > 0)) {
      let reviewed;
      try { reviewed = await runPhase(number, 'case_review', caseReview); }
      catch (error) {
        round.caseReviewStatus = 'error';
        round.errorType = String(error?.name ?? 'Error').slice(0, 80);
        status = 'case_review_error';
        await refreshAfterInterruption();
        rounds.push(round);
        break;
      }
      round.caseReviewStatus = reviewed.status;
      round.caseReviewsDelegated = reviewed.reviewsDelegated ?? 0;
      if (reviewed.status !== 'done') {
        status = 'case_review_interrupted';
        await refreshAfterInterruption();
        rounds.push(round);
        break;
      }
    }
    try { inventories = await readInventories(settings); }
    catch (error) {
      round.errorType = String(error?.name ?? 'Error').slice(0, 80);
      round.inventoryRefresh = 'unavailable';
      status = 'inventory_error';
      rounds.push(round);
      break;
    }
    const current = structuralSignature(inventories);
    const currentGapTotal = knownGapTotal(inventories);
    const currentEffort = evidenceEffortSignature(inventories);
    if (previousGapTotal !== null && currentGapTotal !== null) {
      round.gapCountChange = currentGapTotal - previousGapTotal;
      round.gapClosureProgress = round.gapCountChange < 0;
    }
    round.structuralProgress = current !== signature || round.gapClosureProgress;
    round.evidenceEffortProgress = currentEffort !== effort;
    idle = round.structuralProgress || round.evidenceEffortProgress ||
      round.reviewQueueProgress ? 0 : idle + 1;
    signature = current;
    previousGapTotal = currentGapTotal;
    effort = currentEffort;
    rounds.push(round);
    stopAssessment = assessCampaignStop(inventories);
    if (stopAssessment.scopedWorkExhausted) {
      status = 'scoped_evidence_exhausted';
      break;
    }
    if (consecutiveControlFocusMisses >= maxControlFocusMisses) {
      status = 'control_followup_blocked';
      break;
    }
    if (idle >= maxIdle) {
      status = 'stalled';
      break;
    }
  }
  stopAssessment = assessCampaignStop(inventories);
  if (stopAssessment.scopedWorkExhausted && status === 'budget_exhausted') {
    status = 'scoped_evidence_exhausted';
  }
  emit({ round: rounds.length, phase: 'campaign', status });
  return {
    status, domains: goal.domains, maxRounds, maxIdleRounds: maxIdle,
    rounds, inventory: summarizeCampaignInventories(inventories), stopAssessment,
    coverageClaim: 'provisional; bounded discovery and review are not proof of complete application coverage',
  };
}

async function main() {
  if (process.argv[2] !== '--domains' || !process.argv[3] || process.argv.length !== 4) {
    throw new Error('Usage: node mapping-campaign.mjs --domains host.example[,other.example]');
  }
  const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
  const config = JSON.parse(await readFile(operatorPath, 'utf8'));
  config.surreal.password = config.surreal.password ??
    (config.surreal.passwordFile ? (await readFile(config.surreal.passwordFile, 'utf8')).trim() :
      process.env.QUEST_SURREAL_PASSWORD);
  config.goal = { domains: process.argv[3].split(',').map((item) => item.trim()).filter(Boolean) };
  const started = Date.now();
  let active = { round: 0, phase: 'initialization' };
  const report = (event) => {
    active = { round: event.round, phase: event.phase };
    process.stderr.write('Quest campaign progress: ' + JSON.stringify({
      ...event, elapsedSeconds: Math.floor((Date.now() - started) / 1000),
    }) + '\n');
  };
  const heartbeat = setInterval(() => report({ ...active, status: 'waiting' }), 60_000);
  let result;
  try { result = await runMappingCampaign(config, { onProgress: report }); }
  finally { clearInterval(heartbeat); }
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status.endsWith('_interrupted') || result.status.endsWith('_error') ||
       result.status.endsWith('_blocked')) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write('Quest mapping campaign: ' + error.message + '\n');
    process.exitCode = 1;
  });
}


