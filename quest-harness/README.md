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

### Browser readiness before Pi mapping

The domain goal performs a read-only Interceptor preflight before starting the Pi
coordinator. It lists connected Chromium contexts and tabs and selects the
unique in-scope profile lane. A missing context, unavailable tab inventory, or
ambiguous profile lane returns `browser_blocked` in a campaign with a specific
`browserReadiness.blockers` code. The campaign refreshes the SurrealDB inventory
and stops without spending mapper rounds. An explicitly configured mapper tab
group that is already outside scope is also blocked. A read-only tab list
cannot establish that login succeeded or that a tab was redirected; a managed
tab opened later is checked against exact origin scope by the browser adapter.

Timed idle proof needs a separate loopback CDP endpoint. Set
`browser.interceptor.idleCdpUrl` in the private operator config when the same
Chromium process exposes one. The preflight checks its `/json/version` endpoint
without attaching to or driving a page. `idleCdp_not_configured` and
`idle_cdp_unavailable` are recorded as limitations, not blockers for ordinary
UI mapping. A reachable endpoint alone does not prove a particular page is
idle; `verify_idle_page` still checks the exact managed tab and in-flight
requests at proof time. CDP evaluations have a 10-second default deadline
(`browser.interceptor.idleCdpTimeoutMs`, 1000–30000 ms). On a timeout, the
read-only CDP client disconnects and no idle proof is accepted.

For a remote desktop restart, use the same persistent Chromium profile root
and the installed unpacked Interceptor extension directory. The operator owns
those paths; keep them in private machine configuration. Start the desktop
display before Chromium, expose CDP only on loopback, and verify
`interceptor contexts --json` and the loopback `/json/version` endpoint before
running a campaign. Do not launch a second Chromium against an active profile;
its flags may not be applied to the running process. The harness does not
automate sign-in or choose an account.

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

The read-only control frontier scans scoped observations and interactions in
keyset pages, verifies artifact bytes against SHA-256 and same-job manifests,
and closes receipt endpoints across pages. It has an explicit 4,096-record
segment budget with a resumable source cursor; it reports an incomplete source
instead of treating the first page as the whole map. A frozen cutoff and
`newerEvidenceDeferred` distinguish later captures from source omissions.
`outOfWindowInteractions` is separate from verification failures. The live
inventory lists verified controls and ambiguous same-route actions as leads
for fresh live inspection, and reports unrepresented states and parsing
limits. A listed control is not proof it was exercised. Route coverage and
control leads remain separate from accepted claims.

A performed Interceptor receipt now records the live target ref. The frontier
matches that ref to the verified before capture for both same-route and
route-changing actions, then exposes attempted receipt counts and evidence IDs
per control and unattributed action counts per route. Older CSS receipts without
a target ref, refs absent from the before capture, or invalid receipts do not
close a control lead. The paged control view and human report show these as
attempt evidence only; the report samples the first twelve leads per route.
An attempted action says nothing about the effect, safety, persistence, or
business outcome.

When the observed state list exceeds the inventory preview, the root calls
`inspect_state_page(domain, pageToken)` starting with `start` and follows
25-key frozen pages. Late focus keys are rechecked against scoped observations
before delegation. On the VPS, `node state-page.mjs --domain host.example`
shows the same sanitized first page; pass its `nextCursor` with `--page`
for later pages. The source budget and cursor validation fail closed.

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
most `maxReviewsPerGoal` independent reviewer children. When an unreconciled
proposed case has candidate direct claims, the scoped queue presents those
claims first. It falls back to other case-linked candidates when the proposed
case queue is exhausted. Priority changes scheduling only; each claim still
requires its own artifact-backed independent decision. Verified artifact hashes
are exposed to those children along with redacted snapshot excerpts. The run
may accept narrow observed claims or record scoped nonacceptance decisions; it
never reopens the browser or reconciles coverage cases. A private operator can
set `reviewRetryDecisions: true` for an intentional re-review after evidence
changes.

## Domain-only campaign and independent review

Run the bounded campaign from the remote machine with only exact domains:

```sh
node install-review-schema.mjs
node mapping-campaign.mjs --domains work.mercor.com
```

The main Pi root selects mapping slices and deploys mapper children in each
round. The scheduler repeats root goals within a private round and idle budget,
then runs browser-free claim review, verified endpoint closure for recorded
before/action/after evidence, reviewed case splitting, stored-evidence case
proposals, and independent contract review in that order. Endpoint closure
uses existing captures and performed receipts; it never revisits the browser,
accepts a claim, or reconciles a case. A blocked endpoint repair is counted
while other verified cases proceed to independent review. The campaign stops
with a provisional status such as `stalled` or `budget_exhausted`, not a claim
of whole-app coverage. The operator config can set `maxMappingRounds`,
`maxIdleMappingRounds`, `maxControlFocusMisses`, `maxReviewsPerGoal`,
and `maxCasesPerReviewGoal`. A Pi mapping goal has a 30-minute wall-clock
deadline by default (`mappingPhaseTimeoutMs`, 1000–10800000 ms). At expiry
the coordinator aborts the root and its owned mapper children before returning
`mapping_timeout`; the campaign refreshes the stored inventory and stops.
A timeout never certifies coverage or idle state. If a mapping round records no new UI action
while verified controls remain, the next Pi root prioritizes one inspected
control page. A mapper must produce a receipt-backed attempt or identify a
finite blocker for the visible lead. Two focused rounds without new recorded
action evidence return `control_followup_blocked`; they do not mark the page
or application complete. The control delegation tool reports the exact page
keys and whether any scoped action was recorded, without attributing another
action to those keys.
Set `campaignEndpointClosure: false` only to omit that repair phase.
An interrupted phase returns a fresh best-effort inventory and a nonzero CLI
exit status.

The mapper can propose a machine-readable contract for an observed case:
one to twelve state observations, up to eight performed action receipts,
direct claims, visible quotes, and an exact narrow boundary. A separate
reviewer verifies the complete ordered path, independently active claims,
capture digests, before/after action receipts, and state endpoints. Only its
guarded transaction can mark the case reconciled. A proposal or accepted
claim by itself never closes a case. Run the phases separately when needed:

```sh
node review-only.mjs --domains work.mercor.com
node case-endpoint-closure-cli.mjs --domains work.mercor.com
node case-split-cli.mjs --domains work.mercor.com
node case-proposal-only.mjs --domains work.mercor.com
node case-review-only.mjs --domains work.mercor.com
```

Historical cases with repeated or branching captures may not form one exact
path. The split reviewer can retain the parent as `superseded`, create narrow
open child cases, and record an immutable assignment whose union preserves
all parent evidence. Unsafe partitions stay open. The active denominator
excludes superseded parents while the handoff preserves their lineage,
previous decisions, and residual gaps. See [CASE-SPLITS.md](CASE-SPLITS.md).

After the run, export a fresh private index and portable offline bundle:

```sh
node export-handoff.mjs --domain work.mercor.com --out /private/handoff.json
node handoff-bundle.mjs create --domain work.mercor.com --handoff /private/handoff.json \
  --evidence-root /private/evidence --out /private/review.bundle.gz
node handoff-bundle.mjs verify --bundle /private/review.bundle.gz
```

The bundle includes exact SHA-verified captures and a redacted report. It is
private evidence, not a public artifact or an application completeness proof.
A fresh reviewer can use its `index`, `trace`, `report`, and `extract`
commands without the application, SurrealDB, or original evidence directory.
See [HANDOFF-BUNDLE.md](HANDOFF-BUNDLE.md). Other roles, missing data states,
server effects, and durable outcomes remain unknown without corresponding
evidence.
