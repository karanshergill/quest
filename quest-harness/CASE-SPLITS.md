# Reviewed case partitions

Some observed coverage cases contain repeated captures or branching actions. They cannot form one exact, ordered case contract. Quest keeps the original case and its evidence, then lets an independent browser-free Pi reviewer partition it into narrower **open** cases.

1. Install additive review schema with node install-review-schema.mjs on the operator's private SurrealDB. This installs case-splits.surql after the claim and case review schemas.
2. Run node case-split-cli.mjs --domains host.example[,other.example]. Only exact in-scope domains are supplied. The local operator config provides credentials and the private evidence root.
3. The coordinator reads scoped candidates and delegates one parent at a time. The child verifies every linked capture and receipt against recorded SHA-256 bytes, checks the previous case-review IDs, and partitions the complete parent evidence set into ordered path children and explicit residual children.
4. A successful transaction retains the parent as superseded, sets its superseded_by split record, and creates observed_unmapped children with derived_from pointers. Every performed interaction belongs to exactly one child; endpoint observations may be shared. The union of child evidence equals the unchanged parent evidence. The split record stores the assignments and digests.
5. Claim and case review remain separate. A split accepts no claim, reconciles no case, and makes no application completeness assertion. A blocker leaves the parent open.

The default split goal reviews at most four parents. A queue row is a structural lead; artifact, scope, path, and lineage checks can still make the child decline to write. A residual child preserves evidence that cannot form a safe ordered path, so it remains an explicit mapping gap. The handoff export and map report include split lineage and previous review decisions.

Disposable validation: npm run check, CHROMIUM_PATH=/usr/bin/chromium npm test, and npm run test:integration. The last command starts an in-memory SurrealDB and checks tamper rejection, exact evidence assignment, idempotence, active coverage counts, and an unvisited branch remaining open.
