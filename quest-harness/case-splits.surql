-- Additive migration after application_mapping_coverage.surql and case-contracts.surql.
-- A split changes only inventory granularity. It never accepts claims or reconciles cases.
DEFINE TABLE OVERWRITE quest_case_split SCHEMAFULL TYPE NORMAL
  COMMENT "Immutable, reviewed partition of one observed aggregate case; original evidence remains attached to parent.";
DEFINE FIELD OVERWRITE application ON quest_case_split TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE scope ON quest_case_split TYPE record<mapping_scope> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE context ON quest_case_split TYPE record<observation_context> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE parent ON quest_case_split TYPE record<coverage_case> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE children ON quest_case_split TYPE array<record<coverage_case>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE evidence_refs ON quest_case_split TYPE array<record<ui_observation | interaction_occurrence | artifact>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE assignments ON quest_case_split TYPE array<object> FLEXIBLE READONLY;
DEFINE FIELD OVERWRITE parent_evidence_sha256 ON quest_case_split TYPE string READONLY ASSERT $value = /^[a-f0-9]{64}$/;
DEFINE FIELD OVERWRITE assignment_sha256 ON quest_case_split TYPE string READONLY ASSERT $value = /^[a-f0-9]{64}$/;
DEFINE FIELD OVERWRITE verified_artifact_sha256 ON quest_case_split TYPE string READONLY ASSERT $value = /^[a-f0-9]{64}$/;
DEFINE FIELD OVERWRITE reason ON quest_case_split TYPE string READONLY ASSERT string::len($value) >= 40 AND string::len($value) <= 400;
DEFINE FIELD OVERWRITE prior_review_refs ON quest_case_split TYPE array<record<quest_case_contract_review>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE reviewer_job_id ON quest_case_split TYPE string READONLY ASSERT $value = /^quest_[a-f0-9]{24}\.split_[a-f0-9]{20}$/;
DEFINE FIELD OVERWRITE reviewer ON quest_case_split TYPE string READONLY ASSERT $value = 'quest-split-reviewer';
DEFINE FIELD OVERWRITE recorded_at ON quest_case_split TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE quest_case_split_parent ON quest_case_split FIELDS parent UNIQUE;
DEFINE INDEX OVERWRITE quest_case_split_scope ON quest_case_split FIELDS scope, parent;

DEFINE FIELD OVERWRITE status ON coverage_case TYPE string
  ASSERT $value IN ['reconciled','observed_unmapped','unvisited','blocked','excluded','superseded'];
DEFINE FIELD OVERWRITE derived_from ON coverage_case TYPE option<record<coverage_case>>
  REFERENCE ON DELETE REJECT COMMENT "Immutable parent for a reviewed evidence partition.";
DEFINE FIELD OVERWRITE superseded_by ON coverage_case TYPE option<record<quest_case_split>>
  REFERENCE ON DELETE REJECT COMMENT "Reviewed split retaining this original aggregate and its evidence.";
