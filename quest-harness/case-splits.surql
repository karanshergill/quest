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
DEFINE FIELD OVERWRITE request_sha256 ON quest_case_split TYPE string READONLY ASSERT $value = /^[a-f0-9]{64}$/;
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

-- Mirror the active-denominator report for existing databases upgraded in place.
DEFINE FUNCTION OVERWRITE fn::coverage_report($app: record<application>, $sc: record<mapping_scope>) -> object {
  LET $cases = SELECT id, source_id, area, label, context, observed_context, status, evidence, evidence_refs, map_records, derived_from, superseded_by, reason, reviewer, checked_at FROM coverage_case WHERE application = $app AND scope = $sc ORDER BY source_id;
  LET $active = $cases.filter(|$x| $x.status != 'superseded');
  LET $open = $active.filter(|$x| $x.status NOT IN ['reconciled','excluded']);
  LET $bad = $cases.filter(|$x| $x.status = 'reconciled' AND ($x.map_records.len() = 0 OR ($x.evidence_refs ?? []).len() = 0 OR $x.observed_context = NONE OR !$x.observed_context.exists() OR $x.map_records.any(|$r| !$r.exists()) OR ($x.evidence_refs ?? []).any(|$r| !$r.exists())));
  LET $bad_exclusions = $cases.filter(|$x| $x.status = 'excluded' AND ($x.reason = NONE OR $x.reviewer = NONE));
  LET $bad_supersession = $cases.filter(|$x| $x.status = 'superseded' AND ($x.superseded_by = NONE OR !$x.superseded_by.exists()));
  { application: $app, scope: $sc, total: $active.len(), total_records: $cases.len(), superseded: $cases.filter(|$x| $x.status = 'superseded').len(), db_ready: $active.len() > 0 AND $open.len() = 0 AND $bad.len() = 0 AND $bad_exclusions.len() = 0 AND $bad_supersession.len() = 0, reconciled: $active.filter(|$x| $x.status = 'reconciled').len(), observed_unmapped: $active.filter(|$x| $x.status = 'observed_unmapped').len(), unvisited: $active.filter(|$x| $x.status = 'unvisited').len(), blocked: $active.filter(|$x| $x.status = 'blocked').len(), excluded: $active.filter(|$x| $x.status = 'excluded').len(), unresolved: $open, invalid_reconciliation: $bad, invalid_exclusion: $bad_exclusions, invalid_supersession: $bad_supersession }
} COMMENT 'Inventory progress. Use fn::review_mapping and external evidence verification for acceptance.';
