-- Install after case-contracts.surql and case-splits.surql.
-- Structural evidence repair only. This table never changes claim standing or case status.
DEFINE TABLE OVERWRITE quest_case_endpoint_enrichment SCHEMAFULL TYPE NORMAL
  COMMENT "Immutable proof that an open case acquired only recorded before/after observation references.";
DEFINE FIELD OVERWRITE application ON quest_case_endpoint_enrichment TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE scope ON quest_case_endpoint_enrichment TYPE record<mapping_scope> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE context ON quest_case_endpoint_enrichment TYPE record<observation_context> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE coverage_case ON quest_case_endpoint_enrichment TYPE record<coverage_case> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE source_id ON quest_case_endpoint_enrichment TYPE string READONLY;
DEFINE FIELD OVERWRITE old_evidence_refs ON quest_case_endpoint_enrichment TYPE array<record<ui_observation | interaction_occurrence>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE added_evidence_refs ON quest_case_endpoint_enrichment TYPE array<record<ui_observation>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE new_evidence_refs ON quest_case_endpoint_enrichment TYPE array<record<ui_observation | interaction_occurrence>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE interaction_refs ON quest_case_endpoint_enrichment TYPE array<record<interaction_occurrence>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE supporting_claim_refs ON quest_case_endpoint_enrichment TYPE array<record<claim>> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE digest_added_artifact_refs ON quest_case_endpoint_enrichment TYPE option<array<record<artifact>>> REFERENCE ON DELETE REJECT READONLY
  COMMENT "Legacy receipt artifacts whose missing DB digest was filled from verified captured_in content and performed receipt bytes in this transaction.";
DEFINE FIELD OVERWRITE old_evidence_sha256 ON quest_case_endpoint_enrichment TYPE string READONLY ASSERT $value = /^[a-f0-9]{64}$/;
DEFINE FIELD OVERWRITE new_evidence_sha256 ON quest_case_endpoint_enrichment TYPE string READONLY ASSERT $value = /^[a-f0-9]{64}$/;
DEFINE FIELD OVERWRITE verified_artifact_sha256 ON quest_case_endpoint_enrichment TYPE string READONLY ASSERT $value = /^[a-f0-9]{64}$/;
DEFINE FIELD OVERWRITE verified_manifest_sha256 ON quest_case_endpoint_enrichment TYPE string READONLY ASSERT $value = /^[a-f0-9]{64}$/;
DEFINE FIELD OVERWRITE verifier ON quest_case_endpoint_enrichment TYPE string READONLY ASSERT $value = 'quest-endpoint-closure';
DEFINE FIELD OVERWRITE recorded_at ON quest_case_endpoint_enrichment TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE quest_endpoint_enrichment_case_prior ON quest_case_endpoint_enrichment FIELDS coverage_case, old_evidence_sha256 UNIQUE;
DEFINE INDEX OVERWRITE quest_endpoint_enrichment_scope ON quest_case_endpoint_enrichment FIELDS scope, coverage_case;
