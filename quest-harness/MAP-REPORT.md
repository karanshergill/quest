# Human-readable Quest map index

First export a scoped, SHA-verified handoff on the operator VPS:

```sh
node export-handoff.mjs --domain work.mercor.com --out /private/path/handoff.json
node map-report.mjs --handoff /private/path/handoff.json --out /private/path/map.md
```

The second command reads the private handoff and writes a Markdown report with
mode `0600`. It verifies the handoff fingerprint before rendering. This detects
a changed JSON index; it is not an authenticity signature for SurrealDB. The
operator chooses private file paths. The application goal still requires only
domain names.

The report shows scoped cases and linked route keys, recorded before/after
route pairs, bounded control leads and their risk hints, claim standing and
review outcomes, evidence counts, artifact and reference audit results,
evidence-reached graph relations, gap samples, and proxy metadata status. It
omits raw captures, arbitrary page labels, review reasons and private artifact
paths. Evidence IDs resolve against the handoff and the operator's private
`evidenceRoot` directory. A fresh reviewer needs that access to verify the UI.

The report is an index of observed evidence. Truncated control samples, one
account context, unresolved cases and candidate claims remain explicit. It
does not assert application-wide completeness or server-side outcomes.

## Case lineage and offline review

The active case denominator excludes a superseded aggregate parent. Its original evidence
remains in the export, while an immutable split record accounts for every assigned
observation and interaction. Derived children remain observed and open until their own
exact path contracts are independently reviewed and reconciled. The report shows
contract and split IDs, decision outcomes, assignment digests, and lineage audit counts.

The private `review.bundle.gz` can carry the verified captures with this handoff.
Use `handoff-bundle.mjs index` and `trace` to follow a case through its contract,
decision, parent or children, evidence IDs, and artifact IDs without revisiting the
application or querying SurrealDB. See `HANDOFF-BUNDLE.md` for the local commands.
