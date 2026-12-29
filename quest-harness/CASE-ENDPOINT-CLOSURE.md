# Case endpoint closure

`node case-endpoint-closure-cli.mjs --domains host.example[,other.example]` scans an existing exact domain scope. The operator supplies domains only. It processes at most 100 open cases per domain in one pass and refuses a larger queue rather than silently truncating it.

For each case with a recorded interaction, the tool verifies the same application and observation context, recorded before/after observations, the mapper session, the direct live transition claim, captured screenshot and accessibility snapshot SHA-256 values and manifests, and the performed action receipt. It adds only missing endpoint observation IDs. It does not navigate, perform a new action, accept a claim, split a case, propose a contract, reconcile coverage, or assert a business outcome.

The transaction compares the original evidence, case and review state, interaction endpoints, claim support edges, capture edges, and artifact metadata before writing. It stores an immutable `quest_case_endpoint_enrichment` record with the original, added, and final IDs and fingerprints. A repeat pass sees no missing IDs and performs no write. Proposed, reviewed, split, derived, or reconciled cases are left untouched. A case with branching or unrelated evidence may still require an independently reviewed split.

Install the additive schema with `node install-review-schema.mjs` before applying the repair. The disposable check is `node test/integration-case-endpoint-closure.mjs`; it starts a separate in-memory SurrealDB and never writes to the pilot database. The final contract reviewer re-verifies local bytes because filesystem content is not locked by the SurrealDB transaction.
