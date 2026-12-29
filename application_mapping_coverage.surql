-- Load after application_mapping_schema.surql and application_mapping_views.surql.
DEFINE TABLE OVERWRITE coverage_case SCHEMAFULL TYPE NORMAL COMMENT 'Independent inventory of a discovered surface or branch in one context.';
DEFINE FIELD OVERWRITE application ON coverage_case TYPE record<application> REFERENCE ON DELETE REJECT;
DEFINE FIELD OVERWRITE scope ON coverage_case TYPE record<mapping_scope> REFERENCE ON DELETE REJECT;
DEFINE FIELD OVERWRITE source_id ON coverage_case TYPE string;
DEFINE FIELD OVERWRITE area ON coverage_case TYPE string;
DEFINE FIELD OVERWRITE label ON coverage_case TYPE string;
DEFINE FIELD OVERWRITE context ON coverage_case TYPE string COMMENT 'Human-readable expected context, including blocked contexts.';
DEFINE FIELD OVERWRITE observed_context ON coverage_case TYPE option<record<observation_context>> REFERENCE ON DELETE REJECT COMMENT 'Typed context for an observed reconciliation.';
DEFINE FIELD OVERWRITE status ON coverage_case TYPE string ASSERT $value IN ['reconciled','observed_unmapped','unvisited','blocked','excluded','superseded'];
DEFINE FIELD OVERWRITE evidence ON coverage_case TYPE array<string> DEFAULT [] COMMENT 'Legacy local paths; the audit validates these against artifact references and SHA-256.';
DEFINE FIELD OVERWRITE evidence_refs ON coverage_case TYPE option<array<record<ui_observation | interaction_occurrence | artifact>>> REFERENCE ON DELETE REJECT DEFAULT [];
DEFINE FIELD OVERWRITE map_records ON coverage_case TYPE array<record> REFERENCE ON DELETE REJECT DEFAULT [];
DEFINE FIELD OVERWRITE discovered_job_id ON coverage_case TYPE option<string> COMMENT 'Mapper job that registered this case from verified browser evidence.';
DEFINE FIELD OVERWRITE discovered_capture_source_id ON coverage_case TYPE option<string> COMMENT 'Same-job capture source that established this discovered case.';
DEFINE FIELD OVERWRITE discovered_capture_sha256 ON coverage_case TYPE option<string> ASSERT $value = NONE OR string::len($value) = 64 COMMENT 'Digest of the verified capture manifest bytes at registration.';
DEFINE FIELD OVERWRITE derived_from ON coverage_case TYPE option<record<coverage_case>> REFERENCE ON DELETE REJECT COMMENT 'Parent aggregate case for a verified split child.';
DEFINE FIELD OVERWRITE superseded_by ON coverage_case TYPE option<record<quest_case_split>> REFERENCE ON DELETE REJECT COMMENT 'Immutable split that accounts for this parent evidence.';
DEFINE FIELD OVERWRITE reason ON coverage_case TYPE option<string>;
DEFINE FIELD OVERWRITE reviewer ON coverage_case TYPE option<string>;
DEFINE FIELD OVERWRITE checked_at ON coverage_case TYPE datetime DEFAULT time::now();
DEFINE INDEX OVERWRITE coverage_case_key ON coverage_case FIELDS scope, source_id, context UNIQUE;
DEFINE FIELD OVERWRITE sha256 ON artifact TYPE option<string> ASSERT $value = NONE OR string::len($value) = 64 COMMENT 'Expected digest of local artifact bytes; verify externally before handoff.';
DEFINE FUNCTION OVERWRITE fn::coverage_report($app: record<application>, $sc: record<mapping_scope>) -> object {
  LET $cases = SELECT id, source_id, area, label, context, observed_context, status, evidence, evidence_refs, map_records, derived_from, superseded_by, reason, reviewer, checked_at FROM coverage_case WHERE application = $app AND scope = $sc ORDER BY source_id;
  LET $active = $cases.filter(|$x| $x.status != 'superseded');
  LET $open = $active.filter(|$x| $x.status NOT IN ['reconciled','excluded']);
  LET $bad = $cases.filter(|$x| $x.status = 'reconciled' AND ($x.map_records.len() = 0 OR ($x.evidence_refs ?? []).len() = 0 OR $x.observed_context = NONE OR !$x.observed_context.exists() OR $x.map_records.any(|$r| !$r.exists()) OR ($x.evidence_refs ?? []).any(|$r| !$r.exists())));
  LET $bad_exclusions = $cases.filter(|$x| $x.status = 'excluded' AND ($x.reason = NONE OR $x.reviewer = NONE));
  LET $bad_supersession = $cases.filter(|$x| $x.status = 'superseded' AND ($x.superseded_by = NONE OR !$x.superseded_by.exists()));
  { application: $app, scope: $sc, total: $active.len(), total_records: $cases.len(), superseded: $cases.filter(|$x| $x.status = 'superseded').len(), db_ready: $active.len() > 0 AND $open.len() = 0 AND $bad.len() = 0 AND $bad_exclusions.len() = 0 AND $bad_supersession.len() = 0, reconciled: $active.filter(|$x| $x.status = 'reconciled').len(), observed_unmapped: $active.filter(|$x| $x.status = 'observed_unmapped').len(), unvisited: $active.filter(|$x| $x.status = 'unvisited').len(), blocked: $active.filter(|$x| $x.status = 'blocked').len(), excluded: $active.filter(|$x| $x.status = 'excluded').len(), unresolved: $open, invalid_reconciliation: $bad, invalid_exclusion: $bad_exclusions, invalid_supersession: $bad_supersession }
} COMMENT 'Inventory progress. Use fn::review_mapping and external evidence verification for acceptance.';
DEFINE FUNCTION OVERWRITE fn::review_mapping($app: record<application>, $sc: record<mapping_scope>) -> object {
  LET $c = fn::coverage_report($app,$sc);
  LET $g = fn::list_mapping_gaps($app,NONE,{scope:$sc,parts:[]});
  LET $m = fn::check_map(NONE,{scope:$sc,parts:[]});
  { application:$app, scope:$sc, coverage:$c, quest_gaps:$g.number, integrity_problems:$m.number, db_ready:$c.db_ready AND $g.number = 0 AND $m.number = 0, external_evidence_verification_required:true, blind_handoff_review_required:true }
} COMMENT 'Coordinator review with independent inventory, Quest gaps and integrity kept distinct.';
