# Portable private review bundle

The handoff JSON is an index; it needs the original private evidence directory
to inspect screenshots, accessibility snapshots, receipts, and capture
manifests. `handoff-bundle.mjs` freezes that index with its exact scoped files
into one local gzip bundle. It makes no browser, proxy, SurrealDB, or network
request. Keep the output private: it contains raw captures and can contain
personal data even though the report and role outlines omit page text.

On the remote operator machine, export a current index, then create and verify
the bundle. The paths below are examples; use the private paths from that
machine and keep the output outside a public web directory.

```sh
node export-handoff.mjs --domain work.mercor.com --out /home/me/.local/share/quest-harness/handoff.json
node handoff-bundle.mjs create --domain work.mercor.com \
  --handoff /home/me/.local/share/quest-harness/handoff.json \
  --evidence-root /home/me/.local/share/quest-harness/evidence \
  --out /home/me/.local/share/quest-harness/review.bundle.gz
node handoff-bundle.mjs verify --bundle /home/me/.local/share/quest-harness/review.bundle.gz
```

To read the safe report without the original directory:

```sh
node handoff-bundle.mjs report --bundle /private/review.bundle.gz
```

For an offline reviewer, list case and claim IDs, then trace one ID through
its evidence and exact capture artifact IDs. The trace includes the case's
recorded reason, which may contain private context, plus before and after
capture references for an interaction:

```sh
node handoff-bundle.mjs index --bundle /private/review.bundle.gz
node handoff-bundle.mjs controls --bundle /private/review.bundle.gz
node handoff-bundle.mjs graph --bundle /private/review.bundle.gz
node handoff-bundle.mjs gaps --bundle /private/review.bundle.gz
node handoff-bundle.mjs trace --bundle /private/review.bundle.gz --id coverage_case:ID
```

The `graph` output includes all exported evidence-reached relations, exact
per-relation counts and scoped definitions. The human report shows a bounded
edge preview with total, shown and omitted counts. A case `trace` includes a
recorded-time timeline with before/after observation IDs and route keys for
each performed interaction; those links are evidence, not inferred effects.
The trace also gives a stage-specific blocker certificate with recorded case
reason, proposal and contract-review codes, scan completeness, and inspection
failures. A failed inspection remains unresolved; it does not certify an
external application restriction. The offline `gaps` output contains every
scoped diagnostic row with its reason code, disposition, and closure condition.
The export refuses to freeze an incomplete or changed gap scan. The report
lists every gap and names the case queues whose scans failed.

The offline `controls` output lists every control key derived from verified
bundled snapshots within its explicit budgets, with route, role, disabled and
enabled observations, seen evidence IDs, and performed receipt IDs. A control
with `seen_only` status was observed but has no attributable action receipt.
`attempt_receipt` means an action was recorded against the control; it does
not establish its effect. Valid actions whose target ref cannot be matched to
the verified before capture are separately counted as unattributed. The
output has no labels, form values, raw queries, or page text. Counts and
`omissions` state skipped captures, receipts, parser or evidence limits and
source truncation; `truncated` remains true when the index cannot account for
all bundled evidence. It does not assert application completeness.

To inspect one exact raw capture, extract it to a private path. Extraction
requires a handoff artifact ID and creates a `0600` file without overwriting
an existing path:

```sh
node handoff-bundle.mjs extract --bundle /private/review.bundle.gz \
  --artifact artifact:ID --out /private/capture
```

The bundle includes the full frozen handoff index (cases, scoped graph,
observations and interactions, claims and review decisions, gap and integrity
audits, account and role boundary), the regenerated redacted map report,
all indexed UI artifacts with matching SHA-256, optional matching capture
sidecars, and Caido metadata samples present in the index. Its manifest has
per-file digests, exact scope IDs, denominators, and role counts derived from
snapshots without labels or values. If a sidecar is unavailable, the manifest
names the observation. A capture pair with a present but inconsistent sidecar
fails creation. Network samples remain metadata leads, not proof of UI or
server outcomes. Some older capture edges have no edge-level digest; the
manifest counts them, and their linked artifact must still have a verified
SHA-256. A conflicting edge-level digest fails creation.

The creator refuses an unverified artifact, broken evidence reference,
conflicting capture digest, unsafe path, foreign domain, changed file, or size
limit. It creates the bundle as `0600` and refuses overwrite. The offline
verifier checks every embedded file and the regenerated report. SHA-256 gives
internal consistency with this frozen export; it is not an external signature
or a completeness claim. A reviewer should follow claim IDs to evidence IDs,
then to capture edges and raw artifact IDs, and preserve candidate, disputed,
withdrawn, and unvisited distinctions. A case marked `observed_unmapped` remains
open even when its capture exists.

Run the blind-review fixture on the remote machine:

```sh
node --test test/handoff-bundle.test.mjs
```

The test deletes its original evidence directory before verifying and reading
the bundle. It also checks private mode, redacted report, and tamper rejection.
