import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AssistantEntry, createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { GoalRunDoc, GoalDispatchDoc, ReviewerJobDoc, REVIEWER_INSTRUCTIONS, validateGoal,
  createGoalReviewerCoordinatorExtension } from './coordinator.mjs';
import { createDynamicMapperExtension } from './mapper-dynamic.mjs';
import { createClaimReviewerExtension } from './mapper-review.mjs';
import { resolveDomainScope } from './mapper-bootstrap.mjs';
import { createGoalInventoryExtension, readScopeInventory } from './scope-inventory.mjs';
import { readScopedReviewCandidates } from './review-candidates.mjs';

const INSTRUCTIONS = 'You are the Quest browser-free review coordinator. First call ' +
  'inspect_mapping_scope. Choose only eligible candidateClaimIds. Delegate bounded ' +
  'independent claim reviews; exhaust proposed-case priorities while budget remains, ' +
  'then inspect after each. Report accepted, declined, ' +
  'inconclusive, and remaining candidates. You have no browser, mapper, or capture ' +
  'tools. Do not invent evidence, revisit the app, or treat check_map as semantic approval.';

const id = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? id(value.id) : String(value);

async function priorDecisions(config, applicationId, scopeId) {
  const endpoint = new URL('sql', (config.url ?? 'http://127.0.0.1:8000').replace(/\/?$/, '/'));
  const body = 'SELECT subject, outcome FROM quest_review_decision WHERE application = application:' +
    applicationId + ' AND scope = mapping_scope:' + scopeId + ' LIMIT 3001;';
  const response = await fetch(endpoint, { method: 'POST', headers: {
    Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
    'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body });
  if (!response.ok) throw new Error('SurrealDB review queue HTTP ' + response.status);
  const result = await response.json();
  if (!Array.isArray(result) || result.some((row) => row.status !== 'OK') ||
      !Array.isArray(result[0]?.result) || result[0].result.length > 3000) {
    throw new Error('Scoped review decision queue was rejected or truncated');
  }
  return new Set(result[0].result.filter((row) =>
    ['declined', 'inconclusive'].includes(row.outcome)).map((row) => id(row.subject)));
}

const CLAIM = /^claim:map_(?:presence|transition|feature)_[a-f0-9]{24}$/;
const MAX_EXCLUSIONS = 2000;
const CASE = /^coverage_case:[a-z][a-z0-9_]{0,79}$/;
const CONTRACT = /^quest_case_contract:[a-z][a-z0-9_]{0,79}$/;

/** Read only unreconciled proposed-case claim IDs from this exact scope/context. */
export async function proposedCaseClaimPriorities(config, applicationId, scopeId, contextId) {
  if (![applicationId, scopeId, contextId].every((value) =>
      /^[a-z][a-z0-9_]{0,79}$/.test(value))) {
    throw new Error('Invalid scoped review priority IDs');
  }
  const app = 'application:' + applicationId;
  const scope = 'mapping_scope:' + scopeId;
  const context = 'observation_context:' + contextId;
  const endpoint = new URL('sql', (config.url ?? 'http://127.0.0.1:8000').replace(/\/?$/, '/'));
  const body = [
    'SELECT id, application, scope, context, coverage_case, claim_refs FROM quest_case_contract WHERE application = ' +
      app + ' AND scope = ' + scope + ' AND context = ' + context + ' LIMIT 1001',
    'SELECT id, application, scope, observed_context, status, contract_ref FROM coverage_case WHERE application = ' +
      app + ' AND scope = ' + scope + ' LIMIT 1001',
    'SELECT id, application, scope, contract FROM quest_case_contract_review WHERE application = ' +
      app + ' AND scope = ' + scope + ' LIMIT 1001',
  ].join(';\n') + ';';
  const response = await (config.fetchImpl ?? fetch)(endpoint, { method: 'POST', headers: {
    Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
    'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body });
  if (!response.ok) throw new Error('SurrealDB proposed-case priorities HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.length !== 3 ||
      rows.some((row) => row.status !== 'OK' || !Array.isArray(row.result) ||
        row.result.length > 1000)) {
    throw new Error('Scoped proposed-case priority queue was rejected or truncated');
  }
  const [contracts, cases, reviews] = rows.map((row) => row.result);
  const caseById = new Map();
  for (const row of cases) {
    const caseId = id(row.id);
    if (!CASE.test(caseId) || id(row.application) !== app || id(row.scope) !== scope ||
        caseById.has(caseId)) throw new Error('Case priority scope or identity mismatch');
    caseById.set(caseId, row);
  }
  const reviewed = new Set();
  for (const row of reviews) {
    if (!CONTRACT.test(id(row.contract)) || id(row.application) !== app ||
        id(row.scope) !== scope) throw new Error('Case review priority scope mismatch');
    reviewed.add(id(row.contract));
  }
  const priorities = new Set();
  for (const row of contracts) {
    const contractId = id(row.id);
    const caseId = id(row.coverage_case);
    if (!CONTRACT.test(contractId) || !CASE.test(caseId) ||
        id(row.application) !== app || id(row.scope) !== scope ||
        id(row.context) !== context || !Array.isArray(row.claim_refs) ||
        row.claim_refs.length > 24) {
      throw new Error('Case contract priority scope or shape mismatch');
    }
    const claimIds = row.claim_refs.map(id);
    if (claimIds.some((claimId) => !CLAIM.test(claimId))) {
      throw new Error('Case contract priority contains an invalid claim');
    }
    const linked = caseById.get(caseId);
    if (!linked || linked.status !== 'observed_unmapped' ||
        id(linked.observed_context) !== context || linked.contract_ref != null ||
        reviewed.has(contractId)) continue;
    for (const claimId of claimIds) priorities.add(claimId);
  }
  return [...priorities].sort();
}

export function selectReviewCandidates(candidates, decided, delegated, priorityIds) {
  const eligible = candidates.filter((claimId) =>
    !decided.has(claimId) && !delegated.has(claimId));
  const priority = new Set(priorityIds);
  const priorityEligible = eligible.filter((claimId) => priority.has(claimId));
  return { eligible: priorityEligible.length ? priorityEligible : eligible,
    priorityEligible, allEligibleCount: eligible.length };
}

function assistantText(entry) {
  return entry?.model?.[0]?.content
    ?.flatMap((part) => part.type === 'text' ? [part.text] : []).join('') ?? '';
}

/** Assess only existing scoped evidence; no browser or mapper extension is installed. */
export async function runReviewGoal(config, {
  models, storage, resolveScope = resolveDomainScope,
  readInventory = readScopeInventory, readDecisions = priorDecisions,
  readCandidates = readScopedReviewCandidates,
  readPriorities = proposedCaseClaimPriorities, reviewerExtensionsForJob,
} = {}) {
  const goalInput = config.goal ?? { domains: config.domains };
  const scoped = validateGoal(goalInput, undefined);
  if (!config.surreal || !path.isAbsolute(config.browser?.evidenceRoot ?? '')) {
    throw new Error('Private SurrealDB settings and absolute evidenceRoot are required');
  }
  const providerModels = models ?? await ModelRuntime.create();
  const model = config.model ?? { provider: 'openai-codex', modelId: process.env.QUEST_MODEL_ID };
  if (!model?.provider || !model?.modelId) throw new Error('A model is required');
  const origin = (domain) => 'https://' + domain;
  const resolve = (domain) => resolveScope({ ...config.surreal,
    allowedOrigins: [origin(domain)] }, domain);
  await Promise.all(scoped.domains.map(resolve));
  const externallyExcluded = new Set(config.reviewExcludedClaimIds ?? []);
  if (externallyExcluded.size > MAX_EXCLUSIONS || [...externallyExcluded].some((claimId) => !CLAIM.test(claimId))) {
    throw new Error('Invalid bounded review exclusion IDs');
  }
  let delegatedThisGoal = new Set();
  const inventoryReader = async (domain) => {
    const plan = await resolve(domain);
    const inventory = await readInventory({ ...config.surreal,
      applicationId: plan.applicationId, contextId: plan.contextId,
      scopeId: plan.scopeId, allowedOrigin: origin(domain) });
    const candidateQueue = await readCandidates({ ...config.surreal,
      applicationId: plan.applicationId, contextId: plan.contextId,
      scopeId: plan.scopeId });
    if (!candidateQueue?.scannedComplete ||
        !Array.isArray(candidateQueue.candidateClaimIds) ||
        candidateQueue.candidateClaimIds.some((claimId) => !CLAIM.test(claimId)) ||
        new Set(candidateQueue.candidateClaimIds).size !== candidateQueue.candidateClaimIds.length) {
      throw new Error('Scoped candidate review queue is incomplete or malformed');
    }
    const decided = config.reviewRetryDecisions ? new Set() :
      await readDecisions(config.surreal, plan.applicationId, plan.scopeId);
    const candidates = candidateQueue.candidateClaimIds;
    const priorities = await readPriorities(config.surreal,
      plan.applicationId, plan.scopeId, plan.contextId);
    if (!Array.isArray(priorities) || priorities.some((claimId) => !CLAIM.test(claimId))) {
      throw new Error('Invalid scoped proposed-case priorities');
    }
    const selected = selectReviewCandidates(candidates, decided,
      new Set([...delegatedThisGoal, ...externallyExcluded]), priorities);
    const eligible = selected.eligible;
    return { ...inventory, claimStanding: { ...inventory.claimStanding,
      basis: 'scoped waiting-review mapper claims; active count remains case-linked',
      candidate: candidates.length, candidateClaimIds: eligible },
      reviewQueue: { eligible: eligible.length,
        source: candidateQueue.source, scannedComplete: true,
        waitingGapCount: candidateQueue.waitingGapCount,
        unsupportedClaimCount: candidateQueue.unsupportedClaimCount,
        unlinkedCandidateCount: candidateQueue.unlinkedCandidateCount,
        allEligibleCount: selected.allEligibleCount,
        priorityEligible: selected.priorityEligible.length,
        priorityClaimIds: selected.priorityEligible,
        previouslyDecided: candidates.filter((claimId) => decided.has(claimId)).length,
        delegatedThisGoal: candidates.filter((claimId) => delegatedThisGoal.has(claimId)).length,
        deferredFromPriorGoals: candidates.filter((claimId) =>
          externallyExcluded.has(claimId) && !decided.has(claimId)).length,
        candidatesTotal: candidates.length, existingEvidenceOnly: true } };
  };
  const template = { jobId: 'quest_template', domain: scoped.domains[0],
    target: origin(scoped.domains[0]) + '/', caseIds: [] };
  const buildReviewer = async (job) => {
    const plan = await resolve(job.domain);
    if (reviewerExtensionsForJob) return reviewerExtensionsForJob(job, plan);
    return [createClaimReviewerExtension({ ...config.surreal,
      applicationId: plan.applicationId, contextId: plan.contextId,
      scopeId: plan.scopeId, allowedOrigin: origin(job.domain),
      evidenceRoot: config.browser.evidenceRoot, reviewJobId: job.jobId })];
  };
  const dynamic = createDynamicMapperExtension({
    templateExtensions: await buildReviewer(template), buildExtensions: buildReviewer,
    jobDoc: ReviewerJobDoc, extensionName: 'quest-review-only-dynamic',
  });
  const inspection = createGoalInventoryExtension(scoped.domains, inventoryReader);
  const registry = createRegistry();
  registry.install(dynamic);
  registry.install(inspection);
  const storageFile = config.reviewStorageFile ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'review-agent.sqlite');
  if (!storage) await mkdir(path.dirname(storageFile), { recursive: true });
  const context = BACKGROUND_CONTEXT;
  const harness = await Harness.open(storage ?? await openNodeSqliteStorage(storageFile),
    { models: providerModels, registry }, context);
  try {
    const root = await harness.root(context);
    const runId = await root.commit(async (tx) => {
      const state = await tx.doc(GoalRunDoc, root.id);
      if (state.status === 'running' && state.runId) {
        if (JSON.stringify(state.domains) !== JSON.stringify(scoped.domains)) {
          throw new Error('Another review-only goal is running');
        }
        return state.runId;
      }
      state.runId = 'quest_' + randomUUID().replaceAll('-', '').slice(0, 24);
      state.domains = scoped.domains; state.status = 'running';
      return state.runId;
    }, context);
    const goal = validateGoal(goalInput, undefined, {}, runId);
    const reviewer = createGoalReviewerCoordinatorExtension({
      goal, inventoryReader, scopeForDomain: async (domain) =>
        'mapping_scope:' + (await resolve(domain)).scopeId,
      reviewerExtension: dynamic, reviewerModel: model,
      reviewerInstructions: REVIEWER_INSTRUCTIONS,
      reviewerMaxTurns: config.reviewerMaxTurns ?? 8,
      maxReviewsPerGoal: config.maxReviewsPerGoal ?? 12,
    });
    registry.install(reviewer);
    await root.configure({ model, extensions: [inspection, reviewer],
      instructions: INSTRUCTIONS, maxTurns: config.reviewCoordinatorMaxTurns ?? 60 }, context);
    harness.resume();
    const reviewBudget = config.maxReviewsPerGoal ?? 12;
    if (!Number.isInteger(reviewBudget) || reviewBudget < 1 || reviewBudget > 100) {
      throw new Error('maxReviewsPerGoal must be an integer from 1 to 100');
    }
    const dispatches = async () => root.commit(async (tx) => {
      const state = await tx.doc(GoalDispatchDoc, root.id);
      return state.runId === goal.id ?
        Object.values(state.slices ?? {}).filter((item) => item.claimId)
          .map((item) => ({ claimId: String(item.claimId) })) : [];
    }, context);
    let answer = '';
    let status = 'done';
    let idleRounds = 0;
    let rounds = 0;
    for (; rounds < reviewBudget + 2; rounds++) {
      const prior = await dispatches();
      delegatedThisGoal = new Set(prior.map((item) => item.claimId));
      const pending = await Promise.all(goal.domains.map(inventoryReader));
      const eligible = pending.reduce((sum, item) => sum + item.reviewQueue.eligible, 0);
      if (!eligible || prior.length >= reviewBudget) break;
      const input = rounds === 0 ?
        JSON.stringify({ domains: goal.domains, existingEvidenceOnly: true,
          reviewBudget, eligible,
          priorityClaimIds: pending.flatMap((item) => item.reviewQueue.priorityClaimIds) }) :
        'Continue reviewing existing scoped candidates. ' +
          JSON.stringify({ domains: goal.domains, eligible, budgetRemaining: reviewBudget - prior.length,
            alreadyDelegatedClaimIds: [...delegatedThisGoal].sort(),
            priorityClaimIds: pending.flatMap((item) => item.reviewQueue.priorityClaimIds) }) +
          '. Inspect the scope, choose a different eligible claim, delegate independent review, ' +
          'and continue while budget and eligible candidates remain. No browser or mapper work.';
      const settled = await (await root.submit({ type: 'input', content: input,
        requestId: 'quest-review-only:' + goal.id + ':' + rounds }, context)).wait(context);
      status = settled.status;
      if (settled.status === 'done' && settled.type === 'input' && settled.answer) {
        answer = assistantText(await root.commit((tx) =>
          tx.entry(AssistantEntry, settled.answer), context));
      }
      if (status !== 'done') break;
      const after = await dispatches();
      delegatedThisGoal = new Set(after.map((item) => item.claimId));
      idleRounds = after.length > prior.length ? 0 : idleRounds + 1;
      if (idleRounds >= 2) break;
    }
    const inventories = await Promise.all(goal.domains.map(async (domain) =>
      ({ domain, inventory: await inventoryReader(domain) })));
    if (status === 'done') await root.commit(async (tx) => {
      const state = await tx.doc(GoalRunDoc, root.id);
      if (state.runId === goal.id) state.status = 'done';
    }, context);
    return { status, answer, runId: goal.id, rounds,
      reviewsDelegated: delegatedThisGoal.size,
      delegatedClaimIds: [...delegatedThisGoal].sort(),
      coordinatorConversationId: root.id, inventories };
  } finally { await harness.close(context); }
}

/**
 * Repeated fresh Pi goals over the same exact domains. Each child still performs
 * an independent evidence review. A claim dispatched without a recorded decision
 * is not immediately re-dispatched by the next goal in this sweep.
 */
export async function runReviewSweep(config, {
  runGoal = runReviewGoal, maxGoals = 4,
} = {}) {
  if (!Number.isInteger(maxGoals) || maxGoals < 1 || maxGoals > 20) {
    throw new Error('maxGoals must be an integer from 1 to 20');
  }
  const initiallyExcluded = new Set(config.reviewExcludedClaimIds ?? []);
  const excluded = new Set(initiallyExcluded);
  if (excluded.size > MAX_EXCLUSIONS || [...excluded].some((claimId) => !CLAIM.test(claimId))) {
    throw new Error('Invalid bounded review exclusion IDs');
  }
  const goals = [];
  let remainingEligible = null;
  let idle = 0;
  let status = 'budget_exhausted';
  for (let index = 0; index < maxGoals; index++) {
    const result = await runGoal({ ...config, reviewExcludedClaimIds: [...excluded] });
    const claimIds = result.delegatedClaimIds ?? [];
    if (!Array.isArray(claimIds) || claimIds.length !== (result.reviewsDelegated ?? 0) ||
        claimIds.some((claimId) => !CLAIM.test(claimId) || excluded.has(claimId)) ||
        new Set(claimIds).size !== claimIds.length) {
      throw new Error('Review goal returned an invalid dispatch ledger');
    }
    for (const claimId of claimIds) excluded.add(claimId);
    const inventories = result.inventories ?? [];
    if (!Array.isArray(inventories) || !inventories.length ||
        inventories.some((item) => !Number.isInteger(item.inventory?.reviewQueue?.eligible) ||
          item.inventory.reviewQueue.eligible < 0)) {
      throw new Error('Review goal returned no complete scoped queue');
    }
    remainingEligible = inventories.reduce((sum, item) =>
      sum + item.inventory.reviewQueue.eligible, 0);
    goals.push({ status: result.status, reviewsDelegated: claimIds.length,
      remainingEligible, runId: result.runId,
      queues: inventories.map((item) => ({ domain: item.domain,
        candidatesTotal: item.inventory.reviewQueue.candidatesTotal,
        allEligibleCount: item.inventory.reviewQueue.allEligibleCount,
        priorityEligible: item.inventory.reviewQueue.priorityEligible,
        previouslyDecided: item.inventory.reviewQueue.previouslyDecided,
        deferredFromPriorGoals: item.inventory.reviewQueue.deferredFromPriorGoals,
        delegatedThisGoal: item.inventory.reviewQueue.delegatedThisGoal })) });
    if (result.status !== 'done') { status = 'interrupted'; break; }
    if (!remainingEligible) { status = 'queue_exhausted_or_deferred'; break; }
    idle = claimIds.length ? 0 : idle + 1;
    if (idle >= 2) { status = 'stalled'; break; }
  }
  const lastQueues = goals.at(-1)?.queues ?? [];
  const deferredCandidateCount = lastQueues.reduce((sum, item) => sum +
    (item.deferredFromPriorGoals ?? 0) + (item.delegatedThisGoal ?? 0), 0);
  return { status, goals, dispatchesUnique: goals.reduce((n, goal) => n + goal.reviewsDelegated, 0),
    remainingEligible, deferredCandidateCount,
    dispatchedClaimIds: [...excluded].filter((claimId) =>
      !initiallyExcluded.has(claimId)).sort(),
    scope: 'scoped observed mapper candidate claims; dispatch is not an acceptance decision' };
}

async function main() {
  if (process.argv[2] !== '--domains' || !process.argv[3] ||
      ![4, 6].includes(process.argv.length) ||
      (process.argv.length === 6 && process.argv[4] !== '--max-goals')) {
    throw new Error('Usage: node review-only.mjs --domains host.example[,other.example] [--max-goals 1..20]');
  }
  const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
  const config = JSON.parse(await readFile(operatorPath, 'utf8'));
  config.surreal.password = config.surreal.password ??
    (config.surreal.passwordFile ? (await readFile(config.surreal.passwordFile, 'utf8')).trim() :
      process.env.QUEST_SURREAL_PASSWORD);
  config.goal = { domains: process.argv[3].split(',').map((item) => item.trim()).filter(Boolean) };
  const result = process.argv.length === 6 ?
    await runReviewSweep(config, { maxGoals: Number(process.argv[5]) }) :
    await runReviewGoal(config);
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!['done', 'queue_exhausted_or_deferred', 'budget_exhausted'].includes(result.status)) {
    process.exitCode = 1;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write('Quest review-only: ' + error.message + '\n');
    process.exitCode = 1; });
}
