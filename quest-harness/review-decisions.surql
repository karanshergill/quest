-- Quest auxiliary audit for reviewer outcomes that do not change claim standing.
-- Install once after the application mapping schema. This table is not a map
-- assertion and does not close mapping gaps.
DEFINE TABLE OVERWRITE quest_review_decision SCHEMAFULL TYPE NORMAL
  COMMENT "A scoped reviewer decision to decline or leave one observed candidate inconclusive.";
DEFINE FIELD OVERWRITE application ON quest_review_decision TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE scope ON quest_review_decision TYPE record<mapping_scope> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE context ON quest_review_decision TYPE record<observation_context> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE subject ON quest_review_decision TYPE record<claim> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE outcome ON quest_review_decision TYPE 'declined' | 'inconclusive' READONLY;
DEFINE FIELD OVERWRITE reason ON quest_review_decision TYPE string READONLY
  ASSERT string::len($value) >= 30 AND string::len($value) <= 400;
DEFINE FIELD OVERWRITE evidence_refs ON quest_review_decision
  TYPE array<record<ui_observation | interaction_occurrence>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE evidence_verified ON quest_review_decision TYPE bool READONLY;
DEFINE FIELD OVERWRITE verification_issue ON quest_review_decision TYPE option<string> READONLY
  ASSERT $value = NONE OR $value IN ['artifact_or_capture_verification_failed', 'structural_review_incomplete'];
DEFINE FIELD OVERWRITE review_job_id ON quest_review_decision TYPE string READONLY
  ASSERT $value = /^quest_[a-f0-9]{24}\.review_[a-f0-9]{20}$/;
DEFINE FIELD OVERWRITE reviewer ON quest_review_decision TYPE string READONLY
  ASSERT $value = 'quest-reviewer';
DEFINE FIELD OVERWRITE recorded_at ON quest_review_decision TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE quest_review_job_claim ON quest_review_decision FIELDS review_job_id, subject UNIQUE;
DEFINE INDEX OVERWRITE quest_review_scope_outcome ON quest_review_decision FIELDS scope, outcome;
