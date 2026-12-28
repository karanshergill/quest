import { readFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { arr, obj, str } from "@earendil-works/pi-schema";
import {
  AssistantEntry,
  configure,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createBrowserExtension } from "./mapper-browser.mjs";
import { createInterceptorBrowserExtension } from "./mapper-interceptor.mjs";
import { createMapperExtension } from "./mapper-db.mjs";
import { createTransitionExtension } from "./mapper-transition.mjs";
import { createCaseProgressExtension } from "./mapper-case.mjs";

export const COORDINATOR_INSTRUCTIONS = `You are the Quest mapping coordinator.
Delegate bounded mapping work with delegate_mapping. The mapper owns browsing, captures,
database enrichment, and its evidence. You do not explore the target or write map records.
Read the mapper's report, distinguish candidate claims from active supported claims,
and report the exact unresolved cases, validation result, and next mapping slice.
Do not call the same job twice to obtain a more favorable answer.`;

export const MAPPER_INSTRUCTIONS = `You are the Quest mapper. Work only within the job's target,
account context, and case queue. First call read_map_context for the job's scope and case
queue, and use its existing states, claims, and gaps to choose the next bounded slice.
Treat raw definitions and candidate or withdrawn claims as unverified; only active
supported definitions in the matching account context count as mapped knowledge.
Definition standing alone does not prove a state in the current account context.
Do not browse or write until that read succeeds. Use the browser tools to observe the live
UI and save raw captures. Use list_scoped_links to discover visible navigation. Then use
record_map_presence to link captures, observations, states, and candidate claims in
SurrealDB. For an exercised UI action, capture a before observation, use interact_page,
capture an after observation, record both, and use record_map_ui_transition with its
verified receipt. The database tools check evidence bytes and mapping gaps. Never claim
a workflow transition from presence alone, or a durable outcome or at_rest from a single
capture. Do not invent unseen routes, roles, or populated states.
For each inventoried case actually observed, call record_map_case_progress with that
case's source ID and this job's recorded UI observation and interaction IDs. It moves
unvisited to observed_unmapped with typed evidence; it never reconciles the case or
accepts candidate claims. Leave unobserved cases unvisited and report the difference.
Report record IDs, evidence references, candidate versus active standing, unresolved cases,
check_map, and the next safe slice. Do not place credentials or personal values in the report.`;

function assistantText(entry) {
  const message = entry?.model?.[0];
  return message?.content
    ?.flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("") ?? "";
}

/**
 * Install this extension on the root conversation only. A mapper child inherits the
 * model but receives exactly mapperExtensions; it cannot call delegate_mapping.
 */
export function createCoordinatorExtension({
  mapperExtensions,
  mapperModel,
  mapperInstructions = MAPPER_INSTRUCTIONS,
  mapperMaxTurns = 40,
}) {
  if (!Array.isArray(mapperExtensions) || mapperExtensions.length === 0) {
    throw new Error("At least one mapper extension is required");
  }
  const delegate = defineTool({
    name: "delegate_mapping",
    description: "Spawn a dedicated Quest mapper to observe a bounded application slice and enrich SurrealDB. Return its report.",
    parameters: obj({
      jobId: str({ minLength: 1 }),
      target: str({ minLength: 1 }),
      scope: str({ minLength: 1 }),
      caseIds: arr(str({ minLength: 1 })),
    }),
    replay: "safe",
    execute: async (job, api, context) => {
      const childId = await api.commit(async (tx) => {
        const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
        if (existing) return existing.id;
        const child = await tx.createConversation({
          ownership: { kind: "task", taskId: api.taskId },
        });
        await configure(tx, child.id, {
          model: mapperModel,
          extensions: mapperExtensions,
          instructions: mapperInstructions,
          maxTurns: mapperMaxTurns,
        });
        return child.id;
      }, context);
      await api.details({ conversationId: childId }, context);
      const child = await api.conversation(childId, context);
      if (!child) throw new Error("Mapper child conversation was not found");
      const request = {
        type: "input",
        content: JSON.stringify(job),
        requestId: `quest-mapper:${api.taskId}`,
      };
      const settled = await (await child.submit(request, context)).wait(context);
      let report = "";
      if (settled.status === "done" && settled.type === "input" && settled.answer) {
        const entry = await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
        report = assistantText(entry);
      }
      return {
        output: [{
          type: "text",
          text: JSON.stringify({
            jobId: job.jobId,
            mapperConversationId: childId,
            status: settled.status,
            report,
          }),
        }],
      };
    },
  });
  return defineExtension({ name: "quest-coordinator", tools: [delegate] });
}

export function validateJob(job, browser) {
  if (!job || typeof job.id !== "string" || !job.id.trim()) throw new Error("job.id is required");
  if (!job.target || !job.scope || !Array.isArray(job.caseIds)) {
    throw new Error("job.target, job.scope, and job.caseIds are required");
  }
  const origin = new URL(job.target).origin;
  if (!browser?.allowedOrigins?.includes(origin)) {
    throw new Error(`Target origin ${origin} is not in browser.allowedOrigins`);
  }
  return { jobId: job.id, target: job.target, scope: job.scope, caseIds: job.caseIds };
}

export async function runMappingJob(config, { models } = {}) {
  const context = BACKGROUND_CONTEXT;
  const job = validateJob(config.job, config.browser);
  const providerModels = models ?? await ModelRuntime.create();
  const mapperModel = config.model ?? { provider: "openai", modelId: process.env.QUEST_MODEL_ID };
  if (!mapperModel?.provider || !mapperModel?.modelId) throw new Error("A model is required");
  const browser = config.browser.interceptor
    ? createInterceptorBrowserExtension({ ...config.browser, jobId: job.jobId })
    : createBrowserExtension(config.browser);
  const mappingConfig = {
    ...config.surreal,
    jobId: job.jobId,
    caseIds: job.caseIds,
    evidenceRoot: config.browser.evidenceRoot,
    allowedOrigin: new URL(job.target).origin,
    requireManifest: Boolean(config.browser.interceptor),
  };
  const db = createMapperExtension(mappingConfig);
  const transition = createTransitionExtension(mappingConfig);
  const caseProgress = createCaseProgressExtension(mappingConfig);
  const coordinator = createCoordinatorExtension({
    mapperExtensions: [browser, db, transition, caseProgress],
    mapperModel,
    mapperMaxTurns: config.mapperMaxTurns ?? 40,
  });
  const registry = createRegistry();
  registry.install(browser);
  registry.install(db);
  registry.install(transition);
  registry.install(caseProgress);
  registry.install(coordinator);
  const storageFile = config.storageFile
    ?? path.join(homedir(), ".local", "share", "quest-harness", "agent.sqlite");
  await mkdir(path.dirname(storageFile), { recursive: true });
  const harness = await Harness.open(
    await openNodeSqliteStorage(storageFile),
    { models: providerModels, registry },
    context,
  );
  try {
    const root = await harness.root(context);
    await root.configure({
      model: mapperModel,
      extensions: [coordinator],
      instructions: COORDINATOR_INSTRUCTIONS,
      maxTurns: config.coordinatorMaxTurns ?? 12,
    }, context);
    harness.resume();
    const input = `Map this bounded job. Call delegate_mapping once with exactly these arguments,
then review the mapper report and give the user its coverage, evidence, and open gaps:
${JSON.stringify(job)}`;
    const settled = await (await root.submit({
      type: "input",
      content: input,
      requestId: `quest-job:${job.jobId}`,
    }, context)).wait(context);
    let answer = "";
    if (settled.status === "done" && settled.type === "input" && settled.answer) {
      answer = assistantText(await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context));
    }
    return { status: settled.status, answer, coordinatorConversationId: root.id };
  } finally {
    await harness.close(context);
  }
}

async function main() {
  const configPath = process.argv[2];
  if (!configPath) throw new Error("Usage: node coordinator.mjs /path/to/job.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  if (config.surreal?.passwordFile && !config.surreal.password) {
    config.surreal.password = (await readFile(config.surreal.passwordFile, "utf8")).trim();
  }
  if (!config.surreal?.password && process.env.QUEST_SURREAL_PASSWORD) {
    config.surreal.password = process.env.QUEST_SURREAL_PASSWORD;
  }
  const result = await runMappingJob(config);
  process.stdout.write(JSON.stringify(result) + "\n");
  if (result.status !== "done") process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`Quest coordinator: ${error.message}\n`);
    process.exitCode = 1;
  });
}
