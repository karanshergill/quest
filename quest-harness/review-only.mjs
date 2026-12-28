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

const INSTRUCTIONS = 'You are the Quest browser-free review coordinator. First call ' +
  'inspect_mapping_scope. Choose only eligible candidateClaimIds. Delegate bounded ' +
  'independent claim reviews and inspect after each. Report accepted, declined, ' +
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

function assistantText(entry) {
  return entry?.model?.[0]?.content
    ?.flatMap((part) => part.type === 'text' ? [part.text] : []).join('') ?? '';
}

/** Assess only existing scoped evidence; no browser or mapper extension is installed. */
export async function runReviewGoal(config, {
  models, storage, resolveScope = resolveDomainScope,
  readInventory = readScopeInventory, readDecisions = priorDecisions,
  reviewerExtensionsForJob,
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
  let delegatedThisGoal = new Set();
  const inventoryReader = async (domain) => {
    const plan = await resolve(domain);
    const inventory = await readInventory({ ...config.surreal,
      applicationId: plan.applicationId, contextId: plan.contextId,
      scopeId: plan.scopeId, allowedOrigin: origin(domain) });
    const decided = config.reviewRetryDecisions ? new Set() :
      await readDecisions(config.surreal, plan.applicationId, plan.scopeId);
    const candidates = inventory.claimStanding?.candidateClaimIds ?? [];
    const eligible = candidates.filter((claimId) =>
      !decided.has(claimId) && !delegatedThisGoal.has(claimId));
    return { ...inventory, claimStanding: { ...inventory.claimStanding,
      candidateClaimIds: eligible },
      reviewQueue: { eligible: eligible.length,
        previouslyDecided: candidates.filter((claimId) => decided.has(claimId)).length,
        delegatedThisGoal: candidates.filter((claimId) => delegatedThisGoal.has(claimId)).length,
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
          reviewBudget, eligible }) :
        'Continue reviewing existing scoped candidates. ' +
          JSON.stringify({ domains: goal.domains, eligible, budgetRemaining: reviewBudget - prior.length,
            alreadyDelegatedClaimIds: [...delegatedThisGoal].sort() }) +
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
      coordinatorConversationId: root.id, inventories };
  } finally { await harness.close(context); }
}

async function main() {
  if (process.argv[2] !== '--domains' || !process.argv[3] || process.argv.length !== 4) {
    throw new Error('Usage: node review-only.mjs --domains host.example[,other.example]');
  }
  const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
  const config = JSON.parse(await readFile(operatorPath, 'utf8'));
  config.surreal.password = config.surreal.password ??
    (config.surreal.passwordFile ? (await readFile(config.surreal.passwordFile, 'utf8')).trim() :
      process.env.QUEST_SURREAL_PASSWORD);
  config.goal = { domains: process.argv[3].split(',').map((item) => item.trim()).filter(Boolean) };
  const result = await runReviewGoal(config);
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status !== 'done') process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write('Quest review-only: ' + error.message + '\n');
    process.exitCode = 1; });
}
