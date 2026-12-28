# Quest Pi application-map harness

The public mapping goal is one or more exact domains. The main Pi agent
coordinates the run: it inspects the scoped SurrealDB inventory and gaps,
chooses bounded slices, creates task-owned mapper children, reads their reports,
inspects the database again, and decides what to do next. It has no browser or
map-write tool. Each child receives a distinct durable job binding, browser
tools, evidence directory, and scoped SurrealDB writer tools.

An empty database scope starts with browser discovery. The mapper captures an
in-scope page, bootstraps provisional topology from that capture, and registers
independently observed cases. The coordinator then delegates those cases for
evidence-backed mapping and continues discovery across reachable branches.
Existing application/site/host topology may be reused when it is unambiguous;
the discovery scope is distinct from previously seeded pilot inventories.
Unknown account identity remains unknown until established by evidence.

Pi Durable keeps the root run, task-owned children, and each child's job binding
in SQLite. Replaying a pending delegate uses its original child and request ID.
After a goal finishes, invoking the same domains creates a new internal run ID
for maintenance. The root can read case statuses, claim standing for claims
linked to case evidence, mapping gaps, and `check_map`. It also sees a bounded
evidence frontier: distinct observed route and tab states, their case links,
and counts and samples of observations and interactions not linked to cases.
Pi chooses focus states from that frontier for the next mapper child. The child
revisits the page and captures its own evidence before registering a distinct
state or action case; it cannot claim another job's capture as its own.
Deeper URL segments are opaque in the coordinator's frontier; a mapper
rediscovers their actual destination from visible links under a safe parent
route. A zero `check_map` result means integrity passed; it does not mean the
map is complete.
Candidate claims and `observed_unmapped` cases remain open for review.

## Run on the remote machine

Use Node 24 or newer and `npm install` in this directory. Run `npm test` for
the faux Pi coordinator, tool, and disposable browser tests. If the `surreal`
CLI is available, `npm run test:integration` starts its own in-memory database.

Keep operator settings in a private JSON file on the remote machine, for
example `~/.local/share/quest-harness/operator.json`:

```json
{
  "model": { "provider": "openai-codex", "modelId": "<model from pi --list-models>" },
  "storageFile": "/home/me/.local/share/quest-harness/goal-agent.sqlite",
  "browser": {
    "interceptor": {},
    "evidenceRoot": "/home/me/.local/share/quest-harness/evidence"
  },
  "surreal": {
    "url": "http://127.0.0.1:8000",
    "namespace": "quest",
    "database": "application_map",
    "username": "root",
    "passwordFile": "/private/path/surreal-password"
  }
}
```

The Interceptor adapter selects a unique Chromium context with an in-scope tab
or the only available context, and creates a separate managed tab and group per
mapper job. The browser profile can carry the current login and extensions.
If several contexts qualify, it reports the ambiguity. No profile ID, login
probe, route, application ID, observation-context ID, scope ID, or case queue is
required in the public goal. Explicit Interceptor settings remain available in
the private operator config when a profile must be selected.

Log in to the model provider on that machine through Pi before the run. Then:

```sh
node coordinator.mjs --domains work.mercor.com
```

For several separately scoped hosts, use `--domains host1.example,host2.example`.
Set `QUEST_OPERATOR_CONFIG=/private/path/operator.json` to use another operator
file. `QUEST_SURREAL_PASSWORD` is an alternative to `passwordFile`. Neither
credential is sent in the Pi goal prompt. The output includes the root report
and a fresh read-only inventory for each domain.

## Evidence and handoff

The mapper captures screenshots and redacted accessibility snapshots, writes
typed observations and candidate claims, and verifies every referenced file.
It links exercised UI actions to before and after captures. Case progress
advances only to `observed_unmapped` when the delegated case or a case registered
from this discovery job's verified capture has same-job observations and live
supporting claims. A discovery slice may progress its newly registered cases
itself; remaining unvisited cases enter a later mapping queue.
No capture alone proves a completed workflow, durable outcome, or at-rest state.

The root report should give the case denominator and statuses, evidence and
claim standing, distinct observed state coverage, unlinked evidence, open gaps,
unexplored branches, and account or data-state limits. Its inventory claim
counts include claims supporting evidence linked to cases, so unlinked
discovery candidates are not counted as reviewed. Historical unlinked captures
may be duplicates of a state or action later linked by another job; the
coordinator must explain those residuals rather than silently treating them
as mapped or indefinitely recapturing them.

The read-only control frontier uses up to 160 recent scoped observations and
interactions, verifies artifact bytes against stored SHA-256 and same-job
manifests/receipts, then lists visible control roles and ambiguous actions on
the same route. The coordinator passes a bounded sample to mapper children as
leads for fresh live inspection. A listed control has not necessarily been
exercised and its risk hint is not permission to perform an action. The live
inventory reports its 160-capture window in `sourceWindow` and
`sourceTruncated`. Receipt endpoints that exist in the scoped read but fall
outside this verification window appear in `outOfWindowInteractions`, separate
from genuine artifact or endpoint verification failures. The list of
`unrepresentedObservedStates` identifies observed routes absent from verified
control leads; it is a coverage gap, not evidence that those routes have no
controls. `newerEvidenceDeferred` is null on the live inventory and applies
to frozen cursor pages. Route coverage and control leads are reported
separately from accepted claims.

When a route has more than the inventory's first twelve controls, the root
uses `inspect_control_page` with `pageToken: "start"`, follows the returned
`nextCursor`, and delegates a bounded page with `delegate_control_page`.
Each cursor is bound to that route, its scope, a frozen evidence cutoff,
and the fingerprints of verified control and evidence IDs. Captures after the
cutoff are flagged as deferred while the root finishes the bounded page
sequence; it then starts a fresh snapshot if needed. A change within the
frozen evidence still invalidates the cursor instead of silently skipping
controls. A page carries capture source IDs
and receipt-linked ambiguous actions; it does not assert that a control was
exercised merely because its label matches an action. The root can only choose
routes already observed in its scoped inventory. Per-capture parsing limits,
verification failures, unavailable account states, and any scan cap remain
explicit coverage limits.

Mapper children inspect same-route dialogs, menus, form steps and reversible
intermediate states from live controls. They capture before/action/after
evidence for each action, record account changes, and stop before final
submissions, payments, legally binding acceptance, external sharing, or
irreversible changes without separate authorization. No route list or test
case list is required from the user.

The older bounded job API remains available through a JSON file with `job.id`,
`job.target`, `job.scope`, and `job.caseIds`. That mode delegates one specified
slice. The domain-only goal above is the autonomous application-wide path.

For a browser-free review, export the current autonomous scope on the remote
machine:

```sh
node export-handoff.mjs --domain work.mercor.com --out /private/path/handoff.json
```

The private JSON is an evidence index containing case and evidence IDs,
safe route and tab keys, evidence-reached definitions and relations, claim
standings, gap counts, artifact verification results, and missing-reference
findings. Raw screenshots, snapshots, and receipts remain private under the
operator's `evidenceRoot`; a fresh reviewer needs access to that directory
to inspect the referenced captures. The JSON alone is not a portable copy of
the evidence or a completeness claim. It flags artifacts without stored digests,
includes bounded redacted control leads, and records reviewer acceptances from
claim history. The audit distinguishes accepted claims in claim history from scoped declined
and inconclusive decisions stored in `quest_review_decision`. A fresh reviewer should
compare the map with an independent coverage inventory and inspect verified
captures before drawing broader conclusions.

After mapping reaches a safe stopping point, the Pi coordinator can select
case-linked candidate IDs from its scoped inventory and delegate independent
reviewer children (`delegate_claim_review`, at most 12 per goal by default;
`maxReviewsPerGoal` in private operator config adjusts the bound). A reviewer
has no browser or mapper authoring tools. `mapper-review.mjs` verifies exact
case-linked occurrence records, artifact digests, capture manifests and, for
navigation, the before/action/after receipt. It accepts only narrow observed
presence or visible UI navigation claims with concrete quotes from each
snapshot. Declined or inconclusive reviews write an evidence-linked decision to
the auxiliary audit table and leave the claim candidate. A review does not
reconcile an inventory case. The root
reports remaining cases and candidates after the review pass. Other roles,
server effects, and durable outcomes remain unknown without their own evidence.

Install the auxiliary review audit schema once on the remote operator machine
after the main application mapping schema:

```sh
node install-review-schema.mjs
```

The installer uses the private operator configuration and reports only schema
status. It can be rerun. It does not alter claim standing or close map gaps.

To review existing scoped evidence without reopening the application or starting
mapper children, run on the remote operator machine:

```sh
node review-only.mjs --domains work.mercor.com
```

Only the domain list is public input. The reviewer uses the private Pi, SurrealDB,
and evidence directory settings. It reads the scoped candidate queue, skips claims
with recorded declined or inconclusive decisions by default, and delegates at
most `maxReviewsPerGoal` independent reviewer children. Verified artifact hashes
are exposed to those children along with redacted snapshot excerpts. The run
may accept narrow observed claims or record scoped nonacceptance decisions; it
never reopens the browser or reconciles coverage cases. A private operator can
set `reviewRetryDecisions: true` for an intentional re-review after evidence
changes.

## Guarded case reconciliation

Accepted narrow claims do not automatically close coverage cases. The browser-free
case review pass reads only the exact domain's existing scoped evidence, selects
single-observation cases with one independently accepted presence claim, and asks
a separate Pi reviewer child whether that case means exactly the visible state
presence. Other cases remain `observed_unmapped`, including multi-observation,
action, and ambiguous cases. No route or workflow completeness follows.

On the remote operator machine, validate the guarded SurrealDB transaction in
a disposable in-memory database, then run a bounded independent review:

```sh
node test/integration-case-reconcile.mjs
node case-review-only.mjs --domains work.mercor.com
```

The public input is only the domain list; the operator file supplies Pi,
SurrealDB, and the existing evidence directory. `maxCasesPerReviewGoal` in the
private operator file defaults to four. The case reviewer sees verified hashes
and a redacted snapshot excerpt. A successful review records an exact
one-observation `map_records` pair, `quest-case-reviewer`, and a narrow reason.
An inconclusive child leaves the case open. A queue with no eligible cases
performs zero delegations and zero writes, even if the scope contains accepted
claims. In the current pilot, cases commonly have multiple observations or
interactions, and one-state presence alone cannot satisfy their contracts.
The handoff export includes this reason and flags a reconciled case for
revalidation if its exact accepted claim or capture artifacts no longer match. The audit is a warning, not an automatic
status downgrade. Additional explicit case contracts are required for
transitions, form steps, and complete workflows.
