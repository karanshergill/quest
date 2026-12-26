-- Application map: schema for the Application Mapping Specification 0.5
-- For SurrealDB 4.1. It uses named types (DEFINE TYPE), so it needs 4.1 or later; it was tested with 4.1.5.
-- Running this file again is safe: it replaces the definitions and leaves the data as it is.
-- The file application_mapping_views.surql adds the questions that can be asked. The data dictionary describes both.
--
-- HOW TO LOAD IT
--
--   Send the file as a query, with query() of an SDK or to the address /sql of the server:
--     curl -X POST http://localhost:8000/sql -u root:secret -H "Surreal-NS: assessment" -H "Surreal-DB: map"
--          -H "Accept: application/json" --data-binary @application_mapping_schema.surql
--   surreal import does not accept it. That command only takes files that begin with OPTION IMPORT, which switches the rules
--   of the schema off. It is meant for the files that surreal export writes, and for moving a map it is the right tool.
--
-- HOW THE MAP IS STORED
--
-- Tables        One table for each kind of record in the specification, named like the kind in a semantic key, with _ for -.
--               One relation table for each relationship: feature:x->has_screen->screen:y.
--               Relationships that every record needs exactly once, or an occurrence at most once, are fields instead:
--               the parent of a record, from_state and to_state of a transition, role (granted_to) and operation (permits)
--               of a permission, and context, session, endpoint, before, after and altered_from of an interaction.
--               What the application itself is or does is in the definition tables. What was seen is in the occurrence tables.
--
-- Unknown       A field without a value (NONE) means only that nothing is recorded. It never means no, none or absent.
--               'unknown' is written where a source states that the value is unknown. NULL is refused, except in captured values.
--
-- Fields that many tables share
--   application The application to which the record belongs. Derived where the record has a parent. A host has none.
--   slug        The assigned part of the semantic key. To rename a record, change its slug.
--   key         Derived: the semantic key, unique in its application. Keys of child records follow when a parent is renamed.
--   aliases     Earlier keys of the record. They are never given to another record.
--   all_keys    Derived: key and aliases, for looking a record up.
--   name        Display text, and description as well. Both can be edited at any time.
--   revision    Derived: the number of the latest revision, whose values the fields hold.
--   revisions   Empty while there is one revision. Otherwise the values that differed in each one, with the reason.
--   distinct_by Derived: what tells several relationships between the same two records apart, such as a condition.
--   names       Derived: the records that are named inside a condition, a list or an earlier revision, so that they are protected too.
--   recorded_at When the record was added to the map. It says nothing about when something was observed.
--
-- Claims        A statement about the application counts only if an active claim covers it. The claim gives the source, the basis,
--               the evidence, and where the statement applies. No other record repeats them.
--
-- HOW TO WRITE
--
--   1. INSERT IGNORE INTO ... and INSERT RELATION IGNORE INTO ... skip what is already there, so an import can be repeated.
--   2. CREATE claim (it starts as candidate), then RELATE claim->covers->record and RELATE claim->supported_by->evidence,
--      then UPDATE claim:x MERGE fn::standing_change(claim:x, 'active', 'reason', 'source', 'name') WHERE standing = 'candidate'.
--      With this WHERE, a repeated import leaves alone what has been decided about the claim since.
--   3. An unknown value can be filled in, and a list can grow. Any other change of a recorded value needs a revision:
--      UPDATE field:x MERGE fn::new_revision(field:x, { types: ['date'] }, 'only a date since release 2.4', 'name').
--      A value that no longer exists is given as NONE. The claims for the new values then name the new revision in covers.
--      What is filled in later is not attributed to earlier claims: a claim that covered 'all' then lists what it stated until
--      then. So write a claim for the new value as well, or, if the same evidence shows it: UPDATE covers SET values = 'all'.
--   4. The two ends of a relationship cannot be changed, and an UPDATE that tries it is ignored without an error.
--      Create the right relationship instead. The same goes for a permission with another reach or effect, once it is accepted.
--   5. What was seen never changes: occurrences, artifacts and captured content only get what was missing or unknown so far.
--      A context, too, can only become more precise.
--   6. What is added to an active claim needs the same acceptance as the claim. If an analyst has to accept it, set the claim
--      back to candidate first, or write another claim.
--   7. Two records that are the same thing are merged in one step: CREATE merged:[operation:finish, operation:complete_task]
--      merges the first into the second, with everything that names it. An analyst must have accepted a claim that covers
--      a same_as between them. The former keys become aliases, and the row in merged says what became of the other record.
--   8. A record is written after those that it names: definitions, relationships, people and objects, evidence, then claims.
--      After an import, fn::check_map() in the views file finds what can only be judged once everything is there.
--   9. A record cannot be deleted while another one names it, a claim covers it, or a claim rests on it.
--  10. If several programs write at the same time, each begins its transaction with
--      UPDATE ONLY application:x SET turn += 1 RETURN NONE; and repeats the transaction if the message says that it can be retried.
--      Without this, two writes at the same moment can together break a rule between two records. fn::check_map() finds that later.
--
-- No function in this file writes anything. fn::internal::... are parts of other definitions and are not meant to be called.

-- ============================================================================
-- Named types
-- ============================================================================

DEFINE TYPE OVERWRITE key_name AS string ASSERT $value = /^([a-z0-9]+(-[a-z0-9]+)*|\?)$/
	COMMENT "The assigned part of a semantic key: lowercase letters, digits and hyphens, or ? if it is not known yet.";
DEFINE TYPE OVERWRITE claim_basis AS 'observed' | 'documented' | 'inferred'
	COMMENT "What a claim rests on.";
DEFINE TYPE OVERWRITE claim_standing AS 'candidate' | 'active' | 'disputed' | 'superseded' | 'withdrawn'
	COMMENT "Candidate: proposed, not accepted. Active: accepted. Disputed: contradicted. Superseded: replaced by a newer claim. Withdrawn: wrong or recorded in error.";
DEFINE TYPE OVERWRITE comparison AS 'is' | 'is not' | 'contains' | 'is present' | 'is absent' | 'is less than' | 'is more than'
	COMMENT "How a test of a condition compares.";
DEFINE TYPE OVERWRITE condition_subject AS record<field | outcome | state | property | association | role | setting | screen | control> | 'response status' | 'page address'
		| 'visible text'
	COMMENT "What a test of a condition looks at.";
DEFINE TYPE OVERWRITE condition_value AS string | number | bool | null
		| record<endpoint | field | outcome | state | property | association | role | setting | screen | control>
	COMMENT "A fixed value or another record. A property stands for the value that it had before the request.";
DEFINE TYPE OVERWRITE condition_test AS {
	subject: condition_subject,
	comparison: comparison,
	value: option<condition_value | array<condition_value>>
}
	COMMENT "One test. A test for presence or absence has no value.";
DEFINE TYPE OVERWRITE condition AS array<condition_test>
	COMMENT "A list of tests that must all hold. What does not fit this form is kept in the note beside it.";
DEFINE TYPE OVERWRITE setting_value AS { setting: record<setting>, value: string }
	COMMENT "One setting with the value that it had.";
DEFINE TYPE OVERWRITE setting_values AS { setting: record<setting>, values: 'unknown' | array<string> }
	COMMENT "One setting with the values for which a statement holds.";
DEFINE TYPE OVERWRITE applicability AS {
	environment: 'all' | 'unknown' | array<record<environment>>,
	release: 'all' | 'unknown' | array<record<release>>,
	actor: 'all' | 'unknown' | array<record<role | identity>>,
	settings: 'all' | 'unknown' | array<setting_values>
}
	COMMENT "Where a statement holds, in four dimensions. Each is all, unknown, or a list.";
DEFINE TYPE OVERWRITE period AS { from: option<datetime>, until: option<datetime> }
	ASSERT $value.from = NONE OR $value.until = NONE OR $value.from <= $value.until OR { THROW 'A period does not end before it begins' }
	COMMENT "When something held. No start: it held when it was first seen. No end: it still held when it was last seen.";
DEFINE TYPE OVERWRITE revision_entry AS {
	number: int,
	values: object,
	why: option<string>,
	by: option<string>,
	at: option<datetime>,
	correction: bool
}
	COMMENT "One revision: the values that differed in it. A value that is null no longer exists in it. correction = the map was wrong, not the application changed.";
DEFINE TYPE OVERWRITE author AS { source: string, name: string }
	COMMENT "Who did something. An analyst is a named person with the source manual.";
DEFINE TYPE OVERWRITE standing_change AS { from: claim_standing, to: claim_standing, reason: string, by: author, at: datetime }
	COMMENT "One change of the standing of a claim.";
DEFINE TYPE OVERWRITE sometimes AS 'yes' | 'no' | 'sometimes'
	COMMENT "sometimes = it varied within one release, for example between two people.";
DEFINE TYPE OVERWRITE requirement AS 'required' | 'accepted when left out' | 'accepted when empty' | 'accepted when left out or empty'
	COMMENT "What the server does with an input field without a value. Only a refusal for this reason shows that it is required.";
DEFINE TYPE OVERWRITE field_place AS 'host' | 'path' | 'query' | 'header' | 'cookie' | 'body' | 'message'
	COMMENT "Where a contract field is found.";
DEFINE TYPE OVERWRITE object_reference AS { value: string, within: option<record<object>>, from: option<datetime>, until: option<datetime> }
	ASSERT $value.from = NONE OR $value.until = NONE OR $value.from <= $value.until OR { THROW 'A reference does not end before it begins' }
	COMMENT "A reference that the application uses for an object, the object inside which it is unique if it needs one, and when it was theirs.";
DEFINE TYPE OVERWRITE gap_kind AS 'unexplained address' | 'unplaced operation' | 'no known way in' | 'untried controls' | 'unsettled state' | 'unknown result'
		| 'unknown value source' | 'untested requirement' | 'unclassified occurrence' | 'unknown access' | 'missing role'
		| 'waiting for review' | 'conflict' | 'unsupported statement' | 'checklist item not met'
	COMMENT "The kinds of gap of section 9. All but the last two are found from the map alone.";
DEFINE TYPE OVERWRITE gap_decision AS { gap: gap_kind, records: array<record>, item: option<string>, reason: string, by: author, at: datetime }
	COMMENT "The decision of an analyst that closes one gap. It names every record that the gap names, as list_mapping_gaps returns them, and the item if the gap is an item of the checklist.";
DEFINE TYPE OVERWRITE checked_records AS 'target' | 'screen' | 'action' | 'operation' | 'operation that concerns a domain type' | 'operation that changes data' | 'outcome'
		| 'endpoint' | 'input field'
	COMMENT "What a mapping requirement looks at: the target itself, or the records of this kind that belong to it.";
DEFINE TYPE OVERWRITE sufficiency AS {
	for_each: checked_records,
	relationship: string,
	basis: array<claim_basis>,
	roles: option<array<record<role>>>,
	exceptions: option<array<record>>
}
	COMMENT "When a requirement is met: for each of these records, an active claim with one of these bases covers this relationship. relationship is the name of a relationship table, or permission. With roles, each record needs it for each of these roles.";
DEFINE TYPE OVERWRITE inference_rule AS {
	name: string,
	concludes: string,
	approved_by: string,
	approved_at: datetime,
	withdrawn_at: option<datetime>
}
	COMMENT "What a rule concludes and from what evidence, with its approval by an analyst.";

DEFINE PARAM OVERWRITE $claimable_values VALUE {
	site: ['purpose'],
	setting: ['meaning', 'known_values'],
	component: ['purpose', 'external', 'hosts'],
	feature: ['purpose', 'goal'],
	domain_type: ['meaning'],
	property: ['meaning', 'value_type', 'allowed_values'],
	association: ['kind', 'in_role', 'out_role', 'cardinality', 'meaning'],
	state: ['meaning', 'terminal'],
	transition: ['from_state', 'to_state', 'meaning', 'condition', 'condition_note'],
	rule: ['statement', 'condition', 'condition_note', 'applied'],
	screen: ['purpose'],
	area: ['purpose'],
	ui_state: ['recognized_by', 'recognition_note', 'meaning'],
	control: ['label', 'meaning', 'input'],
	action: ['meaning', 'inputs', 'effect'],
	operation: ['purpose'],
	outcome: ['class', 'meaning'],
	event: ['meaning'],
	contract: ['is_shape'],
	field: ['types', 'meaning', 'requirement', 'requirement_by_operation', 'value_source', 'address_parameter', 'fixed_value', 'fixed_by_operation', 'is_copy', 'copy_time_field'],
	sign_in: ['meaning', 'carried_in'],
	workflow: ['goal', 'completion'],
	step: ['kind', 'meaning', 'waits_for'],
	role: ['meaning', 'held_by'],
	permission: ['role', 'operation', 'effect', 'reach', 'limited_by'],
	served_by: ['path'],
	has_screen: ['role'],
	opens: ['condition', 'condition_note', 'new_address'],
	includes_area: ['usable', 'opening'],
	control_in_state: ['visible', 'enabled', 'required'],
	offers: ['condition', 'condition_note'],
	uses_control: ['role'],
	leads_to: ['cause', 'outcome', 'condition', 'condition_note'],
	represents_property: ['condition', 'condition_note'],
	invokes: ['condition', 'condition_note', 'repeated_every'],
	exposes_operation: ['role'],
	binds_to: ['selector', 'selector_note', 'is_default'],
	accepts_contract: ['representation'],
	returns_contract: ['recognized_by', 'recognition_note', 'outcome'],
	supplies_field: ['transformation', 'outcomes'],
	field_represents: ['condition', 'condition_note', 'end', 'within'],
	concerns_object: ['effects'],
	triggers_transition: ['condition', 'condition_note'],
	raises: ['condition', 'condition_note'],
	step_transition: ['condition', 'condition_note', 'choice'],
	has_role: ['held_on', 'through', 'periods'],
	owned_by: ['kind', 'periods'],
	linked_to: ['association', 'periods']
} COMMENT "The values of each kind of record that say something about the application. A claim names them, and they are protected within a revision.";

DEFINE PARAM OVERWRITE $definitions VALUE [
	'application', 'site', 'host', 'environment', 'release', 'setting', 'component', 'feature', 'domain_type', 'property', 'association', 'state',
	'transition', 'rule', 'screen', 'area', 'ui_state', 'control', 'action', 'operation', 'outcome', 'event', 'endpoint', 'contract', 'field', 'sign_in',
	'workflow', 'step', 'role', 'permission'
] COMMENT "The tables whose records have a semantic key.";

DEFINE PARAM OVERWRITE $statements VALUE [
	'served_by', 'part_of_feature', 'has_screen', 'has_action', 'concerns_domain', 'opens', 'includes_area', 'entry_state', 'control_in_state', 'offers',
	'uses_control', 'leads_to', 'represents_property', 'presents', 'invokes', 'exposes_operation', 'binds_to', 'accepts_contract', 'returns_contract',
	'uses_shape', 'accepts_sign_in', 'supplies_field', 'field_represents', 'concerns_object', 'triggers_transition', 'raises', 'governed_by',
	'provided_by', 'realizes', 'step_performs', 'step_role', 'step_waits_for', 'step_transition', 'has_role', 'owned_by', 'linked_to', 'same_as'
] COMMENT "The relationships that say something about the application. Each needs a claim.";

DEFINE PARAM OVERWRITE $part_of_identity VALUE {
	transition: ['from_state', 'to_state'],
	permission: ['role', 'operation', 'effect', 'reach', 'limited_by'],
	opens: ['condition', 'condition_note'],
	offers: ['condition', 'condition_note'],
	leads_to: ['cause', 'outcome', 'condition', 'condition_note'],
	represents_property: ['condition', 'condition_note'],
	invokes: ['condition', 'condition_note'],
	binds_to: ['selector', 'selector_note'],
	accepts_contract: ['representation'],
	returns_contract: ['recognized_by', 'recognition_note', 'outcome'],
	field_represents: ['condition', 'condition_note'],
	triggers_transition: ['condition', 'condition_note'],
	raises: ['condition', 'condition_note'],
	step_transition: ['condition', 'condition_note', 'choice'],
	has_role: ['held_on', 'through'],
	owned_by: ['kind'],
	linked_to: ['association']
} COMMENT "Values that tell a record from others. A claim that covers the existence of the record covers them too, except those that were unknown at the time.";

DEFINE PARAM OVERWRITE $merge_order VALUE [
	{ table: 'release', relation: false, can_name: ['environment'], identity: ['version', 'environment', 'window_start'], at: 'environment' },
	{ table: 'property', relation: false, can_name: ['domain_type'], identity: ['domain_type', 'slug'], at: 'domain_type', fixed: ['domain_type'] },
	{ table: 'association', relation: true, can_name: ['domain_type'], identity: ['in', 'out', 'slug'], at: 'in', fixed: ['in', 'out'] },
	{ table: 'state', relation: false, can_name: ['domain_type'], identity: ['domain_type', 'slug', 'lifecycle'], at: 'domain_type', fixed: ['domain_type'] },
	{ table: 'transition', relation: false, can_name: ['setting', 'domain_type', 'property', 'association', 'state', 'screen', 'control', 'outcome', 'endpoint', 'field', 'role'], identity: ['domain_type', 'lifecycle', 'from_state', 'to_state'], at: 'domain_type', fixed: ['domain_type'] },
	{ table: 'rule', relation: false, can_name: ['setting', 'property', 'association', 'state', 'screen', 'control', 'outcome', 'endpoint', 'field', 'role'], identity: ['slug'] },
	{ table: 'ui_state', relation: false, can_name: ['setting', 'property', 'association', 'state', 'screen', 'area', 'control', 'outcome', 'endpoint', 'field', 'role'], identity: ['parent', 'slug'], at: 'parent', fixed: ['parent'] },
	{ table: 'control', relation: false, can_name: ['screen', 'area'], identity: ['parent', 'slug', 'control_type'], at: 'parent', fixed: ['parent'] },
	{ table: 'outcome', relation: false, can_name: ['operation'], identity: ['operation', 'slug'], at: 'operation', fixed: ['operation'] },
	{ table: 'endpoint', relation: false, can_name: ['site'], identity: ['site', 'protocol', 'method', 'route'], at: 'site', fixed: ['site'] },
	{ table: 'contract', relation: false, can_name: ['operation', 'event', 'endpoint'], identity: ['slug', 'version', 'at', 'for_operation', 'part'], at: 'at' },
	{ table: 'field', relation: false, can_name: ['operation', 'contract', 'field'], identity: ['contract', 'place', 'path'], at: 'contract', fixed: ['contract'] },
	{ table: 'step', relation: false, can_name: ['workflow'], identity: ['workflow', 'slug'], at: 'workflow', fixed: ['workflow'] },
	{ table: 'permission', relation: false, can_name: ['property', 'rule', 'operation', 'role'], identity: ['role', 'operation', 'effect', 'reach', 'limited_by'], at: 'role', fixed: ['role', 'operation'] },
	{ table: 'exploration_session', relation: false, can_name: ['observation_context'] },
	{ table: 'ui_observation', relation: false, can_name: ['observation_context'] },
	{ table: 'interaction_occurrence', relation: false, can_name: ['endpoint', 'observation_context'] },
	{ table: 'workflow_occurrence', relation: false, can_name: ['object'] },
	{ table: 'object', relation: false, can_name: ['environment', 'domain_type', 'object', 'identity'], fixed: ['environment', 'domain_type'] },
	{ table: 'identity', relation: false, can_name: ['environment'], identity: ['environment', 'name'], at: 'environment', fixed: ['environment'] },
	{ table: 'observation_context', relation: false, can_name: ['environment', 'release', 'setting', 'identity'], identity: ['application', 'environment', 'release', 'identity', 'settings'], fixed: ['environment', 'release', 'identity', 'settings'] },
	{ table: 'claim', relation: false, can_name: 'any' },
	{ table: 'mapping_scope', relation: false, can_name: 'any' },
	{ table: 'mapping_requirement', relation: false, can_name: 'any' },
	{ table: 'served_by', relation: true, can_name: ['site', 'host', 'environment'], identity: ['in', 'out', 'environment'], at: 'in' },
	{ table: 'part_of_feature', relation: true, can_name: ['feature'], identity: ['in', 'out'], at: 'in', only_one: true },
	{ table: 'has_screen', relation: true, can_name: ['feature', 'screen'], identity: ['in', 'out'], at: 'in' },
	{ table: 'has_action', relation: true, can_name: ['feature', 'action'], identity: ['in', 'out'], at: 'in' },
	{ table: 'concerns_domain', relation: true, can_name: ['feature', 'domain_type'], identity: ['in', 'out'], at: 'in' },
	{ table: 'opens', relation: true, can_name: ['setting', 'property', 'association', 'state', 'screen', 'ui_state', 'control', 'outcome', 'endpoint', 'field', 'role'], identity: ['in', 'out', 'condition'], at: 'in' },
	{ table: 'includes_area', relation: true, can_name: ['screen', 'area', 'ui_state'], identity: ['in', 'out'], at: 'in' },
	{ table: 'entry_state', relation: true, can_name: ['feature', 'ui_state'], identity: ['in', 'out'], at: 'in' },
	{ table: 'control_in_state', relation: true, can_name: ['ui_state', 'control'], identity: ['in', 'out'], at: 'in' },
	{ table: 'offers', relation: true, can_name: ['setting', 'property', 'association', 'state', 'screen', 'area', 'ui_state', 'control', 'action', 'outcome', 'endpoint', 'field', 'role'], identity: ['in', 'out', 'condition'], at: 'in' },
	{ table: 'uses_control', relation: true, can_name: ['control', 'action'], identity: ['in', 'out'], at: 'in' },
	{ table: 'leads_to', relation: true, can_name: ['setting', 'component', 'property', 'association', 'state', 'screen', 'area', 'ui_state', 'control', 'action', 'outcome', 'event', 'endpoint', 'field', 'role'], identity: ['in', 'out', 'cause', 'outcome', 'condition'], at: 'in' },
	{ table: 'represents_property', relation: true, can_name: ['setting', 'property', 'association', 'state', 'screen', 'control', 'outcome', 'endpoint', 'field', 'role'], identity: ['in', 'out', 'condition'], at: 'in' },
	{ table: 'presents', relation: true, can_name: ['domain_type', 'state', 'screen', 'ui_state'], identity: ['in', 'out'], at: 'in' },
	{ table: 'invokes', relation: true, can_name: ['setting', 'property', 'association', 'state', 'screen', 'area', 'ui_state', 'control', 'action', 'operation', 'outcome', 'event', 'endpoint', 'field', 'role'], identity: ['in', 'out', 'condition'], at: 'in' },
	{ table: 'exposes_operation', relation: true, can_name: ['feature', 'operation'], identity: ['in', 'out'], at: 'in' },
	{ table: 'binds_to', relation: true, can_name: ['setting', 'property', 'association', 'state', 'screen', 'control', 'operation', 'outcome', 'event', 'endpoint', 'field', 'role'], identity: ['in', 'out', 'selector'], at: 'in' },
	{ table: 'accepts_contract', relation: true, can_name: ['endpoint', 'contract', 'binds_to'], identity: ['in', 'out', 'representation'], at: 'in' },
	{ table: 'returns_contract', relation: true, can_name: ['setting', 'property', 'association', 'state', 'screen', 'control', 'outcome', 'event', 'endpoint', 'contract', 'field', 'role', 'binds_to'], identity: ['in', 'out', 'recognized_by', 'outcome'], at: 'in' },
	{ table: 'uses_shape', relation: true, can_name: ['contract', 'field'], identity: ['in', 'out'], at: 'in', only_one: true },
	{ table: 'accepts_sign_in', relation: true, can_name: ['endpoint', 'sign_in', 'binds_to'], identity: ['in', 'out'], at: 'in' },
	{ table: 'supplies_field', relation: true, can_name: ['component', 'control', 'outcome', 'field', 'sign_in'], identity: ['in', 'out'], at: 'in' },
	{ table: 'field_represents', relation: true, can_name: ['setting', 'domain_type', 'property', 'association', 'state', 'screen', 'control', 'outcome', 'endpoint', 'field', 'role'], identity: ['in', 'out', 'condition'], at: 'in' },
	{ table: 'concerns_object', relation: true, can_name: ['domain_type', 'operation'], identity: ['in', 'out'], at: 'in' },
	{ table: 'triggers_transition', relation: true, can_name: ['setting', 'property', 'association', 'state', 'transition', 'screen', 'control', 'outcome', 'event', 'endpoint', 'field', 'role'], identity: ['in', 'out', 'condition'], at: 'in' },
	{ table: 'raises', relation: true, can_name: ['setting', 'property', 'association', 'state', 'transition', 'screen', 'control', 'outcome', 'event', 'endpoint', 'field', 'role'], identity: ['in', 'out', 'condition'], at: 'in' },
	{ table: 'governed_by', relation: true, can_name: ['feature', 'domain_type', 'property', 'transition', 'rule', 'operation', 'workflow', 'step'], identity: ['in', 'out'], at: 'in' },
	{ table: 'provided_by', relation: true, can_name: ['site', 'component', 'operation', 'event'], identity: ['in', 'out'], at: 'in' },
	{ table: 'realizes', relation: true, can_name: ['feature', 'workflow'], identity: ['in', 'out'], at: 'in' },
	{ table: 'step_performs', relation: true, can_name: ['action', 'operation', 'step'], identity: ['in', 'out'], at: 'in' },
	{ table: 'step_role', relation: true, can_name: ['step', 'role'], identity: ['in', 'out'], at: 'in' },
	{ table: 'step_waits_for', relation: true, can_name: ['transition', 'event', 'step'], identity: ['in', 'out'], at: 'in' },
	{ table: 'step_transition', relation: true, can_name: ['setting', 'property', 'association', 'state', 'screen', 'control', 'outcome', 'endpoint', 'field', 'step', 'role'], identity: ['in', 'out', 'condition', 'choice'], at: 'in' },
	{ table: 'has_role', relation: true, can_name: ['role', 'object', 'identity'], identity: ['in', 'out', 'held_on', 'through'], at: 'in' },
	{ table: 'owned_by', relation: true, can_name: ['object', 'identity'], identity: ['in', 'out', 'kind'], at: 'in' },
	{ table: 'linked_to', relation: true, can_name: ['association', 'object'], identity: ['in', 'out', 'association'], at: 'in' },
	{ table: 'instance_of', relation: true, can_name: ['component', 'ui_state', 'action', 'operation', 'event', 'workflow'], identity: ['in', 'out'], at: 'in' },
	{ table: 'resulted_in', relation: true, can_name: ['outcome', 'object'], identity: ['in', 'out', 'for_object'], at: 'in' },
	{ table: 'involves', relation: true, can_name: ['association', 'state', 'object'], identity: ['in', 'out', 'how', 'copy_of'], at: 'in' },
	{ table: 'part_of_run', relation: true, can_name: ['step'], identity: ['in', 'out', 'step'], at: 'in' },
	{ table: 'same_as', relation: true, can_name: ['site', 'host', 'environment', 'release', 'setting', 'component', 'feature', 'domain_type', 'property', 'association', 'state', 'transition', 'rule', 'screen', 'area', 'ui_state', 'control', 'action', 'operation', 'outcome', 'event', 'endpoint', 'contract', 'field', 'sign_in', 'workflow', 'step', 'role', 'permission', 'object', 'identity'], identity: ['in', 'out'], at: 'in' },
	{ table: 'about', relation: true, can_name: ['site', 'host', 'environment', 'release', 'setting', 'component', 'feature', 'domain_type', 'property', 'association', 'state', 'transition', 'rule', 'screen', 'area', 'ui_state', 'control', 'action', 'operation', 'outcome', 'event', 'endpoint', 'contract', 'field', 'sign_in', 'workflow', 'step', 'role', 'permission', 'object'], identity: ['in', 'out'], at: 'in' }
] COMMENT "For merging two records: the tables in the order in which their records depend on each other. can_name: the kinds of records that a record of this table can name. identity: what a record is found by. at: the part of it through which others are found. fixed: what two records must have in common to be merged.";

DEFINE PARAM OVERWRITE $link_fields VALUE {
	release: ['environment'],
	property: ['domain_type'],
	association: ['in', 'out'],
	state: ['domain_type'],
	transition: ['domain_type', 'names'],
	rule: ['names'],
	ui_state: ['parent', 'names'],
	control: ['parent'],
	outcome: ['operation'],
	endpoint: ['site'],
	contract: ['at', 'for_operation'],
	field: ['contract', 'address_parameter', 'copy_time_field', 'names'],
	step: ['workflow'],
	permission: ['role', 'operation', 'limited_by'],
	exploration_session: ['context'],
	ui_observation: ['context', 'session'],
	interaction_occurrence: ['context', 'session', 'endpoint', 'before', 'after', 'altered_from'],
	workflow_occurrence: ['object'],
	object: ['environment', 'domain_type', 'belongs_to', 'names'],
	identity: ['environment'],
	observation_context: ['names'],
	claim: ['names'],
	mapping_scope: ['features', 'roles', 'included', 'names'],
	mapping_requirement: ['scope', 'target', 'names'],
	served_by: ['in', 'out', 'environment'],
	part_of_feature: ['in', 'out'],
	has_screen: ['in', 'out'],
	has_action: ['in', 'out'],
	concerns_domain: ['in', 'out'],
	opens: ['in', 'out', 'new_address', 'names'],
	includes_area: ['in', 'out', 'names'],
	entry_state: ['in', 'out'],
	control_in_state: ['in', 'out'],
	offers: ['in', 'out', 'names'],
	uses_control: ['in', 'out'],
	leads_to: ['in', 'out', 'outcome', 'names'],
	represents_property: ['in', 'out', 'names'],
	presents: ['in', 'out'],
	invokes: ['in', 'out', 'names'],
	exposes_operation: ['in', 'out'],
	binds_to: ['in', 'out', 'names'],
	accepts_contract: ['in', 'out'],
	returns_contract: ['in', 'out', 'outcome', 'names'],
	uses_shape: ['in', 'out'],
	accepts_sign_in: ['in', 'out'],
	supplies_field: ['in', 'out', 'outcomes', 'names'],
	field_represents: ['in', 'out', 'within', 'names'],
	concerns_object: ['in', 'out'],
	triggers_transition: ['in', 'out', 'names'],
	raises: ['in', 'out', 'names'],
	governed_by: ['in', 'out'],
	provided_by: ['in', 'out'],
	realizes: ['in', 'out'],
	step_performs: ['in', 'out'],
	step_role: ['in', 'out'],
	step_waits_for: ['in', 'out'],
	step_transition: ['in', 'out', 'names'],
	has_role: ['in', 'out', 'through', 'names'],
	owned_by: ['in', 'out'],
	linked_to: ['in', 'out', 'association'],
	captured_in: ['in', 'out'],
	instance_of: ['in', 'out'],
	resulted_in: ['in', 'out', 'for_object'],
	involves: ['in', 'out', 'states', 'excluded_states', 'no_container'],
	correlated_with: ['in', 'out'],
	part_of_run: ['in', 'out', 'step'],
	covers: ['in', 'out', 'names'],
	supported_by: ['in', 'out'],
	contradicted_by: ['in', 'out'],
	supersedes: ['in', 'out'],
	same_as: ['in', 'out'],
	made_request: ['in', 'out'],
	about: ['in', 'out'],
	arises_from: ['in', 'out']
} COMMENT "The fields of each table through which its records name others. While a record is named in one of them, it cannot be deleted.";

-- ============================================================================
-- Functions that the definitions below use. None of them writes.
-- ============================================================================

DEFINE FUNCTION OVERWRITE fn::internal::key_part($key: string) -> string {
	$key.slice($key.split(':')[0].len() + 1)
} COMMENT "The key without its kind: operation:close-task gives close-task.";

DEFINE FUNCTION OVERWRITE fn::internal::state_part($state: any) -> string {
	IF $state = 'nothing' { '' } ELSE IF $state = 'unknown' { '?' } ELSE { $state.slug }
} COMMENT "How a state appears in the key of a transition.";

DEFINE FUNCTION OVERWRITE fn::internal::state_fits($state: any, $domain_type: record<domain_type>, $lifecycle: string) -> bool {
	!type::is_record($state) OR ($state.domain_type = $domain_type AND $state.lifecycle = $lifecycle)
} COMMENT "Both states of a transition belong to its domain type and lifecycle.";

DEFINE FUNCTION OVERWRITE fn::internal::name_is_free($table: string, $application: record<application>, $slug: string) -> bool {
	$slug = '?' OR count(SELECT VALUE id FROM type::table($table) WHERE application = $application AND slug = $slug) = 0
} COMMENT "A screen and an area cannot share a name.";

DEFINE FUNCTION OVERWRITE fn::internal::in_application($value: any, $application: record<application>) -> bool {
	IF type::is_record($value) { RETURN $value.application = $application OR record::tb($value) = 'host' };
	IF type::is_array($value) { RETURN $value.all(|$v| !type::is_record($v) OR $v.application = $application) };
	true
} COMMENT "Every record that a value names belongs to this application.";

DEFINE FUNCTION OVERWRITE fn::internal::records_in($value: any) -> array<record> {
	IF type::is_record($value) { RETURN [$value] };
	IF type::is_object($value) { RETURN fn::internal::records_in(object::values($value)) };
	IF type::is_array($value) { RETURN array::flatten($value.filter(|$v| type::is_record($v) OR type::is_array($v) OR type::is_object($v)).map(|$v| fn::internal::records_in($v))) };
	[]
} COMMENT "Every record that is named anywhere inside a value.";

DEFINE FUNCTION OVERWRITE fn::internal::named_in($values: array) -> option<array<record>> {
	LET $found = array::distinct(fn::internal::records_in($values));
	IF $found.len() = 0 { NONE } ELSE { $found }
} COMMENT "The records that are named inside these values, for the field names, which protects them.";

DEFINE FUNCTION OVERWRITE fn::internal::named_here($names: option<array<record>>, $application: option<record<application>>) -> bool {
	LET $other = ($names ?? []).find(|$r| $r.application != $application AND $r != $application AND (record::tb($r) != 'host' OR !record::exists($r)));
	IF $other = NONE { RETURN true };
	THROW <string> $other + (IF record::exists($other) { ' is named here, but belongs to another application' } ELSE { ' is named here, but does not exist' })
} COMMENT "What is named in a condition, a list or an earlier revision exists and belongs to this application.";

DEFINE FUNCTION OVERWRITE fn::internal::applicability_fits($applies: option<applicability>, $application: record<application>) -> bool {
	$applies = NONE OR (fn::internal::in_application($applies.environment, $application) AND fn::internal::in_application($applies.release, $application) AND fn::internal::in_application($applies.actor, $application)
		AND ($applies.settings IN ['all', 'unknown'] OR fn::internal::in_application(($applies.settings).map(|$s| $s.setting), $application)))
} COMMENT "The environments, releases, actors and settings of an applicability belong to this application.";

DEFINE FUNCTION OVERWRITE fn::internal::valid_condition($condition: option<condition>, $application: record<application>) -> bool {
	IF $condition = NONE { RETURN true };
	IF $condition.len() = 0 { THROW 'A condition has at least one test. Leave it out if there is none' };
	FOR $t IN $condition {
		LET $kind = IF type::is_record($t.subject) { record::tb($t.subject) } ELSE { '' };
		IF $kind != '' AND $t.subject.application != $application { THROW 'A condition names a record of another application: ' + <string> $t.subject };
		IF !fn::internal::in_application($t.value, $application) { THROW 'A condition names a record of another application: ' + <string> $t.value };
		IF $kind IN ['state', 'association', 'role', 'outcome', 'screen'] AND $t.comparison NOT IN ['is present', 'is absent'] { THROW 'A ' + $kind + ' is tested only with is present or is absent' };
		IF $t.subject = 'visible text' {
			IF $t.comparison NOT IN ['contains', 'is absent'] OR !type::is_string($t.value) { THROW 'Visible text is tested with contains or is absent, and the value is the text' };
		} ELSE IF $t.comparison IN ['is present', 'is absent'] {
			IF $t.value != NONE AND !($kind = 'association' AND $t.value IN ['in', 'out']) { THROW 'A test for presence or absence has no value. For an association between objects of one type, it is in or out: the end at which the object stands' };
		} ELSE IF $t.value = NONE { THROW 'The comparison ' + $t.comparison + ' needs a value' };
	};
	true
} COMMENT "Checks what the type of a condition cannot express.";

DEFINE FUNCTION OVERWRITE fn::internal::only_added($before: object, $after: object, $names: array<string>) -> bool {
	LET $changed = $names.find(|$n| $before[$n] NOT IN [NONE, 'unknown', $after[$n]]);
	IF $changed != NONE { THROW 'What was recorded in `' + $changed + '` of ' + <string> $after.id + ' never changes. Only what is missing can be added' };
	true
} COMMENT "What was seen is evidence. It never changes, but what is missing or unknown can be added later.";

DEFINE FUNCTION OVERWRITE fn::internal::content_kept($before: any, $after: any, $of: record, $row: record) -> bool {
	-- a response can be added to its request, and values are only a help for reading
	IF type::is_object($before) AND type::is_object($after) AND object::keys($before).all(|$k| $k = 'values' OR $before[$k] = $after[$k]) { RETURN true };
	THROW 'The captured content of ' + <string> $of + ' never changes. Only what is missing can be added. If the import was wrong, delete ' + <string> $row + ' and write it again'
} COMMENT "Captured content is evidence.";

DEFINE FUNCTION OVERWRITE fn::internal::in_one_environment($a: any, $b: any) -> bool {
	IF $a.environment = $b.environment { RETURN true };
	LET $merges = fn::internal::merges_under_way();
	fn::internal::renewed($a.environment, $merges) = fn::internal::renewed($b.environment, $merges)
} COMMENT "Both belong to one environment, or to two that are being merged.";

DEFINE FUNCTION OVERWRITE fn::internal::condition_text($condition: option<condition>) -> string {
	IF $condition = NONE { '' } ELSE { <string> array::sort($condition.map(|$t| [$t.subject, $t.comparison, $t.value])) }
} COMMENT "One text for one set of tests, whatever their order.";

DEFINE FUNCTION OVERWRITE fn::internal::within_session($visit: record<exploration_session>, $time: option<datetime>) -> bool {
	$time = NONE OR (($visit.started_at = NONE OR $time >= $visit.started_at) AND ($visit.ended_at = NONE OR $time <= $visit.ended_at))
} COMMENT "An occurrence falls within the period of its session.";

DEFINE FUNCTION OVERWRITE fn::internal::is_external($component: record) -> bool {
	$component.external = true OR ($component.revisions ?? []).any(|$r| $r.values.external = true)
} COMMENT "The component belongs to somebody else, at least according to one of its revisions.";

DEFINE FUNCTION OVERWRITE fn::internal::window_fits($release: any, $context: object) -> bool {
	$release = 'unknown' OR $context.environment = 'unknown' OR $release.version != NONE OR $release.environment = NONE OR fn::internal::in_one_environment($release, $context)
} COMMENT "A release window stands for what ran in one environment. A version can run in several.";

DEFINE FUNCTION OVERWRITE fn::internal::instance_fits($occurrence: record, $definition: record) -> bool {
	LET $d = record::tb($definition);
	IF record::tb($occurrence) = 'ui_observation' { RETURN $d = 'ui_state' OR ($d = 'component' AND fn::internal::is_external($definition)) };
	IF record::tb($occurrence) = 'workflow_occurrence' { RETURN $d = 'workflow' };
	IF $occurrence.kind = 'ui' { RETURN $d = 'action' };
	$d IN ['operation', 'event']
} COMMENT "The permitted pairs of instance_of.";

DEFINE FUNCTION OVERWRITE fn::internal::values_exist($record: record, $values: any) -> bool {
	IF $values = 'all' { RETURN true };
	LET $known = array::union($claimable_values[record::tb($record)] ?? [], ['existence']);
	FOR $v IN $values { IF $v.split('/')[0] NOT IN $known { THROW 'A ' + record::tb($record) + ' has no value `' + $v + '`. It has: ' + $known.join(', ') } };
	$values.len() > 0
} COMMENT "A claim names only values that this kind of record has.";

DEFINE FUNCTION OVERWRITE fn::internal::differs_fit($record: record, $differs: object) -> bool {
	LET $names = object::keys($differs);
	IF $names.len() = 0 OR $names CONTAINS 'existence' OR !fn::internal::values_exist($record, $names) { THROW 'differs names at least one value that the claim gives differently' };
	LET $data = SELECT * FROM ONLY $record;
	LET $wrong = $names.find(|$n| $n != 'fixed_value' AND $data[$n] != NONE AND $differs[$n] != NULL AND type::is_array($data[$n]) != type::is_array($differs[$n]));
	IF $wrong != NONE { THROW 'The value `' + $wrong + '` in differs has another form than in ' + <string> $record + ': ' + (IF type::is_array($data[$wrong]) { 'it is a list' } ELSE { 'it is a single value' }) };
	true
} COMMENT "What a claim gives differently is a value of this kind of record, in the same form. null: there is no such value.";

DEFINE FUNCTION OVERWRITE fn::internal::entry_name($entry: any) -> string {
	IF !type::is_object($entry) { RETURN <string> $entry };
	LET $r = $entry.operation ?? $entry.screen_state;
	IF $r != NONE { <string> $r } ELSE { (IF $entry.from = NONE { '' } ELSE { <string> $entry.from }) + '..' + (IF $entry.until = NONE { '' } ELSE { <string> $entry.until }) }
} COMMENT "The name of one entry of a list in covers.values, after the name of the list: types/text, requirement_by_operation/operation:close_task, periods/2026-01-01T00:00:00Z..";

DEFINE FUNCTION OVERWRITE fn::internal::list_grows($before: any, $after: any) -> bool {
	IF !type::is_array($before) OR !type::is_array($after) { RETURN false };
	$before.all(|$x| $x = 'unknown' OR $after CONTAINS $x
		OR (type::is_object($x) AND object::keys($x) ALLINSIDE ['from', 'until'] AND $after.any(|$y| $x.from IN [NONE, $y.from] AND $x.until IN [NONE, $y.until])))
} COMMENT "Every entry is still there. The open start or end of a period can be filled in.";

DEFINE FUNCTION OVERWRITE fn::internal::history_kept($was: object, $now: object, $merges: object) -> bool {
	LET $old = fn::internal::renewed(($was.revisions ?? []), $merges);
	LET $new = $now.revisions;
	-- until there is a second revision, the record itself is the first one
	LET $first = IF $old.len() = 0 AND $new.len() > 0 { [{ number: 1, values: {}, correction: false }] } ELSE { $old };
	$new.len() <= $first.len() + 1 AND $new.map(|$x| $x.number) = array::range(1..=$new.len())
		AND array::sequence(0, $first.len()).all(|$i| {
			LET $a = $first[$i];
			LET $b = $new[$i] ?? { values: {} };
			RETURN object::remove($a, 'values') = object::remove($b, 'values') AND object::keys($a.values) ALLINSIDE object::keys($b.values)
				AND object::keys($b.values).all(|$n| $a.values[$n] = $b.values[$n] OR fn::internal::list_grows($a.values[$n], $b.values[$n]) OR ($i = 0 AND $a.values[$n] = NONE AND fn::internal::renewed($was[$n], $merges) = $b.values[$n]))
		})
} COMMENT "Earlier revisions stay as they are. The first one gets the values that a later one changes, and lists can grow.";

DEFINE FUNCTION OVERWRITE fn::internal::values_kept($was: object, $now: object) -> object {
	LET $old = $was.revisions ?? [];
	LET $all = $now.revisions ?? [];
	LET $new = IF $all.len() > $old.len() { array::last($all).values } ELSE { {} };
	LET $changed = ($claimable_values[record::tb($now.id)] ?? []).filter(|$n| $was[$n] != $now[$n] AND ($new[$n] = NONE OR ($new[$n] ?? NONE) != $now[$n]));
	IF $changed.len() = 0 AND $old = $all { RETURN { claims: [], revisions: NONE } };
	LET $id = $now.id;
	LET $merges = fn::internal::merges_under_way();
	LET $other = $changed.filter(|$n| fn::internal::renewed($was[$n], $merges) != $now[$n]);
	LET $wrong = $other.filter(|$n| $was[$n] NOT IN [NONE, 'unknown'] AND !fn::internal::list_grows($was[$n], $now[$n]));
	IF $wrong.len() > 0 {
		IF $now.revisions != NONE {
			THROW 'The recorded value `' + $wrong[0] + '` of ' + <string> $id + ' is not changed within its revision. If it differs in another context, or if the map was wrong, add a revision with fn::new_revision'
		};
		-- a permission has no revisions. While no claim about it is accepted, it can be corrected
		LET $by = SELECT VALUE in FROM $id<-covers WHERE in.standing IN ['active', 'disputed'] AND in.missing = NONE;
		IF $by.len() > 0 {
			THROW 'What an active claim says does not change: ' + <string> $by[0] + ' states `' + $wrong[0] + '` of ' + <string> $id + '. Record another permission, or set the claim back to candidate first'
		};
	};
	IF $old != $all {
		IF !fn::internal::history_kept($was, $now, $merges) { THROW 'The earlier revisions of ' + <string> $id + ' stay as they are. Add a revision with fn::new_revision' };
		LET $then = fn::internal::version_of($now, $all.len());
		LET $differ = array::distinct(array::flatten($all.map(|$x| object::keys($x.values)))).filter(|$n| $n NOT IN $other AND $then[$n] != $now[$n]);
		IF $differ.len() > 0 { THROW 'The latest revision of ' + <string> $id + ' and its fields give different values for `' + $differ[0] + '`' };
	};
	LET $added = array::complement($other, $wrong);
	IF $added.len() = 0 { RETURN { claims: [], revisions: NONE } };
	-- what was added belongs to the latest revision. The claims so far did not state it; a merge takes care of its claims itself
	LET $claims = IF $merges != {} { [] } ELSE { (SELECT id, values, revision, differs FROM $id<-covers).map(|$c| object::extend($c, { now: fn::internal::stated($was, $c.revision, $c.values, $added, $c.differs) })).filter(|$c| $c.now != $c.values) };
	LET $list = fn::internal::in_step($now, $added);
	{ claims: $claims, revisions: IF $list = $all { NONE } ELSE { $list } }
} COMMENT "An unknown value can become known and a list can grow. Any other change needs a revision. Returns what has to be written as well: what earlier claims have stated, and the latest revision.";

DEFINE FUNCTION OVERWRITE fn::internal::in_step($data: object, $added: array<string>) -> array {
	LET $all = $data.revisions ?? [];
	$all.map(|$x| object::extend($x, { values: object::from_entries(object::entries($x.values).map(|$e| [$e[0], IF $e[0] IN $added AND !$all.any(|$y| $y.number > $x.number AND $y.values[$e[0]] != NONE) { $data[$e[0]] } ELSE { $e[1] }])) }))
} COMMENT "The revisions of a record after something was added to its values: the latest revision that names a value holds what the record says.";

DEFINE FUNCTION OVERWRITE fn::internal::stated($data: object, $revision: int, $values: any, $added: array<string>, $differs: option<object>) -> array<string> {
	LET $kind = record::tb($data.id);
	LET $then = fn::internal::version_of($data, $revision);
	LET $own = $differs ?? {};
	LET $names = IF $values = 'all' { array::concat(['existence'], ($claimable_values[$kind] ?? []).filter(|$n| $own[$n] != NONE OR $then[$n] NOT IN [NONE, [], 'unknown', ['unknown']])) }
		ELSE { $values.filter(|$n| $n NOT IN $added OR $own[$n] != NONE OR $then[$n] NOT IN ['unknown', ['unknown']]) };
	-- of a list that gets further entries, only those that it had
	LET $exact = array::flatten($names.map(|$n| IF $n IN $added AND $own[$n] = NONE AND type::is_array($then[$n]) AND $then[$n].len() > 0 { $then[$n].filter(|$e| $e != 'unknown').map(|$e| $n + '/' + fn::internal::entry_name($e)) } ELSE { [$n] }));
	-- a part of the identity belongs to the existence of the record, but not if it was unknown at the time
	LET $open = IF $exact CONTAINS 'existence' { ($part_of_identity[$kind] ?? []).filter(|$n| $n IN $added AND $n NOT IN $exact AND $then[$n] IN [NONE, [], 'unknown']).map(|$n| $n + '/unknown') } ELSE { [] };
	array::distinct(array::concat($exact, $open)) ?: ['existence']
} COMMENT "The names of the values that a claim has stated so far, before something was added to the record.";

DEFINE FUNCTION OVERWRITE fn::internal::without_claim($data: object, $said: array) -> array<string> {
	IF $said.any(|$v| $v = 'all') { RETURN [] };
	LET $kind = record::tb($data.id);
	LET $named = array::distinct(array::flatten($said));
	LET $parts = $part_of_identity[$kind] ?? [];
	array::flatten(($claimable_values[$kind] ?? []).map(|$n| {
		LET $x = $data[$n];
		IF $x IN [NONE, [], 'unknown', ['unknown'], false] OR $named CONTAINS $n OR ($n = 'applied' AND $x = 'not seen') OR ($n IN $parts AND ($said.any(|$v| $v CONTAINS 'existence' AND !($v CONTAINS $n + '/unknown')) OR !($named CONTAINS $n + '/unknown'))) { RETURN [] };
		LET $entries = IF type::is_array($x) { $x.map(|$e| $n + '/' + fn::internal::entry_name($e)) } ELSE { [] };
		RETURN IF $named CONTAINSANY $entries { $entries.filter(|$e| $e NOT IN $named) } ELSE { [$n] }
	}))
} COMMENT "The recorded values of a record that none of these claims states. $said holds the values of each claim.";

-- ============================================================================
-- Application and deployment
-- ============================================================================

DEFINE TABLE OVERWRITE application SCHEMAFULL TYPE NORMAL
	COMMENT "The product or system that is described. Hostnames do not define an application.";
DEFINE FIELD OVERWRITE slug        ON application TYPE key_name
	COMMENT "Assigned part of the key: a short name. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON application TYPE string VALUE 'application:' + slug COMMENT "Derived. Semantic key, such as application:taskapp.";
DEFINE FIELD OVERWRITE aliases     ON application TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON application TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON application TYPE string;
DEFINE FIELD OVERWRITE description ON application TYPE option<string>;
DEFINE FIELD OVERWRITE turn        ON application TYPE option<int> DEFAULT 0
	COMMENT "For programs that write at the same time. Each raises it at the beginning of its transaction, so that of two overlapping transactions only one is carried out.";
DEFINE FIELD OVERWRITE recorded_at ON application TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE application_key ON application FIELDS all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE renamed ON application WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE site SCHEMAFULL TYPE NORMAL
	COMMENT "A separately addressed part of the application, such as the public site, the admin site or an API. One site can run on different hosts in different environments.";
DEFINE FIELD OVERWRITE application ON site TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON site TYPE string ASSERT $value = /^([a-z0-9]+([.:-][a-z0-9]+)*|\?)$/
	COMMENT "Assigned part of the key: a name or, until one is given, the host. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON site TYPE string VALUE 'site:' + slug COMMENT "Derived. Semantic key, such as site:admin.";
DEFINE FIELD OVERWRITE aliases     ON site TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON site TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON site TYPE string;
DEFINE FIELD OVERWRITE description ON site TYPE option<string>;
DEFINE FIELD OVERWRITE purpose     ON site TYPE option<string> COMMENT "What this part is for.";
DEFINE FIELD OVERWRITE revision    ON site TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON site TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON site TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE site_key ON site FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON site WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON site WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE endpoint SET name = name WHERE site = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE host SCHEMAFULL TYPE NORMAL
	COMMENT "A network location. It belongs to no application, because one host can serve several.";
DEFINE FIELD OVERWRITE hostname    ON host TYPE string READONLY VALUE string::lowercase($value) COMMENT "Hostname or IP address.";
DEFINE FIELD OVERWRITE port        ON host TYPE int READONLY ASSERT $value IN 0..=65535 COMMENT "Port.";
DEFINE FIELD OVERWRITE key         ON host TYPE string VALUE 'host:' + hostname + ':' + <string> port COMMENT "Derived. Semantic key, such as host:app.example.com:443.";
DEFINE FIELD OVERWRITE aliases     ON host TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON host TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON host TYPE option<string>;
DEFINE FIELD OVERWRITE description ON host TYPE option<string>;
DEFINE FIELD OVERWRITE recorded_at ON host TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE host_key ON host FIELDS all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE renamed ON host WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE environment SCHEMAFULL TYPE NORMAL
	COMMENT "A named deployment of the application, such as staging or production.";
DEFINE FIELD OVERWRITE application ON environment TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON environment TYPE key_name
	COMMENT "Assigned part of the key: its name. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON environment TYPE string VALUE 'environment:' + slug COMMENT "Derived. Semantic key, such as environment:staging.";
DEFINE FIELD OVERWRITE aliases     ON environment TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON environment TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON environment TYPE string;
DEFINE FIELD OVERWRITE description ON environment TYPE option<string>;
DEFINE FIELD OVERWRITE recorded_at ON environment TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE environment_key ON environment FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE renamed ON environment WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE release SET name = name WHERE environment = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE release SCHEMAFULL TYPE NORMAL
	COMMENT "A version of the application. If the version is unknown, a release window stands in for it: the period in one environment in which no change was noticed.";
DEFINE FIELD OVERWRITE application  ON release TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE version      ON release TYPE option<string> ASSERT $value = NONE OR $value = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/
	COMMENT "The version. Leave it out as long as it is unknown.";
DEFINE FIELD OVERWRITE environment  ON release TYPE option<record<environment>> REFERENCE ON DELETE REJECT
	ASSERT $value = NONE OR $value.application = application
	COMMENT "The environment of a release window.";
DEFINE FIELD OVERWRITE window_start ON release TYPE option<datetime> COMMENT "When the release window began.";
DEFINE FIELD OVERWRITE key          ON release TYPE string
	VALUE 'release:' + (IF version != NONE { version } ELSE IF environment != NONE AND window_start != NONE { fn::internal::key_part(environment.key) + '/' + time::format(window_start, '%Y-%m-%d-%H%M') } ELSE { THROW 'A release has a version, or the environment and the start of its window' })
	COMMENT "Derived. Semantic key, such as release:2.4, or release:staging/2026-12-24-0915 for a window.";
DEFINE FIELD OVERWRITE aliases      ON release TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys     ON release TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name         ON release TYPE option<string>;
DEFINE FIELD OVERWRITE description  ON release TYPE option<string>;
DEFINE FIELD OVERWRITE window_end   ON release TYPE option<datetime> ASSERT $value = NONE OR window_start = NONE OR $value >= window_start
	COMMENT "When a change was noticed.";
DEFINE FIELD OVERWRITE recorded_at  ON release TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE release_key ON release FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE renamed ON release WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE setting SCHEMAFULL TYPE NORMAL
	COMMENT "A named switch that changes how the application behaves, such as a feature flag or client type. A switch of one business object is a property of that object instead.";
DEFINE FIELD OVERWRITE application  ON setting TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug         ON setting TYPE key_name
	COMMENT "Assigned part of the key: its name. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key          ON setting TYPE string VALUE 'setting:' + slug COMMENT "Derived. Semantic key, such as setting:beta-editor.";
DEFINE FIELD OVERWRITE aliases      ON setting TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys     ON setting TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name         ON setting TYPE string;
DEFINE FIELD OVERWRITE description  ON setting TYPE option<string>;
DEFINE FIELD OVERWRITE meaning      ON setting TYPE option<string> COMMENT "What it changes.";
DEFINE FIELD OVERWRITE known_values ON setting TYPE array<string> DEFAULT [] COMMENT "The values that are known.";
DEFINE FIELD OVERWRITE revision     ON setting TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions    ON setting TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at  ON setting TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE setting_key ON setting FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON setting WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON setting WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE component SCHEMAFULL TYPE NORMAL
	COMMENT "A known frontend, service, integration or processing component.";
DEFINE FIELD OVERWRITE application ON component TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON component TYPE key_name
	COMMENT "Assigned part of the key: its name. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON component TYPE string VALUE 'component:' + slug COMMENT "Derived. Semantic key, such as component:search-service.";
DEFINE FIELD OVERWRITE aliases     ON component TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON component TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON component TYPE string;
DEFINE FIELD OVERWRITE description ON component TYPE option<string>;
DEFINE FIELD OVERWRITE purpose     ON component TYPE option<string> COMMENT "What it does.";
DEFINE FIELD OVERWRITE external    ON component TYPE option<bool> COMMENT "true = outside the application, such as a sign-in or payment provider.";
DEFINE FIELD OVERWRITE hosts       ON component TYPE array<string> DEFAULT [] COMMENT "hostname:port at which an external component is reached.";
DEFINE FIELD OVERWRITE revision    ON component TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON component TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON component TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE component_key ON component FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON component WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON component WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

-- ============================================================================
-- Features and domain
-- ============================================================================

DEFINE TABLE OVERWRITE feature SCHEMAFULL TYPE NORMAL
	COMMENT "A named capability with a purpose and the user goal that it serves. A large feature can contain smaller ones (part_of_feature).";
DEFINE FIELD OVERWRITE application ON feature TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON feature TYPE key_name
	COMMENT "Assigned part of the key: the capability. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON feature TYPE string VALUE 'feature:' + slug COMMENT "Derived. Semantic key, such as feature:view-task.";
DEFINE FIELD OVERWRITE aliases     ON feature TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON feature TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON feature TYPE string;
DEFINE FIELD OVERWRITE description ON feature TYPE option<string>;
DEFINE FIELD OVERWRITE purpose     ON feature TYPE option<string> COMMENT "What the feature is for.";
DEFINE FIELD OVERWRITE goal        ON feature TYPE option<string> COMMENT "The user goal that it serves.";
DEFINE FIELD OVERWRITE revision    ON feature TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON feature TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON feature TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE feature_key ON feature FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON feature WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON feature WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE domain_type SCHEMAFULL TYPE NORMAL
	COMMENT "A type of business object, such as task or project.";
DEFINE FIELD OVERWRITE application ON domain_type TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON domain_type TYPE key_name
	COMMENT "Assigned part of the key: a singular noun. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON domain_type TYPE string VALUE 'domain-type:' + slug COMMENT "Derived. Semantic key, such as domain-type:task.";
DEFINE FIELD OVERWRITE aliases     ON domain_type TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON domain_type TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON domain_type TYPE string;
DEFINE FIELD OVERWRITE description ON domain_type TYPE option<string>;
DEFINE FIELD OVERWRITE meaning     ON domain_type TYPE option<string> COMMENT "What counts as one.";
DEFINE FIELD OVERWRITE revision    ON domain_type TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON domain_type TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON domain_type TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE domain_type_key ON domain_type FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON domain_type WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON domain_type WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE property SET name = name WHERE domain_type = $after.id;
	UPDATE state SET name = name WHERE domain_type = $after.id;
	UPDATE transition SET name = name WHERE domain_type = $after.id;
	UPDATE association SET name = name WHERE in = $after.id;
	UPDATE association SET name = name WHERE out = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE property SCHEMAFULL TYPE NORMAL
	COMMENT "A property of a domain type. A further constraint, such as a date that must not lie in the past, is a rule.";
DEFINE FIELD OVERWRITE domain_type    ON property TYPE record<domain_type> REFERENCE ON DELETE REJECT COMMENT "The domain type to which it belongs.";
DEFINE FIELD OVERWRITE application    ON property TYPE record<application> VALUE domain_type.application;
DEFINE FIELD OVERWRITE slug           ON property TYPE key_name
	COMMENT "Assigned part of the key: the property. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key            ON property TYPE string VALUE 'property:' + fn::internal::key_part(domain_type.key) + '/' + slug
	COMMENT "Derived. Semantic key, such as property:task/title.";
DEFINE FIELD OVERWRITE aliases        ON property TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys       ON property TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name           ON property TYPE string;
DEFINE FIELD OVERWRITE description    ON property TYPE option<string>;
DEFINE FIELD OVERWRITE meaning        ON property TYPE option<string> COMMENT "Business meaning.";
DEFINE FIELD OVERWRITE value_type     ON property TYPE option<string> COMMENT "Type or allowed values in words, such as text, or 0 read only, 1 read and write.";
DEFINE FIELD OVERWRITE allowed_values ON property TYPE option<array<string | number | bool>> COMMENT "The allowed values, if they are a fixed list.";
DEFINE FIELD OVERWRITE revision       ON property TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON property TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON property TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE property_key ON property FIELDS application, all_keys.* UNIQUE;
DEFINE INDEX OVERWRITE property_domain_type ON property FIELDS domain_type;
DEFINE EVENT OVERWRITE parts_are_fixed ON property WHEN $event = 'UPDATE' AND $before.domain_type != $after.domain_type THEN { fn::internal::stays($before, $after, ['domain_type']) };
DEFINE EVENT OVERWRITE values_are_kept ON property WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON property WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE permission SET name = name WHERE limited_by = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE association SCHEMAFULL TYPE RELATION IN domain_type OUT domain_type ENFORCED
	COMMENT "A named relationship between two domain types, in -> out. For containment and ownership, in is the contained or owned type. If a role on one object also reaches the other, it is containment.";
DEFINE FIELD OVERWRITE application ON association TYPE record<application> VALUE in.application ASSERT $value = out.application COMMENT "Derived. Both types belong to it.";
DEFINE FIELD OVERWRITE slug        ON association TYPE key_name
	COMMENT "Assigned part of the key: the name of the association. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON association TYPE string
	VALUE 'association:' + fn::internal::key_part(in.key) + '/' + slug + '/' + fn::internal::key_part(out.key)
	COMMENT "Derived. Semantic key, such as association:task/belongs-to/project.";
DEFINE FIELD OVERWRITE aliases     ON association TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON association TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON association TYPE string;
DEFINE FIELD OVERWRITE description ON association TYPE option<string>;
DEFINE FIELD OVERWRITE kind        ON association TYPE 'containment' | 'ownership' | 'other' COMMENT "Containment decides how far a role on an object reaches.";
DEFINE FIELD OVERWRITE in_role     ON association TYPE option<string> COMMENT "The role of the first type, such as content.";
DEFINE FIELD OVERWRITE out_role    ON association TYPE option<string> COMMENT "The role of the second type, such as container.";
DEFINE FIELD OVERWRITE cardinality ON association TYPE option<'one to one' | 'one to many' | 'many to one' | 'many to many'>
	COMMENT "Only if it is declared. A few observed examples do not establish it.";
DEFINE FIELD OVERWRITE meaning     ON association TYPE option<string> COMMENT "What the association means.";
DEFINE FIELD OVERWRITE revision    ON association TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON association TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON association TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE association_key ON association FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON association WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON association WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE state SCHEMAFULL TYPE NORMAL
	COMMENT "A meaningful state in one lifecycle of a domain type. An object has at most one state in each lifecycle.";
DEFINE FIELD OVERWRITE domain_type ON state TYPE record<domain_type> REFERENCE ON DELETE REJECT COMMENT "The domain type to which it belongs.";
DEFINE FIELD OVERWRITE application ON state TYPE record<application> VALUE domain_type.application;
DEFINE FIELD OVERWRITE slug        ON state TYPE key_name COMMENT "Assigned part of the key: the state. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE lifecycle   ON state TYPE key_name COMMENT "The lifecycle, such as status or approval.";
DEFINE FIELD OVERWRITE key         ON state TYPE string VALUE 'state:' + fn::internal::key_part(domain_type.key) + '/' + lifecycle + '/' + slug
	COMMENT "Derived. Semantic key, such as state:task/status/open.";
DEFINE FIELD OVERWRITE aliases     ON state TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON state TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON state TYPE string;
DEFINE FIELD OVERWRITE description ON state TYPE option<string>;
DEFINE FIELD OVERWRITE meaning     ON state TYPE option<string> COMMENT "What the state means.";
DEFINE FIELD OVERWRITE terminal    ON state TYPE option<bool> COMMENT "true = nothing follows, as after deletion.";
DEFINE FIELD OVERWRITE revision    ON state TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON state TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON state TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE state_key ON state FIELDS application, all_keys.* UNIQUE;
DEFINE INDEX OVERWRITE state_domain_type ON state FIELDS domain_type;
DEFINE EVENT OVERWRITE parts_are_fixed ON state WHEN $event = 'UPDATE' AND $before.domain_type != $after.domain_type THEN { fn::internal::stays($before, $after, ['domain_type']) };
DEFINE EVENT OVERWRITE values_are_kept ON state WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON state WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE transition SET name = name WHERE from_state = $after.id;
	UPDATE transition SET name = name WHERE to_state = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE transition SCHEMAFULL TYPE NORMAL
	COMMENT "A defined change between two states of one lifecycle, or the creation of an object in its first state. Holds the relationships from_state and to_state. Observed changes are occurrences, not transitions.";
DEFINE FIELD OVERWRITE domain_type    ON transition TYPE record<domain_type> REFERENCE ON DELETE REJECT COMMENT "The domain type to which it belongs.";
DEFINE FIELD OVERWRITE application    ON transition TYPE record<application> VALUE domain_type.application;
DEFINE FIELD OVERWRITE lifecycle      ON transition TYPE key_name
	VALUE IF type::is_record(to_state) { to_state.lifecycle } ELSE IF type::is_record(from_state) { from_state.lifecycle } ELSE { $value }
	COMMENT "The lifecycle of both states. It is taken from them and has to be given only if neither is a recorded state.";
DEFINE FIELD OVERWRITE from_state     ON transition TYPE record<state> | 'nothing' | 'unknown'
	ASSERT $value = $before OR fn::internal::state_fits($value, domain_type, lifecycle) OR { THROW 'Both states of a transition belong to its domain type and to one lifecycle' }
	COMMENT "Where it starts. nothing = it creates the object. unknown = a source state exists but is not known.";
DEFINE FIELD OVERWRITE to_state       ON transition TYPE record<state> | 'unknown'
	ASSERT $value = $before OR fn::internal::state_fits($value, domain_type, lifecycle) OR { THROW 'Both states of a transition belong to its domain type and to one lifecycle' }
	COMMENT "Where it ends.";
DEFINE FIELD OVERWRITE key            ON transition TYPE string
	VALUE 'transition:' + fn::internal::key_part(domain_type.key) + '/' + lifecycle + '/' + fn::internal::state_part(from_state) + '>' + fn::internal::state_part(to_state)
	COMMENT "Derived. Semantic key, such as transition:task/status/open>completed.";
DEFINE FIELD OVERWRITE aliases        ON transition TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys       ON transition TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name           ON transition TYPE option<string>;
DEFINE FIELD OVERWRITE description    ON transition TYPE option<string>;
DEFINE FIELD OVERWRITE meaning        ON transition TYPE option<string> COMMENT "The intended effect.";
DEFINE FIELD OVERWRITE condition      ON transition TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "When it holds. Nothing here means that no condition is recorded.";
DEFINE FIELD OVERWRITE condition_note ON transition TYPE option<string> COMMENT "A condition that does not fit the form. For readers only; it is never compared.";
DEFINE FIELD OVERWRITE names          ON transition TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([from_state, to_state, condition, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in from_state, to_state, condition or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE revision       ON transition TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON transition TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON transition TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE transition_key ON transition FIELDS application, all_keys.* UNIQUE;
DEFINE INDEX OVERWRITE transition_domain_type ON transition FIELDS domain_type;
DEFINE EVENT OVERWRITE parts_are_fixed ON transition WHEN $event = 'UPDATE' AND $before.domain_type != $after.domain_type THEN { fn::internal::stays($before, $after, ['domain_type']) };
DEFINE EVENT OVERWRITE values_are_kept ON transition WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON transition WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE rule SCHEMAFULL TYPE NORMAL
	COMMENT "A stated precondition, invariant, lifecycle rule or capability condition. A rule that binds only some roles is the limit of their permissions.";
DEFINE FIELD OVERWRITE application    ON rule TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug           ON rule TYPE key_name
	COMMENT "Assigned part of the key: the condition in short form. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key            ON rule TYPE string VALUE 'rule:' + slug COMMENT "Derived. Semantic key, such as rule:completed-task-is-read-only.";
DEFINE FIELD OVERWRITE aliases        ON rule TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys       ON rule TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name           ON rule TYPE string;
DEFINE FIELD OVERWRITE description    ON rule TYPE option<string>;
DEFINE FIELD OVERWRITE statement      ON rule TYPE string COMMENT "The rule in one sentence.";
DEFINE FIELD OVERWRITE condition      ON rule TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "When it holds. Nothing here means that no condition is recorded.";
DEFINE FIELD OVERWRITE condition_note ON rule TYPE option<string> COMMENT "A condition that does not fit the form. For readers only; it is never compared.";
DEFINE FIELD OVERWRITE applied        ON rule TYPE option<'server' | 'interface' | 'not seen'>
	COMMENT "Where it was seen to be applied. server only if a response or what was stored showed it.";
DEFINE FIELD OVERWRITE names          ON rule TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([condition, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in condition or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE revision       ON rule TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON rule TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON rule TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE rule_key ON rule FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON rule WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON rule WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE permission SET name = name WHERE limited_by = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

-- ============================================================================
-- Interface
-- ============================================================================

DEFINE TABLE OVERWRITE screen SCHEMAFULL TYPE NORMAL
	COMMENT "A logical presentation surface that can have several UI states and page addresses.";
DEFINE FIELD OVERWRITE application ON screen TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON screen TYPE key_name ASSERT fn::internal::name_is_free('area', application, $value)
	COMMENT "Assigned part of the key: what it presents; no area of the application has the same name. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON screen TYPE string VALUE 'screen:' + slug COMMENT "Derived. Semantic key, such as screen:task-detail.";
DEFINE FIELD OVERWRITE aliases     ON screen TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON screen TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON screen TYPE string;
DEFINE FIELD OVERWRITE description ON screen TYPE option<string>;
DEFINE FIELD OVERWRITE purpose     ON screen TYPE option<string> COMMENT "What it presents.";
DEFINE FIELD OVERWRITE revision    ON screen TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON screen TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON screen TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE screen_key ON screen FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON screen WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON screen WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE ui_state SET name = name WHERE parent = $after.id;
	UPDATE control SET name = name WHERE parent = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE area SCHEMAFULL TYPE NORMAL
	COMMENT "A part of the interface that appears on several screens, such as a menu, header or shared dialog. Its states, controls and actions are recorded once, here.";
DEFINE FIELD OVERWRITE application ON area TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON area TYPE key_name ASSERT fn::internal::name_is_free('screen', application, $value)
	COMMENT "Assigned part of the key: what it presents; no screen of the application has the same name. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON area TYPE string VALUE 'area:' + slug COMMENT "Derived. Semantic key, such as area:main-menu.";
DEFINE FIELD OVERWRITE aliases     ON area TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON area TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON area TYPE string;
DEFINE FIELD OVERWRITE description ON area TYPE option<string>;
DEFINE FIELD OVERWRITE purpose     ON area TYPE option<string> COMMENT "What it presents.";
DEFINE FIELD OVERWRITE revision    ON area TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON area TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON area TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE area_key ON area FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON area WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON area WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE ui_state SET name = name WHERE parent = $after.id;
	UPDATE control SET name = name WHERE parent = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE ui_state SCHEMAFULL TYPE NORMAL
	COMMENT "A recognizable configuration of a screen or area. State equality rests on visible controls, conditions and behavior, not on the address.";
DEFINE FIELD OVERWRITE parent           ON ui_state TYPE record<screen | area> REFERENCE ON DELETE REJECT COMMENT "The screen or area to which it belongs.";
DEFINE FIELD OVERWRITE application      ON ui_state TYPE record<application> VALUE parent.application;
DEFINE FIELD OVERWRITE slug             ON ui_state TYPE key_name
	COMMENT "Assigned part of the key: the state. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key              ON ui_state TYPE string VALUE 'ui-state:' + fn::internal::key_part(parent.key) + '/' + slug
	COMMENT "Derived. Semantic key, such as ui-state:task-detail/open-task.";
DEFINE FIELD OVERWRITE aliases          ON ui_state TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys         ON ui_state TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name             ON ui_state TYPE string;
DEFINE FIELD OVERWRITE description      ON ui_state TYPE option<string>;
DEFINE FIELD OVERWRITE recognized_by    ON ui_state TYPE option<condition>
	ASSERT fn::internal::valid_condition($value, application) AND (!($value.subject ALLINSIDE ['page address', 'response status']) OR { THROW 'At least one recognition signal concerns the content, because an error page can appear at any address' })
	COMMENT "Recognition signals. At least one test concerns the content, because an error page can appear at any address.";
DEFINE FIELD OVERWRITE recognition_note ON ui_state TYPE option<string> COMMENT "A signal that does not fit the form.";
DEFINE FIELD OVERWRITE meaning          ON ui_state TYPE option<string> COMMENT "What the state shows.";
DEFINE FIELD OVERWRITE names            ON ui_state TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([recognized_by, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in recognized_by or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE revision         ON ui_state TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions        ON ui_state TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at      ON ui_state TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE ui_state_key ON ui_state FIELDS application, all_keys.* UNIQUE;
DEFINE INDEX OVERWRITE ui_state_parent ON ui_state FIELDS parent;
DEFINE EVENT OVERWRITE parts_are_fixed ON ui_state WHEN $event = 'UPDATE' AND $before.parent != $after.parent THEN { fn::internal::stays($before, $after, ['parent']) };
DEFINE EVENT OVERWRITE values_are_kept ON ui_state WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON ui_state WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE control SCHEMAFULL TYPE NORMAL
	COMMENT "An element of one screen or area. Elements shown together whose labels differ are different controls.";
DEFINE FIELD OVERWRITE parent       ON control TYPE record<screen | area> REFERENCE ON DELETE REJECT COMMENT "The screen or area to which it belongs.";
DEFINE FIELD OVERWRITE application  ON control TYPE record<application> VALUE parent.application;
DEFINE FIELD OVERWRITE slug         ON control TYPE key_name
	COMMENT "Assigned part of the key: its purpose. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE control_type ON control TYPE key_name COMMENT "button, link, textbox, checkbox, select and so on.";
DEFINE FIELD OVERWRITE key          ON control TYPE string VALUE 'control:' + fn::internal::key_part(parent.key) + '/' + control_type + '/' + slug
	COMMENT "Derived. Semantic key, such as control:task-detail/textbox/title.";
DEFINE FIELD OVERWRITE aliases      ON control TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys     ON control TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name         ON control TYPE option<string>;
DEFINE FIELD OVERWRITE description  ON control TYPE option<string>;
DEFINE FIELD OVERWRITE label        ON control TYPE option<string> COMMENT "The visible label. A part that varies is written as *.";
DEFINE FIELD OVERWRITE meaning      ON control TYPE option<string> COMMENT "Visible purpose.";
DEFINE FIELD OVERWRITE input        ON control TYPE option<object> FLEXIBLE COMMENT "Input metadata, such as its name and type.";
DEFINE FIELD OVERWRITE revision     ON control TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions    ON control TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at  ON control TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE control_key ON control FIELDS application, all_keys.* UNIQUE;
DEFINE INDEX OVERWRITE control_parent ON control FIELDS parent;
DEFINE EVENT OVERWRITE parts_are_fixed ON control WHEN $event = 'UPDATE' AND $before.parent != $after.parent THEN { fn::internal::stays($before, $after, ['parent']) };
DEFINE EVENT OVERWRITE values_are_kept ON control WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON control WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE action SCHEMAFULL TYPE NORMAL
	COMMENT "An interaction that a screen or area offers to the user. It can change only local state, and it can have no control.";
DEFINE FIELD OVERWRITE application ON action TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON action TYPE key_name
	COMMENT "Assigned part of the key: verb and object. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON action TYPE string VALUE 'action:' + slug COMMENT "Derived. Semantic key, such as action:rename-task.";
DEFINE FIELD OVERWRITE aliases     ON action TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON action TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON action TYPE string;
DEFINE FIELD OVERWRITE description ON action TYPE option<string>;
DEFINE FIELD OVERWRITE meaning     ON action TYPE option<string> COMMENT "What the user does with it.";
DEFINE FIELD OVERWRITE inputs      ON action TYPE array<string> DEFAULT [] COMMENT "What the user has to provide.";
DEFINE FIELD OVERWRITE effect      ON action TYPE option<string> COMMENT "A supported description of its effect.";
DEFINE FIELD OVERWRITE revision    ON action TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON action TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON action TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE action_key ON action FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON action WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON action WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

-- ============================================================================
-- Operations and data
-- ============================================================================

DEFINE TABLE OVERWRITE operation SCHEMAFULL TYPE NORMAL
	COMMENT "An application operation with a purpose. It is separate from the endpoints that reach it (binds_to) and from single requests.";
DEFINE FIELD OVERWRITE application ON operation TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON operation TYPE key_name
	COMMENT "Assigned part of the key: verb and object. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON operation TYPE string VALUE 'operation:' + slug COMMENT "Derived. Semantic key, such as operation:update-task.";
DEFINE FIELD OVERWRITE aliases     ON operation TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON operation TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON operation TYPE string;
DEFINE FIELD OVERWRITE description ON operation TYPE option<string>;
DEFINE FIELD OVERWRITE purpose     ON operation TYPE option<string> COMMENT "What the operation does.";
DEFINE FIELD OVERWRITE revision    ON operation TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON operation TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON operation TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE operation_key ON operation FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON operation WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON operation WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE outcome SET name = name WHERE operation = $after.id;
	UPDATE permission SET name = name WHERE operation = $after.id;
	UPDATE contract SET name = name WHERE for_operation = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE outcome SCHEMAFULL TYPE NORMAL
	COMMENT "A distinguishable result of an operation.";
DEFINE FIELD OVERWRITE operation   ON outcome TYPE record<operation> REFERENCE ON DELETE REJECT COMMENT "The operation whose result it is.";
DEFINE FIELD OVERWRITE application ON outcome TYPE record<application> VALUE operation.application;
DEFINE FIELD OVERWRITE slug        ON outcome TYPE key_name
	COMMENT "Assigned part of the key: the result. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON outcome TYPE string VALUE 'outcome:' + fn::internal::key_part(operation.key) + '/' + slug
	COMMENT "Derived. Semantic key, such as outcome:close-task/refused.";
DEFINE FIELD OVERWRITE aliases     ON outcome TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON outcome TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON outcome TYPE string;
DEFINE FIELD OVERWRITE description ON outcome TYPE option<string>;
DEFINE FIELD OVERWRITE class       ON outcome TYPE option<'success' | 'invalid input' | 'not signed in' | 'refused' | 'not found' | 'conflict' | 'limited' | 'failed' | 'other'>
	COMMENT "Only success and refused say something about access.";
DEFINE FIELD OVERWRITE meaning     ON outcome TYPE option<string> COMMENT "What the result means, including anything that a refused request still changed.";
DEFINE FIELD OVERWRITE revision    ON outcome TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON outcome TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON outcome TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE outcome_key ON outcome FIELDS application, all_keys.* UNIQUE;
DEFINE INDEX OVERWRITE outcome_operation ON outcome FIELDS operation;
DEFINE EVENT OVERWRITE parts_are_fixed ON outcome WHEN $event = 'UPDATE' AND $before.operation != $after.operation THEN { fn::internal::stays($before, $after, ['operation']) };
DEFINE EVENT OVERWRITE values_are_kept ON outcome WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON outcome WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE event SCHEMAFULL TYPE NORMAL
	COMMENT "Something the application does or announces without being asked at that moment: a pushed message, an email, a webhook call, a scheduled job.";
DEFINE FIELD OVERWRITE application ON event TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON event TYPE key_name
	COMMENT "Assigned part of the key: what happened. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON event TYPE string VALUE 'event:' + slug COMMENT "Derived. Semantic key, such as event:notification-created.";
DEFINE FIELD OVERWRITE aliases     ON event TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON event TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON event TYPE string;
DEFINE FIELD OVERWRITE description ON event TYPE option<string>;
DEFINE FIELD OVERWRITE meaning     ON event TYPE option<string> COMMENT "What happened.";
DEFINE FIELD OVERWRITE revision    ON event TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON event TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON event TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE event_key ON event FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON event WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON event WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE contract SET name = name WHERE at = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE endpoint SCHEMAFULL TYPE NORMAL
	COMMENT "An addressable location of a site: protocol, method and route template. It can accept requests, carry messages or open a screen. Observed URLs stay on the occurrences.";
DEFINE FIELD OVERWRITE site            ON endpoint TYPE record<site> REFERENCE ON DELETE REJECT COMMENT "The site to which it belongs.";
DEFINE FIELD OVERWRITE application     ON endpoint TYPE record<application> VALUE site.application;
DEFINE FIELD OVERWRITE protocol        ON endpoint TYPE 'http' | 'ws' COMMENT "http or ws, each with or without encryption.";
DEFINE FIELD OVERWRITE method          ON endpoint TYPE option<string> VALUE IF $value = NONE { NONE } ELSE { string::uppercase($value) }
	COMMENT "HTTP method. Leave it out for ws.";
DEFINE FIELD OVERWRITE route           ON endpoint TYPE string ASSERT $value.starts_with('/')
	COMMENT "Route template. {} is one variable segment, {*} one or more. Without the query string.";
DEFINE FIELD OVERWRITE key             ON endpoint TYPE string
	VALUE 'endpoint:' + fn::internal::key_part(site.key) + '/' + protocol + (IF method != NONE { '/' + method } ELSE { '' }) + route
	COMMENT "Derived. Semantic key, such as endpoint:app/http/PATCH/api/tasks/{}.";
DEFINE FIELD OVERWRITE aliases         ON endpoint TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys        ON endpoint TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name            ON endpoint TYPE option<string>;
DEFINE FIELD OVERWRITE description     ON endpoint TYPE option<string>;
DEFINE FIELD OVERWRITE parameter_names ON endpoint TYPE array<string> DEFAULT [] COMMENT "Names that sources give to the variable segments. They are not part of the key.";
DEFINE FIELD OVERWRITE recorded_at     ON endpoint TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE endpoint_key ON endpoint FIELDS application, all_keys.* UNIQUE;
DEFINE INDEX OVERWRITE endpoint_site ON endpoint FIELDS site;
DEFINE EVENT OVERWRITE parts_are_fixed ON endpoint WHEN $event = 'UPDATE' AND $before.site != $after.site THEN { fn::internal::stays($before, $after, ['site']) };
DEFINE EVENT OVERWRITE renamed ON endpoint WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE contract SET name = name WHERE at = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE contract SCHEMAFULL TYPE NORMAL
	COMMENT "An input, output or message structure. A structure used inside several contracts is recorded once, as a shape. A response without content is a contract without fields.";
DEFINE FIELD OVERWRITE application   ON contract TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug          ON contract TYPE option<key_name> COMMENT "Assigned part of the key. Leave it out until the contract has a name.";
DEFINE FIELD OVERWRITE version       ON contract TYPE option<string> ASSERT $value = NONE OR $value = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
	COMMENT "The published version, if several run at once.";
DEFINE FIELD OVERWRITE at            ON contract TYPE option<record<endpoint | event>> REFERENCE ON DELETE REJECT
	ASSERT $value = NONE OR $value.application = application
	COMMENT "Until it has a name: its endpoint, or its event if there is no endpoint.";
DEFINE FIELD OVERWRITE for_operation ON contract TYPE option<record<operation>> REFERENCE ON DELETE REJECT
	ASSERT $value = NONE OR $value.application = application
	COMMENT "Until it has a name: the operation, if it belongs to a binding.";
DEFINE FIELD OVERWRITE part          ON contract TYPE option<string> COMMENT "Until it has a name: address, input, message, or the response status.";
DEFINE FIELD OVERWRITE key           ON contract TYPE string
	VALUE 'contract:' + (IF slug != NONE { (IF version != NONE { version + '/' } ELSE { '' }) + slug } ELSE IF at != NONE AND part != NONE { fn::internal::key_part(at.key) + (IF for_operation != NONE { '/' + fn::internal::key_part(for_operation.key) } ELSE { '' }) + '/' + part } ELSE { THROW 'A contract has a name (slug), or the endpoint or event (at) and the part to which it belongs' })
	COMMENT "Derived. Semantic key, such as contract:v2/update-task-input, or contract:app/http/GET/tasks/{}/address until it has a name.";
DEFINE FIELD OVERWRITE aliases       ON contract TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys      ON contract TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name          ON contract TYPE option<string>;
DEFINE FIELD OVERWRITE description   ON contract TYPE option<string>;
DEFINE FIELD OVERWRITE is_shape      ON contract TYPE bool DEFAULT false COMMENT "true = a structure that is used inside contracts (uses_shape).";
DEFINE FIELD OVERWRITE revision      ON contract TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions     ON contract TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at   ON contract TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE contract_key ON contract FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON contract WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON contract WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE field SET name = name WHERE contract = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE field SCHEMAFULL TYPE NORMAL
	COMMENT "A position in a contract. Which source fills an input field is recorded in supplies_field, or in value_source if the source is not a record.";
DEFINE FIELD OVERWRITE contract                 ON field TYPE record<contract> REFERENCE ON DELETE REJECT COMMENT "The contract to which it belongs.";
DEFINE FIELD OVERWRITE application              ON field TYPE record<application> VALUE contract.application;
DEFINE FIELD OVERWRITE place                    ON field TYPE field_place
	ASSERT contract.is_shape != true OR $value = 'body' OR { THROW 'The fields of a shape use the place body' }
	COMMENT "Where it is found. Fields of a shape use body.";
DEFINE FIELD OVERWRITE path                     ON field TYPE string VALUE IF place = 'header' { string::lowercase($value) } ELSE { $value }
	COMMENT "Path within the place, such as items[].id. A varying name is written as {}. The name of a header is stored in lowercase.";
DEFINE FIELD OVERWRITE key                      ON field TYPE string VALUE 'field:' + fn::internal::key_part(contract.key) + '/' + place + '/' + path
	COMMENT "Derived. Semantic key, such as field:update-task-input/body/title.";
DEFINE FIELD OVERWRITE aliases                  ON field TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys                 ON field TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name                     ON field TYPE option<string>;
DEFINE FIELD OVERWRITE description              ON field TYPE option<string>;
DEFINE FIELD OVERWRITE types                    ON field TYPE array<string> DEFAULT [] COMMENT "Types that were seen or documented. Observed types add up.";
DEFINE FIELD OVERWRITE meaning                  ON field TYPE option<string> COMMENT "Meaning, if it is more than field_represents says.";
DEFINE FIELD OVERWRITE requirement              ON field TYPE option<requirement>
	COMMENT "What the server does without a value. Nothing here means that this is not known.";
DEFINE FIELD OVERWRITE requirement_by_operation ON field TYPE array<{ operation: record<operation>, requirement: requirement }>
	DEFAULT []
	ASSERT fn::internal::in_application(($value.operation), application)
	COMMENT "Only if operations that share the contract differ.";
DEFINE FIELD OVERWRITE value_source             ON field TYPE option<'page address' | 'browser storage' | 'generated' | 'fixed'>
	ASSERT $value != 'fixed' OR fixed_value != NONE OR (fixed_by_operation ?? []) != [] OR { THROW 'The source fixed needs fixed_value or fixed_by_operation' }
	COMMENT "Where an input value comes from, if the source is not a record. If neither this nor supplies_field exists, the source is unknown.";
DEFINE FIELD OVERWRITE address_parameter        ON field TYPE option<record<field>> REFERENCE ON DELETE REJECT
	ASSERT ($value = $this.id OR fn::internal::in_application($value, application)) AND (value_source = 'page address' OR { THROW 'address_parameter needs the source page address' })
	COMMENT "For page address: the parameter that holds the value. It can be this field itself.";
DEFINE FIELD OVERWRITE fixed_value              ON field TYPE any
	ASSERT $value = NONE OR value_source = 'fixed' OR { THROW 'fixed_value needs the source fixed' }
	COMMENT "For fixed: the value. A list if the request repeats the field.";
DEFINE FIELD OVERWRITE fixed_by_operation       ON field TYPE array<{ operation: record<operation>, value: any }>
	DEFAULT []
	ASSERT fn::internal::in_application(($value.operation), application) AND ($value = [] OR value_source = 'fixed' OR { THROW 'fixed_by_operation needs the source fixed' })
	COMMENT "Only if operations that share the contract differ.";
DEFINE FIELD OVERWRITE examples                 ON field TYPE array<any> DEFAULT [] ASSERT $value.len() <= 10
	COMMENT "Up to ten values that were sent, while the source is unknown.";
DEFINE FIELD OVERWRITE is_copy                  ON field TYPE option<bool> COMMENT "true = an output field that holds a copy from an earlier time.";
DEFINE FIELD OVERWRITE copy_time_field          ON field TYPE option<record<field>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application) AND (is_copy = true OR { THROW 'copy_time_field needs is_copy = true' })
	COMMENT "The field that gives the time of the copy.";
DEFINE FIELD OVERWRITE names                    ON field TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([requirement_by_operation, fixed_by_operation, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in requirement_by_operation, fixed_by_operation or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE revision                 ON field TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions                ON field TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at              ON field TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE field_key ON field FIELDS application, all_keys.* UNIQUE;
DEFINE INDEX OVERWRITE field_contract ON field FIELDS contract;
DEFINE EVENT OVERWRITE parts_are_fixed ON field WHEN $event = 'UPDATE' AND $before.contract != $after.contract THEN { fn::internal::stays($before, $after, ['contract']) };
DEFINE EVENT OVERWRITE values_are_kept ON field WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON field WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE sign_in SCHEMAFULL TYPE NORMAL
	COMMENT "A way for a request to show who it comes from. Access without signing in is a method of its own.";
DEFINE FIELD OVERWRITE application ON sign_in TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON sign_in TYPE key_name
	COMMENT "Assigned part of the key: the mechanism. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON sign_in TYPE string VALUE 'sign-in:' + slug COMMENT "Derived. Semantic key, such as sign-in:bearer-token.";
DEFINE FIELD OVERWRITE aliases     ON sign_in TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON sign_in TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON sign_in TYPE string;
DEFINE FIELD OVERWRITE description ON sign_in TYPE option<string>;
DEFINE FIELD OVERWRITE meaning     ON sign_in TYPE option<string> COMMENT "How it works.";
DEFINE FIELD OVERWRITE carried_in  ON sign_in TYPE option<string> COMMENT "Where the request carries it, such as Authorization header, or nothing is sent.";
DEFINE FIELD OVERWRITE revision    ON sign_in TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON sign_in TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON sign_in TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE sign_in_key ON sign_in FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON sign_in WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON sign_in WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

-- ============================================================================
-- Processes and access
-- ============================================================================

DEFINE TABLE OVERWRITE workflow SCHEMAFULL TYPE NORMAL
	COMMENT "A user or business goal with steps, branches and completion conditions.";
DEFINE FIELD OVERWRITE application ON workflow TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON workflow TYPE key_name
	COMMENT "Assigned part of the key: the goal. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON workflow TYPE string VALUE 'workflow:' + slug COMMENT "Derived. Semantic key, such as workflow:complete-a-task.";
DEFINE FIELD OVERWRITE aliases     ON workflow TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON workflow TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON workflow TYPE string;
DEFINE FIELD OVERWRITE description ON workflow TYPE option<string>;
DEFINE FIELD OVERWRITE goal        ON workflow TYPE option<string> COMMENT "What is to be achieved.";
DEFINE FIELD OVERWRITE completion  ON workflow TYPE option<string> COMMENT "When it is complete.";
DEFINE FIELD OVERWRITE revision    ON workflow TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON workflow TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON workflow TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE workflow_key ON workflow FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON workflow WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON workflow WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE step SET name = name WHERE workflow = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE step SCHEMAFULL TYPE NORMAL
	COMMENT "One step of a workflow. Who performs it is recorded in step_role, the order in step_transition.";
DEFINE FIELD OVERWRITE workflow    ON step TYPE record<workflow> REFERENCE ON DELETE REJECT COMMENT "The workflow to which it belongs.";
DEFINE FIELD OVERWRITE application ON step TYPE record<application> VALUE workflow.application;
DEFINE FIELD OVERWRITE slug        ON step TYPE key_name
	COMMENT "Assigned part of the key: its purpose. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON step TYPE string VALUE 'step:' + fn::internal::key_part(workflow.key) + '/' + slug
	COMMENT "Derived. Semantic key, such as step:complete-a-task/confirm.";
DEFINE FIELD OVERWRITE aliases     ON step TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON step TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON step TYPE string;
DEFINE FIELD OVERWRITE description ON step TYPE option<string>;
DEFINE FIELD OVERWRITE kind        ON step TYPE 'action' | 'operation' | 'wait condition' | 'event' | 'completion condition' COMMENT "What kind of step it is.";
DEFINE FIELD OVERWRITE meaning     ON step TYPE option<string> COMMENT "What happens in it.";
DEFINE FIELD OVERWRITE waits_for   ON step TYPE option<'one' | 'all'> COMMENT "For a wait with several step_waits_for: whether one is enough or all are needed.";
DEFINE FIELD OVERWRITE revision    ON step TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON step TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON step TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE step_key ON step FIELDS application, all_keys.* UNIQUE;
DEFINE INDEX OVERWRITE step_workflow ON step FIELDS workflow;
DEFINE EVENT OVERWRITE parts_are_fixed ON step WHEN $event = 'UPDATE' AND $before.workflow != $after.workflow THEN { fn::internal::stays($before, $after, ['workflow']) };
DEFINE EVENT OVERWRITE values_are_kept ON step WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON step WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

DEFINE TABLE OVERWRITE role SCHEMAFULL TYPE NORMAL
	COMMENT "An actor category that the application recognizes. The name alone does not say what the role permits.";
DEFINE FIELD OVERWRITE application ON role TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE slug        ON role TYPE key_name COMMENT "Assigned part of the key: its name. Changing it renames the record; the earlier key stays as an alias.";
DEFINE FIELD OVERWRITE key         ON role TYPE string VALUE 'role:' + slug COMMENT "Derived. Semantic key, such as role:member.";
DEFINE FIELD OVERWRITE aliases     ON role TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON role TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON role TYPE string;
DEFINE FIELD OVERWRITE description ON role TYPE option<string>;
DEFINE FIELD OVERWRITE meaning     ON role TYPE option<string> COMMENT "Who has it.";
DEFINE FIELD OVERWRITE held_by     ON role TYPE option<'every visitor' | 'every signed-in user'> COMMENT "A role that these people hold without a has_role.";
DEFINE FIELD OVERWRITE revision    ON role TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON role TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON role TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE role_key ON role FIELDS application, all_keys.* UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON role WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };
DEFINE EVENT OVERWRITE renamed ON role WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
	UPDATE permission SET name = name WHERE role = $after.id;
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown. Keys that contain it follow.";

DEFINE TABLE OVERWRITE permission SCHEMAFULL TYPE NORMAL
	COMMENT "The expected rule for one role and one operation. Holds the relationships granted_to (role) and permits (operation). Observed access decisions stay occurrences.";
DEFINE FIELD OVERWRITE application ON permission TYPE record<application> VALUE role.application ASSERT $value = operation.application
	COMMENT "Derived. The application of the role and of the operation.";
DEFINE FIELD OVERWRITE role        ON permission TYPE record<role> REFERENCE ON DELETE REJECT COMMENT "granted_to: exactly one role.";
DEFINE FIELD OVERWRITE operation   ON permission TYPE record<operation> REFERENCE ON DELETE REJECT COMMENT "permits: exactly one operation of the same application.";
DEFINE FIELD OVERWRITE effect      ON permission TYPE 'allow' | 'none' | 'block'
	COMMENT "allow: the role makes it possible. none: it does not, but another role can. block: refused, whatever other roles allow.";
DEFINE FIELD OVERWRITE reach       ON permission TYPE string ASSERT $value = /^(any|within|unknown|(own|others)(-[a-z0-9]+)*)$/
	COMMENT "any: every object. within: the object on which the role is held and everything in it. own, others: like within, but only objects that the identity owns, or does not own. own-creator, for example, names the kind of ownership. unknown: not known yet.";
DEFINE FIELD OVERWRITE limited_by  ON permission TYPE option<record<rule | property>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application)
	COMMENT "A rule that must also hold, or the property to which the permission is restricted.";
DEFINE FIELD OVERWRITE key         ON permission TYPE string
	VALUE 'permission:' + fn::internal::key_part(role.key) + '/' + fn::internal::key_part(operation.key) + '/' + effect + '/' + (IF reach = 'unknown' { '?' } ELSE { reach }) + (IF limited_by != NONE { '/' + fn::internal::key_part(limited_by.key) } ELSE { '' })
	COMMENT "Derived. Semantic key, such as permission:member/close-task/allow/own.";
DEFINE FIELD OVERWRITE aliases     ON permission TYPE array<string> DEFAULT [] VALUE array::distinct($value);
DEFINE FIELD OVERWRITE all_keys    ON permission TYPE array<string> VALUE array::union([key], aliases);
DEFINE FIELD OVERWRITE name        ON permission TYPE option<string>;
DEFINE FIELD OVERWRITE description ON permission TYPE option<string>;
DEFINE FIELD OVERWRITE recorded_at ON permission TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE permission_key ON permission FIELDS application, all_keys.* UNIQUE;
DEFINE INDEX OVERWRITE permission_role ON permission FIELDS role;
DEFINE INDEX OVERWRITE permission_operation ON permission FIELDS operation;
DEFINE EVENT OVERWRITE parts_are_fixed ON permission WHEN $event = 'UPDATE' AND ($before.role != $after.role OR $before.operation != $after.operation) THEN { fn::internal::stays($before, $after, ['role', 'operation']) };
DEFINE EVENT OVERWRITE values_are_kept ON permission WHEN $event = 'UPDATE' THEN { FOR $c IN fn::internal::values_kept($before, $after).claims { UPDATE $c.id SET values = $c.now } };
DEFINE EVENT OVERWRITE renamed ON permission WHEN $event = 'UPDATE' AND $before.key != $after.key THEN {
	IF !($before.key CONTAINS '?') { UPDATE $after.id SET aliases += $before.key };
} COMMENT "The earlier key becomes an alias, unless a part of it was unknown.";

-- ============================================================================
-- Occurrences
-- ============================================================================

DEFINE TABLE OVERWRITE exploration_session SCHEMAFULL TYPE NORMAL
	COMMENT "A grouping of observations for one application, context and period.";
DEFINE FIELD OVERWRITE application ON exploration_session TYPE record<application> REFERENCE ON DELETE REJECT READONLY COMMENT "The application that was explored.";
DEFINE FIELD OVERWRITE name        ON exploration_session TYPE option<string>;
DEFINE FIELD OVERWRITE source      ON exploration_session TYPE string READONLY COMMENT "The source that recorded it, such as app_explorer or caido.";
DEFINE FIELD OVERWRITE source_id   ON exploration_session TYPE option<string> COMMENT "The source's own identifier.";
DEFINE FIELD OVERWRITE context     ON exploration_session TYPE option<record<observation_context>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application)
	COMMENT "The context in which it began. Each occurrence has its own.";
DEFINE FIELD OVERWRITE started_at  ON exploration_session TYPE option<datetime> COMMENT "Start of the period.";
DEFINE FIELD OVERWRITE ended_at    ON exploration_session TYPE option<datetime> ASSERT $value = NONE OR started_at = NONE OR $value >= started_at
	COMMENT "End of the period.";
DEFINE FIELD OVERWRITE recorded_at ON exploration_session TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE exploration_session_source_id ON exploration_session FIELDS application, source, source_id UNIQUE COMMENT "Importing a session twice adds nothing.";
DEFINE EVENT OVERWRITE what_was_seen_stays ON exploration_session WHEN $event = 'UPDATE' THEN { fn::internal::only_added($before, $after, ['source_id']) };

DEFINE TABLE OVERWRITE ui_observation SCHEMAFULL TYPE NORMAL
	COMMENT "What was rendered at one moment. The states that were recognized are linked with instance_of. It can stay unclassified.";
DEFINE FIELD OVERWRITE context           ON ui_observation TYPE record<observation_context> REFERENCE ON DELETE REJECT COMMENT "in_context: exactly one.";
DEFINE FIELD OVERWRITE application       ON ui_observation TYPE record<application> VALUE context.application;
DEFINE FIELD OVERWRITE source            ON ui_observation TYPE string READONLY
	COMMENT "The source that recorded it: katana, caido, js_analyst, app_explorer, manual or another.";
DEFINE FIELD OVERWRITE source_id         ON ui_observation TYPE option<string>
	COMMENT "The source's own record identifier. Without one, the artifact and the position identify the occurrence.";
DEFINE FIELD OVERWRITE observed_at       ON ui_observation TYPE option<datetime> COMMENT "When it happened, if known.";
DEFINE FIELD OVERWRITE session           ON ui_observation TYPE option<record<exploration_session>> REFERENCE ON DELETE REJECT
	ASSERT $value = NONE OR ($value.application = application AND fn::internal::within_session($value, observed_at))
	COMMENT "in_session: of the same application, and within its period.";
DEFINE FIELD OVERWRITE title             ON ui_observation TYPE option<string> COMMENT "Page title or another short label.";
DEFINE FIELD OVERWRITE address_requested ON ui_observation TYPE option<string> COMMENT "The address that was requested.";
DEFINE FIELD OVERWRITE address_shown     ON ui_observation TYPE option<string> COMMENT "The address that was shown.";
DEFINE FIELD OVERWRITE unchanged_for     ON ui_observation TYPE option<duration> COMMENT "For how long the page had been unchanged.";
DEFINE FIELD OVERWRITE request_open      ON ui_observation TYPE option<bool>
	COMMENT "Whether a request was open during the last second. Lasting message connections and repeated requests do not count.";
DEFINE FIELD OVERWRITE at_rest           ON ui_observation TYPE option<bool>
	VALUE IF unchanged_for = NONE OR request_open = NONE { NONE } ELSE { unchanged_for >= 5s AND !request_open }
	COMMENT "Derived. Unchanged for five seconds with no request open. Only such an observation shows that a state lasts or that a control is missing.";
DEFINE FIELD OVERWRITE recorded_at       ON ui_observation TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE ui_observation_source_id ON ui_observation FIELDS application, source, source_id UNIQUE COMMENT "Importing an observation twice adds nothing.";
DEFINE INDEX OVERWRITE ui_observation_context ON ui_observation FIELDS context, observed_at;
DEFINE INDEX OVERWRITE ui_observation_session ON ui_observation FIELDS session, observed_at;
DEFINE EVENT OVERWRITE parts_are_fixed ON ui_observation WHEN $event = 'UPDATE' AND $before.context != $after.context THEN { fn::internal::stays($before, $after, ['context']) };
DEFINE EVENT OVERWRITE what_was_seen_stays ON ui_observation WHEN $event = 'UPDATE' THEN { fn::internal::only_added($before, $after, ['source_id', 'observed_at', 'title', 'address_requested', 'address_shown', 'unchanged_for', 'request_open']) };
DEFINE EVENT OVERWRITE evidence_follows ON ui_observation WHEN $event = 'UPDATE' AND ($before.context != $after.context OR $before.observed_at != $after.observed_at) THEN {
	LET $x = $after.id;
	UPDATE $x<-supported_by SET added_by = added_by RETURN NONE;
	UPDATE array::concat($x->involves, $x->part_of_run) SET recorded_at = recorded_at RETURN NONE;
} COMMENT "Claims take their context and time from this evidence, and the objects that it names must belong to its environment.";

DEFINE TABLE OVERWRITE interaction_occurrence SCHEMAFULL TYPE NORMAL
	COMMENT "One interaction: a UI interaction, one request with its response, or one message. Holds the relationships in_context, in_session, hit_endpoint, before, after and altered_from. It can stay without an endpoint or operation.";
DEFINE FIELD OVERWRITE context        ON interaction_occurrence TYPE record<observation_context> REFERENCE ON DELETE REJECT COMMENT "in_context: exactly one.";
DEFINE FIELD OVERWRITE application    ON interaction_occurrence TYPE record<application> VALUE context.application;
DEFINE FIELD OVERWRITE source         ON interaction_occurrence TYPE string READONLY
	COMMENT "The source that recorded it: katana, caido, js_analyst, app_explorer, manual or another.";
DEFINE FIELD OVERWRITE source_id      ON interaction_occurrence TYPE option<string>
	COMMENT "The source's own record identifier. Without one, the artifact and the position identify the occurrence.";
DEFINE FIELD OVERWRITE observed_at    ON interaction_occurrence TYPE option<datetime> COMMENT "When it happened, if known.";
DEFINE FIELD OVERWRITE session        ON interaction_occurrence TYPE option<record<exploration_session>> REFERENCE ON DELETE REJECT
	ASSERT $value = NONE OR ($value.application = application AND fn::internal::within_session($value, observed_at))
	COMMENT "in_session: of the same application, and within its period.";
DEFINE FIELD OVERWRITE kind           ON interaction_occurrence TYPE 'ui' | 'network' READONLY
	ASSERT $value = 'ui' OR direction != NONE OR { THROW 'A network interaction has a direction: request, to application, or from application' }
	COMMENT "UI interaction or network interaction.";
DEFINE FIELD OVERWRITE origin         ON interaction_occurrence TYPE 'normal' | 'crawled' | 'altered' | 'unknown' DEFAULT 'unknown'
	COMMENT "How it came about. normal: ordinary use. crawled: sent by a crawler. altered: replayed, changed or guessed. unknown counts like altered.";
DEFINE FIELD OVERWRITE direction      ON interaction_occurrence TYPE option<'request' | 'to application' | 'from application'>
	COMMENT "For a network interaction: a request with its response, or a message and its direction.";
DEFINE FIELD OVERWRITE summary        ON interaction_occurrence TYPE option<string> COMMENT "Short label, such as what was clicked.";
DEFINE FIELD OVERWRITE method         ON interaction_occurrence TYPE option<string> COMMENT "Method that was sent.";
DEFINE FIELD OVERWRITE url            ON interaction_occurrence TYPE option<string> COMMENT "Observed URL with its query string.";
DEFINE FIELD OVERWRITE status         ON interaction_occurrence TYPE option<int> COMMENT "Response status.";
DEFINE FIELD OVERWRITE path           ON interaction_occurrence TYPE option<string> VALUE IF url = NONE { NONE } ELSE { parse::url::path(url) }
	COMMENT "Derived from the URL.";
DEFINE FIELD OVERWRITE endpoint       ON interaction_occurrence TYPE option<record<endpoint>> REFERENCE ON DELETE REJECT
	ASSERT kind = 'network' AND $value.application = application AND (endpoint_match != NONE OR { THROW 'endpoint_match says how the endpoint was matched' })
	COMMENT "hit_endpoint: at most one, only for a network interaction.";
DEFINE FIELD OVERWRITE endpoint_match ON interaction_occurrence TYPE option<string> COMMENT "The method by which the endpoint was matched. Needed with an endpoint.";
DEFINE FIELD OVERWRITE before         ON interaction_occurrence TYPE option<record<ui_observation>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application)
	COMMENT "What was rendered immediately before.";
DEFINE FIELD OVERWRITE after          ON interaction_occurrence TYPE option<record<ui_observation>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application)
	COMMENT "What was rendered as the recorded result.";
DEFINE FIELD OVERWRITE altered_from   ON interaction_occurrence TYPE option<record<interaction_occurrence>> REFERENCE ON DELETE REJECT
	ASSERT $value = NONE OR (origin = 'altered' AND $value != id AND $value.application = application)
	COMMENT "The request that was replayed or changed.";
DEFINE FIELD OVERWRITE recorded_at    ON interaction_occurrence TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE interaction_occurrence_source_id ON interaction_occurrence FIELDS application, source, source_id UNIQUE COMMENT "Importing an interaction twice adds nothing.";
DEFINE INDEX OVERWRITE interaction_occurrence_context ON interaction_occurrence FIELDS context, observed_at;
DEFINE INDEX OVERWRITE interaction_occurrence_session ON interaction_occurrence FIELDS session, observed_at;
DEFINE INDEX OVERWRITE interaction_occurrence_endpoint ON interaction_occurrence FIELDS endpoint, observed_at;
DEFINE INDEX OVERWRITE interaction_occurrence_path ON interaction_occurrence FIELDS path, method;
DEFINE INDEX OVERWRITE interaction_occurrence_before ON interaction_occurrence FIELDS before;
DEFINE INDEX OVERWRITE interaction_occurrence_after ON interaction_occurrence FIELDS after;
DEFINE INDEX OVERWRITE interaction_occurrence_altered_from ON interaction_occurrence FIELDS altered_from;
DEFINE EVENT OVERWRITE parts_are_fixed ON interaction_occurrence WHEN $event = 'UPDATE' AND $before.context != $after.context THEN { fn::internal::stays($before, $after, ['context']) };
DEFINE EVENT OVERWRITE what_was_seen_stays ON interaction_occurrence WHEN $event = 'UPDATE' THEN { fn::internal::only_added($before, $after, ['source_id', 'observed_at', 'origin', 'direction', 'summary', 'method', 'url', 'status']) };
DEFINE EVENT OVERWRITE evidence_follows ON interaction_occurrence WHEN $event = 'UPDATE' AND ($before.context != $after.context OR $before.observed_at != $after.observed_at) THEN {
	LET $x = $after.id;
	UPDATE $x<-supported_by SET added_by = added_by RETURN NONE;
	UPDATE array::concat($x->involves, $x->part_of_run, $x->resulted_in) SET recorded_at = recorded_at RETURN NONE;
} COMMENT "Claims take their context and time from this evidence, and the objects that it names must belong to its environment.";

DEFINE TABLE OVERWRITE workflow_occurrence SCHEMAFULL TYPE NORMAL
	COMMENT "One recorded run of a workflow. Its parts are linked with part_of_run, and it takes its contexts from them.";
DEFINE FIELD OVERWRITE application ON workflow_occurrence TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE source      ON workflow_occurrence TYPE string READONLY
	COMMENT "The source that recorded it: katana, caido, js_analyst, app_explorer, manual or another.";
DEFINE FIELD OVERWRITE source_id   ON workflow_occurrence TYPE option<string>
	COMMENT "The source's own record identifier. Without one, the artifact and the position identify the occurrence.";
DEFINE FIELD OVERWRITE name        ON workflow_occurrence TYPE option<string>;
DEFINE FIELD OVERWRITE object      ON workflow_occurrence TYPE option<record<object>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application)
	COMMENT "The object that the run is about.";
DEFINE FIELD OVERWRITE unresolved  ON workflow_occurrence TYPE option<string> COMMENT "What stayed open, such as an outcome that nobody saw.";
DEFINE FIELD OVERWRITE recorded_at ON workflow_occurrence TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE workflow_occurrence_source_id ON workflow_occurrence FIELDS application, source, source_id UNIQUE COMMENT "Importing a run twice adds nothing.";
DEFINE EVENT OVERWRITE what_was_seen_stays ON workflow_occurrence WHEN $event = 'UPDATE' THEN { fn::internal::only_added($before, $after, ['source_id']) };

DEFINE TABLE OVERWRITE artifact SCHEMAFULL TYPE NORMAL
	COMMENT "Supporting material, such as a traffic capture, a document or an analyst note. An unavailable artifact stays identified.";
DEFINE FIELD OVERWRITE application   ON artifact TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE source        ON artifact TYPE string READONLY COMMENT "The source that supplied it.";
DEFINE FIELD OVERWRITE artifact_type ON artifact TYPE string READONLY COMMENT "traffic capture, interface recording, static file, user guide, analyst note and so on.";
DEFINE FIELD OVERWRITE name          ON artifact TYPE option<string>;
DEFINE FIELD OVERWRITE reference     ON artifact TYPE string COMMENT "Where it is found now, such as a path or address. It can be updated if the artifact moves.";
DEFINE FIELD OVERWRITE version       ON artifact TYPE option<string> COMMENT "Version of a document, if it names one.";
DEFINE FIELD OVERWRITE created_at    ON artifact TYPE option<datetime> COMMENT "When it was created or captured, if known.";
DEFINE FIELD OVERWRITE availability  ON artifact TYPE 'available' | 'unavailable' | 'unknown' DEFAULT 'unknown' COMMENT "Whether it can be inspected now.";
DEFINE FIELD OVERWRITE recorded_at   ON artifact TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE artifact_reference ON artifact FIELDS application, reference UNIQUE COMMENT "One record for each artifact.";
DEFINE EVENT OVERWRITE what_was_seen_stays ON artifact WHEN $event = 'UPDATE' THEN { fn::internal::only_added($before, $after, ['version', 'created_at']) };

-- ============================================================================
-- Objects and identities
-- ============================================================================

DEFINE TABLE OVERWRITE object SCHEMAFULL TYPE NORMAL
	COMMENT "One particular business object, such as one task. It is found by environment, domain type and any reference that it had at that time.";
DEFINE FIELD OVERWRITE environment      ON object TYPE record<environment> REFERENCE ON DELETE REJECT COMMENT "The environment in which it exists.";
DEFINE FIELD OVERWRITE application      ON object TYPE record<application> VALUE environment.application;
DEFINE FIELD OVERWRITE domain_type      ON object TYPE record<domain_type> REFERENCE ON DELETE REJECT ASSERT $value.application = application COMMENT "What it is.";
DEFINE FIELD OVERWRITE name             ON object TYPE option<string> COMMENT "Display name, such as its title.";
DEFINE FIELD OVERWRITE references       ON object TYPE array<object_reference>
	DEFAULT []
	ASSERT (belongs_to != NONE OR $value.len() > 0) AND ($value.all(|$r| $r.within = NONE OR ($r.within != $this.id AND fn::internal::in_one_environment($r.within, $this))) OR { THROW 'The object inside which a reference is unique is another object of the same environment' })
	COMMENT "References that the application uses for it. A reference can later belong to another object; both then record their periods.";
DEFINE FIELD OVERWRITE reference_values ON object TYPE array<string> VALUE references.value COMMENT "Derived. For looking objects up.";
DEFINE FIELD OVERWRITE belongs_to       ON object TYPE option<record<object | identity>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application) AND (fn::internal::in_one_environment($value, $this) OR { THROW 'An object belongs to something of the same environment' })
	COMMENT "For an object without a reference of its own, such as the settings of an account: what it belongs to.";
DEFINE FIELD OVERWRITE names            ON object TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([references])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in references. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE recorded_at      ON object TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE object_reference ON object FIELDS environment, domain_type, reference_values.* COMMENT "Not unique on purpose: one reference for two objects at the same time is a contradiction that the map has to be able to show.";
DEFINE INDEX OVERWRITE object_application ON object FIELDS application;
DEFINE EVENT OVERWRITE parts_are_fixed ON object WHEN $event = 'UPDATE' AND ($before.environment != $after.environment OR $before.domain_type != $after.domain_type) THEN { fn::internal::stays($before, $after, ['environment', 'domain_type']) };

DEFINE TABLE OVERWRITE identity SCHEMAFULL TYPE NORMAL
	COMMENT "A named account or persona in one environment. Requests without a sign-in belong to an unauthenticated persona. It is distinct from the roles that it holds.";
DEFINE FIELD OVERWRITE environment ON identity TYPE record<environment> REFERENCE ON DELETE REJECT COMMENT "The environment.";
DEFINE FIELD OVERWRITE application ON identity TYPE record<application> VALUE environment.application;
DEFINE FIELD OVERWRITE name        ON identity TYPE string COMMENT "Name of the account or persona.";
DEFINE FIELD OVERWRITE signed_in   ON identity TYPE bool DEFAULT true COMMENT "false = the unauthenticated persona.";
DEFINE FIELD OVERWRITE references  ON identity TYPE object FLEXIBLE DEFAULT {}
	COMMENT 'References that the application uses for it, such as { id: "7", username: "alice" }.';
DEFINE FIELD OVERWRITE recorded_at ON identity TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE identity_name ON identity FIELDS environment, name UNIQUE COMMENT "An identity is found by environment and name.";
DEFINE EVENT OVERWRITE parts_are_fixed ON identity WHEN $event = 'UPDATE' AND $before.environment != $after.environment THEN { fn::internal::stays($before, $after, ['environment']) };

-- ============================================================================
-- Interpretations and scope
-- ============================================================================

DEFINE TABLE OVERWRITE observation_context SCHEMAFULL TYPE NORMAL
	COMMENT "The environment, release, identity and settings in which occurrences were recorded. A value that is not available is stored as unknown.";
DEFINE FIELD OVERWRITE application ON observation_context TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE environment ON observation_context TYPE record<environment> | 'unknown'
	ASSERT fn::internal::in_application($value, application)
	COMMENT "Environment.";
DEFINE FIELD OVERWRITE release     ON observation_context TYPE record<release> | 'unknown'
	ASSERT fn::internal::in_application($value, application) AND (fn::internal::window_fits($value, $this) OR { THROW 'The release window belongs to another environment' })
	COMMENT "Release or release window.";
DEFINE FIELD OVERWRITE identity    ON observation_context TYPE record<identity> | 'unknown'
	ASSERT $value = 'unknown' OR ($value.application = application AND (environment = 'unknown' OR $value.environment = environment))
	COMMENT "Who was signed in. A role alone does not stand in for it.";
DEFINE FIELD OVERWRITE settings    ON observation_context TYPE 'unknown' | array<setting_value>
	ASSERT $value = 'unknown' OR fn::internal::in_application(($value.setting), application)
	COMMENT "Relevant settings with their values.";
DEFINE FIELD OVERWRITE name        ON observation_context TYPE option<string>;
DEFINE FIELD OVERWRITE distinct_by ON observation_context TYPE string
	VALUE <string> [environment, release, identity, IF settings = 'unknown' { settings } ELSE { array::sort(settings.map(|$s| [$s.setting, $s.value])) }]
	COMMENT "Derived. Makes equal contexts recognizable.";
DEFINE FIELD OVERWRITE names       ON observation_context TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([environment, release, identity, settings])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in environment, release, identity or settings. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE recorded_at ON observation_context TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE observation_context_values ON observation_context FIELDS application, distinct_by UNIQUE COMMENT "Equal contexts are one record.";
DEFINE INDEX OVERWRITE observation_context_environment ON observation_context FIELDS environment;
DEFINE INDEX OVERWRITE observation_context_identity ON observation_context FIELDS identity;
DEFINE EVENT OVERWRITE parts_are_fixed ON observation_context WHEN $event = 'UPDATE' AND ($before.environment != $after.environment OR $before.release != $after.release OR $before.identity != $after.identity OR $before.settings != $after.settings) THEN { fn::internal::stays($before, $after, ['environment', 'release', 'identity', 'settings']) };

DEFINE TABLE OVERWRITE claim SCHEMAFULL TYPE NORMAL
	COMMENT "A statement by one source that covers one or more records (covers), with its evidence (supported_by). Only what a claim covers counts as knowledge about the application.";
DEFINE FIELD OVERWRITE application    ON claim TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE basis          ON claim TYPE claim_basis READONLY
	ASSERT $value = 'inferred' OR ($value = 'documented') = (applicability != NONE) OR { THROW 'A documented claim states its applicability. An observed claim does not, because it applies where it was seen' }
	COMMENT "observed: applies where it was seen. documented: states its applicability. inferred: applies where its evidence was seen, unless it states otherwise.";
DEFINE FIELD OVERWRITE source         ON claim TYPE string READONLY COMMENT "katana, caido, js_analyst, app_explorer, manual, ingestion, or the name of a document.";
DEFINE FIELD OVERWRITE author         ON claim TYPE string READONLY COMMENT "Who added it.";
DEFINE FIELD OVERWRITE standing       ON claim TYPE claim_standing DEFAULT 'candidate'
	COMMENT "Starts as candidate. Change it with UPDATE claim:x MERGE fn::standing_change(...).";
DEFINE FIELD OVERWRITE history        ON claim TYPE array<standing_change> DEFAULT [] COMMENT "Every change of standing.";
DEFINE FIELD OVERWRITE applicability  ON claim TYPE option<applicability> ASSERT fn::internal::applicability_fits($value, application)
	COMMENT "For a documented claim, and for an inferred one if an analyst states it. An observed claim has none, because its contexts are those of its evidence.";
DEFINE FIELD OVERWRITE inference_rule ON claim TYPE option<string> ASSERT $value = NONE OR basis = 'inferred'
	COMMENT "The approved rule that drew the conclusion, by its name in a mapping scope.";
DEFINE FIELD OVERWRITE reasoning      ON claim TYPE option<string> COMMENT "Why the conclusion follows, if no rule drew it.";
DEFINE FIELD OVERWRITE missing        ON claim TYPE option<record | string>
	ASSERT examined != NONE OR { THROW 'A statement of absence says what was examined' }
	COMMENT "For a statement of absence: what is missing. The claim then covers the record that would have it.";
DEFINE FIELD OVERWRITE examined       ON claim TYPE option<string> COMMENT "For a statement of absence: what was examined.";
DEFINE FIELD OVERWRITE names          ON claim TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([applicability, missing])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in applicability or missing. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE recorded_at    ON claim TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE claim_application ON claim FIELDS application, standing;
DEFINE INDEX OVERWRITE claim_inference_rule ON claim FIELDS inference_rule;
DEFINE INDEX OVERWRITE claim_missing ON claim FIELDS missing;

DEFINE TABLE OVERWRITE mapping_scope SCHEMAFULL TYPE NORMAL
	COMMENT "The declared parts of the application, roles, contexts and sources of the mapping effort, the approved inference rules, and the decisions that close gaps.";
DEFINE FIELD OVERWRITE application     ON mapping_scope TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE name            ON mapping_scope TYPE string;
DEFINE FIELD OVERWRITE features        ON mapping_scope TYPE array<record<feature>> REFERENCE ON DELETE REJECT
	DEFAULT []
	ASSERT fn::internal::in_application($value, application)
	COMMENT "The features in scope. Empty = all.";
DEFINE FIELD OVERWRITE roles           ON mapping_scope TYPE array<record<role>> REFERENCE ON DELETE REJECT
	DEFAULT []
	ASSERT fn::internal::in_application($value, application)
	COMMENT "The roles in scope. Empty = all.";
DEFINE FIELD OVERWRITE contexts        ON mapping_scope TYPE option<applicability> ASSERT fn::internal::applicability_fits($value, application)
	COMMENT "The environments, releases, actors and settings in scope.";
DEFINE FIELD OVERWRITE sources         ON mapping_scope TYPE array<string> DEFAULT [] COMMENT "The sources that are used.";
DEFINE FIELD OVERWRITE included        ON mapping_scope TYPE array<record<component | site>> REFERENCE ON DELETE REJECT
	DEFAULT []
	ASSERT fn::internal::in_application($value, application)
	COMMENT "External parts that the scope includes, such as the site of a sign-in provider.";
DEFINE FIELD OVERWRITE static_files    ON mapping_scope TYPE bool DEFAULT false COMMENT "true = scripts, styles, images and fonts are mapped as endpoints too.";
DEFINE FIELD OVERWRITE inference_rules ON mapping_scope TYPE array<inference_rule> DEFAULT []
	COMMENT "Rules that an analyst has approved. If an approval is withdrawn, the active claims of the rule return to candidate.";
DEFINE FIELD OVERWRITE decisions       ON mapping_scope TYPE array<gap_decision>
	DEFAULT []
	ASSERT $value.all(|$d| ($d.gap = 'checklist item not met') = ($d.item != NONE)) OR { THROW 'A decision about the checklist names the item, and no other decision does' }
	COMMENT "Gaps that an analyst has closed.";
DEFINE FIELD OVERWRITE names           ON mapping_scope TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([contexts, decisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in contexts or decisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE recorded_at     ON mapping_scope TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE mapping_scope_name ON mapping_scope FIELDS application, name UNIQUE;

DEFINE TABLE OVERWRITE mapping_requirement SCHEMAFULL TYPE NORMAL
	COMMENT "An addition or exception to the default checklist, with its reason.";
DEFINE FIELD OVERWRITE scope         ON mapping_requirement TYPE record<mapping_scope> REFERENCE ON DELETE REJECT READONLY COMMENT "The scope to which it belongs.";
DEFINE FIELD OVERWRITE application   ON mapping_requirement TYPE record<application> VALUE scope.application;
DEFINE FIELD OVERWRITE item          ON mapping_requirement TYPE string COMMENT "The checklist item, such as Workflow.";
DEFINE FIELD OVERWRITE change        ON mapping_requirement TYPE 'add' | 'change' | 'exclude'
	ASSERT $value != 'exclude' OR reason != NONE OR { THROW 'An excluded item needs a reason' }
	COMMENT "What it does to the default checklist.";
DEFINE FIELD OVERWRITE target        ON mapping_requirement TYPE option<record> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application)
	COMMENT "The feature or other record that is checked. Leave it out if it holds for the whole scope.";
DEFINE FIELD OVERWRITE needed        ON mapping_requirement TYPE string COMMENT "The information that is needed.";
DEFINE FIELD OVERWRITE contexts      ON mapping_requirement TYPE option<applicability> ASSERT fn::internal::applicability_fits($value, application)
	COMMENT "Where it applies.";
DEFINE FIELD OVERWRITE applicability ON mapping_requirement TYPE 'applicable' | 'not applicable' | 'undetermined'
	DEFAULT 'applicable'
	ASSERT ($value != 'not applicable' OR reason != NONE OR { THROW 'An item that does not apply needs a reason' }) AND ($value != 'applicable' OR change = 'exclude' OR sufficient != NONE OR { THROW 'An item that applies says in sufficient when it is met' })
	COMMENT "Whether the item applies.";
DEFINE FIELD OVERWRITE reason        ON mapping_requirement TYPE option<string> COMMENT "Needed if the item is excluded or not applicable.";
DEFINE FIELD OVERWRITE sufficient    ON mapping_requirement TYPE option<sufficiency>
	ASSERT (($value.relationship = 'permission' OR $value.relationship IN $statements) AND $value.basis.len() > 0) OR { THROW 'sufficient names a relationship that needs a claim, or permission, and at least one basis' }
	COMMENT "When it is met. Needed if the item applies.";
DEFINE FIELD OVERWRITE names         ON mapping_requirement TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([contexts, sufficient])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in contexts or sufficient. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE recorded_at   ON mapping_requirement TYPE datetime DEFAULT time::now() READONLY;

DEFINE TABLE OVERWRITE merged SCHEMAFULL TYPE NORMAL
	COMMENT "Merges one record into another: CREATE merged:[operation:finish, operation:complete_task] merges the first into the second, in one step or not at all. The row stays as the record of the merge, and the claim that both are the same then covers it.";
DEFINE FIELD OVERWRITE application ON merged TYPE option<record<application>> VALUE $before ?? record::id(id)[1].application;
DEFINE FIELD OVERWRITE into        ON merged TYPE record
	VALUE $before ?? record::id(id)[1] ?? { THROW 'merged:[a, b] names two records. The first is merged into the second' }
	COMMENT "Derived. The record that was kept.";
DEFINE FIELD OVERWRITE former      ON merged TYPE array<string> VALUE $before ?? fn::internal::former_names(record::id(id)[0])
	COMMENT "Derived. The keys and aliases that the other record had. For an object or identity, its name or references.";
DEFINE FIELD OVERWRITE reason      ON merged TYPE option<string> COMMENT "Why, if no claim says it, such as a segment of the address that turned out to vary.";
DEFINE FIELD OVERWRITE part_of     ON merged TYPE option<record<merged>>
	ASSERT $value.done = false OR { THROW 'Only the merge itself writes part_of' }
	COMMENT "Used only while a merge is carried out.";
DEFINE FIELD OVERWRITE copy        ON merged TYPE bool
	DEFAULT false
	ASSERT !$value OR part_of != NONE OR { THROW 'Only the merge itself writes copy' }
	COMMENT "Used only while a merge is carried out.";
DEFINE FIELD OVERWRITE done        ON merged TYPE bool
	DEFAULT false
	ASSERT ($before = NONE AND !$value) OR ($before != NONE AND ($value OR !$before)) OR { THROW 'Only the merge itself writes done' }
	COMMENT "true = carried out. Only the merge itself sets it.";
DEFINE FIELD OVERWRITE recorded_at ON merged TYPE datetime DEFAULT time::now() READONLY;

-- ============================================================================
-- Assessment
-- ============================================================================

DEFINE TABLE OVERWRITE probe SCHEMAFULL TYPE NORMAL
	COMMENT "A record of one check made against the application. It does not schedule or execute anything. Its requests are linked with made_request.";
DEFINE FIELD OVERWRITE application ON probe TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE name        ON probe TYPE option<string>;
DEFINE FIELD OVERWRITE question    ON probe TYPE string COMMENT "The question that was asked.";
DEFINE FIELD OVERWRITE result      ON probe TYPE option<string> COMMENT "The result.";
DEFINE FIELD OVERWRITE made_at     ON probe TYPE option<datetime> COMMENT "When the check was made.";
DEFINE FIELD OVERWRITE made_by     ON probe TYPE option<string> COMMENT "Who made it.";
DEFINE FIELD OVERWRITE recorded_at ON probe TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE probe_application ON probe FIELDS application;

DEFINE TABLE OVERWRITE lead SCHEMAFULL TYPE NORMAL
	COMMENT "An unconfirmed suspicion worth following up.";
DEFINE FIELD OVERWRITE application ON lead TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE name        ON lead TYPE string;
DEFINE FIELD OVERWRITE rationale   ON lead TYPE string COMMENT "Why it is worth following up.";
DEFINE FIELD OVERWRITE status      ON lead TYPE 'open' | 'confirmed' | 'dismissed' DEFAULT 'open' COMMENT "Its status.";
DEFINE FIELD OVERWRITE recorded_at ON lead TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE lead_application ON lead FIELDS application, status;

DEFINE TABLE OVERWRITE finding SCHEMAFULL TYPE NORMAL
	COMMENT "A confirmed issue. It has at least one about and at least one supported_by.";
DEFINE FIELD OVERWRITE application ON finding TYPE record<application> REFERENCE ON DELETE REJECT READONLY;
DEFINE FIELD OVERWRITE name        ON finding TYPE string;
DEFINE FIELD OVERWRITE description ON finding TYPE option<string> COMMENT "What the issue is.";
DEFINE FIELD OVERWRITE impact      ON finding TYPE string COMMENT "Its impact.";
DEFINE FIELD OVERWRITE recorded_at ON finding TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE finding_application ON finding FIELDS application;

-- ============================================================================
-- Relationships: application and domain
-- ============================================================================

DEFINE TABLE OVERWRITE served_by SCHEMAFULL TYPE RELATION IN site OUT host ENFORCED
	COMMENT "A site runs on this host in one environment.";
DEFINE FIELD OVERWRITE application ON served_by TYPE record<application> VALUE in.application;
DEFINE FIELD OVERWRITE environment ON served_by TYPE record<environment> REFERENCE ON DELETE REJECT ASSERT $value.application = application
	COMMENT "The environment in which it runs there.";
DEFINE FIELD OVERWRITE path        ON served_by TYPE option<string> COMMENT "The path below which the site starts on this host, if there is one.";
DEFINE FIELD OVERWRITE distinct_by ON served_by TYPE string VALUE <string> [environment];
DEFINE FIELD OVERWRITE revision    ON served_by TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON served_by TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON served_by TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE served_by_once ON served_by FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE served_by_application ON served_by FIELDS application;
DEFINE EVENT OVERWRITE parts_are_fixed ON served_by WHEN $event = 'UPDATE' AND $before.environment != $after.environment THEN { fn::internal::stays($before, $after, ['environment']) };
DEFINE EVENT OVERWRITE values_are_kept ON served_by WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE part_of_feature SCHEMAFULL TYPE RELATION IN feature OUT feature ENFORCED
	COMMENT "Places a smaller feature inside a larger one. At most one, without cycles.";
DEFINE FIELD OVERWRITE application ON part_of_feature TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON part_of_feature TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE part_of_feature_once ON part_of_feature FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE part_of_feature_at_most_one ON part_of_feature FIELDS in UNIQUE;
DEFINE INDEX OVERWRITE part_of_feature_application ON part_of_feature FIELDS application;
DEFINE EVENT OVERWRITE no_cycle ON part_of_feature WHEN $event = 'CREATE' THEN {
	IF $after.in = $after.out OR $after.out.{..+collect}(->part_of_feature->feature) CONTAINS $after.in { THROW 'This part_of_feature would form a cycle' };
};

DEFINE TABLE OVERWRITE has_screen SCHEMAFULL TYPE RELATION IN feature OUT screen ENFORCED
	COMMENT "Every screen that the feature uses, including those that are not entry points.";
DEFINE FIELD OVERWRITE application ON has_screen TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE role        ON has_screen TYPE option<'primary' | 'supporting' | 'shared'>
	COMMENT "primary: the feature takes place there. supporting: the screen only leads there or back. shared: many features use it.";
DEFINE FIELD OVERWRITE revision    ON has_screen TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON has_screen TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON has_screen TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE has_screen_once ON has_screen FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE has_screen_application ON has_screen FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON has_screen WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE has_action SCHEMAFULL TYPE RELATION IN feature OUT action ENFORCED
	COMMENT "Says which feature an action belongs to when several features share a screen.";
DEFINE FIELD OVERWRITE application ON has_action TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON has_action TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE has_action_once ON has_action FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE has_action_application ON has_action FIELDS application;

DEFINE TABLE OVERWRITE concerns_domain SCHEMAFULL TYPE RELATION IN feature OUT domain_type ENFORCED
	COMMENT "The business concepts that a feature concerns.";
DEFINE FIELD OVERWRITE application ON concerns_domain TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON concerns_domain TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE concerns_domain_once ON concerns_domain FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE concerns_domain_application ON concerns_domain FIELDS application;

-- ============================================================================
-- Relationships: interface
-- ============================================================================

DEFINE TABLE OVERWRITE opens SCHEMAFULL TYPE RELATION IN endpoint OUT screen | ui_state ENFORCED
	COMMENT "The address shows this screen when it is opened in a browser.";
DEFINE FIELD OVERWRITE application    ON opens TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE condition      ON opens TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "When it holds. Nothing here means that no condition is recorded.";
DEFINE FIELD OVERWRITE condition_note ON opens TYPE option<string> COMMENT "A condition that does not fit the form. For readers only; it is never compared.";
DEFINE FIELD OVERWRITE new_address    ON opens TYPE option<record<endpoint>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application)
	COMMENT "The address to which it changes on the way.";
DEFINE FIELD OVERWRITE names          ON opens TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([condition, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in condition or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by    ON opens TYPE string VALUE <string> [fn::internal::condition_text(condition)];
DEFINE FIELD OVERWRITE revision       ON opens TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON opens TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON opens TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE opens_once ON opens FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE opens_application ON opens FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON opens WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE includes_area SCHEMAFULL TYPE RELATION IN screen OUT area ENFORCED
	COMMENT "The area appears on this screen. Whatever is recorded for the area holds here too.";
DEFINE FIELD OVERWRITE application ON includes_area TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE usable      ON includes_area TYPE option<bool> COMMENT "false = it is only visible there, for example behind an open dialog.";
DEFINE FIELD OVERWRITE opening     ON includes_area TYPE array<{ screen_state: record<ui_state>, area_states: array<record<ui_state>> }>
	DEFAULT []
	ASSERT $value.all(|$o| $o.screen_state.parent = in AND $o.area_states.all(|$s| $s.parent = out))
	COMMENT "Which states of the area appear with each state of the screen when it opens. A dialog that something has to open first has none.";
DEFINE FIELD OVERWRITE names       ON includes_area TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([opening, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in opening or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE revision    ON includes_area TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON includes_area TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON includes_area TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE includes_area_once ON includes_area FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE includes_area_application ON includes_area FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON includes_area WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE entry_state SCHEMAFULL TYPE RELATION IN feature OUT ui_state ENFORCED
	COMMENT "A state in which the feature can be entered. Its screen is also one of the screens of the feature.";
DEFINE FIELD OVERWRITE application ON entry_state TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON entry_state TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE entry_state_once ON entry_state FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE entry_state_application ON entry_state FIELDS application;

DEFINE TABLE OVERWRITE control_in_state SCHEMAFULL TYPE RELATION IN control OUT ui_state ENFORCED
	COMMENT "How a control appears in a state of the same screen or area. Rests on observations at rest.";
DEFINE FIELD OVERWRITE out ON control_in_state TYPE record<ui_state>
	ASSERT $value.parent = in.parent OR { THROW "The control and the state belong to different screens or areas" };
DEFINE FIELD OVERWRITE application ON control_in_state TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE visible     ON control_in_state TYPE option<sometimes> COMMENT "Whether it is shown.";
DEFINE FIELD OVERWRITE enabled     ON control_in_state TYPE option<sometimes> COMMENT "Whether it can be used. A read-only input is not enabled.";
DEFINE FIELD OVERWRITE required    ON control_in_state TYPE option<sometimes> COMMENT "Whether the interface marks it as required.";
DEFINE FIELD OVERWRITE revision    ON control_in_state TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON control_in_state TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON control_in_state TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE control_in_state_once ON control_in_state FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE control_in_state_application ON control_in_state FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON control_in_state WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE offers SCHEMAFULL TYPE RELATION IN ui_state | area OUT action ENFORCED
	COMMENT "The state or area offers this action, under any availability condition. What an area offers is offered on every screen that includes it.";
DEFINE FIELD OVERWRITE application    ON offers TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE condition      ON offers TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "When it holds. Nothing here means that no condition is recorded.";
DEFINE FIELD OVERWRITE condition_note ON offers TYPE option<string> COMMENT "A condition that does not fit the form. For readers only; it is never compared.";
DEFINE FIELD OVERWRITE names          ON offers TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([condition, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in condition or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by    ON offers TYPE string VALUE <string> [fn::internal::condition_text(condition)];
DEFINE FIELD OVERWRITE revision       ON offers TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON offers TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON offers TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE offers_once ON offers FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE offers_application ON offers FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON offers WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE uses_control SCHEMAFULL TYPE RELATION IN action OUT control ENFORCED
	COMMENT "The control that triggers the action or takes its input.";
DEFINE FIELD OVERWRITE application ON uses_control TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE role        ON uses_control TYPE option<'trigger' | 'input' | 'trigger and input'> COMMENT "What the control does for the action.";
DEFINE FIELD OVERWRITE revision    ON uses_control TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON uses_control TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON uses_control TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE uses_control_once ON uses_control FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE uses_control_application ON uses_control FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON uses_control WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE leads_to SCHEMAFULL TYPE RELATION IN ui_state | area | component OUT ui_state | component ENFORCED
	COMMENT "One state follows another for one cause. The authoritative record of navigation. The result can be the starting state.";
DEFINE FIELD OVERWRITE in ON leads_to TYPE record<ui_state | area | component>
	ASSERT record::tb($value) != 'component' OR fn::internal::is_external($value) OR { THROW "A component at the start of leads_to is external" };
DEFINE FIELD OVERWRITE out ON leads_to TYPE record<ui_state | component>
	ASSERT record::tb($value) != 'component' OR fn::internal::is_external($value) OR { THROW "A component at the end of leads_to is external" };
DEFINE FIELD OVERWRITE application    ON leads_to TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE cause          ON leads_to TYPE record<action | event> | 'loading' | 'elapsed time' | 'return from component'
	ASSERT fn::internal::in_application($value, application) AND (record::tb(in) != 'component' OR $value = 'return from component' OR { THROW 'A change that starts at an external component is caused by the return from it' })
	COMMENT "What causes the change. loading: by itself, before the page is at rest. An action must be offered by the start.";
DEFINE FIELD OVERWRITE outcome        ON leads_to TYPE option<record<outcome>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application)
	COMMENT "The outcome under which this result applies.";
DEFINE FIELD OVERWRITE condition      ON leads_to TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "When it holds. Nothing here means that no condition is recorded.";
DEFINE FIELD OVERWRITE condition_note ON leads_to TYPE option<string> COMMENT "A condition that does not fit the form. For readers only; it is never compared.";
DEFINE FIELD OVERWRITE names          ON leads_to TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([cause, condition, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in cause, condition or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by    ON leads_to TYPE string VALUE <string> [cause, outcome, fn::internal::condition_text(condition)];
DEFINE FIELD OVERWRITE revision       ON leads_to TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON leads_to TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON leads_to TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE leads_to_once ON leads_to FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE leads_to_application ON leads_to FIELDS application;
DEFINE INDEX OVERWRITE leads_to_cause ON leads_to FIELDS cause;
DEFINE INDEX OVERWRITE leads_to_outcome ON leads_to FIELDS outcome;
DEFINE EVENT OVERWRITE parts_are_fixed ON leads_to WHEN $event = 'UPDATE' AND ($before.cause != $after.cause OR $before.outcome != $after.outcome) THEN { fn::internal::stays($before, $after, ['cause', 'outcome']) };
DEFINE EVENT OVERWRITE values_are_kept ON leads_to WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE represents_property SCHEMAFULL TYPE RELATION IN control OUT property ENFORCED
	COMMENT "The control shows or takes this property.";
DEFINE FIELD OVERWRITE application    ON represents_property TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE condition      ON represents_property TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "When it holds. Nothing here means that no condition is recorded.";
DEFINE FIELD OVERWRITE condition_note ON represents_property TYPE option<string> COMMENT "A condition that does not fit the form. For readers only; it is never compared.";
DEFINE FIELD OVERWRITE names          ON represents_property TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([condition, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in condition or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by    ON represents_property TYPE string VALUE <string> [fn::internal::condition_text(condition)];
DEFINE FIELD OVERWRITE revision       ON represents_property TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON represents_property TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON represents_property TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE represents_property_once ON represents_property FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE represents_property_application ON represents_property FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON represents_property WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE presents SCHEMAFULL TYPE RELATION IN screen | ui_state OUT domain_type | state ENFORCED
	COMMENT "What the screen or state is understood to represent.";
DEFINE FIELD OVERWRITE application ON presents TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON presents TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE presents_once ON presents FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE presents_application ON presents FIELDS application;

DEFINE TABLE OVERWRITE invokes SCHEMAFULL TYPE RELATION IN action | ui_state | area | event OUT operation ENFORCED
	COMMENT "Performs the operation. A state or area does so when it is loaded or refreshed without a user action. Closeness in time is not enough evidence.";
DEFINE FIELD OVERWRITE application    ON invokes TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE condition      ON invokes TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "When it holds. Nothing here means that no condition is recorded.";
DEFINE FIELD OVERWRITE condition_note ON invokes TYPE option<string> COMMENT "A condition that does not fit the form. For readers only; it is never compared.";
DEFINE FIELD OVERWRITE repeated_every ON invokes TYPE option<duration> COMMENT "The interval, if the page repeats the request regularly.";
DEFINE FIELD OVERWRITE names          ON invokes TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([condition, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in condition or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by    ON invokes TYPE string VALUE <string> [fn::internal::condition_text(condition)];
DEFINE FIELD OVERWRITE revision       ON invokes TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON invokes TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON invokes TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE invokes_once ON invokes FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE invokes_application ON invokes FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON invokes WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

-- ============================================================================
-- Relationships: operations and contracts
-- ============================================================================

DEFINE TABLE OVERWRITE exposes_operation SCHEMAFULL TYPE RELATION IN feature OUT operation ENFORCED
	COMMENT "The feature uses this operation.";
DEFINE FIELD OVERWRITE application ON exposes_operation TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE role        ON exposes_operation TYPE 'entry' | 'supporting' | 'unknown' DEFAULT 'unknown'
	COMMENT "entry: the operation is an entry surface of the feature.";
DEFINE FIELD OVERWRITE revision    ON exposes_operation TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON exposes_operation TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON exposes_operation TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE exposes_operation_once ON exposes_operation FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE exposes_operation_application ON exposes_operation FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON exposes_operation WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE binds_to SCHEMAFULL TYPE RELATION IN operation | event OUT endpoint ENFORCED
	COMMENT "A binding: one way to reach the operation or receive the event. Contracts and sign-in methods can belong to a binding.";
DEFINE FIELD OVERWRITE application   ON binds_to TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE selector      ON binds_to TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "The condition that identifies this operation if the endpoint serves several.";
DEFINE FIELD OVERWRITE selector_note ON binds_to TYPE option<string> COMMENT "A selector that does not fit the form.";
DEFINE FIELD OVERWRITE is_default    ON binds_to TYPE bool DEFAULT false COMMENT "true = applies only if no other binding of the endpoint matches.";
DEFINE FIELD OVERWRITE names         ON binds_to TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([selector, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in selector or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by   ON binds_to TYPE string VALUE <string> [fn::internal::condition_text(selector)];
DEFINE FIELD OVERWRITE revision      ON binds_to TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions     ON binds_to TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at   ON binds_to TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE binds_to_once ON binds_to FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE binds_to_application ON binds_to FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON binds_to WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE accepts_contract SCHEMAFULL TYPE RELATION IN endpoint | binds_to OUT contract ENFORCED
	COMMENT "What the client sends. On an endpoint it holds for every operation there, on a binding only for that one.";
DEFINE FIELD OVERWRITE application    ON accepts_contract TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE representation ON accepts_contract TYPE option<string> COMMENT "Such as application/json. One relationship for each.";
DEFINE FIELD OVERWRITE distinct_by    ON accepts_contract TYPE string VALUE <string> [representation];
DEFINE FIELD OVERWRITE revision       ON accepts_contract TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON accepts_contract TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON accepts_contract TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE accepts_contract_once ON accepts_contract FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE accepts_contract_application ON accepts_contract FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON accepts_contract WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE returns_contract SCHEMAFULL TYPE RELATION IN endpoint | binds_to | event OUT contract ENFORCED
	COMMENT "What the application sends in a response or message.";
DEFINE FIELD OVERWRITE application      ON returns_contract TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recognized_by    ON returns_contract TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "How this result is recognized, such as the response status.";
DEFINE FIELD OVERWRITE recognition_note ON returns_contract TYPE option<string> COMMENT "A sign that does not fit the form.";
DEFINE FIELD OVERWRITE outcome          ON returns_contract TYPE option<record<outcome>> REFERENCE ON DELETE REJECT
	ASSERT $value = NONE OR (record::tb(in) = 'binds_to' AND $value.operation = in.in)
	COMMENT "On a binding: the outcome of its operation.";
DEFINE FIELD OVERWRITE names            ON returns_contract TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([recognized_by, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in recognized_by or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by      ON returns_contract TYPE string VALUE <string> [fn::internal::condition_text(recognized_by), outcome];
DEFINE FIELD OVERWRITE revision         ON returns_contract TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions        ON returns_contract TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at      ON returns_contract TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE returns_contract_once ON returns_contract FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE returns_contract_application ON returns_contract FIELDS application;
DEFINE INDEX OVERWRITE returns_contract_outcome ON returns_contract FIELDS outcome;
DEFINE EVENT OVERWRITE parts_are_fixed ON returns_contract WHEN $event = 'UPDATE' AND $before.outcome != $after.outcome THEN { fn::internal::stays($before, $after, ['outcome']) };
DEFINE EVENT OVERWRITE values_are_kept ON returns_contract WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE uses_shape SCHEMAFULL TYPE RELATION IN field OUT contract ENFORCED
	COMMENT "The value of the field has the structure recorded in this shape. At most one.";
DEFINE FIELD OVERWRITE out ON uses_shape TYPE record<contract>
	ASSERT $value.is_shape = true OR { THROW "The contract is not marked as a shape" };
DEFINE FIELD OVERWRITE application ON uses_shape TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON uses_shape TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE uses_shape_once ON uses_shape FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE uses_shape_at_most_one ON uses_shape FIELDS in UNIQUE;
DEFINE INDEX OVERWRITE uses_shape_application ON uses_shape FIELDS application;

DEFINE TABLE OVERWRITE accepts_sign_in SCHEMAFULL TYPE RELATION IN endpoint | binds_to OUT sign_in ENFORCED
	COMMENT "Any one of these methods is enough. Those of a binding hold instead of those of the endpoint. None recorded means unknown.";
DEFINE FIELD OVERWRITE application ON accepts_sign_in TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON accepts_sign_in TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE accepts_sign_in_once ON accepts_sign_in FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE accepts_sign_in_application ON accepts_sign_in FIELDS application;

DEFINE TABLE OVERWRITE supplies_field SCHEMAFULL TYPE RELATION IN control | field | sign_in | component OUT field | sign_in ENFORCED
	COMMENT "Where an input value comes from. A field at the start belongs to an earlier response or message; if it supplies a sign-in method, the credential was issued there.";
DEFINE FIELD OVERWRITE application    ON supplies_field TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE transformation ON supplies_field TYPE option<string> COMMENT "How the value is changed on the way.";
DEFINE FIELD OVERWRITE outcomes       ON supplies_field TYPE array<record<outcome>> REFERENCE ON DELETE REJECT
	DEFAULT []
	ASSERT fn::internal::in_application($value, application)
	COMMENT "The outcomes whose responses carried it, if the supplying field belongs to a shape.";
DEFINE FIELD OVERWRITE names          ON supplies_field TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE revision       ON supplies_field TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON supplies_field TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON supplies_field TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE supplies_field_once ON supplies_field FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE supplies_field_application ON supplies_field FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON supplies_field WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE field_represents SCHEMAFULL TYPE RELATION IN field OUT property | domain_type | association | state | role ENFORCED
	COMMENT "The business meaning of a field. A field that identifies an object represents its domain type.";
DEFINE FIELD OVERWRITE out ON field_represents TYPE record<property | domain_type | association | state | role>
	ASSERT record::tb($value) != 'association' OR end != NONE OR { THROW "A field that represents an association says which end of it the value identifies" };
DEFINE FIELD OVERWRITE application    ON field_represents TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE condition      ON field_represents TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "When it holds. Nothing here means that no condition is recorded.";
DEFINE FIELD OVERWRITE condition_note ON field_represents TYPE option<string> COMMENT "A condition that does not fit the form. For readers only; it is never compared.";
DEFINE FIELD OVERWRITE end            ON field_represents TYPE option<'in' | 'out'> ASSERT $value = NONE OR record::tb(out) = 'association'
	COMMENT "For an association: the end that the field identifies.";
DEFINE FIELD OVERWRITE within         ON field_represents TYPE option<record<field>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application)
	COMMENT "If the value is unique only inside another object: the field that identifies that object.";
DEFINE FIELD OVERWRITE names          ON field_represents TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([condition, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in condition or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by    ON field_represents TYPE string VALUE <string> [fn::internal::condition_text(condition)];
DEFINE FIELD OVERWRITE revision       ON field_represents TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON field_represents TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON field_represents TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE field_represents_once ON field_represents FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE field_represents_application ON field_represents FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON field_represents WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE concerns_object SCHEMAFULL TYPE RELATION IN operation OUT domain_type ENFORCED
	COMMENT "What the operation does with objects of this type. Lifecycle changes are recorded in triggers_transition.";
DEFINE FIELD OVERWRITE application ON concerns_object TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE effects     ON concerns_object TYPE array<'read' | 'create' | 'update' | 'delete' | 'link' | 'unknown'> ASSERT $value.len() > 0
	COMMENT "One or more. An effect that was not seen is unknown, not absent.";
DEFINE FIELD OVERWRITE revision    ON concerns_object TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON concerns_object TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON concerns_object TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE concerns_object_once ON concerns_object FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE concerns_object_application ON concerns_object FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON concerns_object WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE triggers_transition SCHEMAFULL TYPE RELATION IN outcome | event OUT transition ENFORCED
	COMMENT "The outcome or event causes this change. A confirmation in the interface alone does not show it.";
DEFINE FIELD OVERWRITE application    ON triggers_transition TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE condition      ON triggers_transition TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "When it holds. Nothing here means that no condition is recorded.";
DEFINE FIELD OVERWRITE condition_note ON triggers_transition TYPE option<string> COMMENT "A condition that does not fit the form. For readers only; it is never compared.";
DEFINE FIELD OVERWRITE names          ON triggers_transition TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([condition, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in condition or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by    ON triggers_transition TYPE string VALUE <string> [fn::internal::condition_text(condition)];
DEFINE FIELD OVERWRITE revision       ON triggers_transition TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON triggers_transition TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON triggers_transition TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE triggers_transition_once ON triggers_transition FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE triggers_transition_application ON triggers_transition FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON triggers_transition WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE raises SCHEMAFULL TYPE RELATION IN outcome | transition OUT event ENFORCED
	COMMENT "Causes the event, such as an accepted submission that sends an email.";
DEFINE FIELD OVERWRITE application    ON raises TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE condition      ON raises TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "When it holds. Nothing here means that no condition is recorded.";
DEFINE FIELD OVERWRITE condition_note ON raises TYPE option<string> COMMENT "A condition that does not fit the form. For readers only; it is never compared.";
DEFINE FIELD OVERWRITE names          ON raises TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([condition, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in condition or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by    ON raises TYPE string VALUE <string> [fn::internal::condition_text(condition)];
DEFINE FIELD OVERWRITE revision       ON raises TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON raises TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON raises TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE raises_once ON raises FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE raises_application ON raises FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON raises WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE governed_by SCHEMAFULL TYPE RELATION
	IN feature | operation | workflow | step | domain_type | property | transition
	OUT rule
	ENFORCED
	COMMENT "The rule binds everyone here. A rule for some roles only is the limit of their permissions.";
DEFINE FIELD OVERWRITE application ON governed_by TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON governed_by TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE governed_by_once ON governed_by FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE governed_by_application ON governed_by FIELDS application;

DEFINE TABLE OVERWRITE provided_by SCHEMAFULL TYPE RELATION IN operation | event | site OUT component ENFORCED
	COMMENT "The component provides it.";
DEFINE FIELD OVERWRITE application ON provided_by TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON provided_by TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE provided_by_once ON provided_by FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE provided_by_application ON provided_by FIELDS application;

-- ============================================================================
-- Relationships: workflows
-- ============================================================================

DEFINE TABLE OVERWRITE realizes SCHEMAFULL TYPE RELATION IN workflow OUT feature ENFORCED
	COMMENT "The workflow contributes to this feature.";
DEFINE FIELD OVERWRITE application ON realizes TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON realizes TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE realizes_once ON realizes FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE realizes_application ON realizes FIELDS application;

DEFINE TABLE OVERWRITE step_performs SCHEMAFULL TYPE RELATION IN step OUT action | operation ENFORCED
	COMMENT "What the step performs. Wait, event and completion steps can have none.";
DEFINE FIELD OVERWRITE application ON step_performs TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON step_performs TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE step_performs_once ON step_performs FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE step_performs_application ON step_performs FIELDS application;

DEFINE TABLE OVERWRITE step_role SCHEMAFULL TYPE RELATION IN step OUT role ENFORCED
	COMMENT "Who performs the step.";
DEFINE FIELD OVERWRITE application ON step_role TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON step_role TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE step_role_once ON step_role FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE step_role_application ON step_role FIELDS application;

DEFINE TABLE OVERWRITE step_waits_for SCHEMAFULL TYPE RELATION IN step OUT event | transition ENFORCED
	COMMENT "What ends the wait.";
DEFINE FIELD OVERWRITE application ON step_waits_for TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON step_waits_for TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE step_waits_for_once ON step_waits_for FIELDS in, out UNIQUE;
DEFINE INDEX OVERWRITE step_waits_for_application ON step_waits_for FIELDS application;

DEFINE TABLE OVERWRITE step_transition SCHEMAFULL TYPE RELATION IN step OUT step ENFORCED
	COMMENT "The next step, within one workflow.";
DEFINE FIELD OVERWRITE out ON step_transition TYPE record<step>
	ASSERT $value.workflow = in.workflow OR { THROW "The steps belong to different workflows" };
DEFINE FIELD OVERWRITE application    ON step_transition TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE condition      ON step_transition TYPE option<condition> ASSERT fn::internal::valid_condition($value, application)
	COMMENT "When it holds. Nothing here means that no condition is recorded.";
DEFINE FIELD OVERWRITE condition_note ON step_transition TYPE option<string> COMMENT "A condition that does not fit the form. For readers only; it is never compared.";
DEFINE FIELD OVERWRITE choice         ON step_transition TYPE option<string> COMMENT "If a person chooses the branch: the choice in words.";
DEFINE FIELD OVERWRITE names          ON step_transition TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([condition, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in condition or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by    ON step_transition TYPE string VALUE <string> [fn::internal::condition_text(condition), choice];
DEFINE FIELD OVERWRITE revision       ON step_transition TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions      ON step_transition TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at    ON step_transition TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE step_transition_once ON step_transition FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE step_transition_application ON step_transition FIELDS application;
DEFINE EVENT OVERWRITE values_are_kept ON step_transition WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

-- ============================================================================
-- Relationships: people and objects
-- ============================================================================

DEFINE TABLE OVERWRITE has_role SCHEMAFULL TYPE RELATION IN identity OUT role ENFORCED
	COMMENT "The identity holds this role. Needs a claim.";
DEFINE FIELD OVERWRITE application ON has_role TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE held_on     ON has_role TYPE record<object> | 'application'
	ASSERT fn::internal::in_application($value, application) AND ($value = 'application' OR $value.environment = in.environment)
	COMMENT "The object on which the role is held, or the whole application.";
DEFINE FIELD OVERWRITE through     ON has_role TYPE option<record<object>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application) AND ($value = NONE OR fn::internal::in_one_environment($value, in) OR { THROW 'The group belongs to another environment than the identity' })
	COMMENT "The group object through which it comes.";
DEFINE FIELD OVERWRITE periods     ON has_role TYPE array<period> DEFAULT [] COMMENT "When it held, if this has changed. Empty = no change is known.";
DEFINE FIELD OVERWRITE names       ON has_role TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([held_on, revisions])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in held_on or revisions. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by ON has_role TYPE string VALUE <string> [held_on, through];
DEFINE FIELD OVERWRITE revision    ON has_role TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON has_role TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON has_role TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE has_role_once ON has_role FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE has_role_held_on ON has_role FIELDS held_on;
DEFINE EVENT OVERWRITE parts_are_fixed ON has_role WHEN $event = 'UPDATE' AND ($before.held_on != $after.held_on OR $before.through != $after.through) THEN { fn::internal::stays($before, $after, ['held_on', 'through']) };
DEFINE EVENT OVERWRITE values_are_kept ON has_role WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE owned_by SCHEMAFULL TYPE RELATION IN object OUT identity ENFORCED
	COMMENT "The identity owns the object. An owner that is not an account is an object and is linked with linked_to. Needs a claim.";
DEFINE FIELD OVERWRITE out ON owned_by TYPE record<identity>
	ASSERT $value.environment = in.environment OR { THROW "The object and the identity belong to different environments" };
DEFINE FIELD OVERWRITE application ON owned_by TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE kind        ON owned_by TYPE string READONLY
	COMMENT "The kind of ownership, such as creator, assignee, recipient, or account for the object that stands for the account itself.";
DEFINE FIELD OVERWRITE periods     ON owned_by TYPE array<period> DEFAULT [] COMMENT "When it held, if this has changed. Empty = no change is known.";
DEFINE FIELD OVERWRITE distinct_by ON owned_by TYPE string VALUE <string> [kind];
DEFINE FIELD OVERWRITE revision    ON owned_by TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON owned_by TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON owned_by TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE owned_by_once ON owned_by FIELDS in, out, distinct_by UNIQUE;
DEFINE EVENT OVERWRITE values_are_kept ON owned_by WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

DEFINE TABLE OVERWRITE linked_to SCHEMAFULL TYPE RELATION IN object OUT object ENFORCED
	COMMENT "An example of a domain association, in the same direction. Containment links decide how far a role reaches. Needs a claim.";
DEFINE FIELD OVERWRITE out ON linked_to TYPE record<object>
	ASSERT $value.environment = in.environment OR { THROW "The objects belong to different environments" };
DEFINE FIELD OVERWRITE application ON linked_to TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE association ON linked_to TYPE record<association> REFERENCE ON DELETE REJECT
	ASSERT $value.in = in.domain_type AND $value.out = out.domain_type
	COMMENT "The association of which it is an example.";
DEFINE FIELD OVERWRITE periods     ON linked_to TYPE array<period> DEFAULT [] COMMENT "When it held, if this has changed. Empty = no change is known.";
DEFINE FIELD OVERWRITE distinct_by ON linked_to TYPE string VALUE <string> [association];
DEFINE FIELD OVERWRITE revision    ON linked_to TYPE int VALUE array::max(revisions.number) ?? 1;
DEFINE FIELD OVERWRITE revisions   ON linked_to TYPE array<revision_entry> DEFAULT [];
DEFINE FIELD OVERWRITE recorded_at ON linked_to TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE linked_to_once ON linked_to FIELDS in, out, distinct_by UNIQUE;
DEFINE EVENT OVERWRITE parts_are_fixed ON linked_to WHEN $event = 'UPDATE' AND $before.association != $after.association THEN { fn::internal::stays($before, $after, ['association']) };
DEFINE EVENT OVERWRITE values_are_kept ON linked_to WHEN $event = 'UPDATE' THEN { LET $id = $after.id; LET $also = fn::internal::values_kept($before, $after);
	FOR $c IN $also.claims { UPDATE $c.id SET values = $c.now }; IF $also.revisions != NONE { UPDATE $id SET revisions = $also.revisions } };

-- ============================================================================
-- Relationships: evidence
-- ============================================================================

DEFINE TABLE OVERWRITE captured_in SCHEMAFULL TYPE RELATION IN ui_observation | interaction_occurrence OUT artifact ENFORCED
	COMMENT "The place in the artifact where the occurrence was captured.";
DEFINE FIELD OVERWRITE application ON captured_in TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE position    ON captured_in TYPE int | string READONLY COMMENT "Entry number, line or time inside the artifact.";
DEFINE FIELD OVERWRITE part        ON captured_in TYPE option<string> COMMENT "Which call of a batch.";
DEFINE FIELD OVERWRITE content     ON captured_in TYPE option<string | object> FLEXIBLE
	COMMENT 'A copy of the captured material at this position, unmasked, so that it can be read without the artifact. For a request: { request: { method, url, headers, body }, response: { status, headers, body } }. For a message of a connection that stays open: { message: "sent" or "received", body }. The views read the values of a request from it. For content that they cannot read, or to make them faster, values can hold what was sent by the place and path of the contract field, such as { "query/page": ["2"], "body/done": [true] }. It never changes, but what is missing can be added.';
DEFINE FIELD OVERWRITE distinct_by ON captured_in TYPE string VALUE <string> [position, part];
DEFINE FIELD OVERWRITE recorded_at ON captured_in TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE captured_in_once ON captured_in FIELDS in, out, distinct_by UNIQUE;
DEFINE EVENT OVERWRITE what_was_seen_stays ON captured_in WHEN $event = 'UPDATE' AND (($before.part != NONE AND $before.part != $after.part)) THEN { fn::internal::only_added($before, $after, ['part']) };
DEFINE EVENT OVERWRITE content_stays ON captured_in WHEN $event = 'UPDATE' AND $before.content != NONE AND $before.content != $after.content THEN { fn::internal::content_kept($before.content, $after.content, $after.in, $after.id) };

DEFINE TABLE OVERWRITE instance_of SCHEMAFULL TYPE RELATION
	IN ui_observation | interaction_occurrence | workflow_occurrence
	OUT ui_state | component | action | operation | event | workflow
	ENFORCED
	COMMENT "Classifies an occurrence. An uncertain match has a candidate claim.";
DEFINE FIELD OVERWRITE out ON instance_of TYPE record<ui_state | component | action | operation | event | workflow>
	ASSERT fn::internal::instance_fits(in, $value) OR { THROW "This occurrence cannot be an instance of such a definition" };
DEFINE FIELD OVERWRITE application ON instance_of TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE matched_by  ON instance_of TYPE option<string> COMMENT "The matching method.";
DEFINE FIELD OVERWRITE recorded_at ON instance_of TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE instance_of_once ON instance_of FIELDS in, out UNIQUE;

DEFINE TABLE OVERWRITE resulted_in SCHEMAFULL TYPE RELATION IN interaction_occurrence OUT outcome ENFORCED
	COMMENT "The outcome of one operation that the request performed.";
DEFINE FIELD OVERWRITE application ON resulted_in TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE for_object  ON resulted_in TYPE option<record<object>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application) AND ($value = NONE OR in.context.environment = 'unknown' OR fn::internal::in_one_environment(in.context, $value) OR { THROW 'The object belongs to another environment than the occurrence' })
	COMMENT "If the operation had different results for several objects in one request.";
DEFINE FIELD OVERWRITE matched_by  ON resulted_in TYPE option<string> COMMENT "The matching method.";
DEFINE FIELD OVERWRITE operation   ON resulted_in TYPE record<operation> VALUE out.operation COMMENT "Derived. The operation whose result it is.";
DEFINE FIELD OVERWRITE distinct_by ON resulted_in TYPE string VALUE <string> [for_object];
DEFINE FIELD OVERWRITE recorded_at ON resulted_in TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE resulted_in_once ON resulted_in FIELDS in, out, distinct_by UNIQUE;
DEFINE INDEX OVERWRITE resulted_in_one_result ON resulted_in FIELDS in, operation, distinct_by UNIQUE COMMENT "One outcome for each operation, or for each object if the results differ.";
DEFINE EVENT OVERWRITE parts_are_fixed ON resulted_in WHEN $event = 'UPDATE' AND $before.for_object != $after.for_object THEN { fn::internal::stays($before, $after, ['for_object']) };

DEFINE TABLE OVERWRITE involves SCHEMAFULL TYPE RELATION IN ui_observation | interaction_occurrence OUT object ENFORCED
	COMMENT "The object as it was seen, changed or only named. This is the object observation.";
DEFINE FIELD OVERWRITE out ON involves TYPE record<object>
	ASSERT in.context.environment = 'unknown' OR fn::internal::in_one_environment(in.context, $value) OR { THROW "The object belongs to another environment than the occurrence" };
DEFINE FIELD OVERWRITE application     ON involves TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE how             ON involves TYPE 'requested' | 'returned' | 'created' | 'changed' | 'deleted' | 'shown' READONLY
	COMMENT "One relationship for each way.";
DEFINE FIELD OVERWRITE copy_of         ON involves TYPE option<datetime | 'unknown'> READONLY
	COMMENT "For a copy from an earlier time: when it was made. The state and values count for that time.";
DEFINE FIELD OVERWRITE states          ON involves TYPE array<record<state>> REFERENCE ON DELETE REJECT
	DEFAULT []
	ASSERT $value.all(|$s| $s.domain_type = out.domain_type) AND array::distinct($value.lifecycle).len() = $value.len()
	COMMENT "States that were seen. At most one in each lifecycle.";
DEFINE FIELD OVERWRITE excluded_states ON involves TYPE array<record<state>> REFERENCE ON DELETE REJECT
	DEFAULT []
	ASSERT $value.all(|$s| $s.domain_type = out.domain_type)
	COMMENT "States that what was seen rules out.";
DEFINE FIELD OVERWRITE values          ON involves TYPE option<object> FLEXIBLE COMMENT "Values that were seen, by the name of the property.";
DEFINE FIELD OVERWRITE no_container    ON involves TYPE array<record<association>> REFERENCE ON DELETE REJECT
	DEFAULT []
	ASSERT fn::internal::in_application($value, application)
	COMMENT "Containment associations for which what was seen shows that the object has no container.";
DEFINE FIELD OVERWRITE distinct_by     ON involves TYPE string VALUE <string> [how, copy_of];
DEFINE FIELD OVERWRITE recorded_at     ON involves TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE involves_once ON involves FIELDS in, out, distinct_by UNIQUE;

DEFINE TABLE OVERWRITE correlated_with SCHEMAFULL TYPE RELATION IN interaction_occurrence OUT interaction_occurrence ENFORCED
	COMMENT "Two interactions that belong together in some way. It has no direction, so each pair is stored once. It is no cause.";
DEFINE FIELD OVERWRITE application ON correlated_with TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE how         ON correlated_with TYPE 'closeness in time' | 'shared identifier' | 'cause reported by the browser' COMMENT "Why they are linked.";
DEFINE FIELD OVERWRITE pair        ON correlated_with TYPE string VALUE <string> array::sort([in, out]) ASSERT in != out;
DEFINE FIELD OVERWRITE recorded_at ON correlated_with TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE correlated_with_once ON correlated_with FIELDS pair UNIQUE;

DEFINE TABLE OVERWRITE part_of_run SCHEMAFULL TYPE RELATION IN ui_observation | interaction_occurrence OUT workflow_occurrence ENFORCED
	COMMENT "The occurrence is part of this run of a workflow.";
DEFINE FIELD OVERWRITE out ON part_of_run TYPE record<workflow_occurrence>
	ASSERT $value.object = NONE OR in.context.environment = 'unknown' OR fn::internal::in_one_environment(in.context, $value.object) OR { THROW "The object of the run belongs to another environment than the occurrence" };
DEFINE FIELD OVERWRITE application ON part_of_run TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE step        ON part_of_run TYPE option<record<step>> REFERENCE ON DELETE REJECT
	ASSERT fn::internal::in_application($value, application)
	COMMENT "The step that it shows.";
DEFINE FIELD OVERWRITE distinct_by ON part_of_run TYPE string VALUE <string> [step];
DEFINE FIELD OVERWRITE recorded_at ON part_of_run TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE part_of_run_once ON part_of_run FIELDS in, out, distinct_by UNIQUE;

DEFINE TABLE OVERWRITE covers SCHEMAFULL TYPE RELATION
	IN claim
	OUT site | host | environment | release | setting | component | feature | domain_type | property | state | transition | rule | screen
		| area | ui_state | control | action | operation | outcome | event | endpoint | contract | field | sign_in | workflow | step
		| role | permission | object | merged | association | served_by | part_of_feature | has_screen | has_action | concerns_domain
		| opens | includes_area | entry_state | control_in_state | offers | uses_control | leads_to | represents_property | presents
		| invokes | exposes_operation | binds_to | accepts_contract | returns_contract | uses_shape | accepts_sign_in | supplies_field
		| field_represents | concerns_object | triggers_transition | raises | governed_by | provided_by | realizes | step_performs
		| step_role | step_waits_for | step_transition | has_role | owned_by | linked_to | instance_of | same_as
	ENFORCED
	COMMENT "What the claim is about: a definition, a relationship, an object, or a merge.";
DEFINE FIELD OVERWRITE application ON covers TYPE record<application> VALUE in.application ASSERT out.application = NONE OR $value = out.application;
DEFINE FIELD OVERWRITE values      ON covers TYPE 'all' | array<string> DEFAULT 'all' ASSERT fn::internal::values_exist(out, $value)
	COMMENT "All values of the record, or the names of those covered. A value for one operation is named like requirement_by_operation/operation:x.";
DEFINE FIELD OVERWRITE revision    ON covers TYPE int DEFAULT 1 ASSERT $value IN 1..=(out.revision ?? 1) COMMENT "The revision of the record to which it refers.";
DEFINE FIELD OVERWRITE passage     ON covers TYPE option<string> COMMENT "The passage of the document that states them.";
DEFINE FIELD OVERWRITE differs     ON covers TYPE option<object> FLEXIBLE ASSERT fn::internal::differs_fit(out, $value)
	COMMENT "Only if the claim disagrees with the record: the values that it gives, by name and in the same form as in the record. null = it says that there is no such value.";
DEFINE FIELD OVERWRITE names       ON covers TYPE option<array<record>> REFERENCE ON DELETE REJECT
	VALUE fn::internal::named_in([differs])
	ASSERT fn::internal::named_here($value, application)
	COMMENT "Derived. Every record that is named in differs. It cannot be deleted while it is named.";
DEFINE FIELD OVERWRITE distinct_by ON covers TYPE string VALUE <string> [revision];
DEFINE FIELD OVERWRITE recorded_at ON covers TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE covers_once ON covers FIELDS in, out, distinct_by UNIQUE;

DEFINE TABLE OVERWRITE supported_by SCHEMAFULL TYPE RELATION
	IN claim | finding
	OUT ui_observation | interaction_occurrence | workflow_occurrence | artifact | claim
	ENFORCED
	COMMENT "Evidence. An active claim needs support that reaches an observation or artifact; claims that only support one another do not count.";
DEFINE FIELD OVERWRITE application ON supported_by TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE added_by    ON supported_by TYPE option<string> READONLY COMMENT "Who added it.";
DEFINE FIELD OVERWRITE context     ON supported_by TYPE option<record<observation_context>> VALUE out.context COMMENT "Derived. The context of the evidence.";
DEFINE FIELD OVERWRITE observed_at ON supported_by TYPE option<datetime> VALUE out.observed_at COMMENT "Derived. The time of the evidence.";
DEFINE FIELD OVERWRITE recorded_at ON supported_by TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE supported_by_once ON supported_by FIELDS in, out UNIQUE;

DEFINE TABLE OVERWRITE contradicted_by SCHEMAFULL TYPE RELATION
	IN claim
	OUT ui_observation | interaction_occurrence | workflow_occurrence | artifact | claim
	ENFORCED
	COMMENT "Evidence or another claim that contradicts it. It does not remove support.";
DEFINE FIELD OVERWRITE application ON contradicted_by TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE added_by    ON contradicted_by TYPE option<string> READONLY COMMENT "Who added it.";
DEFINE FIELD OVERWRITE note        ON contradicted_by TYPE option<string> COMMENT "What the contradiction is.";
DEFINE FIELD OVERWRITE recorded_at ON contradicted_by TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE contradicted_by_once ON contradicted_by FIELDS in, out UNIQUE;

DEFINE TABLE OVERWRITE supersedes SCHEMAFULL TYPE RELATION IN claim OUT claim ENFORCED
	COMMENT "From the newer claim to the older one, without cycles.";
DEFINE FIELD OVERWRITE application ON supersedes TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON supersedes TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE supersedes_once ON supersedes FIELDS in, out UNIQUE;
DEFINE EVENT OVERWRITE no_cycle ON supersedes WHEN $event = 'CREATE' THEN {
	IF $after.in = $after.out OR $after.out.{..+collect}(->supersedes->claim) CONTAINS $after.in { THROW 'This supersedes would form a cycle' };
};

DEFINE TABLE OVERWRITE same_as SCHEMAFULL TYPE RELATION
	IN site | host | environment | release | setting | component | feature | domain_type | property | association | state | transition
		| rule | screen | area | ui_state | control | action | operation | outcome | event | endpoint | contract | field | sign_in
		| workflow | step | role | permission | object | identity
	OUT site | host | environment | release | setting | component | feature | domain_type | property | association | state | transition
		| rule | screen | area | ui_state | control | action | operation | outcome | event | endpoint | contract | field | sign_in
		| workflow | step | role | permission | object | identity
	ENFORCED
	COMMENT "Two records of one kind that may be the same. It stays a candidate until an analyst decides; accepted ones are merged.";
DEFINE FIELD OVERWRITE out ON same_as TYPE record<site | host | environment | release | setting | component | feature | domain_type | property | association | state | transition | rule | screen | area | ui_state | control | action | operation | outcome | event | endpoint | contract | field | sign_in | workflow | step | role | permission | object | identity>
	ASSERT record::tb($value) = record::tb(in) OR { THROW "same_as links records of one kind" };
DEFINE FIELD OVERWRITE application ON same_as TYPE record<application> VALUE in.application ?? NONE;
DEFINE FIELD OVERWRITE pair        ON same_as TYPE string VALUE <string> array::sort([in, out]) ASSERT in != out;
DEFINE FIELD OVERWRITE recorded_at ON same_as TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE same_as_once ON same_as FIELDS pair UNIQUE;

-- ============================================================================
-- Relationships: assessment
-- ============================================================================

DEFINE TABLE OVERWRITE made_request SCHEMAFULL TYPE RELATION IN probe OUT interaction_occurrence ENFORCED
	COMMENT "The requests that made up the check.";
DEFINE FIELD OVERWRITE application ON made_request TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON made_request TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE made_request_once ON made_request FIELDS in, out UNIQUE;

DEFINE TABLE OVERWRITE about SCHEMAFULL TYPE RELATION
	IN probe | lead | finding
	OUT site | host | environment | release | setting | component | feature | domain_type | property | association | state | transition
		| rule | screen | area | ui_state | control | action | operation | outcome | event | endpoint | contract | field | sign_in
		| workflow | step | role | permission | object | lead
	ENFORCED
	COMMENT "What the probe, lead or finding is about.";
DEFINE FIELD OVERWRITE application ON about TYPE record<application> VALUE in.application ASSERT out.application = NONE OR $value = out.application;
DEFINE FIELD OVERWRITE recorded_at ON about TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE about_once ON about FIELDS in, out UNIQUE;

DEFINE TABLE OVERWRITE arises_from SCHEMAFULL TYPE RELATION
	IN lead | finding
	OUT probe | lead | ui_observation | interaction_occurrence | workflow_occurrence | claim
	ENFORCED
	COMMENT "What raised the lead or finding. Separate from the evidence that supports a finding. Without cycles.";
DEFINE FIELD OVERWRITE application ON arises_from TYPE record<application> VALUE in.application ASSERT $value = out.application OR { THROW 'Both ends exist and belong to one application' };
DEFINE FIELD OVERWRITE recorded_at ON arises_from TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX OVERWRITE arises_from_once ON arises_from FIELDS in, out UNIQUE;
DEFINE EVENT OVERWRITE no_cycle ON arises_from WHEN $event = 'CREATE' THEN {
	IF $after.in = $after.out OR $after.out.{..+collect}(->arises_from->(lead, finding)) CONTAINS $after.in { THROW 'This arises_from would form a cycle' };
};

-- ============================================================================
-- Rules for revisions, claims and evidence
-- ============================================================================

DEFINE FUNCTION OVERWRITE fn::new_revision($record: record, $values: object, $why: string, $by: string, $correction: option<bool>) -> object {
	LET $r = SELECT * FROM ONLY $record;
	LET $names = object::keys($values);
	LET $seen = array::flatten($r.revisions.map(|$x| object::keys($x.values)));
	LET $first = object::from_entries($names.filter(|$n| $n NOT IN $seen AND $r[$n] != NONE).map(|$n| [$n, $r[$n]]));
	LET $entries = IF $r.revisions.len() = 0 { [{ number: 1, values: $first, correction: false }] }
		ELSE { $r.revisions.map(|$x| IF $x.number = 1 { object::extend($x, { values: object::extend($x.values, $first) }) } ELSE { $x }) };
	-- a value that no longer exists is NONE in the record and null in the revision
	LET $listed = object::from_entries(object::entries($values).map(|$e| [$e[0], $e[1] ?? NULL]));
	object::extend(object::from_entries(object::entries($values).map(|$e| [$e[0], $e[1] ?? NONE])),
		{ revisions: $entries.append({ number: $r.revision + 1, values: $listed, why: $why, by: $by, at: time::now(), correction: $correction ?? false }) })
} COMMENT "Gives what to write for a value that differs in another context, or that was wrong: UPDATE field:x MERGE fn::new_revision(field:x, { types: ['date'] }, 'only a date since 2.4', 'Kim'). NONE says that there is no such value any more.";

DEFINE FUNCTION OVERWRITE fn::internal::version_of($data: option<object>, $number: int) -> option<object> {
	IF ($data.revisions ?? []).len() = 0 { RETURN $data };
	LET $names = array::distinct(array::flatten($data.revisions.map(|$x| object::keys($x.values))));
	LET $values = $names.map(|$n| [$n, array::last($data.revisions.filter(|$x| $x.number <= $number AND $x.values[$n] != NONE)).values[$n] ?? NONE]);
	object::extend($data, object::extend(object::from_entries($values), { revision: $number }))
} COMMENT "A record as it was meant in one of its revisions.";

DEFINE FUNCTION OVERWRITE fn::at_revision($record: record, $number: int) -> object {
	LET $data = SELECT * FROM ONLY $record;
	fn::internal::version_of($data, $number)
} COMMENT "The record as it was meant in one of its revisions.";

DEFINE FUNCTION OVERWRITE fn::standing_change($claim: record<claim>, $to: claim_standing, $reason: string, $source: string, $name: string) -> object {
	{ standing: $to, history: $claim.history.append({ from: $claim.standing, to: $to, reason: $reason, by: { source: $source, name: $name }, at: time::now() }) }
} COMMENT "Gives what to write for a new standing: UPDATE claim:x MERGE fn::standing_change(claim:x, 'active', 'checked against the capture', 'manual', 'Kim').";

DEFINE FUNCTION OVERWRITE fn::internal::has_direct_evidence($claim: record<claim>) -> bool {
	(SELECT VALUE id FROM $claim->supported_by WHERE record::tb(out) != 'claim' LIMIT 1).len() > 0
} COMMENT "An observation or an artifact supports the claim.";

DEFINE FUNCTION OVERWRITE fn::internal::reaches_evidence($claim: record<claim>) -> bool {
	IF fn::internal::has_direct_evidence($claim) { RETURN true };
	$claim.{..+collect}(->supported_by->(claim WHERE standing != 'withdrawn')).any(|$c| fn::internal::has_direct_evidence($c))
} COMMENT "The support of a claim reaches an observation or an artifact. A circle of claims does not count, and neither does a withdrawn claim.";

DEFINE FUNCTION OVERWRITE fn::internal::not_acceptable($claim: record<claim>, $analyst: bool) -> option<string> {
	LET $covered = SELECT out, passage FROM $claim->covers;
	IF $covered.len() = 0 { RETURN 'An active claim covers at least one record' };
	IF $claim.basis = 'documented' AND $covered.any(|$c| $c.passage = NONE) { RETURN 'A documented claim gives the passage for everything that it covers' };
	IF !fn::internal::reaches_evidence($claim) { RETURN 'An active claim needs support that reaches an observation or artifact' };
	IF $analyst { RETURN NONE };
	IF $covered.any(|$c| record::tb($c.out) = 'same_as') { RETURN 'Only an analyst can accept that two records are the same' };
	IF $claim.basis = 'inferred' {
		IF $covered.any(|$c| record::tb($c.out) IN ['permission', 'rule']) { RETURN 'Only an analyst can accept an inferred permission or rule' };
		IF $claim.inference_rule = NONE OR !fn::internal::rule_is_approved($claim.application, $claim.inference_rule) { RETURN 'An inferred claim needs an analyst, or an inference rule that a mapping scope lists as approved' };
	};
	IF (SELECT VALUE id FROM $claim->supported_by WHERE record::tb(out) != 'interaction_occurrence' OR out.origin IN ['normal', 'crawled'] LIMIT 1).len() = 0 { RETURN 'Only an analyst can accept a claim that rests on altered requests alone' };
	NONE
} COMMENT "What an active claim lacks, if it was accepted by an analyst or by a program. NONE: nothing.";

DEFINE FUNCTION OVERWRITE fn::internal::rule_is_approved($application: record<application>, $rule: string) -> bool {
	count(SELECT VALUE id FROM type::table('mapping_scope') WHERE application = $application AND $rule IN inference_rules[WHERE withdrawn_at = NONE].name) > 0
} COMMENT "An analyst has approved this inference rule.";

DEFINE EVENT OVERWRITE standing_rules ON claim WHEN $event IN ['CREATE', 'UPDATE'] THEN {
	IF $event = 'CREATE' {
		IF $after.standing != 'candidate' OR $after.history.len() > 0 { THROW 'A claim starts as candidate. Add what it covers and its support, then change its standing' };
		RETURN NONE;
	};
	IF $after.standing = $before.standing AND $after.history = $before.history { RETURN NONE };
	LET $n = $before.history.len();
	LET $change = array::last($after.history);
	IF $after.history.len() != $n + 1 OR array::slice($after.history, 0, $n) != $before.history OR $change.from != $before.standing OR $change.to != $after.standing OR $change.from = $change.to {
		THROW 'A change of standing adds exactly one entry to history. Use fn::standing_change'
	};
	LET $analyst = $change.by.source = 'manual';
	IF $before.standing = 'disputed' AND !$analyst { THROW 'Only an analyst can settle a dispute' };
	IF $after.standing = 'superseded' AND !$analyst { THROW 'Only an analyst can mark a claim as superseded' };
	IF $after.standing = 'withdrawn' AND !$analyst AND !($before.standing = 'candidate' AND $change.by.source = $after.source) { THROW 'Only an analyst can withdraw this claim. A source can withdraw its own candidate' };
	-- what was decided stays until an analyst, or the source that decided it, changes it. Everyone can dispute an active claim
	LET $by = array::last($before.history).by;
	IF !$analyst AND $before.standing != 'candidate' AND !($before.standing = 'active' AND $after.standing = 'disputed') AND $by.source != $change.by.source {
		THROW 'The claim became ' + $before.standing + ' through ' + $by.source + ' (' + $by.name + '). Only an analyst, or the source that decided it, can change this'
	};
	IF $after.standing = 'active' {
		LET $lacks = fn::internal::not_acceptable($after.id, $analyst);
		IF $lacks != NONE { THROW $lacks + ': ' + <string> $after.id };
	};
} COMMENT "Who can change the standing of a claim, and what an active claim needs.";

DEFINE FUNCTION OVERWRITE fn::internal::needs_analyst($claim: record<claim>, $about: record) -> bool {
	record::tb($about) = 'same_as'
		OR ($claim.basis = 'inferred' AND (record::tb($about) IN ['permission', 'rule'] OR $claim.inference_rule = NONE OR !fn::internal::rule_is_approved($claim.application, $claim.inference_rule)))
		OR (SELECT VALUE id FROM $claim->supported_by WHERE record::tb(out) != 'interaction_occurrence' OR out.origin IN ['normal', 'crawled'] LIMIT 1).len() = 0
} COMMENT "Only an analyst can accept that this claim says something about this record.";

DEFINE FUNCTION OVERWRITE fn::internal::says_less($before: object, $after: object) -> bool {
	IF $before.values = $after.values { RETURN true };
	IF $after.values = 'all' { RETURN false };
	LET $said = IF $before.values = 'all' { LET $r = $before.out; fn::internal::stated((SELECT * FROM ONLY $r), $before.revision, 'all', [], $before.differs) } ELSE { $before.values };
	$after.values.all(|$n| $n IN $said OR $n.split('/')[0] IN $said OR $n.ends_with('/unknown'))
} COMMENT "The claim covers no value that it did not cover before.";

DEFINE EVENT OVERWRITE statement_is_reviewed ON covers WHEN $event IN ['CREATE', 'UPDATE'] AND $after.in.standing = 'active' THEN {
	IF fn::internal::merges_under_way() != {} { RETURN NONE };
	LET $claim = $after.in;
	IF $claim.basis = 'documented' AND $after.passage = NONE { THROW 'A documented claim gives the passage for everything that it covers: ' + <string> $claim };
	IF $event = 'UPDATE' AND $before.differs = $after.differs AND $before.revision = $after.revision AND fn::internal::says_less($before, $after) { RETURN NONE };
	IF fn::internal::needs_analyst($claim, $after.out) { THROW <string> $claim + ' is already active, and only an analyst can accept what is added or changed here. Set it back to candidate first, or write another claim' };
} COMMENT "What is added to an active claim needs the same acceptance as the claim itself.";

DEFINE FUNCTION OVERWRITE fn::internal::place_filled_in($before: option<object>, $after: option<object>) -> bool {
	IF $before = NONE OR $after = NONE { RETURN $before = $after };
	['environment', 'release', 'actor'].all(|$n| $before[$n] IN ['unknown', $after[$n]])
		AND ($before.settings IN ['unknown', $after.settings] OR (type::is_array($before.settings) AND type::is_array($after.settings) AND $before.settings.len() = $after.settings.len()
			AND $before.settings.all(|$s| $after.settings.any(|$t| $t.setting = $s.setting AND $s.values IN ['unknown', $t.values]))))
} COMMENT "Where a statement applies stays the same, or something unknown about it became known.";

DEFINE EVENT OVERWRITE statement_stays ON claim WHEN $event = 'UPDATE' AND $before.standing = 'active' AND $after.standing = 'active' AND ($before.applicability != $after.applicability OR $before.missing != $after.missing OR $before.inference_rule != $after.inference_rule) THEN {
	LET $merges = fn::internal::merges_under_way();
	IF $before.inference_rule = $after.inference_rule AND fn::internal::renewed($before.missing, $merges) = $after.missing AND fn::internal::place_filled_in(fn::internal::renewed($before.applicability, $merges), $after.applicability) { RETURN NONE };
	THROW 'What an active claim says does not change: ' + <string> $after.id + '. Set it back to candidate first, or write another claim'
} COMMENT "Where an accepted statement applies, what it says is missing, and the rule behind it. An unknown dimension can be filled in.";

DEFINE EVENT OVERWRITE claim_is_kept ON claim WHEN $event = 'DELETE' AND $before.history.len() > 0 THEN { THROW 'A claim that was once accepted, disputed or withdrawn is kept. Withdraw it instead' };

DEFINE EVENT OVERWRITE record_is_kept ON covers WHEN $event = 'DELETE' AND $before.in.exists() THEN {
	IF !$before.out.exists() { THROW <string> $before.out + ' cannot be deleted, because ' + <string> $before.in + ' covers it (' + <string> $before.id + '). If it was gone before, see "Repairing a map" in the dictionary' };
	IF $before.in.standing = 'active' AND count($before.in->covers) = 0 AND fn::internal::merges_under_way() = {} { THROW 'An active claim covers at least one record' };
} COMMENT "What a claim covers cannot be deleted.";

DEFINE EVENT OVERWRITE evidence_is_kept ON supported_by WHEN $event = 'DELETE' AND $before.in.exists() THEN {
	IF !$before.out.exists() { THROW <string> $before.out + ' cannot be deleted, because ' + <string> $before.in + ' rests on it (' + <string> $before.id + '). If it was gone before, see "Repairing a map" in the dictionary' };
	IF $before.in.standing = 'active' AND !fn::internal::reaches_evidence($before.in) { THROW 'The last evidence of an active claim cannot be removed' };
} COMMENT "What a claim or finding rests on cannot be deleted.";

DEFINE EVENT OVERWRITE objects_fit ON observation_context WHEN $event = 'UPDATE' AND $before.environment = 'unknown' AND $after.environment != 'unknown' THEN {
	LET $c = $after.id;
	LET $seen = $c<~(ui_observation FIELD context, interaction_occurrence FIELD context);
	LET $objects = array::distinct(array::flatten(array::flatten([$seen->involves.out, $seen->resulted_in.for_object, $seen->part_of_run.out.object]))).filter(|$o| $o != NONE);
	LET $other = $objects.find(|$o| !fn::internal::in_one_environment($after, $o));
	IF $other != NONE { THROW 'The environment of ' + <string> $c + ' cannot be ' + <string> $after.environment + ', because ' + <string> $other + ', which was seen in this context, belongs to another environment' };
} COMMENT "If the environment of a context becomes known, what was seen in it belongs to this environment.";

DEFINE EVENT OVERWRITE objects_fit ON workflow_occurrence WHEN $event = 'UPDATE' AND $before.object != $after.object AND $after.object != NONE THEN {
	LET $run = $after.id;
	LET $other = ($run<-part_of_run.in.context).find(|$c| $c.environment != 'unknown' AND !fn::internal::in_one_environment($c, $after.object));
	IF $other != NONE { THROW 'The object of ' + <string> $run + ' cannot be ' + <string> $after.object + ', because a part of the run was seen in another environment (' + <string> $other + ')' };
} COMMENT "If the object of a run becomes known, it belongs to the environment in which the run was seen.";

DEFINE EVENT OVERWRITE contexts_fit ON release WHEN $event = 'UPDATE' AND $after.version = NONE AND ($before.environment != $after.environment OR $before.version != NONE) THEN {
	LET $other = ($after.id<~(observation_context FIELD names)).find(|$c| !fn::internal::window_fits($after, $c.*));
	IF $other != NONE { THROW 'The environment of ' + <string> $after.id + ' cannot be ' + <string> $after.environment + ', because ' + <string> $other + ' names this release window in another environment' };
} COMMENT "A release window belongs to the environment of the contexts that name it.";

DEFINE EVENT OVERWRITE rule_withdrawn ON mapping_scope WHEN $event IN ['UPDATE', 'DELETE'] THEN {
	FOR $rule IN $before.inference_rules[WHERE withdrawn_at = NONE] {
		IF fn::internal::rule_is_approved($before.application, $rule.name) { CONTINUE };
		UPDATE claim SET standing = 'candidate', history += { from: 'active', to: 'candidate', reason: 'The approval of the rule ' + $rule.name + ' was withdrawn', by: { source: 'manual', name: $rule.approved_by }, at: time::now() }
			WHERE application = $before.application AND inference_rule = $rule.name AND standing = 'active' AND array::last(history).by.source != 'manual' RETURN NONE;
	};
} COMMENT "If the approval of an inference rule is withdrawn, or its scope deleted, the claims that it made active return to candidate. Those that an analyst accepted stay.";

DEFINE TABLE OVERWRITE claim_evidence AS
	SELECT in AS claim, record::tb(out) AS kind, context, count() AS pieces, time::min(observed_at) AS first_seen, time::max(observed_at) AS last_seen
	FROM supported_by GROUP BY claim, kind, context
	COMMENT "Derived, read-only. The evidence of each claim or finding by kind and context: how much, and when it was seen first and last. The contexts of a claim are where it applies, unless it states its applicability.";

-- ============================================================================
-- Merging two records: CREATE merged:[operation:finish, operation:complete_task]
-- ============================================================================

DEFINE FUNCTION OVERWRITE fn::internal::former_names($record: record) -> array<string> {
	LET $r = SELECT * FROM ONLY $record;
	IF $r.all_keys != NONE { RETURN $r.all_keys.filter(|$k| !($k CONTAINS '?')) };
	IF record::tb($record) = 'object' { RETURN array::distinct(array::concat([$r.name], $r.references.value).filter(|$n| $n != NONE)) };
	[IF record::tb($record) = 'identity' { $r.name } ELSE { <string> $record }]
} COMMENT "The keys and aliases of a record. For an object or identity, its name or references.";

DEFINE FUNCTION OVERWRITE fn::internal::merges_under_way() -> object {
	object::from_entries((SELECT VALUE record::id(id) FROM type::table('merged') WHERE !done).map(|$m| [<string> $m[0], $m[1]]))
} COMMENT "Which record replaces which one in the merge that is being carried out.";

DEFINE FUNCTION OVERWRITE fn::internal::renewed($value: any, $merges: object) -> any {
	IF type::is_record($value) { RETURN $merges[<string> $value] ?? $value };
	IF type::is_array($value) {
		LET $new = $value.map(|$v| fn::internal::renewed($v, $merges));
		RETURN IF $new = $value { $value } ELSE { array::distinct($new) }
	};
	IF type::is_object($value) { RETURN object::from_entries(object::entries($value).map(|$e| [$e[0], fn::internal::renewed($e[1], $merges)])) };
	$value
} COMMENT "A value in which merged records are replaced by those that were kept.";

DEFINE FUNCTION OVERWRITE fn::internal::more_is_known($before: object, $after: object) -> bool {
	$before.application = $after.application
		AND ['environment', 'release', 'identity'].all(|$n| $before[$n] IN ['unknown', $after[$n]])
		AND ($before.settings = 'unknown' OR (type::is_array($after.settings) AND $after.settings CONTAINSALL $before.settings))
} COMMENT "A context says the same as another one, or more.";

DEFINE FUNCTION OVERWRITE fn::internal::stays($before: object, $after: object, $names: array<string>) -> bool {
	LET $merges = fn::internal::merges_under_way();
	FOR $n IN $names {
		-- a part that was not recorded can be added, such as the outcome under which something happens
		IF $before[$n] = NONE OR fn::internal::renewed($before[$n], $merges) = $after[$n] { CONTINUE };
		-- what was unknown about a context can become known
		IF record::tb($after.id) = 'observation_context' AND fn::internal::more_is_known($before, $after) { CONTINUE };
		IF $n = 'context' AND fn::internal::more_is_known((SELECT * FROM ONLY $before.context), (SELECT * FROM ONLY $after.context)) { CONTINUE };
		THROW 'The part `' + $n + '` of ' + <string> $after.id + ' never changes' + (IF $n = 'context' OR record::tb($after.id) = 'observation_context' { ', except that unknown values of a context become known' } ELSE { '. Create another record instead' })
	};
	true
} COMMENT "Parts of a record that never change. A merged record is replaced, and what was missing, or unknown about a context, can be added.";

DEFINE FUNCTION OVERWRITE fn::internal::route_fits($route: string, $template: string) -> bool {
	LET $a = $route.split('/');
	LET $b = $template.split('/');
	LET $open = array::last($b) = '{*}';
	LET $n = IF $open { $b.len() - 1 } ELSE { $b.len() };
	IF $a.len() < $b.len() OR (!$open AND $a.len() != $b.len()) { RETURN false };
	array::sequence(0, $n).all(|$i| {
		LET $parts = $b[$i].split('{}');
		$a[$i] = $b[$i] OR ($parts.len() = 2 AND $a[$i].len() > $parts[0].len() + $parts[1].len() AND $a[$i].starts_with($parts[0]) AND $a[$i].ends_with($parts[1]))
	})
} COMMENT "The route is one case of the other route, such as /tasks/9 of /tasks/{}.";

DEFINE FUNCTION OVERWRITE fn::internal::may_be_merged($gone: any, $kept: any) -> bool {
	IF !type::is_record($gone) OR !type::is_record($kept) OR $gone = $kept OR !record::exists($gone) OR !record::exists($kept) { THROW 'merged:[a, b] names two different records that exist. The first is merged into the second' };
	LET $kind = record::tb($gone);
	IF $kind != record::tb($kept) OR $gone.application != $kept.application OR $kind = 'application' OR ($kind NOT IN $definitions AND $kind NOT IN ['object', 'identity']) { THROW 'Only two definitions, objects or identities of the same kind and application can be merged' };
	LET $about = $merge_order.find(|$k| $k.table = $kind);
	LET $one = SELECT * FROM ONLY $gone;
	LET $two = SELECT * FROM ONLY $kept;
	LET $apart = ($about.fixed ?? []).filter(|$n| $one[$n] != $two[$n]);
	IF $apart.len() > 0 { THROW 'The two records differ in `' + $apart.join('` and `') + '`. Merge these first. What belongs to both is then merged with them, if it has the same name or if a same_as between the parts is accepted' };
	IF $kind IN ['state', 'transition'] AND $one.lifecycle != $two.lifecycle { THROW 'The two records belong to different lifecycles. Give both lifecycles the same name first' };
	LET $links = SELECT VALUE id FROM array::concat($gone->same_as, $gone<-same_as) WHERE $kept IN [in, out];
	IF $links.any(|$l| $l<-covers<-claim.standing CONTAINS 'active') { RETURN true };
	IF $kind = 'endpoint' AND [$gone.site, $gone.protocol, $gone.method] = [$kept.site, $kept.protocol, $kept.method] AND fn::internal::route_fits($gone.route, $kept.route) { RETURN true };
	THROW 'A merge needs an accepted claim that covers a same_as between the two records. Only an endpoint whose route fits the route of the other one needs none'
} COMMENT "When a merge is allowed.";

DEFINE FUNCTION OVERWRITE fn::internal::key_of($table: string, $d: object) -> string {
	IF $table = 'application' { RETURN 'application:' + $d.slug };
	IF $table = 'site' { RETURN 'site:' + $d.slug };
	IF $table = 'host' { RETURN 'host:' + $d.hostname + ':' + <string> $d.port };
	IF $table = 'environment' { RETURN 'environment:' + $d.slug };
	IF $table = 'release' { RETURN 'release:' + (IF $d.version != NONE { $d.version } ELSE IF $d.environment != NONE AND $d.window_start != NONE { fn::internal::key_part($d.environment.key) + '/' + time::format($d.window_start, '%Y-%m-%d-%H%M') } ELSE { THROW 'A release has a version, or the environment and the start of its window' }) };
	IF $table = 'setting' { RETURN 'setting:' + $d.slug };
	IF $table = 'component' { RETURN 'component:' + $d.slug };
	IF $table = 'feature' { RETURN 'feature:' + $d.slug };
	IF $table = 'domain_type' { RETURN 'domain-type:' + $d.slug };
	IF $table = 'property' { RETURN 'property:' + fn::internal::key_part($d.domain_type.key) + '/' + $d.slug };
	IF $table = 'association' { RETURN 'association:' + fn::internal::key_part($d.in.key) + '/' + $d.slug + '/' + fn::internal::key_part($d.out.key) };
	IF $table = 'state' { RETURN 'state:' + fn::internal::key_part($d.domain_type.key) + '/' + $d.lifecycle + '/' + $d.slug };
	IF $table = 'transition' { RETURN 'transition:' + fn::internal::key_part($d.domain_type.key) + '/' + $d.lifecycle + '/' + fn::internal::state_part($d.from_state) + '>' + fn::internal::state_part($d.to_state) };
	IF $table = 'rule' { RETURN 'rule:' + $d.slug };
	IF $table = 'screen' { RETURN 'screen:' + $d.slug };
	IF $table = 'area' { RETURN 'area:' + $d.slug };
	IF $table = 'ui_state' { RETURN 'ui-state:' + fn::internal::key_part($d.parent.key) + '/' + $d.slug };
	IF $table = 'control' { RETURN 'control:' + fn::internal::key_part($d.parent.key) + '/' + $d.control_type + '/' + $d.slug };
	IF $table = 'action' { RETURN 'action:' + $d.slug };
	IF $table = 'operation' { RETURN 'operation:' + $d.slug };
	IF $table = 'outcome' { RETURN 'outcome:' + fn::internal::key_part($d.operation.key) + '/' + $d.slug };
	IF $table = 'event' { RETURN 'event:' + $d.slug };
	IF $table = 'endpoint' { RETURN 'endpoint:' + fn::internal::key_part($d.site.key) + '/' + $d.protocol + (IF $d.method != NONE { '/' + $d.method } ELSE { '' }) + $d.route };
	IF $table = 'contract' { RETURN 'contract:' + (IF $d.slug != NONE { (IF $d.version != NONE { $d.version + '/' } ELSE { '' }) + $d.slug } ELSE IF $d.at != NONE AND $d.part != NONE { fn::internal::key_part($d.at.key) + (IF $d.for_operation != NONE { '/' + fn::internal::key_part($d.for_operation.key) } ELSE { '' }) + '/' + $d.part } ELSE { THROW 'A contract has a name (slug), or the endpoint or event (at) and the part to which it belongs' }) };
	IF $table = 'field' { RETURN 'field:' + fn::internal::key_part($d.contract.key) + '/' + $d.place + '/' + $d.path };
	IF $table = 'sign_in' { RETURN 'sign-in:' + $d.slug };
	IF $table = 'workflow' { RETURN 'workflow:' + $d.slug };
	IF $table = 'step' { RETURN 'step:' + fn::internal::key_part($d.workflow.key) + '/' + $d.slug };
	IF $table = 'role' { RETURN 'role:' + $d.slug };
	IF $table = 'permission' { RETURN 'permission:' + fn::internal::key_part($d.role.key) + '/' + fn::internal::key_part($d.operation.key) + '/' + $d.effect + '/' + (IF $d.reach = 'unknown' { '?' } ELSE { $d.reach }) + (IF $d.limited_by != NONE { '/' + fn::internal::key_part($d.limited_by.key) } ELSE { '' }) };
	THROW 'These records have no key'
} COMMENT "The semantic key that a definition with these values has. The same formulas as in the fields key.";

DEFINE FUNCTION OVERWRITE fn::internal::identity_text($data: object, $names: array<string>) -> string {
	<string> $names.map(|$n| IF type::is_array($data[$n]) { array::sort($data[$n].map(|$x| <string> $x)) } ELSE { $data[$n] })
} COMMENT "What a record is found by, as one text.";

DEFINE FUNCTION OVERWRITE fn::internal::same_object($a: object, $b: object) -> bool {
	IF $a.references.len() = 0 AND $b.references.len() = 0 { RETURN $a.belongs_to != NONE AND $a.belongs_to = $b.belongs_to };
	$a.references.any(|$r| $b.references.any(|$s| $r.value = $s.value AND $r.within = $s.within
		AND ($r.until = NONE OR $s.from = NONE OR $r.until >= $s.from) AND ($s.until = NONE OR $r.from = NONE OR $s.until >= $r.from)))
} COMMENT "Two objects of one type and environment that had the same reference at the same time.";

DEFINE FUNCTION OVERWRITE fn::internal::twin($kind: object, $now: object) -> option<record> {
	IF $kind.table = 'object' {
		LET $type = $now.domain_type;
		RETURN (SELECT * FROM $type<~object WHERE id != $now.id AND environment = $now.environment).find(|$o| fn::internal::same_object($now, $o)).id
	};
	IF $kind.identity = NONE { RETURN NONE };
	LET $at = $now[$kind.at];
	-- an analyst has accepted that it is the same as another part of the same record
	LET $x = $now.id;
	LET $said = (SELECT VALUE IF in = $x { out } ELSE { in } FROM array::concat($x->same_as, $x<-same_as) WHERE <-covers<-claim.standing CONTAINS 'active').map(|$y| SELECT * FROM ONLY $y).find(|$y| $kind.fixed != NONE AND $kind.fixed.all(|$n| $y[$n] = $now[$n]));
	IF $said != NONE { RETURN $said.id };
	LET $others = IF $kind.at = NONE { SELECT * FROM type::table($kind.table) WHERE application = $now.application AND id != $now.id }
		ELSE IF $kind.relation { SELECT * FROM array::concat($at->?, IF $kind.table = 'same_as' { $at<-? } ELSE { [] }).filter(|$x| record::tb($x) = $kind.table AND $x != $now.id) }
		ELSE IF $at = NONE { [] } ELSE { SELECT * FROM ($at<~?).filter(|$x| record::tb($x) = $kind.table AND $x != $now.id) };
	-- for a definition the key decides, and an alias counts like a key
	LET $keyed = $kind.table IN $definitions;
	LET $text = IF $keyed { fn::internal::key_of($kind.table, $now) } ELSE { fn::internal::identity_text($now, $kind.identity) };
	LET $found = IF $keyed { $others.find(|$o| $o.all_keys CONTAINS $text) } ELSE { $others.find(|$o| fn::internal::identity_text($o, $kind.identity) = $text) };
	IF $found != NONE AND $now.slug = '?' { THROW 'Both ' + <string> $now.id + ' and ' + <string> $found.id + ' have a name that is not known yet. Give one of them a name first, because they can be different' };
	IF $found = NONE AND $kind.only_one AND $others.len() > 0 { THROW <string> $at + ' can have only one ' + $kind.table + ', but the two records differ in it. Correct the wrong one first' };
	IF $found = NONE AND $kind.table = 'same_as' { RETURN $others.find(|$o| $o.in = $now.out AND $o.out = $now.in).id };
	$found.id
} COMMENT "Another record with the same identity.";

DEFINE FUNCTION OVERWRITE fn::internal::rows_that_name($kind: object, $gone: array<record>) -> array<record> {
	LET $from = IF $kind.can_name = 'any' { $gone } ELSE { $gone.filter(|$g| record::tb($g) IN $kind.can_name) };
	IF $from.len() = 0 { RETURN [] };
	array::distinct(array::flatten($from.map(|$g| array::concat($g<~?, $g->?, $g<-?))).filter(|$x| record::tb($x) = $kind.table)).filter(|$x| $x NOT IN $gone)
} COMMENT "The records of one table that name one of these records.";

DEFINE FUNCTION OVERWRITE fn::internal::taken_over($gone: record, $kept: record, $merges: object) -> object {
	LET $was = fn::internal::renewed((SELECT * FROM ONLY $gone), $merges);
	LET $is = SELECT * FROM ONLY $kept;
	LET $not = array::concat(['id', 'in', 'out', 'key', 'aliases', 'all_keys', 'application', 'distinct_by', 'pair', 'revision', 'revisions', 'recorded_at', 'reference_values', 'names', 'at', 'for_operation', 'part'], $merge_order.find(|$k| $k.table = record::tb($gone)).identity ?? []);
	-- a value that has a meaning only together with another one
	LET $with = { address_parameter: 'value_source', fixed_value: 'value_source', fixed_by_operation: 'value_source', copy_time_field: 'is_copy' };
	object::from_entries(object::entries($was).filter(|$e| $e[0] NOT IN $not).map(|$e| {
		LET $n = $e[0];
		LET $main = $with[$n];
		IF $e[1] IN [NONE, [], {}] OR ($main != NONE AND ($is[$main] ?? $was[$main]) != $was[$main]) { RETURN [$n, NONE] };
		IF $is[$n] IN [NONE, [], {}, 'unknown', ['unknown']] { RETURN [$n, IF $e[1] = $is[$n] { NONE } ELSE { $e[1] }] };
		IF type::is_array($e[1]) AND type::is_array($is[$n]) {
			LET $mine = $is[$n];
			LET $operations = $mine.map(|$y| IF type::is_object($y) { $y.operation } ELSE { NONE }).filter(|$y| $y != NONE);
			LET $more = $e[1].filter(|$x| $x != 'unknown' AND !($mine CONTAINS $x) AND !(type::is_object($x) AND $operations CONTAINS $x.operation));
			RETURN [$n, IF $more.len() = 0 { NONE } ELSE { array::concat($mine, $more) }]
		};
		IF type::is_object($e[1]) AND type::is_object($is[$n]) { LET $both = object::extend($e[1], $is[$n]); RETURN [$n, IF $both = $is[$n] { NONE } ELSE { $both }] };
		[$n, NONE]
	}).filter(|$e| $e[1] != NONE))
} COMMENT "The values that the kept record gets from the other one: what it did not have, and further entries of lists.";

DEFINE FUNCTION OVERWRITE fn::internal::parts_taken_over($gone: record, $kept: record, $merges: object) -> object {
	LET $was = fn::internal::renewed((SELECT * FROM ONLY $gone), $merges);
	LET $is = SELECT * FROM ONLY $kept;
	LET $open = [NONE, 'unknown', '?'];
	object::from_entries(($merge_order.find(|$k| $k.table = record::tb($gone)).identity ?? ['slug']).filter(|$n| $is[$n] IN $open AND $was[$n] NOT IN $open).map(|$n| [$n, $was[$n]]))
} COMMENT "Parts of the key that only the other record knew.";

DEFINE FUNCTION OVERWRITE fn::internal::entries_renamed($values: any, $merges: object) -> any {
	IF $values = 'all' OR !$values.any(|$v| $merges[array::slice($v.split('/'), 1).join('/')] != NONE) { RETURN $values };
	array::distinct($values.map(|$v| { LET $to = $merges[array::slice($v.split('/'), 1).join('/')]; RETURN IF $to = NONE { $v } ELSE { $v.split('/')[0] + '/' + <string> $to } }))
} COMMENT "The names of values, where one that stands for a merged record, such as fixed_by_operation/operation:x, names the kept one.";

DEFINE FUNCTION OVERWRITE fn::internal::moved_claim($c: object, $gone: record, $kept: record, $added: array<string>, $merges: object) -> object {
	LET $all = $claimable_values[record::tb($gone)] ?? [];
	LET $was = SELECT * FROM ONLY $gone;
	LET $is = SELECT * FROM ONLY $kept;
	LET $stated = fn::internal::entries_renamed(fn::internal::stated($was, $c.revision, $c.values, $added, $c.differs), $merges);
	LET $first = array::distinct($stated.filter(|$s| !$s.ends_with('/unknown')).map(|$s| $s.split('/')[0]));
	LET $then = fn::internal::renewed(fn::at_revision($gone, $c.revision), $merges);
	LET $own = fn::internal::renewed(($c.differs ?? {}), $merges);
	LET $says = object::from_entries($all.filter(|$n| $n IN $first).map(|$n| [$n, $own[$n] ?? $then[$n]]).filter(|$e| $e[1] NOT IN [NONE, [], 'unknown', ['unknown']]));
	-- other words for the same thing are no contradiction
	LET $words = ['purpose', 'goal', 'meaning', 'statement', 'effect', 'completion', 'in_role', 'out_role', 'value_type', 'condition_note', 'recognition_note', 'selector_note', 'transformation'];
	LET $fits = array::sequence(1, $kept.revision ?? 1).map(|$k| {
		LET $at = fn::at_revision($kept, $k);
		{ number: $k, differs: object::from_entries(object::entries($says).filter(|$e| $e[0] NOT IN $words AND $at[$e[0]] != $e[1] AND !(type::is_array($at[$e[0]]) AND type::is_array($e[1]) AND $at[$e[0]] CONTAINSALL $e[1]))) }
	});
	LET $least = array::min($fits.map(|$f| $f.differs.len()));
	LET $good = $fits.filter(|$f| $f.differs.len() = $least);
	LET $best = $good.find(|$f| $f.number = $c.revision) ?? array::last($good);
	LET $has = fn::internal::stated($is, $best.number, 'all', $added);
	{ values: IF $c.values = 'all' AND $stated CONTAINSALL $has { 'all' } ELSE { $stated }, revision: $best.number, passage: $c.passage, differs: IF $best.differs = {} { NONE } ELSE { $best.differs } }
} COMMENT "What a claim on the merged record says about the kept one. A value that differs stays visible as such.";

DEFINE EVENT OVERWRITE carry_out ON merged WHEN $event = 'CREATE' AND $after.part_of = NONE THEN {
	LET $row = $after.id;
	LET $kept = record::id($row)[1];
	LET $application = $kept.application;
	fn::internal::may_be_merged(record::id($row)[0], $kept);
	-- 1. Whatever names the other record now names the kept one. What then has the same identity as another record is merged into that.
	--    The second round is for tables that name records of a later table.
	FOR $round IN [1, 2] {
		FOR $kind IN $merge_order {
			LET $gone = SELECT VALUE record::id(id)[0] FROM type::table('merged') WHERE !done;
			LET $of = array::distinct($gone.map(|$g| record::tb($g)));
			IF $kind.can_name != 'any' AND $kind.can_name CONTAINSNONE $of { CONTINUE };
			LET $merges = fn::internal::merges_under_way();
			FOR $x IN fn::internal::rows_that_name($kind, $gone) {
				LET $was = SELECT * FROM ONLY $x;
				LET $now = fn::internal::renewed($was, $merges);
				IF $now = $was OR ($kind.table = 'same_as' AND $now.in = $now.out) { CONTINUE };
				LET $twin = IF $kind.table != 'object' AND !($kind.identity ?? []).any(|$n| $now[$n] != $was[$n]) { NONE } ELSE { fn::internal::twin($kind, $now) };
				IF $twin != NONE { CREATE type::record('merged', [$x, $twin]) SET part_of = $row; CONTINUE };
				IF !$kind.relation OR ($now.in = $was.in AND $now.out = $was.out) {
					UPDATE $x MERGE object::from_entries(object::entries($now).filter(|$e| $e[1] != $was[$e[0]]));
					CONTINUE
				};
				-- the ends of a relationship never change, so a copy takes its place
				LET $from = $now.in;
				LET $to = $now.out;
				LET $content = object::remove($now, ['id', 'in', 'out', 'key', 'aliases', 'all_keys', 'application', 'distinct_by', 'pair', 'revision', 'operation', 'names']);
				LET $claims = SELECT * FROM $x<-covers;
				IF array::concat($x->?, $x<-?, $x<~?).filter(|$e| $e != $was.in AND $e != $was.out).len() = $claims.len() {
					DELETE $x<-covers;
					DELETE $x;
					LET $copy = (RELATE $from->(type::table($kind.table))->$to CONTENT $content RETURN VALUE id)[0];
					FOR $c IN $claims { LET $by = $c.in; RELATE $by->covers->$copy CONTENT { values: $c.values, revision: $c.revision, passage: $c.passage, differs: fn::internal::renewed($c.differs, $merges) } };
					CONTINUE
				};
				LET $copy = (RELATE $from->(type::table($kind.table))->$to CONTENT $content RETURN VALUE id)[0];
				CREATE type::record('merged', [$x, $copy]) SET part_of = $row, copy = true;
			};
		};
	};
	-- 2. The kept record gets the values that it did not have, and the claims
	LET $merges = fn::internal::merges_under_way();
	LET $parts = fn::internal::parts_taken_over(record::id($row)[0], $kept, $merges);
	FOR $m IN (SELECT record::id(id)[0] AS gone, record::id(id)[1] AS kept, copy FROM type::table('merged') WHERE !done) {
		LET $gone = $m.gone;
		LET $new = $m.kept;
		LET $taken = IF $m.copy { {} } ELSE { fn::internal::taken_over($gone, $new, $merges) };
		LET $added = array::concat(object::keys($taken), IF $new = $kept { object::keys($parts) } ELSE { [] });
		IF ($claimable_values[record::tb($gone)] ?? []) CONTAINSANY $added {
			LET $was = SELECT * FROM ONLY $new;
			FOR $c IN (SELECT id, values, revision, differs FROM $new<-covers) { UPDATE $c.id SET values = fn::internal::stated($was, $c.revision, $c.values, $added, $c.differs) };
		};
		IF $taken != {} { UPDATE $new MERGE $taken };
		FOR $c IN (SELECT * FROM $gone<-covers) {
			LET $by = $c.in;
			LET $says = IF $m.copy { { values: $c.values, revision: $c.revision, passage: $c.passage, differs: fn::internal::renewed($c.differs, $merges) } } ELSE { fn::internal::moved_claim($c, $gone, $new, $added, $merges) };
			LET $there = (SELECT * FROM $by->covers WHERE out = $new AND revision = $says.revision)[0];
			IF $there = NONE { RELATE $by->covers->$new CONTENT $says }
			ELSE { UPDATE $there.id SET values = IF 'all' IN [values, $says.values] { 'all' } ELSE { LET $both = array::union(values, $says.values); $both.filter(|$n| !($n.ends_with('/unknown') AND $both CONTAINS $n.split('/')[0])) }, passage = array::distinct([passage, $says.passage].filter(|$p| $p != NONE)).join(' / ') ?: NONE,
				differs = IF differs = NONE AND $says.differs = NONE { NONE } ELSE { object::extend(($says.differs ?? {}), (differs ?? {})) } };
		};
		-- a claim that both are the same now covers the merge
		FOR $s IN array::concat($gone->same_as, $gone<-same_as) {
			IF fn::internal::renewed($s.in, $merges) != fn::internal::renewed($s.out, $merges) { CONTINUE };
			FOR $c IN (SELECT in, passage FROM $s<-covers) { LET $by = $c.in; IF (SELECT VALUE id FROM $by->covers WHERE out = $row).len() = 0 { RELATE $by->covers->$row SET passage = $c.passage } };
			DELETE $s<-covers;
		};
		DELETE $gone<-covers;
	};
	FOR $c IN (SELECT id, values, differs FROM type::table('covers') WHERE application = $application AND (differs != NONE OR values != 'all')) {
		LET $says = fn::internal::renewed($c.differs, $merges);
		LET $names = fn::internal::entries_renamed($c.values, $merges);
		IF $says != $c.differs OR $names != $c.values { UPDATE $c.id SET differs = $says, values = $names };
	};
	-- 3. The other records go, those that depend on others first. Their keys become aliases
	LET $order = $merge_order.map(|$k| $k.table);
	LET $all = SELECT id, record::id(id)[0] AS gone, record::id(id)[1] AS kept, former, array::find_index($order, record::tb(record::id(id)[0])) AS place FROM type::table('merged') WHERE !done ORDER BY place DESC;
	FOR $round IN 1..=50 {
		-- a record that another one still names, such as the object that contains it, waits for the next round
		LET $left = $all.filter(|$m| record::exists($m.gone));
		IF $left.len() = 0 { BREAK };
		FOR $m IN $left { IF $round = 50 OR array::len($m.gone<~?) = 0 { DELETE $m.gone } };
	};
	IF $parts != {} { UPDATE $kept MERGE $parts };
	FOR $m IN $all { LET $r = $m.kept; IF record::tb($r) IN $definitions { UPDATE $r SET aliases += $m.former } };
	-- 4. What is derived from a record that was replaced
	LET $kinds_gone = array::distinct($all.map(|$m| record::tb($m.gone)));
	IF $kinds_gone CONTAINSANY ['operation', 'outcome'] {
		FOR $r IN (SELECT id, in, out, out.operation AS operation, for_object FROM type::table('resulted_in') WHERE operation != out.operation) {
			LET $i = $r.in;
			LET $other = (SELECT VALUE out FROM $i->resulted_in WHERE id != $r.id AND out.operation = $r.operation AND for_object = $r.for_object)[0];
			IF $other != NONE { THROW <string> $i + ' has two results of what is now one operation: ' + $r.out.key + ' and ' + $other.key + '. If they are the same, accept a same_as between them too' };
		};
		UPDATE resulted_in SET matched_by = matched_by WHERE operation != out.operation
	};
	UPDATE $row SET done = true;
	DELETE merged WHERE part_of = $row;
} COMMENT "Carries out a merge in one step. If any rule refuses a part of it, nothing changes.";

