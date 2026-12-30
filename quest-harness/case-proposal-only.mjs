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
import { readCaseContractInputs, createCaseContractProposalExtension } from './case-contract.mjs';

const SIMPLE = /^[a-z][a-z0-9_]{0,79}$/;
const SOURCE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const OBS = /^ui_observation:[a-z][a-z0-9_]{0,79}$/;
const ACTION = /^interaction_occurrence:[a-z][a-z0-9_]{0,79}$/;
const ROOT_INSTRUCTIONS = [
  'You are the Quest browser-free case proposal coordinator.',
  'Call inspect_case_proposal_queue. Choose only exact eligible caseSourceIds',
  'from the scoped queue. Delegate one case at a time, then reinspect.',
  'Eligibility says the existing evidence forms one verifiable path; it does',
  'not approve the case label or accept claims. Report proposals, blockers,',
  'and the remaining queue. You have no browser, capture, claim acceptance,',
  'case reconciliation, or direct database write tools.',
].join(' ');
const CHILD_INSTRUCTIONS = [
  'You are a bounded Quest case proposal child. You receive one exact',
  'caseSourceId. Call read_case_contract_inputs for it. If proposalFeasible',
  'is false or a required verified quote, ID, receipt, or ordering is absent,',
  'report blockers and do not write. Otherwise use suggestedOrder and every',
  'case evidence ID to call propose_case_contract once. State only the listed',
  'visible states and performed UI actions in this recorded account context.',
  'Copy exact state/action/claim/evidence IDs and verified suggestedQuote.',
  'Do not infer persistence, permission, unseen steps, or business outcomes.',
  'A proposal is not claim review, reconciliation, or application completeness.',
  'You have no browser or other map-write tools; report IDs without private values.',
].join(' ');

const id = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? id(value.id) : String(value);
const safeReason = (value) => {
  const prefix = String(value ?? '').split(':')[0];
  return /^[a-z][a-z0-9_]{0,79}$/.test(prefix) ? prefix : 'other_blocker';
};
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
  if (!response.ok) throw new Error('SurrealDB proposal queue HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.length !== 2 ||
      rows.some((row) => row.status !== 'OK' || !Array.isArray(row.result))) {
    throw new Error('Scoped proposal queue was rejected');
  }
  return rows.map((row) => row.result);
}

/** Exact-domain read of existing evidence; root receives IDs and aggregate blockers only. */
export async function readCaseProposalQueue(config, domain, plan, {
  inspectInputs = readCaseContractInputs,
} = {}) {
  if (!SIMPLE.test(plan.applicationId ?? '') || !SIMPLE.test(plan.scopeId ?? '') ||
      !SIMPLE.test(plan.contextId ?? '')) throw new Error('Invalid exact domain scope');
  const app = 'application:' + plan.applicationId;
  const scope = 'mapping_scope:' + plan.scopeId;
  const [cases, contracts] = await scopedSql(config, [
    'SELECT id, source_id, status, evidence_refs, map_records, contract_ref FROM coverage_case WHERE application = ' +
      app + ' AND scope = ' + scope + ' ORDER BY source_id LIMIT 1001',
    'SELECT source_id FROM quest_case_contract WHERE application = ' +
      app + ' AND scope = ' + scope + ' LIMIT 1001',
  ].join(';\n') + ';');
  if (cases.length > 1000 || contracts.length > 1000) {
    throw new Error('Scoped case proposal queue is truncated');
  }
  const proposed = new Set(contracts.map((row) => row.source_id));
  const eligible = [], blockedCounts = {}, blockedCases = [];
  let observedUnmapped = 0, inspectionFailures = 0;
  const blocked = (item, reasons) => {
    const codes = [...new Set(reasons.map(safeReason))].sort();
    for (const code of codes) blockedCounts[code] = (blockedCounts[code] ?? 0) + 1;
    blockedCases.push({ caseSourceId: item.source_id, caseId: id(item.id),
      blockers: codes });
  };
  for (const item of cases) {
    if (item.status !== 'observed_unmapped') continue;
    observedUnmapped++;
    if (!SOURCE.test(item.source_id ?? '')) throw new Error('Unsafe scoped case source ID');
    if (item.contract_ref || proposed.has(item.source_id)) {
      blocked(item, ['already_proposed']); continue;
    }
    if ((item.map_records ?? []).length) { blocked(item, ['case_already_mapped']); continue; }
    const refs = (item.evidence_refs ?? []).map(id);
    const observationCount = refs.filter((ref) => OBS.test(ref)).length;
    const actionCount = refs.filter((ref) => ACTION.test(ref)).length;
    if (!refs.length || observationCount + actionCount !== refs.length ||
        new Set(refs).size !== refs.length) {
      blocked(item, ['case_evidence_shape_invalid']); continue;
    }
    if (observationCount > 12 || actionCount > 8 ||
        actionCount !== observationCount - 1) {
      blocked(item, ['evidence_not_one_state_action_path']); continue;
    }
    let inputs;
    try {
      inputs = await inspectInputs({
        ...config, applicationId: plan.applicationId, contextId: plan.contextId,
        scopeId: plan.scopeId, allowedOrigin: 'https://' + domain,
        evidenceRoot: config.evidenceRoot, jobId: 'quest_proposal_queue',
        caseIds: [item.source_id],
      }, item.source_id);
    } catch {
      inspectionFailures++;
      blocked(item, ['input_inspection_failed']);
      continue;
    }
    if (!inputs.proposalFeasible) {
      if (inputs.claimInspectionIssues?.some((issue) =>
          issue.reason === 'inspection_unavailable')) inspectionFailures++;
      blocked(item, inputs.blockers?.length ? inputs.blockers : ['unknown_blocker']);
      continue;
    }
    if (inputs.caseId !== id(item.id) || inputs.caseSourceId !== item.source_id ||
        (inputs.evidenceIds ?? []).length !== refs.length ||
        !inputs.evidenceCounts || inputs.evidenceCounts.observations !== observationCount ||
        inputs.evidenceCounts.actions !== actionCount) {
      inspectionFailures++;
      blocked(item, ['input_case_mismatch']);
      continue;
    }
    eligible.push({ caseSourceId: item.source_id, caseId: inputs.caseId,
      evidenceCount: inputs.evidenceIds.length,
      stateCount: inputs.evidenceCounts.observations,
      actionCount: inputs.evidenceCounts.actions });
  }
  eligible.sort((a, b) => a.evidenceCount - b.evidenceCount ||
    a.caseSourceId.localeCompare(b.caseSourceId));
  blockedCases.sort((a, b) => a.caseSourceId.localeCompare(b.caseSourceId));
  return { domain, casesTotal: cases.length, observedUnmapped,
    eligible, blockedCounts, blockedCases, scannedComplete: inspectionFailures === 0,
    inspectionFailures, reviewScope: 'proposal of one exact stored UI path only' };
}

export function createCaseProposalCoordinatorExtension({
  goal, queueReader, proposalExtension, model,
  maxProposalsPerGoal = 4, maxTurns = 8,
}) {
  if (!proposalExtension || !model || typeof queueReader !== 'function' ||
      !Number.isInteger(maxProposalsPerGoal) || maxProposalsPerGoal < 1 ||
      maxProposalsPerGoal > 20) {
    throw new Error('Bounded proposal child, model and scoped queue are required');
  }
  const inspect = defineTool({ name: 'inspect_case_proposal_queue', replay: 'safe',
    description: 'Read exact-domain feasible proposal case IDs and aggregate blockers.',
    parameters: obj({}),
    execute: async () => ({ output: [{ type: 'text',
      text: JSON.stringify(await Promise.all(goal.domains.map(queueReader))) }] }),
  });
  const delegate = defineTool({ name: 'delegate_case_proposal', replay: 'safe',
    description: 'Spawn an isolated browser-free mapper proposal child for one eligible exact case.',
    parameters: obj({ domain: str(), caseSourceId: str() }),
    execute: async (args, api, context) => {
      if (!goal.domains.includes(args.domain) || !SOURCE.test(args.caseSourceId)) {
        throw new Error('Case is outside the exact domain goal');
      }
      const queue = await queueReader(args.domain);
      if (!queue.eligible.some((item) => item.caseSourceId === args.caseSourceId)) {
        throw new Error('Case is not currently eligible for a stored-evidence proposal');
      }
      const key = 'proposal:' + args.domain + ':' + args.caseSourceId;
      const jobId = goal.id + '.proposal_' +
        createHash('sha256').update(key).digest('hex').slice(0, 20);
      const job = { jobId, domain: args.domain, caseSourceId: args.caseSourceId,
        target: 'https://' + args.domain + '/', caseIds: [args.caseSourceId] };
      await api.commit(async (tx) => {
        const state = await tx.doc(GoalDispatchDoc, api.conversationId);
        if (state.runId !== goal.id) { state.runId = goal.id; state.slices = {}; }
        const prior = state.slices[key];
        if (prior && prior.taskId !== api.taskId) {
          throw new Error('Case was already delegated in this proposal goal');
        }
        const count = Object.keys(state.slices).filter((item) => item.startsWith('proposal:')).length;
        if (!prior && count >= maxProposalsPerGoal) {
          throw new Error('Case proposal budget reached');
        }
        state.slices[key] = { taskId: api.taskId, domain: args.domain,
          caseSourceId: args.caseSourceId, jobId };
      }, context);
      const childId = await api.commit(async (tx) => {
        const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
        if (existing) return existing.id;
        const child = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } });
        (await tx.doc(ReviewerJobDoc, child.id)).job = job;
        await configure(tx, child.id, { model, extensions: [proposalExtension],
          instructions: CHILD_INSTRUCTIONS, maxTurns });
        return child.id;
      }, context);
      await api.details({ conversationId: childId }, context);
      const child = await api.conversation(childId, context);
      if (!child) throw new Error('Case proposal child conversation is missing');
      const settled = await (await child.submit({ type: 'input', content: JSON.stringify(job),
        requestId: 'quest-case-proposal:' + api.taskId }, context)).wait(context);
      let report = '';
      if (settled.status === 'done' && settled.type === 'input' && settled.answer) {
        report = assistantText(await api.commit((tx) =>
          tx.entry(AssistantEntry, settled.answer), context));
      }
      return { output: [{ type: 'text', text: JSON.stringify({
        jobId, caseSourceId: args.caseSourceId, status: settled.status,
        proposalConversationId: childId, report }) }] };
    },
  });
  return defineExtension({ name: 'quest-case-proposal-coordinator', tools: [inspect, delegate] });
}

/** Domain-only Pi coordination over verified stored evidence; no browser installed. */
export async function runCaseProposalGoal(config, {
  models, storage, resolveScope = resolveDomainScope,
  readQueue = readCaseProposalQueue, proposalExtensionsForJob,
} = {}) {
  const scoped = validateGoal(config.goal ?? { domains: config.domains }, undefined);
  if (!config.surreal || !path.isAbsolute(config.browser?.evidenceRoot ?? '')) {
    throw new Error('Private SurrealDB settings and absolute evidenceRoot are required');
  }
  const providerModels = models ?? await ModelRuntime.create();
  const model = config.model ?? { provider: 'openai-codex', modelId: process.env.QUEST_MODEL_ID };
  if (!model?.provider || !model?.modelId) throw new Error('A model is required');
  const budget = config.maxCasesPerProposalGoal ?? 4;
  if (!Number.isInteger(budget) || budget < 1 || budget > 20) {
    throw new Error('maxCasesPerProposalGoal must be 1–20');
  }
  const resolve = (domain) => resolveScope({ ...config.surreal,
    allowedOrigins: ['https://' + domain] }, domain);
  const plans = new Map(await Promise.all(scoped.domains.map(async (domain) => {
    const plan = await resolve(domain);
    if (plan.bootstrapNeeded) throw new Error('No exact domain scope for proposals');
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
  const template = { jobId: 'quest_template', domain: scoped.domains[0],
    target: 'https://' + scoped.domains[0] + '/', caseSourceId: 'template', caseIds: ['template'] };
  const buildProposal = async (job) => {
    const plan = plans.get(job.domain);
    if (!plan) throw new Error('Proposal job domain is outside scope');
    if (proposalExtensionsForJob) return proposalExtensionsForJob(job, plan);
    return [createCaseContractProposalExtension({ ...config.surreal,
      applicationId: plan.applicationId, contextId: plan.contextId,
      scopeId: plan.scopeId, allowedOrigin: 'https://' + job.domain,
      evidenceRoot: config.browser.evidenceRoot, jobId: job.jobId,
      caseIds: job.caseIds })];
  };
  const dynamic = createDynamicMapperExtension({
    templateExtensions: await buildProposal(template), buildExtensions: buildProposal,
    jobDoc: ReviewerJobDoc, extensionName: 'quest-case-proposal-dynamic' });
  const registry = createRegistry();
  registry.install(dynamic);
  const storageFile = config.caseProposalStorageFile ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'case-proposal-agent.sqlite');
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
          throw new Error('Another case proposal goal is running');
        }
        return state.runId;
      }
      state.runId = 'quest_' + randomUUID().replaceAll('-', '').slice(0, 24);
      state.domains = scoped.domains; state.status = 'running';
      return state.runId;
    }, context);
    const goal = validateGoal(config.goal ?? { domains: config.domains }, undefined, {}, runId);
    const coordinator = createCaseProposalCoordinatorExtension({
      goal, queueReader, proposalExtension: dynamic, model,
      maxProposalsPerGoal: budget, maxTurns: config.caseProposalChildMaxTurns ?? 8 });
    registry.install(coordinator);
    await root.configure({ model, extensions: [coordinator],
      instructions: ROOT_INSTRUCTIONS,
      maxTurns: config.caseProposalCoordinatorMaxTurns ?? 60 }, context);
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
          proposalBudget: budget, eligible: available }) :
        'Continue proposing only exact feasible existing cases. ' +
          JSON.stringify({ domains: goal.domains, available,
            budgetRemaining: budget - before.length }) +
          '. Inspect the scoped proposal queue and delegate a different eligible case. No browser.';
      const settled = await (await root.submit({ type: 'input', content,
        requestId: 'quest-case-proposal:' + goal.id + ':' + rounds }, context)).wait(context);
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
      proposalsDelegated: delegatedThisGoal.size,
      coordinatorConversationId: root.id, queues };
  } finally { await harness.close(context); }
}

async function main() {
  if (process.argv[2] !== '--domains' || !process.argv[3] || process.argv.length !== 4) {
    throw new Error('Usage: node case-proposal-only.mjs --domains host.example[,other.example]');
  }
  const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
  const config = JSON.parse(await readFile(operatorPath, 'utf8'));
  config.surreal.password = config.surreal.password ??
    (config.surreal.passwordFile ? (await readFile(config.surreal.passwordFile, 'utf8')).trim() :
      process.env.QUEST_SURREAL_PASSWORD);
  config.goal = { domains: process.argv[3].split(',').map((item) => item.trim()).filter(Boolean) };
  const result = await runCaseProposalGoal(config);
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status !== 'done') process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write('Quest case proposals: ' + error.message + '\n');
    process.exitCode = 1;
  });
}

