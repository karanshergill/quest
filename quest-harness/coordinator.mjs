import { readFile, mkdir } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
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
  defineDoc,
  defineExtension,
  defineTool,
  Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createBrowserExtension } from "./mapper-browser.mjs";
import { createInterceptorBrowserExtension, inspectInterceptorReadiness,
  BrowserReadinessError } from "./mapper-interceptor.mjs";
import { createMapperExtension } from "./mapper-db.mjs";
import { createFeatureProposalExtension } from "./mapper-feature.mjs";
import { createTransitionExtension } from "./mapper-transition.mjs";
import { createCaseProgressExtension } from "./mapper-case.mjs";
import { createCaseContractProposalExtension } from "./case-contract.mjs";
import { deriveCaseFollowups } from "./case-followups.mjs";
import { createGoalInventoryExtension, readScopeInventory,
  readPendingIdleProofs } from "./scope-inventory.mjs";
import { createGoalStatePageExtension, readRecordedStatePage, readRecordedState } from "./state-page.mjs";
import { createDynamicMapperExtension, MapperJobDoc } from "./mapper-dynamic.mjs";
import { createBootstrapExtension, resolveDomainScope } from "./mapper-bootstrap.mjs";
import { createClaimReviewerExtension } from "./mapper-review.mjs";
import { createCaidoEvidenceExtension } from "./caido-phase.mjs";
import { readVerifiedControlPage } from "./control-page.mjs";
import { MAPPER_DEPTH_INSTRUCTIONS } from "./mapper-depth-policy.mjs";
import { assessCampaignStop } from "./campaign-stop.mjs";

export const COORDINATOR_INSTRUCTIONS = `You are the Quest mapping coordinator.
Delegate bounded mapping work with delegate_mapping. The mapper owns browsing, captures,
database enrichment, and its evidence. You do not explore the target or write map records.
Read the mapper's report, distinguish candidate claims from active supported claims,
and report the exact unresolved cases, validation result, and next mapping slice.
Do not call the same job twice to obtain a more favorable answer.`;

export const GOAL_COORDINATOR_INSTRUCTIONS = `You are the main Quest application-map coordinator.
You receive only exact in-scope domains. You own the plan.
First call inspect_mapping_scope. If the inventory is absent, delegate a discovery slice
with an empty case queue and empty focusKeys to bootstrap it from browser evidence,
then inspect again. The inventory is not a complete denominator by itself. Inspect the
frontier and gaps.byKind: distinct observed route and tab states, which have linked case evidence,
and unlinked observations and interactions. Treat unsettled states and unclassified
occurrences as separate mapper/evidence-processing leads; waiting-for-review
claims belong to independent review and cannot be closed by repeated browser
captures alone. An unsettled state needs a timed no-action recapture or a verified
actionless transition. An occurrence needs a certain reviewed semantic instance
link, never a candidate-only relation. For an unsettled state, delegate a
focused mapper slice: it can record presence on both captures and call
verify_idle_page for a bounded five-second no-action proof. Independently
review both presence claims, then call delegate_idle_confirmation with the
exact proof package reported by the
source child. Its browser-free child calls confirm_map_idle after checking
both claims are active. Candidate claims do not authorize
at_rest. After independent review, call inspect_pending_idle_proofs for
the domain with pageToken=start and follow every nextCursor. This read-only
queue recovers prior-job proof packages after a durable restart; use each
exact package once with delegate_idle_confirmation. A source_incomplete
queue or unverified proof is a blocker, never proof of settled state.
If moreStates is true, call
inspect_state_page for that domain with pageToken=start and follow each nextCursor
to inspect all recorded route and tab keys in the frozen snapshot. Newer captures
are deferred until the next page sequence. A source_incomplete page is an
explicit coverage blocker, never an empty frontier. For a state shown only on
a later page, inspect_control_page for that exact observed key when its visible
control leads are needed; the first inventory page omits those routes. Choose up to three focusKeys from that
read-only frontier for each delegated slice; the mapper must independently revisit
and capture them. Use an empty case queue for discovery of states or action branches
that lack a specific case, or bounded caseIds to revisit existing cases. Always pass
focusKeys, even when empty. Do not invent a path, control, account, or case from a
domain name or from an old checklist. After each mapper report, inspect_mapping_scope
again and compare case status, evidence count, claim standing, distinct state coverage,
and unlinked evidence. Check checkMap.problems for bounded rule and record IDs. For a
problem with focusKeys derived from scoped observations, choose an observed key and
delegate a fresh mapper revisit to collect direct support; ask the mapper to inspect
the exact existing definition and the missing value before proposing a new narrow
claim. A problem without an observed focus key is a blocker to explain, not a route
to invent. Do not repair a database value by inference or accept a claim yourself.
Reinspect the integrity result after a changed slice and avoid repeating a no-progress
repair. Diagnostic prose and semantic labels are intentionally absent from this read.
Inspect the verified control frontier and ambiguous same-route
actions too: route/tab case coverage does not exhaust the controls visible on a page.
Choose focusKeys from observed states with unresolved control leads or ambiguous
actions. These are leads, not proof of safe action or completed effect. When a route
has moreControls, use inspect_control_page(domain, routeKey, pageToken='start'),
then delegate_control_page with its exact pageToken and a unique sliceId. Follow
nextCursor to later verified control pages, inspecting the scope after each slice.
The cursor freezes scoped evidence at its cutoff. New captures are deferred: finish
that bounded page sequence, then start a new snapshot only if needed. Restart only
when evidence within the frozen snapshot changes or the scope changes; report any
deferred-newer or truncated source window. Never call the first twelve controls
complete; a receipt-attributed attemptedControlKey is evidence of
an attempt only, while unattributed actions remain separate inconclusive leads.
Do not rely only on the mapper's prose.
The mapper owns browser discovery, actions, captures, and database enrichment. You have
read-only scope inspection and delegation, not browser or map-write tools. Choose unique
slice IDs. Do not repeat a no-progress slice merely to seek a different answer.
Continue across the reachable application, including branches absent from the old map.
Stop only when each distinct observed state has a case with linked evidence and each
meaningful unlinked action or visible control lead was attempted or has a specific
blocker, and the mapper has checked visible navigation and controls for further
branches. A broad navigation
case does not represent every tab or detail state under its destination; compare the
caseSourceIds and linked evidence to that specific state. Historical raw
observations may remain unlinked when an equivalent state or action was captured and
linked later; explain those residuals rather than looping without progress. A zero
check_map result is integrity, not completeness; observed_unmapped and candidate claims
remain unresolved. If the state or control frontier is truncated, has more states or controls,
has captures with no parsed controls, or has verification failures, state that this read-only frontier is incomplete and do not claim complete application coverage. Report the inventory
denominator, distinct state coverage, raw and
linked evidence counts, claim standing, exact unresolved cases and residual frontier,
and what a fresh reviewer can and cannot infer. Report verified control leads
separately from accepted claims and case status. The machine stop assessment
distinguishes current-context mapper leads, reviewer backlog, other map work,
and incomplete source windows. If it is not exhausted, report the finite
reason per remaining category rather than asserting a completed map.
Interleave bounded independent reviews with mapping when accepted presence or
navigation claims can unlock case reconciliation, feature placement, or verified
idle confirmation. Choose reviewQueue.candidateClaimIds from the inspected scope.
This queue includes direct observed candidates not yet linked to a coverage case;
it does not accept them. After each review, inspect the scope again. A failed or
inconclusive review remains candidate; do not retry it in this goal. Report
accepted and remaining candidates.
When observed_unmapped cases remain, call inspect_case_followups once for each
domain. This exact read-only queue distinguishes proposals, independent claim and
contract reviews, split review, evidence repair, and prior decisions. A damaged
capture, missing safe quote, or negative review is not fixed by sending the same
case ID to a mapper for an appended capture. Report it as a verified successor or
reviewed revision need while retaining the original decision and evidence.`;

export const CONTROL_FOCUS_INSTRUCTIONS = `This goal follows a mapping round with
no new recorded UI action evidence while verified control leads remain. After
inspect_mapping_scope, inspect_control_page for an observed route. Follow the
cursor past attempted or disabled controls. Choose one page with a visible,
enabled, unattempted control whose effect can be explored safely; call
delegate_control_page with that exact inspected page token and a unique sliceId.
The child must first verify the live element and either capture a before,
action receipt and after observation, or report a specific reason it could not
attempt that control. A tool result of "done", a fresh observation alone, or
a candidate claim is not action evidence. Do not repeat a page with no
recorded action merely to seek a better answer. If every inspected lead is
unavailable, disabled, requires private values, or risks a final external or
irreversible effect, report the exact keys and reason categories. Do not
invent a path, interact blindly, or claim the application is complete.`;

export const REVIEWER_INSTRUCTIONS = `You are an independent Quest evidence reviewer.
You receive one candidate claim ID and a domain. Call inspect_claim_evidence to read
the exact linked occurrence, verified artifact bytes, visible snapshot excerpts and,
for navigation, the before/action/after receipt. Inspect every observation preview
and its definition before deciding. Only accept when the narrow existence, visible
UI navigation, or feature-to-screen assertion is directly supported. For a feature
candidate, the visible anchor must name the capability and the independently active
presence must identify the screen; a route prefix or generic page title alone is not
enough. Supply one concrete visible quote per observation, all reviewed evidence IDs,
and a reason that names the supported fact.
If an artifact is missing a digest, a preview omits the needed fact, or the UI change
is ambiguous, leave the claim candidate. For a verified semantic mismatch, call
record_review_decision with outcome declined. For an incomplete or ambiguous
review, call it with outcome inconclusive. Give a concrete reason; the tool binds
exact same-context evidence and never promotes a claim. A claim may lack
coverage-case linkage; review its direct verified capture without treating
review as reconciliation of that case. Report the decision ID. Do not infer
account identity, permissions, persistence, hidden effects, or business outcomes.
You have no browser or mapper authoring tools. Report the claim ID, decision and
evidence IDs without credentials or personal values.`;

export const PROXY_INSTRUCTIONS = `You are a Quest proxy evidence collector. Receive one exact domain and call
collect_proxy_evidence once. Report the aggregate status, scanned/eligible/verified
counts, skipped/truncated reasons and any availability blocker. Caido history is
not attributed to the signed-in browser, and transport metadata does not prove
UI behavior, permission, persistence, or business outcome. Do not browse,
replay, send requests, or claim application completeness.`;

export const IDLE_CONFIRM_INSTRUCTIONS = `You are a browser-free Quest idle-proof confirmation child.
You receive one immutable idleConfirmation package for one exact domain and scope.
Call confirm_map_idle once with its sourceJobId, idleId, beforeSourceId,
afterSourceId, stateId, idleProofPath and idleProofSha256. The database tool
verifies the original job's capture manifests, proof digest, same scoped
context, timed no-action stability, and independently active presence claims.
If any check fails, report the exact finite error code without trying other
records. Do not browse, author another map statement, or infer a durable
business outcome. Report IDs and proof digest, without personal values.`;

export const CaidoJobDoc = defineDoc({
  kind: 'quest.caido-job', version: 1, scope: 'conversation', history: 'latest',
  fork: 'initial', checkpointWhen: () => false,
  initial: () => ({ job: null }),
});

export const ReviewerJobDoc = defineDoc({
  kind: 'quest.reviewer-job', version: 1, scope: 'conversation', history: 'latest',
  fork: 'initial', checkpointWhen: () => false,
  initial: () => ({ job: null }),
});

export const MAPPER_INSTRUCTIONS = `You are the Quest mapper. Work only within the delegated
domain, observation context, and case queue. For a map slice, first call read_map_context
and use its existing states, claims, and gaps. For a discover slice in an empty scope,
call list_scoped_pages to find in-scope entry candidates, observe a reachable entry page,
then call bootstrap_domain_scope with
that same-job captureSourceId. Register only cases actually seen in verified captures,
then read_map_context. That discovery bootstrap is the sole exception to reading map
context before browsing or writing; do not infer cases from the domain name alone.
Use the delegated sliceId as a prefix for every new sourceId and interactionId so that
another mapper child can use distinct evidence under this goal. If mode is discover and
there is no inventory, bootstrap from actual browser evidence. Do not invent unseen cases.
If the job has focusStates, treat their route/tab keys and prior source IDs as leads,
not proof. For a simple route/tab key, navigate within the delegated target origin
with observe_page. A key containing :path_ is deliberately opaque; navigate to its
safe entryRoute, discover the actual descendant from visible links or controls, and
never use the opaque key as a literal URL. Capture fresh same-job evidence and confirm
the visible UI before registering or progressing a case. The unlinkedInteractionSourceIds and controlLeads are hints from prior verified
captures to inspect live controls and before/after effects, never proof of an
action. Ambiguous same-route actions require a fresh before/after comparison;
a route remaining unchanged does not prove the click had no effect. Distinguish each
visited route/tab, modal, detail, empty/list state, and meaningful action branch when
the captures support it. Register a separate stable case for a distinct observed state
or branch when the existing caseSourceIds do not represent it. Use semantic slugs without
personal values. A map slice can register a newly discovered case, but only an empty
case-queue discovery slice can progress its own registered case in that job; otherwise
leave it unvisited for a later bounded slice.
Treat raw definitions and candidate or withdrawn claims as unverified; only active
supported definitions in the matching account context count as mapped knowledge.
Definition standing alone does not prove a state in the current account context.
For a map slice, do not browse or write until that read succeeds. Use the browser tools to observe the live
UI and save raw captures. Use list_scoped_links for visible navigation and
query_scoped_elements for controls, tabs, menus, and forms that links omit. After a
before capture, use the returned short-lived element refs for interact_page. Then use
record_map_presence to link captures, observations, states, and candidate claims in
SurrealDB. For an exercised UI action, capture a before observation, use interact_page,
capture an after observation, record both, and use record_map_ui_transition with its
verified receipt. The database tools check evidence bytes and mapping gaps. After an independently
active presence claim is available, use read_feature_opportunities for a screen and
propose_feature_screen only when a generic visible heading or navigation anchor
supports a named user capability and purpose. Reuse a feature across screens when
the observed UI supports it; never create one feature per screen by default. The
feature relation remains a candidate until independent review. Never claim a
workflow transition from presence alone, or a durable outcome or at_rest from a single
capture. Do not invent unseen routes, roles, or populated states.
For a focused unsettled state, record presence from a before capture, then use
verify_idle_page to obtain a timed five-second no-action proof and an after
capture. Record presence for that after capture using the same screen and
state definition. Report sourceJobId (this jobId), idleId, beforeSourceId,
afterSourceId, stateId, idleProofPath, idleProofSha256, and both returned
presence claim IDs so the root can schedule independent review and later
browser-free confirmation. If proof or a matching capture is unavailable,
report that specific blocker; never set at_rest from candidate claims.
Link both observations to a scoped case through case progress where their
evidence fits, so the independent reviewer can inspect both case-linked
claims. If a case cannot represent them without broadening its assertion,
report the review-linkage blocker and keep the state gap open.
For each delegated unvisited case or case registered from this discovery job's verified
capture, call record_map_case_progress with its source ID and this job's recorded UI
observation and interaction IDs. A discovery slice has an empty delegated queue; only
cases it registered from its own verified captures can progress in that job. Case progress moves
unvisited to observed_unmapped with typed evidence; it never reconciles the case or
accepts candidate claims. For an observed case already delegated by caseIds, call
propose_case_contract when its exact linked evidence forms a narrow observed path:
list every state observation, definition, claim, visible quote, and every performed
action receipt, definition, claim, and before/after observation in order. A single
state contract asserts visible presence only. A proposal is neither review nor
reconciliation; independent browser-free reviewers check it after claim review.
Leave unobserved cases unvisited and report the difference.
Report record IDs, evidence references, candidate versus active standing, unresolved cases,
check_map, and the next safe slice. Do not place credentials or personal values in the report.` +
  '\n' + MAPPER_DEPTH_INSTRUCTIONS;

function assistantText(entry) {
  const message = entry?.model?.[0];
  return message?.content
    ?.flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("") ?? "";
}

export const GoalRunDoc = defineDoc({
  kind: 'quest.goal-run', version: 1, scope: 'conversation', history: 'latest',
  fork: 'initial', checkpointWhen: () => false,
  initial: () => ({ runId: null, domains: [], status: 'none' }),
});

export const GoalDispatchDoc = defineDoc({
  kind: 'quest.goal-dispatch', version: 1, scope: 'conversation', history: 'latest',
  fork: 'initial', checkpointWhen: () => false,
  initial: () => ({ runId: null, slices: {} }),
});

async function dispatchMapper(job, api, context, {
  mapperExtensions, mapperModel, mapperInstructions, mapperMaxTurns, durableJob = false, jobDoc = null, kind = 'mapper',
}) {
  const childId = await api.commit(async (tx) => {
    const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
    if (existing) return existing.id;
    const child = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
    if (durableJob || jobDoc) (await tx.doc(jobDoc ?? MapperJobDoc, child.id)).job = job;
    await configure(tx, child.id, {
      model: mapperModel, extensions: mapperExtensions,
      instructions: mapperInstructions, maxTurns: mapperMaxTurns,
    });
    return child.id;
  }, context);
  await api.details({ conversationId: childId }, context);
  const child = await api.conversation(childId, context);
  if (!child) throw new Error("Mapper child conversation was not found");
  const settled = await (await child.submit({
    type: "input", content: JSON.stringify(job), requestId: `quest-mapper:${api.taskId}`,
  }, context)).wait(context);
  let report = "";
  if (settled.status === "done" && settled.type === "input" && settled.answer) {
    const entry = await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
    report = assistantText(entry);
  }
  return {
    output: [{ type: "text", text: JSON.stringify({
      jobId: job.jobId, sliceId: job.sliceId ?? null, claimId: job.claimId ?? null,
      [kind + 'ConversationId']: childId,
      status: settled.status, report,
    }) }],
  };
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
    execute: async (job, api, context) => dispatchMapper(job, api, context, {
      mapperExtensions, mapperModel, mapperInstructions, mapperMaxTurns,
    }),
  });
  return defineExtension({ name: "quest-coordinator", tools: [delegate] });
}

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SLICE = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export function validateGoal(goal, browser, surreal = {}, runId) {
  if (!Array.isArray(goal?.domains) || !goal.domains.length || goal.domains.length > 20) {
    throw new Error('goal.domains must contain one to 20 exact domains or subdomains');
  }
  const domains = [...new Set(goal.domains.map((value) => String(value).toLowerCase()))];
  if (domains.some((domain) => !DOMAIN.test(domain))) throw new Error('Goal contains an invalid domain');
  const origins = domains.map((domain) => `https://${domain}`);
  for (const origin of origins) {
    if (browser?.allowedOrigins && !browser.allowedOrigins.includes(origin)) {
      throw new Error(`Origin ${origin} is outside browser scope`);
    }
  }
  const scope = surreal.scopeId ? `mapping_scope:${surreal.scopeId}` : undefined;
  const context = surreal.contextId ? `observation_context:${surreal.contextId}` : undefined;
  const goalId = runId ?? `quest_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  if (!/^[a-z0-9][a-z0-9._-]{0,49}$/.test(goalId)) throw new Error('runId is invalid or too long');
  return { id: goalId, domains, origins, scope, context };
}

/** Exact scoped case routing is read-only and never changes review eligibility. */
export function createGoalCaseFollowupExtension(goal, reader) {
  if (!goal?.domains || typeof reader !== "function") {
    throw new Error("Scoped case follow-up reader is required");
  }
  const inspect = defineTool({
    name: "inspect_case_followups", replay: "safe",
    description: "Read exact case proposal/review blockers and bounded route hints; no write or acceptance.",
    parameters: obj({ domain: str({ minLength: 1 }) }),
    execute: async ({ domain }) => {
      if (!goal.domains.includes(domain)) throw new Error("Domain is outside the declared goal");
      return { output: [{ type: "text", text: JSON.stringify(await reader(domain)) }] };
    },
  });
  return defineExtension({ name: "quest-case-followups", tools: [inspect] });
}

/** Root's only write-capable path is task-owned delegation to a child mapper. */
export function createGoalCoordinatorExtension({
  goal, inventoryReader, scopeForDomain, mapperExtension, mapperModel, stateReader,
  mapperInstructions = MAPPER_INSTRUCTIONS, mapperMaxTurns = 50,
  maxCasesPerSlice = 4, maxFocusStatesPerSlice = 3,
}) {
  const delegate = defineTool({
    name: 'delegate_mapping',
    description: 'Deploy a mapper child for a bounded slice. Choose focusKeys only from the inspected evidence frontier; use empty caseIds for discovery.',
    parameters: obj({ sliceId: str({ minLength: 1 }), domain: str({ minLength: 1 }),
      caseIds: arr(str({ minLength: 1 })), focusKeys: arr(str({ minLength: 1 })) }),
    replay: 'safe',
    execute: async (args, api, context) => {
      if (!SLICE.test(args.sliceId)) throw new Error('sliceId must be a short stable slug');
      if (!goal.domains.includes(args.domain)) throw new Error('Domain is outside the declared goal');
      if (args.caseIds.length > maxCasesPerSlice || new Set(args.caseIds).size !== args.caseIds.length) {
        throw new Error(`Choose at most ${maxCasesPerSlice} distinct cases per slice`);
      }
      if (args.focusKeys.length > maxFocusStatesPerSlice ||
          new Set(args.focusKeys).size !== args.focusKeys.length) {
        throw new Error(`Choose at most ${maxFocusStatesPerSlice} distinct frontier states per slice`);
      }
      const inventory = await inventoryReader(args.domain);
      const known = new Set(inventory.cases.filter((item) => item.status !== 'superseded')
        .map((item) => item.sourceId));
      for (const id of args.caseIds) if (!known.has(id)) throw new Error(`Case ${id} is absent from this scope`);
      const states = new Map((inventory.frontier?.states ?? []).map((item) => [item.key, item]));
      for (const key of args.focusKeys) {
        if (!key.startsWith('/') || key.startsWith('//') || key.length > 200) {
          throw new Error('Invalid scoped focus state key');
        }
        if (!states.has(key) && stateReader) {
          const observed = await stateReader(args.domain, key);
          if (observed) states.set(key, observed);
        }
        if (!states.has(key)) throw new Error('Focus is absent from current scoped observations');
      }
      const focusStates = args.focusKeys.map((key) => {
        const state = states.get(key);
        const entryRoute = state.entryRoute;
        if (typeof entryRoute !== 'string' || !entryRoute.startsWith('/') ||
            entryRoute.startsWith('//') || entryRoute.includes(':path_')) {
          throw new Error(`Focus ${key} has no safe entry route`);
        }
        const unlinkedObservations = (inventory.frontier?.unlinkedObservations?.sample ?? [])
          .filter((item) => item.key === key).slice(0, 5).map((item) => item.sourceId);
        const unlinkedInteractions = (inventory.frontier?.unlinkedInteractions?.sample ?? [])
          .filter((item) => item.beforeKey === key || item.afterKey === key)
          .slice(0, 5).map((item) => item.sourceId);
        const controls = (inventory.frontier?.controls?.routes ?? [])
          .find((item) => item.key === key)?.controls ?? [];
        const ambiguousActions = (inventory.frontier?.controls?.ambiguousInteractions ?? [])
          .filter((item) => item.routeKey === key).slice(0, 5)
          .map((item) => ({ evidenceId: item.evidenceId, action: item.action,
            snapshotChanged: item.snapshotChanged }));
        return { key: state.key, route: state.route, entryRoute, tab: state.tab,
          observations: state.observations, linkedObservations: state.linkedObservations,
          caseSourceIds: state.caseSourceIds,
          unlinkedObservationSourceIds: unlinkedObservations,
          unlinkedInteractionSourceIds: unlinkedInteractions,
          controlLeads: controls.slice(0, 12).map((item) => ({ key: item.key,
            role: item.role, label: item.label, disabled: item.disabled,
            riskHint: item.riskHint, evidenceIds: item.evidenceIds })),
          ambiguousActions };
      });
      const jobId = `${goal.id}.${args.sliceId}`;
      if (jobId.length > 95) throw new Error('Derived mapper job ID is too long');
      const scope = scopeForDomain ? await scopeForDomain(args.domain) : goal.scope;
      if (!scope) throw new Error('The domain has no resolved mapping scope');
      const job = { jobId, sliceId: args.sliceId, domain: args.domain,
        target: `https://${args.domain}/`, scope,
        caseIds: args.caseIds, focusStates,
        mode: args.caseIds.length ? 'map' : 'discover' };
      await api.commit(async (tx) => {
        const state = await tx.doc(GoalDispatchDoc, api.conversationId);
        if (state.runId !== goal.id) { state.runId = goal.id; state.slices = {}; }
        const previous = state.slices[args.sliceId];
        if (previous && previous.taskId !== api.taskId) {
          throw new Error(`sliceId ${args.sliceId} has already been delegated in this goal`);
        }
        state.slices[args.sliceId] = {
          taskId: api.taskId, domain: args.domain, caseIds: args.caseIds,
          focusKeys: args.focusKeys, jobId,
        };
      }, context);
      return dispatchMapper(job, api, context, {
        mapperExtensions: [mapperExtension], mapperModel, mapperInstructions,
        mapperMaxTurns, durableJob: true,
      });
    },
  });
  return defineExtension({ name: 'quest-goal-coordinator', tools: [delegate] });
}

/** Root delegates a proof from a prior mapper job to a browser-free DB child. */
export function createGoalIdleConfirmationExtension({
  goal, inventoryReader, scopeForDomain, idleExtension, model, evidenceRoot,
  maxConfirmationsPerGoal = 12, maxTurns = 8,
}) {
  if (!idleExtension || !model || typeof inventoryReader !== 'function' ||
      !path.isAbsolute(evidenceRoot ?? '') ||
      !Number.isInteger(maxConfirmationsPerGoal) || maxConfirmationsPerGoal < 1 ||
      maxConfirmationsPerGoal > 100) {
    throw new Error('Scoped idle confirmation child, evidence root and budget are required');
  }
  const sourceId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
  const sourceJob = /^[a-z0-9][a-z0-9._-]{0,94}$/;
  const claimId = /^claim:map_presence_[a-f0-9]{24}$/;
  const stateId = /^ui_state:[a-z][a-z0-9_]{0,79}$/;
  const digest = /^[a-f0-9]{64}$/;
  const delegate = defineTool({
    name: 'delegate_idle_confirmation',
    description: 'After independent review accepted both presence claims, deploy one browser-free child to verify an exact prior-job idle proof and confirm its state.',
    parameters: obj({ sliceId: str(), domain: str(),
      sourceJobId: str(), idleId: str(), beforeSourceId: str(),
      afterSourceId: str(), stateId: str(), idleProofPath: str(),
      idleProofSha256: str(), beforeClaimId: str(), afterClaimId: str() }),
    replay: 'safe',
    execute: async (args, api, context) => {
      const root = path.resolve(evidenceRoot);
      const proofPath = path.resolve(args.idleProofPath);
      const proofName = args.idleId + '.idle.json';
      const priorJobDir = 'job-' +
        createHash('sha256').update(args.sourceJobId).digest('hex').slice(0, 16);
      if (!SLICE.test(args.sliceId) || !goal.domains.includes(args.domain) ||
          !sourceJob.test(args.sourceJobId) || !sourceId.test(args.idleId) ||
          !sourceId.test(args.beforeSourceId) || !sourceId.test(args.afterSourceId) ||
          !stateId.test(args.stateId) || !digest.test(args.idleProofSha256) ||
          !claimId.test(args.beforeClaimId) || !claimId.test(args.afterClaimId) ||
          args.beforeClaimId === args.afterClaimId ||
          !path.isAbsolute(args.idleProofPath) ||
          ![path.join(root, proofName),
            path.join(root, priorJobDir, proofName)].includes(proofPath)) {
        throw new Error('Idle confirmation package is malformed or outside the evidence root');
      }
      const inventory = await inventoryReader(args.domain);
      if (inventory.bootstrapNeeded || !inventory.total) {
        throw new Error('The exact domain scope has no recorded map to confirm');
      }
      const scope = scopeForDomain ? await scopeForDomain(args.domain) : goal.scope;
      if (!scope) throw new Error('The domain has no resolved mapping scope');
      const key = 'idle:' + args.domain + ':' + args.sourceJobId + ':' + args.idleId;
      const jobId = goal.id + '.idle_' +
        createHash('sha256').update(key).digest('hex').slice(0, 20);
      const idleConfirmation = { sourceJobId: args.sourceJobId, idleId: args.idleId,
        beforeSourceId: args.beforeSourceId, afterSourceId: args.afterSourceId,
        stateId: args.stateId, idleProofPath: args.idleProofPath,
        idleProofSha256: args.idleProofSha256,
        beforeClaimId: args.beforeClaimId, afterClaimId: args.afterClaimId };
      const job = { jobId, domain: args.domain, target: 'https://' + args.domain + '/',
        scope, caseIds: [], mode: 'idle_confirmation', idleConfirmation };
      await api.commit(async (tx) => {
        const state = await tx.doc(GoalDispatchDoc, api.conversationId);
        if (state.runId !== goal.id) { state.runId = goal.id; state.slices = {}; }
        const previous = state.slices[key];
        if (previous && previous.taskId !== api.taskId) {
          throw new Error('Idle proof was already delegated in this goal');
        }
        const count = Object.keys(state.slices).filter((item) => item.startsWith('idle:')).length;
        if (!previous && count >= maxConfirmationsPerGoal) {
          throw new Error('Idle confirmation budget reached');
        }
        state.slices[key] = { taskId: api.taskId, domain: args.domain, jobId,
          sourceJobId: args.sourceJobId, idleId: args.idleId };
      }, context);
      return dispatchMapper(job, api, context, {
        mapperExtensions: [idleExtension], mapperModel: model,
        mapperInstructions: IDLE_CONFIRM_INSTRUCTIONS, mapperMaxTurns: maxTurns,
        durableJob: true, kind: 'idleConfirmation',
      });
    },
  });
  return defineExtension({ name: 'quest-goal-idle-confirmation', tools: [delegate] });
}

/** Root reads verified cursor pages and dispatches one bounded page to an isolated mapper. */
export function createGoalControlCoordinatorExtension({
  goal, inventoryReader, scopeForDomain, readPage, mapperExtension, mapperModel, stateReader,
  mapperInstructions = MAPPER_INSTRUCTIONS, mapperMaxTurns = 50,
  maxPagesPerGoal = 80,
}) {
  if (typeof readPage !== 'function' || typeof inventoryReader !== 'function') {
    throw new Error('A scoped control reader and inventory reader are required');
  }
  const checked = async (args) => {
    if (!goal.domains.includes(args.domain)) throw new Error('Domain is outside the declared goal');
    if (!args.routeKey.startsWith('/') || args.routeKey.startsWith('//') || args.routeKey.length > 200) {
      throw new Error('Control route key is invalid');
    }
    const inventory = await inventoryReader(args.domain);
    const state = (inventory.frontier?.states ?? []).find((item) => item.key === args.routeKey) ??
      (stateReader ? await stateReader(args.domain, args.routeKey) : null);
    if (!state) throw new Error('Control route is absent from current scoped observations');
    const page = await readPage(args.domain, args.routeKey, args.pageToken);
    return { inventory, state, page };
  };
  const inspect = defineTool({
    name: 'inspect_control_page',
    description: 'Read one bounded page of verified visible controls for an observed route. Start with pageToken=start, then use nextCursor. Read-only; controls are leads.',
    parameters: obj({ domain: str({ minLength: 1 }), routeKey: str({ minLength: 1 }),
      pageToken: str({ minLength: 1 }) }), replay: 'safe',
    execute: async (args) => ({ output: [{ type: 'text',
      text: JSON.stringify((await checked(args)).page) }] }),
  });
  const delegate = defineTool({
    name: 'delegate_control_page',
    description: 'Spawn an isolated mapper for one previously inspected verified control page. Use the exact pageToken returned by inspect_control_page.',
    parameters: obj({ sliceId: str({ minLength: 1 }), domain: str({ minLength: 1 }),
      routeKey: str({ minLength: 1 }), pageToken: str({ minLength: 1 }) }),
    replay: 'safe',
    execute: async (args, api, context) => {
      if (!SLICE.test(args.sliceId)) throw new Error('sliceId must be a short stable slug');
      const { inventory: beforeInventory, state, page } = await checked(args);
      if (page.status !== 'verified_leads' || !page.returned ||
          page.pageToken !== args.pageToken ||
          typeof page.snapshotCutoff !== 'string') {
        throw new Error('Inspect a current nonempty verified page before delegating it');
      }
      const entryRoute = state.entryRoute;
      if (typeof entryRoute !== 'string' || !entryRoute.startsWith('/') ||
          entryRoute.startsWith('//') || entryRoute.includes(':path_')) {
        throw new Error('Control route has no safe entry route');
      }
      const scope = scopeForDomain ? await scopeForDomain(args.domain) : goal.scope;
      if (!scope) throw new Error('Domain has no resolved mapping scope');
      const jobId = `${goal.id}.${args.sliceId}`;
      if (jobId.length > 95) throw new Error('Derived mapper job ID is too long');
      const pageKey = 'controlpage:' + args.domain + ':' + args.routeKey + ':' +
        createHash('sha256').update(args.pageToken).digest('hex').slice(0, 20);
      const focusStates = [{
        key: state.key, route: state.route, entryRoute, tab: state.tab,
        observations: state.observations, linkedObservations: state.linkedObservations,
        caseSourceIds: state.caseSourceIds,
        unlinkedObservationSourceIds: [], unlinkedInteractionSourceIds: [],
        controlLeads: page.controls, ambiguousActions: page.ambiguousActions,
        controlPage: { pageToken: page.pageToken, nextCursor: page.nextCursor,
          snapshotCutoff: page.snapshotCutoff, controlCount: page.controlCount,
          verification: page.verification },
      }];
      const job = { jobId, sliceId: args.sliceId, domain: args.domain,
        target: `https://${args.domain}/`, scope, caseIds: [],
        focusStates, mode: 'discover' };
      await api.commit(async (tx) => {
        const dispatch = await tx.doc(GoalDispatchDoc, api.conversationId);
        if (dispatch.runId !== goal.id) { dispatch.runId = goal.id; dispatch.slices = {}; }
        const previous = dispatch.slices[args.sliceId];
        if (previous && previous.taskId !== api.taskId) {
          throw new Error('sliceId was already delegated in this goal');
        }
        const priorPage = dispatch.slices[pageKey];
        if (priorPage && priorPage.taskId !== api.taskId) {
          throw new Error('This verified control page was already delegated in this goal');
        }
        const count = Object.keys(dispatch.slices).filter((key) => key.startsWith('controlpage:')).length;
        if (!priorPage && count >= maxPagesPerGoal) {
          throw new Error('Control page budget reached; report remaining verified pages');
        }
        dispatch.slices[args.sliceId] = { taskId: api.taskId, domain: args.domain,
          focusKeys: [args.routeKey], jobId, pageKey };
        dispatch.slices[pageKey] = { taskId: api.taskId, domain: args.domain, jobId };
      }, context);
      const child = await dispatchMapper(job, api, context, {
        mapperExtensions: [mapperExtension], mapperModel, mapperInstructions,
        mapperMaxTurns, durableJob: true,
      });
      const payload = JSON.parse(child.output[0].text);
      let actionOutcome = { status: 'verification_unavailable', newRecordedActions: null };
      try {
        const afterInventory = await inventoryReader(args.domain);
        const before = beforeInventory.frontier?.interactionsTotal ?? 0;
        const after = afterInventory.frontier?.interactionsTotal ?? 0;
        if (Number.isInteger(before) && Number.isInteger(after) && before >= 0 && after >= 0) {
          const delta = Math.max(0, after - before);
          actionOutcome = { status: delta > 0
            ? 'scoped_action_recorded_unattributed'
            : 'no_recorded_action_evidence',
            newRecordedActions: delta };
        }
      } catch { /* A failed read is never evidence of an attempt. */ }
      return { output: [{ type: 'text', text: JSON.stringify({
        ...payload,
        controlPageOutcome: {
          ...actionOutcome, routeKey: args.routeKey,
          selectedControlKeys: page.controls.map((item) => item.key),
          nextCursor: page.nextCursor,
          boundary: 'A scoped action count does not attribute a receipt to this page. ' +
            'Only a verified attemptedControlKey can do that. No action count is not a completed page.',
        },
      }) }] };
    },
  });
  return defineExtension({ name: 'quest-goal-control-coordinator',
    tools: [inspect, delegate] });
}

/** The coordinator dispatches candidates from a fresh scoped reader. */
export function createGoalReviewerCoordinatorExtension({
  goal, inventoryReader, scopeForDomain, reviewerExtension, reviewerModel,
  reviewerInstructions = REVIEWER_INSTRUCTIONS, reviewerMaxTurns = 8,
  maxReviewsPerGoal = 12,
}) {
  if (!reviewerExtension || !reviewerModel || typeof inventoryReader !== 'function') {
    throw new Error('Reviewer child, model and scoped inventory reader are required');
  }
  const review = defineTool({
    name: 'delegate_claim_review',
    description: 'Spawn an independent evidence reviewer for one scoped candidate observed claim. It has no browser or mapper tools.',
    parameters: obj({ domain: str({ minLength: 1 }), claimId: str({ minLength: 1 }) }),
    replay: 'safe',
    execute: async (args, api, context) => {
      if (!goal.domains.includes(args.domain)) throw new Error('Domain is outside the declared goal');
      if (!/^claim:map_(?:presence|transition|feature)_[a-f0-9]{24}$/.test(args.claimId)) {
        throw new Error('Only narrow mapper claims can be reviewed');
      }
      const inventory = await inventoryReader(args.domain);
      if (!(inventory.reviewQueue?.candidateClaimIds ?? inventory.claimStanding?.candidateClaimIds ?? []).includes(args.claimId)) {
        throw new Error('Claim is not a candidate in the current scoped review queue');
      }
      const scope = scopeForDomain ? await scopeForDomain(args.domain) : goal.scope;
      if (!scope) throw new Error('Domain has no resolved mapping scope');
      const key = 'review:' + args.domain + ':' + args.claimId;
      const jobId = goal.id + '.review_' +
        createHash('sha256').update(key).digest('hex').slice(0, 20);
      const job = { jobId, domain: args.domain, claimId: args.claimId,
        target: `https://${args.domain}/`, scope, caseIds: [] };
      await api.commit(async (tx) => {
        const state = await tx.doc(GoalDispatchDoc, api.conversationId);
        if (state.runId !== goal.id) { state.runId = goal.id; state.slices = {}; }
        const previous = state.slices[key];
        if (previous && previous.taskId !== api.taskId) {
          throw new Error('Claim has already been delegated for review in this goal');
        }
        const count = Object.keys(state.slices).filter((item) => item.startsWith('review:')).length;
        if (!previous && count >= maxReviewsPerGoal) {
          throw new Error('Review budget reached; report remaining candidates for a later goal');
        }
        state.slices[key] = { taskId: api.taskId, domain: args.domain, claimId: args.claimId, jobId };
      }, context);
      return dispatchMapper(job, api, context, {
        mapperExtensions: [reviewerExtension], mapperModel: reviewerModel,
        mapperInstructions: reviewerInstructions, mapperMaxTurns: reviewerMaxTurns,
        jobDoc: ReviewerJobDoc, kind: 'reviewer',
      });
    },
  });
  return defineExtension({ name: 'quest-goal-review-coordinator', tools: [review] });
}

/** The root delegates a single bounded proxy metadata pass per domain. */
export function createGoalCaidoCoordinatorExtension({
  goal, inventoryReader, scopeForDomain, caidoExtension, caidoModel,
  caidoInstructions = PROXY_INSTRUCTIONS, caidoMaxTurns = 4,
}) {
  if (!caidoExtension || !caidoModel || typeof inventoryReader !== 'function') {
    throw new Error('A proxy child, model and scope reader are required');
  }
  const delegate = defineTool({
    name: 'delegate_proxy_collection',
    description: 'Spawn a separate child for bounded read-only Caido history collection and redacted transport evidence. It has no browser or claim tools.',
    parameters: obj({ domain: str({ minLength: 1 }) }), replay: 'safe',
    execute: async (args, api, context) => {
      if (!goal.domains.includes(args.domain)) throw new Error('Domain is outside the declared goal');
      const inventory = await inventoryReader(args.domain);
      if (inventory.bootstrapNeeded || !inventory.total) throw new Error('Bootstrap the exact domain scope before proxy collection');
      const key = 'proxy:' + args.domain;
      const jobId = goal.id + '.proxy_' + createHash('sha256').update(key).digest('hex').slice(0, 20);
      const scope = await scopeForDomain(args.domain);
      const job = { jobId, domain: args.domain, target: `https://${args.domain}/`,
        scope, caseIds: [] };
      await api.commit(async (tx) => {
        const state = await tx.doc(GoalDispatchDoc, api.conversationId);
        if (state.runId !== goal.id) { state.runId = goal.id; state.slices = {}; }
        const previous = state.slices[key];
        if (previous && previous.taskId !== api.taskId) {
          throw new Error('Proxy collection was already delegated for this domain');
        }
        state.slices[key] = { taskId: api.taskId, domain: args.domain, jobId };
      }, context);
      return dispatchMapper(job, api, context, {
        mapperExtensions: [caidoExtension], mapperModel: caidoModel,
        mapperInstructions: caidoInstructions, mapperMaxTurns: caidoMaxTurns,
        jobDoc: CaidoJobDoc, kind: 'proxy',
      });
    },
  });
  return defineExtension({ name: 'quest-goal-proxy-coordinator', tools: [delegate] });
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
  const feature = createFeatureProposalExtension(mappingConfig);
  const transition = createTransitionExtension(mappingConfig);
  const caseProgress = createCaseProgressExtension(mappingConfig);
  const caseContract = createCaseContractProposalExtension(mappingConfig);
  const coordinator = createCoordinatorExtension({
    mapperExtensions: [browser, db, feature, transition, caseProgress, caseContract],
    mapperModel,
    mapperMaxTurns: config.mapperMaxTurns ?? 40,
  });
  const registry = createRegistry();
  registry.install(browser);
  registry.install(db);
  registry.install(feature);
  registry.install(transition);
  registry.install(caseProgress);
  registry.install(caseContract);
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

export class GoalDeadlineExceeded extends Error {
  constructor(timeoutMs) {
    super(`Pi mapping goal exceeded ${timeoutMs} ms and was aborted`);
    this.name = 'GoalDeadlineExceeded';
    this.timeoutMs = timeoutMs;
  }
}

// Pi's wait has no wall-clock bound. Abort the root (and its owned mapper
// children) before reporting a timeout, so a later round cannot overlap it.
export async function waitForGoalWithDeadline(root, submission, context, timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error('mappingPhaseTimeoutMs must be a positive integer');
  }
  let timer;
  let expired = false;
  let abortPromise;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      abortPromise = Promise.resolve().then(() => root.abort(context));
      abortPromise.then(() => reject(new GoalDeadlineExceeded(timeoutMs)), reject);
    }, timeoutMs);
  });
  try {
    const settled = await Promise.race([submission.wait(context), deadline]);
    if (expired) {
      await abortPromise;
      throw new GoalDeadlineExceeded(timeoutMs);
    }
    return settled;
  } finally { clearTimeout(timer); }
}

/**
 * One domain-only goal. Operational credentials and browser settings come from the
 * local operator configuration, never from the prompt sent to either Pi agent.
 * The root reads SurrealDB but the mapper child alone receives browser and write tools.
 */
export async function runMappingGoal(config, {
  models, storage, resolveScope = resolveDomainScope,
  readInventory = readScopeInventory, mapperExtensionsForJob,
  reviewerExtensionsForJob, caidoExtensionsForJob, idleExtensionsForJob,
  browserPreflight = inspectInterceptorReadiness,
} = {}) {
  const context = BACKGROUND_CONTEXT;
  const goalInput = config.goal ?? { domains: config.domains };
  const scoped = validateGoal(goalInput, config.browser);
  const mappingPhaseTimeoutMs = config.mappingPhaseTimeoutMs ?? 30 * 60_000;
  if (!Number.isSafeInteger(mappingPhaseTimeoutMs) ||
      mappingPhaseTimeoutMs < 1000 || mappingPhaseTimeoutMs > 3 * 60 * 60_000) {
    throw new Error('mappingPhaseTimeoutMs must be 1000–10800000 ms');
  }
  const interceptor = config.browser?.interceptor ??
    (config.browser?.launch || config.browser?.cdpUrl ? undefined : {});
  const browserReadiness = interceptor
    ? await browserPreflight({ ...config.browser, interceptor,
      allowedOrigins: scoped.origins }) : null;
  if (browserReadiness?.status === 'blocked') {
    throw new BrowserReadinessError(browserReadiness);
  }
  const providerModels = models ?? await ModelRuntime.create();
  const mapperModel = config.model ?? { provider: 'openai-codex', modelId: process.env.QUEST_MODEL_ID };
  if (!mapperModel?.provider || !mapperModel?.modelId) throw new Error('A model is required');
  if (!config.surreal || !config.browser) throw new Error('Operator SurrealDB and browser settings are required');
  const evidenceRoot = config.browser.evidenceRoot ?? path.join(homedir(), '.local', 'share', 'quest-harness', 'evidence');
  if (!path.isAbsolute(evidenceRoot)) throw new Error('Browser evidenceRoot must be absolute');
  const domainOrigin = (domain) => `https://${domain}`;
  const resolve = (domain) => resolveScope({ ...config.surreal, allowedOrigins: [domainOrigin(domain)] }, domain);
  // Resolve each host before opening Pi so ambiguity cannot be mistaken for an empty map.
  await Promise.all(scoped.domains.map(resolve));
  const inventoryReader = async (domain) => {
    const resolved = await resolve(domain);
    return readInventory({ ...config.surreal,
      applicationId: resolved.applicationId, contextId: resolved.contextId,
      scopeId: resolved.scopeId, allowedOrigin: domainOrigin(domain), evidenceRoot });
  };
  let caseQueueModules;
  const caseFollowupReader = async (domain) => {
    if (!scoped.domains.includes(domain)) throw new Error("Domain is outside the exact goal");
    const resolved = await resolve(domain);
    const inventory = await inventoryReader(domain);
    if (inventory.bootstrapNeeded) return { domain, bootstrapNeeded: true,
      observedUnmapped: 0, scannedComplete: true, routes: {} };
    caseQueueModules ??= Promise.all([
      import("./case-proposal-only.mjs"), import("./case-review-only.mjs"),
    ]);
    const [{ readCaseProposalQueue }, { readCaseContractQueue }] = await caseQueueModules;
    const queueConfig = { ...config.surreal, evidenceRoot };
    const [proposal, review] = await Promise.all([
      readCaseProposalQueue(queueConfig, domain, resolved),
      readCaseContractQueue(queueConfig, domain, resolved),
    ]);
    return deriveCaseFollowups(domain, inventory, proposal, review);
  };
  const scopeForDomain = async (domain) => `mapping_scope:${(await resolve(domain)).scopeId}`;
  const buildMapper = async (job) => {
    const resolved = await resolve(job.domain);
    const browserConfig = { ...config.browser,
      interceptor: config.browser.interceptor ??
        (config.browser.launch || config.browser.cdpUrl ? undefined : {}),
      allowedOrigins: [domainOrigin(job.domain)], evidenceRoot, jobId: job.jobId };
    const mappingConfig = { ...config.surreal,
      applicationId: resolved.applicationId, contextId: resolved.contextId,
      scopeId: resolved.scopeId, jobId: job.jobId, caseIds: job.caseIds,
      evidenceRoot, allowedOrigin: domainOrigin(job.domain),
      requireManifest: Boolean(browserConfig.interceptor) };
    if (mapperExtensionsForJob) return mapperExtensionsForJob(job, mappingConfig, browserConfig);
    const browser = browserConfig.interceptor
      ? createInterceptorBrowserExtension(browserConfig)
      : createBrowserExtension(browserConfig);
    return [browser, createMapperExtension(mappingConfig),
      createFeatureProposalExtension(mappingConfig),
      createTransitionExtension(mappingConfig), createCaseProgressExtension(mappingConfig),
      createCaseContractProposalExtension(mappingConfig),
      createBootstrapExtension({ ...mappingConfig,
        allowedOrigins: [domainOrigin(job.domain)] })];
  };
  const templateJob = { jobId: 'quest_template', domain: scoped.domains[0],
    target: domainOrigin(scoped.domains[0]) + '/', caseIds: [] };
  const dynamic = createDynamicMapperExtension({
    templateExtensions: await buildMapper(templateJob), buildExtensions: buildMapper,
  });
  const buildIdle = async (job) => {
    const resolved = await resolve(job.domain);
    const idleConfig = { ...config.surreal,
      applicationId: resolved.applicationId, contextId: resolved.contextId,
      scopeId: resolved.scopeId, jobId: job.jobId, caseIds: [],
      evidenceRoot, allowedOrigin: domainOrigin(job.domain),
      requireManifest: Boolean(config.browser.interceptor ??
        (config.browser.launch || config.browser.cdpUrl ? undefined : {})) };
    if (idleExtensionsForJob) return idleExtensionsForJob(job, idleConfig);
    const db = createMapperExtension(idleConfig);
    const confirm = db.tools.find((item) => item.name === 'confirm_map_idle');
    return confirm ? [defineExtension({ name: 'quest-idle-db-only',
      tools: [confirm] })] : [];
  };
  const idleTemplate = await buildIdle(templateJob);
  const idleDynamic = idleTemplate.length ? createDynamicMapperExtension({
    templateExtensions: idleTemplate, buildExtensions: buildIdle,
    extensionName: 'quest-idle-confirmation-dynamic',
  }) : null;
  const buildReviewer = async (job) => {
    const resolved = await resolve(job.domain);
    if (reviewerExtensionsForJob) return reviewerExtensionsForJob(job, resolved);
    return [createClaimReviewerExtension({ ...config.surreal,
      applicationId: resolved.applicationId, contextId: resolved.contextId,
      scopeId: resolved.scopeId, evidenceRoot, reviewJobId: job.jobId,
      allowedOrigin: domainOrigin(job.domain) })];
  };
  const reviewerDynamic = createDynamicMapperExtension({
    templateExtensions: await buildReviewer(templateJob), buildExtensions: buildReviewer,
    jobDoc: ReviewerJobDoc, extensionName: 'quest-reviewer-dynamic',
  });
  const caidoConfigured = Boolean(config.caido?.url && config.caido?.patFile);
  const buildCaido = async (job) => caidoExtensionsForJob
    ? caidoExtensionsForJob(job)
    : [createCaidoEvidenceExtension({ domain: job.domain, caido: config.caido,
      surreal: config.surreal, evidenceRoot })];
  const caidoDynamic = caidoConfigured ? createDynamicMapperExtension({
    templateExtensions: await buildCaido(templateJob), buildExtensions: buildCaido,
    jobDoc: CaidoJobDoc, extensionName: 'quest-caido-dynamic',
  }) : null;
  const scopedStateConfig = async (domain) => {
    const resolved = await resolve(domain);
    return { ...config.surreal, applicationId: resolved.applicationId,
      contextId: resolved.contextId, scopeId: resolved.scopeId,
      allowedOrigin: domainOrigin(domain) };
  };
  const statePageReader = async (domain, pageToken) =>
    readRecordedStatePage(await scopedStateConfig(domain), domain, pageToken);
  const stateReader = async (domain, key) =>
    readRecordedState(await scopedStateConfig(domain), domain, key);
  const stateInspection = createGoalStatePageExtension(scoped.domains, statePageReader);
  const controlPageReader = (domain, routeKey, pageToken) =>
    readVerifiedControlPage({ operator: { surreal: config.surreal,
      browser: { ...config.browser, evidenceRoot } },
      domain, routeKey, pageToken });
  const pendingReader = async (domain) => {
    const resolved = await resolve(domain);
    return readPendingIdleProofs({ ...config.surreal,
      applicationId: resolved.applicationId, contextId: resolved.contextId,
      scopeId: resolved.scopeId, allowedOrigin: domainOrigin(domain),
      evidenceRoot });
  };
  const inspection = createGoalInventoryExtension(scoped.domains, inventoryReader,
    { pendingReader });
  const registry = createRegistry();
  registry.install(dynamic);
  if (idleDynamic) registry.install(idleDynamic);
  registry.install(reviewerDynamic);
  if (caidoDynamic) registry.install(caidoDynamic);
  registry.install(inspection);
  registry.install(stateInspection);
  const caseFollowups = createGoalCaseFollowupExtension(scoped, caseFollowupReader);
  registry.install(caseFollowups);
  const storageFile = config.storageFile
    ?? path.join(homedir(), '.local', 'share', 'quest-harness', 'goal-agent.sqlite');
  if (!storage) await mkdir(path.dirname(storageFile), { recursive: true });
  const harness = await Harness.open(storage ?? await openNodeSqliteStorage(storageFile),
    { models: providerModels, registry }, context);
  try {
    const root = await harness.root(context);
    const runId = await root.commit(async (tx) => {
      const state = await tx.doc(GoalRunDoc, root.id);
      if (state.status === 'running' && state.runId) {
        if (JSON.stringify(state.domains) !== JSON.stringify(scoped.domains)) {
          throw new Error('Another domain goal is still running in this durable coordinator');
        }
        return state.runId;
      }
      state.runId = `quest_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
      state.domains = scoped.domains;
      state.status = 'running';
      return state.runId;
    }, context);
    const goal = validateGoal(goalInput, config.browser, {}, runId);
    const coordinator = createGoalCoordinatorExtension({
      goal, inventoryReader, scopeForDomain, mapperExtension: dynamic,
      mapperModel, stateReader, mapperMaxTurns: config.mapperMaxTurns ?? 50,
      maxCasesPerSlice: config.maxCasesPerSlice ?? 4,
      maxFocusStatesPerSlice: config.maxFocusStatesPerSlice ?? 3,
    });
    const idleCoordinator = idleDynamic ? createGoalIdleConfirmationExtension({
      goal, inventoryReader, scopeForDomain, idleExtension: idleDynamic,
      model: mapperModel, evidenceRoot,
      maxConfirmationsPerGoal: config.maxIdleConfirmationsPerGoal ?? 12,
      maxTurns: config.idleConfirmationMaxTurns ?? 8,
    }) : null;
    const reviewerCoordinator = createGoalReviewerCoordinatorExtension({
      goal, inventoryReader, scopeForDomain, reviewerExtension: reviewerDynamic,
      reviewerModel: mapperModel, reviewerMaxTurns: config.reviewerMaxTurns ?? 8,
      maxReviewsPerGoal: config.maxReviewsPerGoal ?? 12,
    });
    registry.install(coordinator);
    if (idleCoordinator) registry.install(idleCoordinator);
    const controlCoordinator = createGoalControlCoordinatorExtension({
      goal, inventoryReader, scopeForDomain, readPage: controlPageReader,
      mapperExtension: dynamic, mapperModel, stateReader,
      mapperMaxTurns: config.mapperMaxTurns ?? 50,
      maxPagesPerGoal: config.maxControlPagesPerGoal ?? 80,
    });
    registry.install(controlCoordinator);
    registry.install(reviewerCoordinator);
    const proxyCoordinator = caidoDynamic ? createGoalCaidoCoordinatorExtension({
      goal, inventoryReader, scopeForDomain, caidoExtension: caidoDynamic,
      caidoModel: mapperModel, caidoMaxTurns: config.caidoMaxTurns ?? 4,
    }) : null;
    if (proxyCoordinator) registry.install(proxyCoordinator);
    const rootExtensions = [inspection, stateInspection, caseFollowups, coordinator,
      ...(idleCoordinator ? [idleCoordinator] : []),
      controlCoordinator, reviewerCoordinator,
      ...(proxyCoordinator ? [proxyCoordinator] : [])];
    const rootInstructions = GOAL_COORDINATOR_INSTRUCTIONS +
      (config.controlFocus === true ? '\n' + CONTROL_FOCUS_INSTRUCTIONS : '') +
      (proxyCoordinator ? `\nAn optional local Caido proxy is configured. After the domain scope
exists, delegate_proxy_collection once per domain. It is an independent,
bounded metadata phase. If unavailable or empty, report that proxy evidence
was not obtained. Never treat it as browser identity or accepted behavior.`
        : `\nCaido proxy metadata is not configured for this run. Report network
corroboration as unavailable; do not infer endpoint behavior from UI alone.`);
    await root.configure({ model: mapperModel, extensions: rootExtensions,
      instructions: rootInstructions,
      maxTurns: config.coordinatorMaxTurns ?? 100 }, context);
    harness.resume();
    const submission = await root.submit({ type: 'input',
      content: JSON.stringify({ domains: goal.domains }),
      requestId: `quest-goal:${goal.id}` }, context);
    let settled;
    let timedOut = false;
    try {
      settled = await waitForGoalWithDeadline(root, submission, context, mappingPhaseTimeoutMs);
    } catch (error) {
      if (!(error instanceof GoalDeadlineExceeded)) throw error;
      timedOut = true;
    }
    let answer = '';
    if (!timedOut && settled.status === 'done' && settled.type === 'input' && settled.answer) {
      answer = assistantText(await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context));
    }
    const inventories = await Promise.all(goal.domains.map(async (domain) =>
      ({ domain, inventory: await inventoryReader(domain) })));
    await root.commit(async (tx) => {
      const state = await tx.doc(GoalRunDoc, root.id);
      if (state.runId === goal.id) state.status = timedOut ? 'timed_out' : settled.status;
    }, context);
    return { status: timedOut ? 'timed_out' : settled.status, answer,
      coordinatorConversationId: root.id, runId: goal.id, inventories,
      browserReadiness, stopAssessment: assessCampaignStop(inventories) };
  } finally {
    try { await harness.close(context); }
    finally {
      // Pi's registry does not own the browser connections created lazily for
      // delegated children. Dispose those bindings after child work is idle.
      await Promise.allSettled([dynamic, idleDynamic, reviewerDynamic, caidoDynamic]
        .filter(Boolean).map((extension) => extension.close?.()));
    }
  }
}

async function loadOperatorConfig(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  if (config.surreal?.passwordFile && !config.surreal.password) {
    config.surreal.password = (await readFile(config.surreal.passwordFile, 'utf8')).trim();
  }
  if (!config.surreal?.password && process.env.QUEST_SURREAL_PASSWORD) {
    config.surreal.password = process.env.QUEST_SURREAL_PASSWORD;
  }
  return config;
}

async function main() {
  const arg = process.argv[2];
  if (!arg) throw new Error('Usage: node coordinator.mjs --domains host.example[,other.example] | /path/to/job-or-goal.json');
  let config;
  if (arg === '--domains') {
    const domains = process.argv[3]?.split(',').map((domain) => domain.trim()).filter(Boolean);
    if (!domains?.length || process.argv.length > 4) throw new Error('--domains requires a comma-separated list');
    const operatorPath = process.env.QUEST_OPERATOR_CONFIG
      ?? path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
    config = await loadOperatorConfig(operatorPath);
    config.goal = { domains };
  } else {
    config = await loadOperatorConfig(arg);
  }
  const result = config.goal || config.domains ? await runMappingGoal(config) : await runMappingJob(config);
  process.stdout.write(JSON.stringify(result) + "\n");
  if (result.status !== "done") process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`Quest coordinator: ${error.message}\n`);
    process.exitCode = 1;
  });
}

