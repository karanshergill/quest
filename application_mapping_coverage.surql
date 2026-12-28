-- Independent discovery denominator. Load after application_mapping_schema.surql and application_mapping_views.surql.
DEFINE TABLE OVERWRITE coverage_case SCHEMAFULL TYPE NORMAL COMMENT 'A discovered surface or workflow branch in one observation context, recorded independently of application claims.';
DEFINE FIELD OVERWRITE application ON coverage_case TYPE record<application> REFERENCE ON DELETE REJECT;
DEFINE FIELD OVERWRITE scope ON coverage_case TYPE record<mapping_scope> REFERENCE ON DELETE REJECT;
DEFINE FIELD OVERWRITE source_id ON coverage_case TYPE string;
DEFINE FIELD OVERWRITE area ON coverage_case TYPE string;
DEFINE FIELD OVERWRITE label ON coverage_case TYPE string;
DEFINE FIELD OVERWRITE context ON coverage_case TYPE string;
DEFINE FIELD OVERWRITE status ON coverage_case TYPE string ASSERT $value IN ['reconciled','observed_unmapped','unvisited','blocked','excluded'];
DEFINE FIELD OVERWRITE evidence ON coverage_case TYPE array<string> DEFAULT [];
DEFINE FIELD OVERWRITE map_records ON coverage_case TYPE array<record> REFERENCE ON DELETE REJECT DEFAULT [];
DEFINE FIELD OVERWRITE reason ON coverage_case TYPE option<string>;
DEFINE FIELD OVERWRITE reviewer ON coverage_case TYPE option<string>;
DEFINE FIELD OVERWRITE checked_at ON coverage_case TYPE datetime DEFAULT time::now();
DEFINE INDEX OVERWRITE coverage_case_key ON coverage_case FIELDS scope, source_id, context UNIQUE;
DEFINE FUNCTION OVERWRITE fn::coverage_report($app: record<application>, $sc: record<mapping_scope>) -> object {
  LET $cases = SELECT id, source_id, area, label, context, status, evidence, map_records, reason, reviewer, checked_at FROM coverage_case WHERE application = $app AND scope = $sc ORDER BY source_id;
  LET $open = $cases.filter(|$x| $x.status NOT IN ['reconciled','excluded']);
  LET $bad = $cases.filter(|$x| $x.status = 'reconciled' AND ($x.map_records.len() = 0 OR $x.evidence.len() = 0));
  LET $bad_exclusions = $cases.filter(|$x| $x.status = 'excluded' AND ($x.reason = NONE OR $x.reviewer = NONE));
  { application: $app, scope: $sc, total: $cases.len(), ready: $cases.len() > 0 AND $open.len() = 0 AND $bad.len() = 0 AND $bad_exclusions.len() = 0, reconciled: $cases.filter(|$x| $x.status = 'reconciled').len(), observed_unmapped: $cases.filter(|$x| $x.status = 'observed_unmapped').len(), unvisited: $cases.filter(|$x| $x.status = 'unvisited').len(), blocked: $cases.filter(|$x| $x.status = 'blocked').len(), excluded: $cases.filter(|$x| $x.status = 'excluded').len(), unresolved: $open, invalid_reconciliation: $bad, invalid_exclusion: $bad_exclusions }
} COMMENT 'Independent coverage denominator. Unvisited and blocked cases remain visible even when the map is internally consistent.';
