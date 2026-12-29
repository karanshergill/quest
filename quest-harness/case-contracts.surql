-- Install after the base schema, coverage inventory, and review decisions.
-- A proposal describes only a bounded black-box case. Acceptance is a separate
-- reviewer record; a contract does not imply application-wide completeness.
DEFINE TABLE OVERWRITE quest_case_contract SCHEMAFULL TYPE NORMAL
  COMMENT "Immutable mapper proposal for one scoped observed case.";
DEFINE FIELD OVERWRITE application ON quest_case_contract TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE scope ON quest_case_contract TYPE record<mapping_scope> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE context ON quest_case_contract TYPE record<observation_context> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE coverage_case ON quest_case_contract TYPE record<coverage_case> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE source_id ON quest_case_contract TYPE string READONLY;
DEFINE FIELD OVERWRITE proposer_job_id ON quest_case_contract TYPE string READONLY;
DEFINE FIELD OVERWRITE proposer ON quest_case_contract TYPE string READONLY ASSERT $value = 'quest-mapper';
DEFINE FIELD OVERWRITE proposal ON quest_case_contract TYPE object FLEXIBLE READONLY;
DEFINE FIELD OVERWRITE proposal_sha256 ON quest_case_contract TYPE string READONLY
  ASSERT $value = /^[a-f0-9]{64}$/;
DEFINE FIELD OVERWRITE evidence_refs ON quest_case_contract
  TYPE array<record<ui_observation | interaction_occurrence>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE claim_refs ON quest_case_contract TYPE array<record<claim>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE proposed_at ON quest_case_contract TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE quest_contract_case_digest ON quest_case_contract FIELDS coverage_case, proposal_sha256 UNIQUE;
DEFINE INDEX OVERWRITE quest_contract_scope_case ON quest_case_contract FIELDS scope, coverage_case;

DEFINE TABLE OVERWRITE quest_case_contract_review SCHEMAFULL TYPE NORMAL
  COMMENT "Independent decision on the exact case proposal; accepted decisions reconcile only that case.";
DEFINE FIELD OVERWRITE application ON quest_case_contract_review TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE scope ON quest_case_contract_review TYPE record<mapping_scope> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE context ON quest_case_contract_review TYPE record<observation_context> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE coverage_case ON quest_case_contract_review TYPE record<coverage_case> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE contract ON quest_case_contract_review TYPE record<quest_case_contract> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE proposal_sha256 ON quest_case_contract_review TYPE string READONLY ASSERT $value = /^[a-f0-9]{64}$/;
DEFINE FIELD OVERWRITE outcome ON quest_case_contract_review TYPE 'accepted' | 'declined' | 'inconclusive' READONLY;
DEFINE FIELD OVERWRITE reason ON quest_case_contract_review TYPE string READONLY
  ASSERT string::len($value) >= 30 AND string::len($value) <= 400;
DEFINE FIELD OVERWRITE evidence_refs ON quest_case_contract_review
  TYPE array<record<ui_observation | interaction_occurrence>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE claim_refs ON quest_case_contract_review TYPE array<record<claim>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE map_records ON quest_case_contract_review TYPE array<record> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE anchors ON quest_case_contract_review TYPE array<object> FLEXIBLE READONLY;
DEFINE FIELD OVERWRITE verification_issue ON quest_case_contract_review TYPE option<string> READONLY;
DEFINE FIELD OVERWRITE reviewer_job_id ON quest_case_contract_review TYPE string READONLY
  ASSERT $value = /^quest_[a-f0-9]{24}\.case_[a-f0-9]{20}$/;
DEFINE FIELD OVERWRITE reviewer ON quest_case_contract_review TYPE string READONLY
  ASSERT $value = 'quest-case-reviewer';
DEFINE FIELD OVERWRITE recorded_at ON quest_case_contract_review TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE quest_case_contract_one_review ON quest_case_contract_review FIELDS contract UNIQUE;
DEFINE INDEX OVERWRITE quest_case_review_scope_outcome ON quest_case_contract_review FIELDS scope, outcome;

DEFINE FIELD OVERWRITE contract_ref ON coverage_case TYPE option<record<quest_case_contract>>
  REFERENCE ON DELETE REJECT COMMENT "Accepted exact proposal for this case; inspect its independent decision.";
