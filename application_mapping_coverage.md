# Independent coverage inventory

Quest's existing gap and integrity views are conditional on recorded features, roles, and operations. A missing feature can therefore leave no gap. Treat the independent coverage inventory as the denominator for mapping progress.

Load application_mapping_coverage.surql after the schema and views. Each coverage_case records one discovered surface or workflow branch in one actor, data, and environment context. The unique key is scope, source_id, and context. Keep the case even when its application facts have not yet been modeled. Source IDs should be stable across repeated passes.

Statuses:

- reconciled: linked to specific map records and durable evidence for that surface in that context. It does not imply the entire feature is complete.
- observed_unmapped: seen in the UI, but its states, controls, transitions, contracts, or outcomes remain unmapped.
- unvisited: discovered from visible navigation or a branch, but its destination or result was not observed.
- blocked: the context or prerequisite was unavailable; state the exact reason and the identity or fixture needed.
- excluded: deliberately outside the declared scope; record a reason and reviewer. The report flags exclusions without those fields.

Call fn::coverage_report(application:ID,mapping_scope:ID) alongside fn::list_mapping_gaps and fn::check_map. The report returns every unresolved case, counts by status, invalid reconciliations, invalid exclusions, and a ready flag. A zero check_map problem count proves internal consistency only. A zero Quest checklist count cannot certify discovery. The report is ready only when it has cases, none remain unresolved, and its reconciliations and exclusions are valid.

Discovery procedure: independently list main navigation, page tabs, modal and drawer branches, link targets, pagination, search/filter branches, empty and populated states, workflow prerequisites, account and role contexts. Capture a screenshot and structural snapshot for each observed state; cross-check modalities when they disagree. Record before/after for safe actions and at-rest observations after five seconds unchanged with no open request. Preserve URLs, relevant input value sources, outcome, and evidence hashes. Do not infer inaccessible roles or downstream states from labels. A fresh reviewer should answer the specification's application questions from only the stored map and evidence, with explicit unknowns.

The coverage_case evidence field currently stores local artifact paths. Hashes are verified by the pilot's coverage-manifest.sha256. A production migration should bind these paths to Quest artifact records and validate that linked map records have active evidence-backed claims. This extension exposes missing coverage; it does not automatically fill the map.
