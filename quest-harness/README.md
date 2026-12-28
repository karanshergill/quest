# Quest Pi mapping harness

The main Pi conversation is a coordinator. Its only mapping tool is
`delegate_mapping`. That tool creates a task-owned mapper conversation,
selects the browser and SurrealDB extensions only for the child, submits a
bounded job, waits for its report, and returns it to the coordinator. The
coordinator reviews gaps and schedules another slice. It does not browse or
author map records.

Pi Durable stores the conversations and their tasks in SQLite. The delegate
tool is replay-safe: after a process restart it finds the same child through
the owning task and uses the same request ID. The root job also has a stable
request ID, so retrying the CLI with the same job ID does not submit it twice.

The mapper first calls `read_map_context` to see the scoped existing map,
claims, and gaps. It uses that context to avoid repeating known views or
creating duplicate definitions. Its `observe_page` tool then saves a
screenshot and an accessibility snapshot, with a redacted preview for the
model. `list_scoped_links` supplies visible route candidates. Its
`record_map_presence` tool verifies those files and writes typed observations
and a **candidate** presence claim to SurrealDB. For an exercised UI action,
`interact_page` saves a receipt. After both views are captured and recorded,
`record_map_ui_transition` verifies the receipt and writes the interaction
and navigation as a candidate claim. Quest's source contract does not
automatically accept standalone presence or unverified outcomes. These tools
do not establish completion or at-rest state. The mapper must report a failed
context read instead of proceeding with a blind browse or write.
After verified captures are written, record_map_case_progress links
same-job UI observation or interaction IDs to one independent coverage case.
It advances unvisited to observed_unmapped in the verified observation
context. It does not set reconciled, activate claims, or count the case as
complete.

## Install and run on the VPS

Use Node 24 or newer. Install the pinned packages with `npm install` in this
directory. Install Playwright Chromium with `npx playwright install chromium`,
or set `CHROMIUM_PATH` to an installed Chromium binary. Run `npm test`;
the coordinator test uses Pi's faux provider, and the browser test uses a
local disposable fixture. Neither needs a model credential or target
application.

Run `npm run test:integration` from this directory when the `surreal` CLI
is available. It starts an in-memory SurrealDB, loads the Quest schema and
views, verifies replay-safe candidate imports, and checks case progress from
unvisited to observed_unmapped with typed evidence. It does not modify the
pilot database.

Create a private job JSON file outside the repository:

```json
{
  "job": {
    "id": "mercor-current-account-slice-001",
    "target": "https://work.mercor.com/",
    "scope": "mapping_scope:pilot",
    "caseIds": ["explore.search"]
  },
  "model": { "provider": "openai-codex", "modelId": "gpt-6.2-sol" },
  "storageFile": "/home/me/.local/share/quest-harness/agent.sqlite",
  "browser": {
    "interceptor": {
      "contextId": "<interceptor contexts --json ID>",
      "group": "quest_mercor_001",
      "authProbe": {
        "url": "https://work.mercor.com/profile?tab=location",
        "pathPrefix": "/profile",
        "requiredText": "Work authorization"
      }
    },
    "allowedOrigins": ["https://work.mercor.com"],
    "evidenceRoot": "/home/me/.local/share/quest-pilot/mapper-evidence"
  },
  "surreal": {
    "url": "http://127.0.0.1:8000",
    "namespace": "quest",
    "database": "mercor_pilot",
    "username": "root",
    "passwordFile": "/home/me/.local/share/quest-pilot/root_pass",
    "applicationId": "mercor",
    "contextId": "pilot",
    "scopeId": "pilot",
    "source": "app_explorer",
    "author": "quest-mapper"
  }
}
```

The adapter opens its own Interceptor-managed background tab in that profile;
login cookies and extensions are shared. The probe must pass before capture or
database import. It never acts on the person's unmanaged foreground tab. Keep
the group label unique to one mapping lane (1–32 letters, digits, `_` or `-`).
It places each job's captures in a stable private subdirectory, so source IDs
from separate mapping jobs cannot overwrite each other. The named group stays
open after the run for review. The `tab` query parameter is kept when it is a
short UI slug; search terms, fragments, and other query values are omitted from
model-facing URLs.
The existing `launch: { "userDataDir": "/private/browser-profile", "headless":
false }` or `cdpUrl` options remain available for disposable fixtures. Do not put
model or database secrets in the job's prompt. `passwordFile` is read by
the harness; `QUEST_SURREAL_PASSWORD` is an alternative. The default
model runtime reads Pi's saved provider login in `~/.pi/agent/auth.json`
or the provider's environment key. In Pi's interactive terminal, use `/login`
to choose OpenAI Codex, then set `model.provider` to `openai-codex` and
`model.modelId` to an available model from `pi --list-models`. Keep credentials
out of the job file.

```sh
node coordinator.mjs /private/path/job.json
```

Use a new job ID for a new slice. The model needs an authenticated provider,
and the Interceptor context must be reachable on the VPS.

## Handoff contract

The mapper report must give source IDs, observation and artifact references,
claim standing, `check_map`, mapping gaps, and unvisited or blocked cases.
The coordinator must not infer completeness from graph size or a zero
integrity error count. It should requeue only specific unresolved cases.
Repeated observations are keyed by source IDs; evidence stays attached to
the candidate claim for review.
