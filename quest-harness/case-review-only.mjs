import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { obj, str } from '@earendil-works/pi-schema';
import { AssistantEntry, configure, createRegistry, defineExtension, defineTool,
  Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { GoalRunDoc, GoalDispatchDoc, ReviewerJobDoc, validateGoal } from './coordinator.mjs';
import { createDynamicMapperExtension } from './mapper-dynamic.mjs';
import { resolveDomainScope } from './mapper-bootstrap.mjs';
import { inspectPresenceCase, createPresenceCaseReviewExtension } from './case-reconcile.mjs';
import { inspectCaseContract, createCaseContractReviewExtension } from './case-contract.mjs';
import { readCaseSplitQueue, createCaseSplitReviewExtension } from './case-split.mjs';

const SIMPLE = /^[a-z][a-z0-9_]{0,79}$/;
const SOURCE = /^[a-z0-9][a-z0-9._-]{0,159}$/;
const safeReason = (value) => {
  const prefix = String(value ?? '').split(':')[0];
  return /^[a-z][a-z0-9_]{0,79}$/.test(prefix) ? prefix : 'other_blocker';
};
const ROOT_INSTRUCTIONS = `You are the Quest browser-free case-review coordinator. Call
inspect_case_review_queue. Delegate only an eligible caseSourceId to one
independent child at a time. Reinspect after each delegation. Eligibility means
the structural evidence is available; it is not semantic approval. Report
reconciled cases, inconclusive cases, and all remaining cases. You have no
browser, mapper, capture, or direct database mutation tools. Do not infer app
completeness from a narrow presence case or from check_map.`;
const CHILD_INSTRUCTIONS = `You independently review one existing scoped case.
Call inspect_presence_case for exactly the delegated caseSourceId. Compare
the case label, accepted claim's state definition, and verified visible
snapshot. Reconcile only if the case precisely means that this one state
was visible in this one recorded context. Quote concrete visible text and
give a narrow statement beginning "Observed presence of ". A route, tab,
workflow, permission, saved result, or absence of an item is not established
by a single presence capture. If the case name implies an action or broader
outcome, report inconclusive and do not call reconcile_presence_case.
No browser, mapper, or claim-acceptance tools are available. Never invent
evidence. Report only IDs and narrow conclusions, no personal values.`;
const CONTRACT_ROOT_INSTRUCTIONS = `You coordinate independent review of proposed
black-box case contracts. Call inspect_case_review_queue. Delegate one eligible
case at a time to a separate Pi reviewer, then reinspect. Eligibility certifies
structure and artifact hashes, not semantic meaning. Report accepted, declined,
inconclusive, and remaining cases. No browser, mapper, capture, claim acceptance,
or direct database mutation tools. Do not infer whole-app completeness.`;
const CONTRACT_CHILD_INSTRUCTIONS = `You independently review one proposed scoped
case contract. Call inspect_case_contract for exactly the delegated caseSourceId.
Compare the inventory label and proposal title/boundary to every verified visible
state, screenshot/snapshot digest, performed UI action receipt, before/after
capture, and independently active claim. If a label implies an outcome beyond
the evidence, use record_case_contract_decision with declined or inconclusive.
Accept only the exact states/actions visible in this one recorded actor context.
Provide concrete visible quote from each observation, all exact claim/evidence
IDs and action receipt IDs. Describe the narrow observed UI sequence. Never
assert permissions, persisted results, unseen branches, or application-wide
completeness. No browser or mapper tools are available. Do not invent evidence.`;
const SPLIT_ROOT_INSTRUCTIONS = `You coordinate browser-free partition review. Call inspect_case_review_queue, then delegate_split_case_review for one exact eligible parent at a time. A queue row is only a lead. Child verifies every byte and may leave it open. Report splits and blockers. No browser, mapper, claim acceptance, or reconciliation tools. A split does not prove app completeness.`;
const SPLIT_CHILD_INSTRUCTIONS = `You independently review one aggregate case. Call inspect_case_split with the delegated caseSourceId as parentSourceId. Review every evidence ID, the verified artifact fingerprint, prior case review IDs, and suggested path/residual assignments. If a complete narrow partition is justified, call record_case_split with exact reviewedEvidenceIds and expectedArtifactFingerprint, narrow generic child labels, and a concrete reason of at least forty characters. Include each performed action once, share endpoint observations only when needed, and keep residual evidence explicitly open. If blocked or uncertain, report the blocker without a write. Do not infer outcomes, permissions, or persistence. No browser or mapper tools.`;
const id = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? id(value.id) : String(value);
function assistantText(entry) {
  return entry?.model?.[0]?.content
    ?.flatMap((part) => part.type === 'text' ? [part.text] : []).join('') ?? '';
}
async function scopedSql(config, body) {
  const endpoint = new URL('sql', (config.url ?? 'http://127.0.0.1:8000').replace(/\/?$/, '/'));
  const response = await (config.fetchImpl ?? fetch)(endpoint, { method: 'POST', headers: {
    Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
    'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body });
  if (!response.ok) throw new Error('SurrealDB case queue HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.some((row) => row.status !== 'OK') ||
      !Array.isArray(rows[0]?.result)) throw new Error('SurrealDB case queue rejected');
  return rows[0].result;
}
/** Read-only structural eligibility. No case status is changed here. */
export async function readPresenceCaseQueue(config, domain, plan, {
  inspectCase = inspectPresenceCase,
} = {}) {
  if (!SIMPLE.test(plan.applicationId ?? '') || !SIMPLE.test(plan.scopeId ?? '') ||
      !SIMPLE.test(plan.contextId ?? '')) throw new Error('Invalid exact domain scope');
  const origin = 'https://' + domain;
  const caseConfig = { ...config, applicationId: plan.applicationId,
    contextId: plan.contextId, scopeId: plan.scopeId, allowedOrigin: origin };
  const rows = await scopedSql(config, 'SELECT id, source_id, status FROM coverage_case WHERE application = application:' +
    plan.applicationId + ' AND scope = mapping_scope:' + plan.scopeId +
    ' ORDER BY source_id LIMIT 1001;');
  if (rows.length > 1000) throw new Error('Case queue is truncated');
  const eligible = [], blockers = {}, blockedCases = [];
  let observed = 0, inspectionFailures = 0;
  for (const item of rows) {
    if (item.status !== 'observed_unmapped') continue;
    observed++;
    if (!SOURCE.test(item.source_id ?? '')) throw new Error('Unsafe scoped case source ID');
    let result;
    try { result = await inspectCase(caseConfig, item.source_id); }
    catch {
      inspectionFailures++;
      result = { eligible: false, blockers: ['input_inspection_failed'] };
    }
    if (result.eligible) eligible.push({ caseSourceId: item.source_id, caseId: result.caseId });
    else {
      const codes = [...new Set((result.blockers?.length ? result.blockers :
        ['unknown_blocker']).map(safeReason))].sort();
      if (codes.includes('inspection_unavailable')) inspectionFailures++;
      blockedCases.push({ caseSourceId: item.source_id, caseId: id(item.id),
        blockers: codes });
      for (const code of codes) blockers[code] = (blockers[code] ?? 0) + 1;
    }
  }
  return { domain, casesTotal: rows.length, observedUnmapped: observed,
    eligible, blockedCounts: blockers, blockedCases,
    scannedComplete: inspectionFailures === 0, inspectionFailures,
    reviewScope: 'single observed state presence only' };
}
export async function readCaseContractQueue(config, domain, plan, {
  inspectCase = inspectCaseContract,
} = {}) {
  const result = await readPresenceCaseQueue(config, domain, plan, { inspectCase });
  return { ...result, reviewScope: 'exact proposed visible states and UI actions only' };
}
export function createCaseReviewCoordinatorExtension({ goal, queueReader,
  caseReviewExtension, model, maxCasesPerGoal = 4, maxTurns = 10,
  reviewMode = 'presence' }) {
  if (!caseReviewExtension || !model || typeof queueReader !== 'function' ||
      !Number.isInteger(maxCasesPerGoal) || maxCasesPerGoal < 1 || maxCasesPerGoal > 20) {
    throw new Error('Bounded independent case reviewer and queue are required');
  }
  const inspect = defineTool({ name: 'inspect_case_review_queue', replay: 'safe',
    description: 'Read scoped structural case eligibility and blocker counts; does not certify semantic truth.',
    parameters: obj({}),
    execute: async (_args) => ({ output: [{ type: 'text',
      text: JSON.stringify(await Promise.all(goal.domains.map(queueReader))) }] }),
  });
  if (!['presence', 'contract', 'split'].includes(reviewMode)) throw new Error('Unknown case review mode');
  const delegate = defineTool({ name: reviewMode === 'split' ?
    'delegate_split_case_review' : reviewMode === 'contract' ?
    'delegate_case_contract_review' : 'delegate_presence_case_review', replay: 'safe',
    description: reviewMode === 'split' ?
      'Spawn one independent browser-free reviewer for aggregate evidence partition.' :
      reviewMode === 'contract' ?
      'Spawn one independent child to review an exact proposed case contract. No browser or mapper.' :
      'Spawn one independent child for a narrowly eligible single-presence case. No browser or mapper.',
    parameters: obj({ domain: str(), caseSourceId: str() }),
    execute: async (args, api, context) => {
      if (!goal.domains.includes(args.domain) || !SOURCE.test(args.caseSourceId)) {
        throw new Error('Case is outside the exact domain goal');
      }
      const queue = await queueReader(args.domain);
      if (!queue.eligible.some((item) => item.caseSourceId === args.caseSourceId)) {
        throw new Error('Case is not currently eligible for narrow review');
      }
      const key = 'case-review:' + args.domain + ':' + args.caseSourceId;
      const jobId = goal.id + '.case_' + createHash('sha256').update(key).digest('hex').slice(0, 20);
      const job = { jobId, domain: args.domain, caseSourceId: args.caseSourceId,
        target: 'https://' + args.domain + '/', caseIds: [args.caseSourceId] };
      await api.commit(async (tx) => {
        const state = await tx.doc(GoalDispatchDoc, api.conversationId);
        if (state.runId !== goal.id) { state.runId = goal.id; state.slices = {}; }
        const prior = state.slices[key];
        if (prior && prior.taskId !== api.taskId) throw new Error('Case already delegated in this goal');
        const count = Object.keys(state.slices).filter((item) => item.startsWith('case-review:')).length;
        if (!prior && count >= maxCasesPerGoal) throw new Error('Case review budget reached');
        state.slices[key] = { taskId: api.taskId, domain: args.domain,
          caseSourceId: args.caseSourceId, jobId };
      }, context);
      const childId = await api.commit(async (tx) => {
        const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
        if (existing) return existing.id;
        const child = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } });
        (await tx.doc(ReviewerJobDoc, child.id)).job = job;
        await configure(tx, child.id, { model, extensions: [caseReviewExtension],
          instructions: reviewMode === 'split' ? SPLIT_CHILD_INSTRUCTIONS :
            reviewMode === 'contract' ? CONTRACT_CHILD_INSTRUCTIONS : CHILD_INSTRUCTIONS, maxTurns });
        return child.id;
      }, context);
      await api.details({ conversationId: childId }, context);
      const child = await api.conversation(childId, context);
      if (!child) throw new Error('Independent case reviewer conversation is missing');
      const settled = await (await child.submit({ type: 'input', content: JSON.stringify(job),
        requestId: 'quest-case-review:' + api.taskId }, context)).wait(context);
      let report = '';
      if (settled.status === 'done' && settled.type === 'input' && settled.answer) {
        report = assistantText(await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context));
      }
      return { output: [{ type: 'text', text: JSON.stringify({
        jobId, caseSourceId: args.caseSourceId, status: settled.status,
        reviewerConversationId: childId, report }) }] };
    },
  });
  return defineExtension({ name: 'quest-case-review-coordinator', tools: [inspect, delegate] });
}
/** Root Pi coordinates bounded independent case reviews over stored evidence only. */
export async function runCaseReviewGoal(config, {
  models, storage, resolveScope = resolveDomainScope,
  readQueue = readPresenceCaseQueue, reviewerExtensionsForJob,
  reviewMode = 'presence',
} = {}) {
  if (!['presence', 'contract', 'split'].includes(reviewMode)) throw new Error('Unknown case review mode');
  const goalInput = config.goal ?? { domains: config.domains };
  const scoped = validateGoal(goalInput, undefined);
  if (!config.surreal || !path.isAbsolute(config.browser?.evidenceRoot ?? '')) {
    throw new Error('Private SurrealDB settings and absolute evidenceRoot are required');
  }
  const providerModels = models ?? await ModelRuntime.create();
  const model = config.model ?? { provider: 'openai-codex', modelId: process.env.QUEST_MODEL_ID };
  if (!model?.provider || !model?.modelId) throw new Error('A model is required');
  const budget = config.maxCasesPerReviewGoal ?? 4;
  if (!Number.isInteger(budget) || budget < 1 || budget > 20) {
    throw new Error('maxCasesPerReviewGoal must be 1–20');
  }
  const resolve = (domain) => resolveScope({ ...config.surreal,
    allowedOrigins: ['https://' + domain] }, domain);
  const plans = new Map(await Promise.all(scoped.domains.map(async (domain) => {
    const plan = await resolve(domain);
    if (plan.bootstrapNeeded) throw new Error('No existing exact domain scope for case review');
    return [domain, plan];
  })));
  let delegatedThisGoal = new Set();
  const queueReader = async (domain) => {
    if (!plans.has(domain)) throw new Error('Domain is outside the exact goal');
    const queue = await readQueue({ ...config.surreal, evidenceRoot: config.browser.evidenceRoot },
      domain, plans.get(domain));
    return { ...queue, eligible: queue.eligible.filter((item) =>
      !delegatedThisGoal.has(domain + '/' + item.caseSourceId)),
      delegatedThisGoal: [...delegatedThisGoal].filter((key) => key.startsWith(domain + '/')).length };
  };
  const template = { jobId: reviewMode === 'split' ?
    'quest_' + '0'.repeat(24) + '.case_' + '0'.repeat(20) : 'quest_template',
    domain: scoped.domains[0], target: 'https://' + scoped.domains[0] + '/',
    caseSourceId: 'template', caseIds: [] };
  const buildReviewer = async (job) => {
    const plan = plans.get(job.domain);
    if (!plan) throw new Error('Reviewer job domain is outside scope');
    if (reviewerExtensionsForJob) return reviewerExtensionsForJob(job, plan);
    const reviewConfig = { ...config.surreal,
      applicationId: plan.applicationId, contextId: plan.contextId,
      scopeId: plan.scopeId, allowedOrigin: 'https://' + job.domain,
      evidenceRoot: config.browser.evidenceRoot, delegatedCaseSourceId: job.caseSourceId,
      reviewJobId: job.jobId };
    return [reviewMode === 'split' ?
      createCaseSplitReviewExtension({ ...reviewConfig,
        delegatedParentSourceId: job.caseSourceId }) :
      reviewMode === 'contract' ? createCaseContractReviewExtension(reviewConfig) :
      createPresenceCaseReviewExtension(reviewConfig)];
  };
  const dynamic = createDynamicMapperExtension({
    templateExtensions: await buildReviewer(template), buildExtensions: buildReviewer,
    jobDoc: ReviewerJobDoc, extensionName: 'quest-case-review-dynamic' });
  const registry = createRegistry();
  registry.install(dynamic);
  const storageFile = config.caseReviewStorageFile ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'case-review-agent.sqlite');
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
          throw new Error('Another case review goal is running');
        }
        return state.runId;
      }
      state.runId = 'quest_' + randomUUID().replaceAll('-', '').slice(0, 24);
      state.domains = scoped.domains; state.status = 'running';
      return state.runId;
    }, context);
    const goal = validateGoal(goalInput, undefined, {}, runId);
    const coordinator = createCaseReviewCoordinatorExtension({
      goal, queueReader, caseReviewExtension: dynamic, model,
      maxCasesPerGoal: budget, maxTurns: config.caseReviewerMaxTurns ?? 10,
      reviewMode });
    registry.install(coordinator);
    await root.configure({ model, extensions: [coordinator],
      instructions: reviewMode === 'split' ? SPLIT_ROOT_INSTRUCTIONS :
        reviewMode === 'contract' ? CONTRACT_ROOT_INSTRUCTIONS : ROOT_INSTRUCTIONS,
      maxTurns: config.caseReviewCoordinatorMaxTurns ?? 60 }, context);
    harness.resume();
    const dispatches = async () => root.commit(async (tx) => {
      const state = await tx.doc(GoalDispatchDoc, root.id);
      return state.runId === goal.id ?
        Object.values(state.slices ?? {}).filter((item) => item.caseSourceId)
          .map((item) => ({ domain: String(item.domain),
            caseSourceId: String(item.caseSourceId) })) : [];
    }, context);
    let status = 'done', answer = '', idle = 0, rounds = 0;
    for (; rounds < budget + 2; rounds++) {
      const before = await dispatches();
      delegatedThisGoal = new Set(before.map((item) => item.domain + '/' + item.caseSourceId));
      const queues = await Promise.all(goal.domains.map(queueReader));
      const available = queues.reduce((n, queue) => n + queue.eligible.length, 0);
      if (!available || before.length >= budget) break;
      const content = rounds === 0 ?
        JSON.stringify({ domains: goal.domains, existingEvidenceOnly: true,
          caseReviewBudget: budget, eligible: available }) :
        'Continue independent review of existing scoped cases. ' +
          JSON.stringify({ domains: goal.domains, available,
            budgetRemaining: budget - before.length }) +
          '. Inspect the queue and delegate a different eligible case. No browser.';
      const settled = await (await root.submit({ type: 'input', content,
        requestId: 'quest-case-review-only:' + goal.id + ':' + rounds }, context)).wait(context);
      status = settled.status;
      if (settled.status === 'done' && settled.type === 'input' && settled.answer) {
        answer = assistantText(await root.commit((tx) =>
          tx.entry(AssistantEntry, settled.answer), context));
      }
      if (status !== 'done') break;
      const after = await dispatches();
      delegatedThisGoal = new Set(after.map((item) => item.domain + '/' + item.caseSourceId));
      idle = after.length > before.length ? 0 : idle + 1;
      if (idle >= 2) break;
    }
    const queues = await Promise.all(goal.domains.map(queueReader));
    if (status === 'done') await root.commit(async (tx) => {
      const state = await tx.doc(GoalRunDoc, root.id);
      if (state.runId === goal.id) state.status = 'done';
    }, context);
    return { status, answer, runId: goal.id, rounds,
      reviewsDelegated: delegatedThisGoal.size,
      coordinatorConversationId: root.id, queues };
  } finally { await harness.close(context); }
}
/** Domain-only browser-free partition review; every child remains open. */
export async function runCaseSplitGoal(config, options = {}) {
  return runCaseReviewGoal({ ...config,
    maxCasesPerReviewGoal: config.maxCasesPerSplitGoal ?? 4,
    caseReviewerMaxTurns: config.caseSplitReviewerMaxTurns ?? 8,
    caseReviewStorageFile: config.caseSplitStorageFile ??
      path.join(homedir(), '.local', 'share', 'quest-harness', 'case-split-agent.sqlite'),
  }, { ...options, reviewMode: 'split',
    readQueue: options.readQueue ?? readCaseSplitQueue });
}
/** Default pilot path: independently review mapper-proposed multi-evidence cases. */
export async function runContractReviewGoal(config, options = {}) {
  return runCaseReviewGoal(config, {
    ...options, reviewMode: 'contract',
    readQueue: options.readQueue ?? readCaseContractQueue,
  });
}
async function main() {
  if (process.argv[2] !== '--domains' || !process.argv[3] || process.argv.length !== 4) {
    throw new Error('Usage: node case-review-only.mjs --domains host.example[,other.example]');
  }
  const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
  const config = JSON.parse(await readFile(operatorPath, 'utf8'));
  config.surreal.password = config.surreal.password ??
    (config.surreal.passwordFile ? (await readFile(config.surreal.passwordFile, 'utf8')).trim() :
      process.env.QUEST_SURREAL_PASSWORD);
  config.goal = { domains: process.argv[3].split(',').map((item) => item.trim()).filter(Boolean) };
  const result = await runContractReviewGoal(config);
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status !== 'done') process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write('Quest case-review-only: ' + error.message + '\n');
    process.exitCode = 1; });
}


