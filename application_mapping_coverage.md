# Independent coverage inventory and acceptance audit

Quest's mapping gaps are conditional on what has already been modeled. A missing feature can therefore produce no Quest gap. Use an independently collected inventory as the denominator for discovery progress. Load application_mapping_coverage.surql after the core schema and views.

Each coverage_case names one surface or branch in a specific actor, data, and environment context. Its stable key is scope + source_id + context. Keep unvisited and blocked cases rather than deleting them. The inventory file used for acceptance must be maintained outside the map graph and list the expected source keys, context, area, label, paths, and any expected map records. A route-level case does not stand for its whole feature.

| Status | Meaning |
| --- | --- |
| reconciled | The case has specific map records and case evidence in a typed observation context. The external audit verifies active observed claims, coverage edges, capture edges, and bytes. |
| observed_unmapped | The UI was seen, but the behavior or evidence-backed mapping is not settled. Provisional state/observation records may exist. |
| unvisited | A visible branch or link was discovered; its result was not observed. |
| blocked | An actor, fixture, prerequisite, or safe action was unavailable. Record the exact reason. |
| excluded | Deliberately outside the declared scope. Record a reason and reviewer. |

The case stores human-readable context and evidence paths plus typed observed_context, evidence_refs, and map_records. The linked artifact.sha256 is the expected digest of its local bytes. fn::coverage_report(app,scope) reports the inventory denominator and unresolved cases. fn::review_mapping(app,scope) adds Quest's checklist gaps and check_map integrity problems as separate counts. Its db_ready flag is only an in-database preliminary check; it does not attest to file bytes or independent reviewer success.

Run application_mapping_audit.py on the machine holding the evidence and database. For the pilot:

    python3 application_mapping_audit.py --namespace quest --database mercor_pilot --password-file /path/to/password-file --application application:mercor --scope mapping_scope:pilot --inventory /path/to/coverage-inventory.json

The audit checks that the DB cases match the independent inventory; every reconciled map record belongs to the app and is covered by an active observed claim supported by evidence in the case's exact context; case artifacts are captured by that supporting observation; referenced files exist and match SHA-256; and the whole app's artifact files verify. It exits 2 until acceptance is ready. A blind handoff review receipt may be supplied with --handoff-review /path/to/review.json; it must name application, scope, a nonempty reviewer, result: pass, and SHA-256 values inventory_sha256 and map_fingerprint from the current audit. This binds a reviewer pass to the specific inventory and map snapshot. A self-issued receipt is not an independent review.

Discovery should cover navigation, tabs, dialogs, drawers, pagination, filters, empty and populated data, prerequisite branches, roles, and account contexts. Capture pixel and structural views when possible, then record safe before/after interactions and network evidence. Only assert at_rest after a page has been unchanged for five seconds with no open request. Do not infer inaccessible roles, hidden outcomes, or negative claims from an unverified snapshot. A fresh reviewer should reconstruct the available routes, states, actions, prerequisites, and unknowns from stored records and evidence without reopening the app. Keep unresolved cases when that handoff fails.
