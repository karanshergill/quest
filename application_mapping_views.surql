-- Application map: read views for the Application Mapping Specification 0.5
-- For SurrealDB 4.1, like the schema; tested with 4.1.5. Load this file after application_mapping_schema.surql.
-- Running it again is safe: it replaces the definitions and leaves the data as it is.
--
-- WHAT THERE IS
--
--   The twelve views of section 8:  search_map, describe_feature, describe_state, describe_operation, describe_domain_type,
--                                   describe_workflow, check_access, trace_endpoint, find_route, explain_claim, show_evidence,
--                                   list_mapping_gaps
--   Four lists of section 5:        list_hosts, list_reached_endpoints, list_refused_objects, list_uninvoked_operations
--   A check after each import:      check_map finds what contradicts a rule and can only be judged once everything is there
--
-- HOW TO ASK
--
--   RETURN fn::check_access('alice', 'close-task', 'task 5', { context: { environment: 'staging', release: '2.4' } });
--
--   A record is named by its record id, its semantic key or an alias, the assigned part of its key, or its name as the views show it.
--   The last argument is the request. All of it is optional:
--     scope     The mapping scope. Needed only if the database holds several applications, or an application several scopes.
--     context   { environment, release, actor, settings: { "beta-editor": 'on' } }. Name only what matters for the question.
--     parts     The parts of the answer that are needed. Without it, all of them.
--     records   The most entries in each list: 25, or up to 100.
--     continue  What the earlier answer gave under more, to get the rest of its lists.
--
-- HOW TO READ AN ANSWER
--
--   problem            The question could not be answered as asked. alternatives lists what it could mean.
--   context            The context that was used. taken_from says what the view filled in, left_out what the question left open.
--   status             known, possibly applicable, disputed, candidate, absent in this context. A name without a status is known.
--                      "but disputed: ..." or "but without an accepted claim: ..." names the values for which this does not hold.
--   unknown            Nothing is recorded, or it is recorded as unknown. It never means no, none or absent.
--   nothing_recorded   The parts for which the map holds nothing.
--   either             The value depends on something that the question left open. Each value comes with where it holds.
--   values_elsewhere   Other values of the same record that do not hold in this context.
--   for_other_contexts How many records were left out because they hold only elsewhere.
--   more               The lists that were cut, with their full length.
--
-- HOW TO CALL THEM FROM A PROGRAM
--
--   Use run('fn::check_access', ['alice', 'close-task', 'task 5', { ... }]) of the SDK, or write the values into the text of the query.
--   A query with variables works too, but SurrealDB then compiles the view again for each new value, which can take 0.3 seconds.
--
--   No function of the map writes. For a program that only asks questions, create a user who may only read:
--     DEFINE USER map_reader ON DATABASE PASSWORD '...' ROLES VIEWER;
--
-- fn::internal::... are parts of the views and are not meant to be called. Before changing them, read the chapter
-- "Changing the views" in the data dictionary: some ways to write a query are silently wrong or slow in this version.

-- ============================================================================
-- Requests, names and texts
-- ============================================================================

DEFINE TYPE OVERWRITE view_context AS {
	environment: option<string | record<environment>>,
	release: option<string | record<release>>,
	actor: option<string | record<identity | role>>,
	settings: option<object>
}
	COMMENT "Where the question is asked. Name only what matters, by record id, key or name, a release also by its version; settings as { \"beta-editor\": \"on\" }.";
DEFINE TYPE OVERWRITE view_request AS {
	scope: option<string | record<mapping_scope>>,
	context: option<view_context>,
	parts: option<array<string>>,
	records: option<int>,
	continue: option<object>
}
	COMMENT "What every view accepts: the mapping scope, the context, the parts of the answer that are needed, the records in each list (25, at most 100), and what the earlier answer gave under more to continue it.";

DEFINE FUNCTION OVERWRITE fn::internal::time($t: option<datetime>) -> option<string> {
	IF $t = NONE { NONE } ELSE { time::format($t, '%Y-%m-%d %H:%M:%S UTC') }
} COMMENT "A time inside a text.";

DEFINE FUNCTION OVERWRITE fn::internal::held_now($references: option<array>) -> option<object> {
	$references.find(|$x| $x.until = NONE) ?? (SELECT * FROM ($references ?? []) ORDER BY until DESC LIMIT 1)[0]
} COMMENT "Of the references of an object the one that it has now, or else the one that it had last.";

DEFINE FUNCTION OVERWRITE fn::internal::reference($r: object) -> string {
	IF $r.within = NONE { RETURN $r.value };
	LET $around = fn::internal::held_now($r.within.references);
	$r.value + ' in ' + ($r.within.domain_type.slug ?? '?') + ' ' + (IF $around = NONE { '?' } ELSE { fn::internal::reference($around) })
} COMMENT "A reference with the object inside which it is unique: 1 in workspace acme.";

DEFINE FUNCTION OVERWRITE fn::internal::reference_forms($r: object) -> array<string> {
	IF $r.within = NONE { RETURN [$r.value] };
	($r.within.references ?? []).map(|$w| $r.value + ' in ' + $r.within.domain_type.slug + ' ' + fn::internal::reference($w))
} COMMENT "The texts that stand for a reference: one for each reference of the object inside which it is unique.";

DEFINE FUNCTION OVERWRITE fn::internal::label($r: any) -> any {
	IF !type::is_record($r) { RETURN $r };
	LET $table = record::tb($r);
	IF $table = 'object' {
		LET $o = SELECT name, domain_type.slug AS type, environment.slug AS place, references, belongs_to FROM ONLY $r;
		LET $ref = fn::internal::held_now($o.references);
		RETURN $o.type + ' ' + (IF $ref = NONE { 'of ' + (fn::internal::label($o.belongs_to) ?? '?') } ELSE {
				fn::internal::reference($ref) + (IF $ref.until != NONE { ' until ' + fn::internal::time($ref.until) } ELSE { '' })
			}) + (IF $o.name != NONE { ' "' + $o.name + '"' } ELSE { '' }) + ' (' + ($o.place ?? '?') + ')'
	};
	IF $table = 'identity' { RETURN ($r.name ?? '?') + ' (' + ($r.environment.slug ?? '?') + ')' };
	IF $table = 'interaction_occurrence' {
		LET $o = SELECT kind, origin, direction, method, url, status, summary, observed_at FROM ONLY $r;
		RETURN $o.origin + ' ' + (IF $o.kind = 'ui' { $o.summary ?? 'interaction' } ELSE { ($o.method ?? $o.direction) + ' ' + ($o.url ?? $o.summary ?? '') + (IF $o.status != NONE { ', status ' + <string> $o.status } ELSE { '' }) }) + (IF $o.observed_at != NONE { ', ' + fn::internal::time($o.observed_at) } ELSE { '' })
	};
	IF $table = 'ui_observation' { RETURN 'page ' + ($r.address_shown ?? '') + (IF $r.title != NONE { ' "' + $r.title + '"' } ELSE { '' }) + (IF $r.observed_at != NONE { ', ' + fn::internal::time($r.observed_at) } ELSE { '' }) + (IF $r.at_rest = false { ', not at rest' } ELSE { '' }) };
	IF $table = 'merged' { RETURN 'merge of ' + $r.former.join(', ') + ' into ' + fn::internal::label($r.into) };
	LET $x = SELECT key, name, in, out, question FROM ONLY $r;
	IF $x.key != NONE { RETURN $x.key };
	IF $x.in != NONE { RETURN fn::internal::label($x.in) + ' -' + $table + '-> ' + fn::internal::label($x.out) };
	$x.name ?? $x.question ?? <string> $r
} COMMENT "The name under which the views show a record. The views also accept it.";

DEFINE FUNCTION OVERWRITE fn::internal::test_words($tests: array) -> array<string> {
	$tests.map(|$t| <string> fn::internal::label($t.subject) + ' ' + $t.comparison + (IF $t.value = NONE { '' }
		ELSE IF type::is_record($t.value) { (IF record::tb($t.value) = 'property' { ' the earlier value of ' } ELSE { ' ' }) + fn::internal::label($t.value) }
		ELSE IF type::is_string($t.value) { ' "' + $t.value + '"' } ELSE { ' ' + <string> $t.value }))
} COMMENT "Each test of a condition in words.";

DEFINE FUNCTION OVERWRITE fn::internal::condition_words($condition: option<condition>, $note: option<string>) -> option<string> {
	LET $tests = fn::internal::test_words($condition ?? []);
	LET $all = IF $note = NONE { $tests } ELSE { $tests.append('note: ' + $note) };
	IF $all.len() = 0 { NONE } ELSE { $all.join(' and ') }
} COMMENT "A condition in words.";

-- which record is meant

DEFINE FUNCTION OVERWRITE fn::internal::find($what: any, $kinds: array<string>, $application: option<record<application>>, $environment: option<record<environment>>) -> array {
	IF type::is_record($what) { RETURN IF $what.exists() { [$what] } ELSE { [] } };
	LET $table = $what.split(':')[0].replace('-', '_');
	LET $by_key = IF $table IN $definitions {
		SELECT VALUE id FROM type::table($table) WHERE all_keys.* CONTAINS $what AND ($application = NONE OR application = NONE OR application = $application)
	} ELSE { [] };
	IF $by_key.len() > 0 { RETURN $by_key };
	IF string::is_record($what) AND type::record($what).exists() { RETURN [type::record($what)] };
	LET $low = $what.lowercase();
	LET $others = ['mapping_scope', 'probe', 'lead', 'finding', 'workflow_occurrence', 'exploration_session'];
	LET $all = IF $kinds.len() > 0 { $kinds } ELSE { array::concat(['object', 'identity'], $definitions, $others) };
	array::distinct(array::flatten($all.map(|$kind| {
		IF $kind = 'object' {
			LET $words = $what.split(' ');
			LET $type = SELECT VALUE id FROM type::table('domain_type') WHERE $words[0] IN [slug, key] AND ($application = NONE OR application = $application);
			IF $type.len() = 0 { RETURN [] };
			LET $text = array::slice($words, 1).join(' ');
			LET $near = SELECT id, name, environment, environment.slug AS place, references FROM array::flatten($type<~object)
				WHERE (references ?? []).len() = 0 OR references.any(|$x| $text.starts_with($x.value));
			-- the full name names the environment too, so it counts whatever environment is requested
			LET $named = ($near.filter(|$o| fn::internal::label($o.id) = $what)).map(|$o| $o.id);
			IF $named.len() > 0 { RETURN $named };
			-- otherwise the reference, alone or with the name or the environment
			LET $fits = array::flatten($near.map(|$o| {
				LET $title = IF $o.name = NONE { '' } ELSE { ' "' + $o.name + '"' };
				LET $place = ' (' + $o.place + ')';
				IF $environment != NONE AND $o.environment != $environment AND !$text.ends_with($place) { RETURN [] };
				($o.references ?? []).map(|$x| { id: $o.id, until: $x.until ?? 'now', alone: $x.within != NONE AND $text IN [$x.value, $x.value + $title, $x.value + $place, $x.value + $title + $place],
					whole: (fn::internal::reference_forms($x)).any(|$y| $text IN [$y, $y + $title, $y + $place, $y + $title + $place]) }).filter(|$y| $y.whole OR $y.alone)
			}));
			-- a reference that is unique only inside another object can stand alone if nothing fits better
			LET $use = IF $fits.any(|$y| $y.whole) { $fits.filter(|$y| $y.whole) } ELSE { $fits };
			LET $had = array::distinct($use.map(|$y| $y.id)).map(|$i| { id: $i, until: ($use.filter(|$y| $y.id = $i)).map(|$y| $y.until) });
			-- it stands for the object that has it now, or else for the one that had it last
			LET $now = ($had.filter(|$o| $o.until CONTAINS 'now')).map(|$o| $o.id);
			IF $now.len() > 0 OR $had.len() = 0 { RETURN $now };
			LET $last = array::max(array::flatten($had.map(|$o| $o.until)));
			RETURN ($had.filter(|$o| $o.until CONTAINS $last)).map(|$o| $o.id)
		};
		IF $kind = 'identity' {
			RETURN SELECT VALUE id FROM type::table('identity') WHERE ($what = name OR $what = name + ' (' + environment.slug + ')') AND ($application = NONE OR application = $application) AND ($environment = NONE OR environment = $environment OR $what.ends_with(')'))
		};
		IF $kind NOT IN $definitions AND $kind NOT IN $others { RETURN [] };
		-- the last part of a key, or a key or alias without its kind
		LET $keyed = $kind.replace('_', '-') + ':' + $what;
		SELECT VALUE id FROM type::table($kind) WHERE (string::lowercase(name ?? '') = $low OR slug = $what OR (all_keys ?? []) CONTAINS $keyed OR ($kind = 'release' AND version = $what) OR ($kind = 'host' AND hostname = $low)) AND ($application = NONE OR application = NONE OR application = $application)
	})))
} COMMENT "The records that an identifier can mean: a record id, a key or alias, or a name as the views show it. Without kinds, every kind is searched.";

-- ============================================================================
-- The requested context, and how a statement fits it (section 6)
-- ============================================================================

DEFINE TABLE OVERWRITE context_seen AS
	SELECT context, count() AS observations, time::min(observed_at) AS first_seen, time::max(observed_at) AS last_seen
	FROM interaction_occurrence, ui_observation GROUP BY context
	COMMENT "Derived, read-only. How much was seen in each context, and when.";

DEFINE TABLE OVERWRITE deviation AS
	SELECT in AS claim, out AS record, application, revision, differs FROM covers WHERE differs != NONE
	COMMENT "Derived, read-only. The values in which a claim differs from the record that it covers.";

DEFINE FUNCTION OVERWRITE fn::internal::accepted($r: record) -> bool {
	(SELECT VALUE id FROM $r<-covers WHERE in.standing = 'active' AND in.missing = NONE LIMIT 1).len() > 0
} COMMENT "An active claim covers the record.";

DEFINE FUNCTION OVERWRITE fn::internal::holds($periods: option<array<period>>, $at: option<datetime>) -> bool {
	($periods ?? []).len() = 0 OR $periods.any(|$p| IF $at = NONE { $p.until = NONE } ELSE { ($p.from = NONE OR $p.from < $at) AND ($p.until = NONE OR $p.until >= $at) })
} COMMENT "A link between people and objects holds now, or held just before a moment.";

DEFINE FUNCTION OVERWRITE fn::internal::context($application: record<application>, $asked: option<view_context>, $from: option<object>) -> object {
	LET $a = $asked ?? {};
	LET $one = |$what: any, $kinds: array, $env: any| {
		IF $what = NONE { RETURN NONE };
		-- the first kind that has a match decides: a person comes before a role of the same name
		LET $found = $kinds.fold([], |$found, $kind| IF $found.len() > 0 { $found } ELSE { fn::internal::find($what, [$kind], $application, $env) });
		IF $found.len() = 1 { RETURN $found[0] };
		-- it cannot be answered: the request names something that is not recorded, or not only one thing
		{ problem: IF $found.len() = 0 { 'Nothing is recorded as ' + <string> $what + ' (' + $kinds.join(' or ') + ')' } ELSE { <string> $what + ' fits several records. Name one of them' },
			alternatives: array::slice((IF $found.len() > 0 { $found } ELSE { array::flatten($kinds.map(|$kind| (SELECT VALUE id FROM type::table($kind) WHERE application = $application))) }).map(|$x| fn::internal::label($x)), 0, 25) }
	};
	LET $named = $one($a.environment, ['environment'], NONE);
	IF type::is_object($named) { RETURN $named };
	LET $environment = $named ?? $from.environment;
	LET $actor = $one($a.actor, ['identity', 'role'], $environment);
	IF type::is_object($actor) { RETURN $actor };
	LET $seen = SELECT context.release AS release, context.environment AS environment, last_seen FROM type::table('context_seen') WHERE context.application = $application;
	LET $asked_release = $one($a.release, ['release'], NONE);
	IF type::is_object($asked_release) { RETURN $asked_release };
	LET $last = (SELECT release, last_seen FROM $seen WHERE environment = $environment AND type::is_record(release) ORDER BY last_seen DESC LIMIT 1)[0].release;
	LET $release = $asked_release ?? $from.release ?? $last;
	LET $settings = IF $a.settings = NONE { NONE } ELSE { object::entries($a.settings).map(|$s| { setting: $one($s[0], ['setting'], NONE), value: <string> $s[1] }) };
	LET $no_setting = ($settings ?? []).find(|$s| type::is_object($s.setting));
	IF $no_setting != NONE { RETURN $no_setting.setting };
	LET $releases = array::distinct($seen.release);
	LET $people = IF $actor = NONE { [] } ELSE IF record::tb($actor) = 'identity' { [$actor] } ELSE { SELECT VALUE in FROM $actor<-has_role WHERE fn::internal::accepted(id) AND fn::internal::holds(periods, NONE) };
	{
		application: $application, environment: $environment, release: $release, actor: $actor, settings: $settings,
		held: IF $actor = NONE OR record::tb($actor) != 'identity' { [] }
			ELSE { array::distinct(SELECT VALUE out FROM $actor->has_role WHERE fn::internal::accepted(id) AND fn::internal::holds(periods, NONE)) },
		-- what the request did not name itself
		derived: array::concat(IF $named = NONE { ['environment'] } ELSE { [] }, IF $asked_release = NONE { ['release'] } ELSE { [] }),
		releases: $releases,
		-- the recorded contexts that match, for counting what was seen here
		here: array::filter((SELECT id, environment, release, identity, settings FROM type::table('observation_context') WHERE application = $application), |$x|
			($environment = NONE OR $x.environment = $environment) AND ($release = NONE OR $x.release = $release) AND ($actor = NONE OR $x.identity IN $people)
				AND ($settings = NONE OR (type::is_array($x.settings) AND $settings.all(|$s| $x.settings CONTAINS $s)))).id,
		-- accepted claims that give another value than the record
		differing: SELECT claim, record, revision, differs FROM type::table('deviation') WHERE application = $application AND claim.standing = 'active' AND claim.missing = NONE,
		absent: SELECT id, missing FROM type::table('claim') WHERE missing != NONE AND type::is_record(missing) AND standing IN ['active', 'disputed'] AND application = $application,
		shown: fn::internal::compact({
			environment: fn::internal::label($environment), release: fn::internal::label($release), actor: fn::internal::label($actor),
			settings: IF $settings = NONE { NONE } ELSE { object::from_entries($settings.map(|$s| [fn::internal::label($s.setting), $s.value])) },
			taken_from: fn::internal::compact({
				environment: IF $named = NONE AND $environment != NONE { $from.how } ELSE { NONE },
				release: IF $asked_release != NONE OR $release = NONE { NONE } ELSE IF $from.release != NONE { 'it ran when the request was captured' } ELSE { 'the last one seen in this environment' }
			}),
			left_out: ['environment', 'release', 'actor', 'settings'].filter(|$d| { environment: $environment, release: $release, actor: $actor, settings: $settings }[$d] = NONE)
		})
	}
} COMMENT "The context of a request with what follows from it, such as the release last seen in the environment. problem says what it names that is not recorded.";

DEFINE FUNCTION OVERWRITE fn::internal::compact($o: object) -> object {
	object::from_entries(object::entries($o).filter(|$e| $e[1] != NONE AND $e[1] != [] AND $e[1] != {}))
} COMMENT "Leaves out what has no content.";

DEFINE FUNCTION OVERWRITE fn::internal::contexts($claim: record<claim>) -> array {
	LET $rows = SELECT kind, context FROM claim_evidence:[$claim]..=[$claim, ..];
	LET $direct = array::filter($rows.context, |$x| $x != NONE);
	LET $runs = IF $rows.kind CONTAINS 'workflow_occurrence' { array::flatten(array::map($claim->supported_by->workflow_occurrence, |$run| $run<-part_of_run.in.context)) } ELSE { [] };
	LET $more = IF $rows.kind CONTAINS 'claim' { array::flatten(array::complement($claim.{..+collect}(->supported_by->claim), [$claim]).map(|$q| (SELECT VALUE context FROM claim_evidence:[$q]..=[$q, ..] WHERE context != NONE))) } ELSE { [] };
	array::distinct(array::concat($direct, $runs, $more))
} COMMENT "The contexts in which the evidence of a claim was seen. Claims that support it are followed.";

DEFINE FUNCTION OVERWRITE fn::internal::context_words($x: record<observation_context>, $releases: bool) -> string {
	fn::internal::context_part($x.identity) + ' in ' + fn::internal::context_part($x.environment) + (IF $releases { ' with ' + fn::internal::label($x.release) } ELSE { '' })
		+ (IF type::is_array($x.settings) AND $x.settings.len() > 0 { ', ' + $x.settings.map(|$s| $s.setting.slug + ' ' + $s.value).join(', ') } ELSE { '' })
} COMMENT "A context in words.";

DEFINE FUNCTION OVERWRITE fn::internal::context_part($x: any) -> string {
	IF !type::is_record($x) { $x ?? 'unknown' } ELSE IF record::tb($x) = 'identity' { $x.name } ELSE { $x.slug }
} COMMENT "A short name for a part of a context.";

DEFINE FUNCTION OVERWRITE fn::internal::same_context($x: record<observation_context>, $c: object) -> bool {
	($c.environment = NONE OR $x.environment = $c.environment) AND ($c.release = NONE OR $x.release = $c.release) AND ($c.actor = NONE OR $x.identity = $c.actor)
		AND ($c.settings = NONE OR (type::is_array($x.settings) AND $c.settings.all(|$s| $x.settings CONTAINS $s)))
} COMMENT "Something was seen in the requested context.";

DEFINE FUNCTION OVERWRITE fn::internal::applies($claim: record<claim>, $c: object) -> object {
	LET $a = $claim.applicability;
	IF $a = NONE {
		LET $seen = fn::internal::contexts($claim);
		IF $seen.len() = 0 { RETURN { level: 1, note: 'no context is recorded for its evidence' } };
		IF $seen.any(|$x| fn::internal::same_context($x, $c)) { RETURN { level: 0 } };
		RETURN { level: 1, note: 'seen with ' + array::sort(array::distinct($seen.map(|$x| fn::internal::context_words($x, $c.releases.len() > 1)))).join('; ') }
	};
	LET $actors = array::union([$c.actor], $c.held);
	IF ($c.environment != NONE AND type::is_array($a.environment) AND $c.environment NOT IN $a.environment)
		OR ($c.release != NONE AND type::is_array($a.release) AND $c.release NOT IN $a.release)
		OR ($c.actor != NONE AND type::is_array($a.actor) AND array::intersect($a.actor, $actors).len() = 0)
		OR ($c.settings != NONE AND type::is_array($a.settings) AND $a.settings.any(|$s| type::is_array($s.values) AND $c.settings.any(|$x| $x.setting = $s.setting AND $x.value NOT IN $s.values)))
		{ RETURN { level: 5 } };
	LET $unknown = ['environment', 'release', 'actor', 'settings'].filter(|$d| $c[$d] != NONE AND $a[$d] = 'unknown' AND $d NOT IN $c.derived);
	IF $unknown.len() = 0 { { level: 0 } } ELSE { { level: 1, note: 'unknown ' + $unknown.join(' and ') } }
} COMMENT "Whether a claim applies in the context: level 0 match, 1 possible, 5 no match.";

DEFINE FUNCTION OVERWRITE fn::internal::where_seen($claims: array<record<claim>>, $c: object) -> string {
	array::distinct($claims.map(|$q| {
		LET $a = $q.applicability;
		IF $a = NONE {
			LET $seen = fn::internal::contexts($q);
			RETURN IF $seen.len() = 0 { 'no context recorded' } ELSE { 'seen in ' + array::distinct($seen.map(|$x| fn::internal::context_part($x.environment) + (IF $c.releases.len() > 1 { ' with ' + fn::internal::label($x.release) } ELSE { '' }))).join(', ') }
		};
		LET $limits = ['environment', 'release', 'actor'].filter(|$d| $a[$d] != 'all').map(|$d| IF $a[$d] = 'unknown' { 'unknown ' + $d } ELSE { $a[$d].map(|$x| fn::internal::label($x)).join(' or ') });
		LET $set = IF $a.settings = 'all' { [] } ELSE IF $a.settings = 'unknown' { ['unknown settings'] } ELSE { $a.settings.map(|$s| fn::internal::label($s.setting) + ' ' + (IF $s.values = 'unknown' { 'unknown' } ELSE { $s.values.join(' or ') })) };
		LET $all = array::concat($limits, $set);
		'stated for ' + (IF $all.len() = 0 { 'every context' } ELSE { $all.join(', ') })
	})).join('; ')
} COMMENT "Where statements apply: what they say, or where their evidence was seen.";

DEFINE FUNCTION OVERWRITE fn::internal::strongest($bases: array) -> option<string> {
	['observed', 'documented', 'inferred'].find(|$b| $b IN $bases)
} COMMENT "The strongest of several bases.";

DEFINE FUNCTION OVERWRITE fn::internal::status($r: record, $c: object) -> object {
	LET $claims = (SELECT in AS claim, in.standing AS standing, in.basis AS basis, differs, IF values = 'all' { 99 } ELSE { values.len() } AS width, (values = 'all' OR values CONTAINS 'existence') AS whole, values
			FROM $r<-covers WHERE in.missing = NONE AND in.standing IN ['active', 'disputed', 'candidate'] AND (in.standing != 'active' OR differs = NONE OR values = 'all' OR values CONTAINS 'existence'))
		.map(|$x| object::extend($x, fn::internal::applies($x.claim, $c)));
	-- the usual case: one accepted claim, and nothing is stated to be absent
	IF $claims.len() = 1 AND $claims[0].standing = 'active' AND ($c.absent ?? []).len() = 0 {
		LET $x = $claims[0];
		LET $open = IF $x.values = 'all' { [] } ELSE { fn::internal::without_claim((SELECT * FROM ONLY $r), [$x.values]) };
		RETURN { level: $x.level, status: IF $x.level = 0 { 'known' } ELSE IF $x.level = 1 { 'possibly applicable' } ELSE { 'other context' }, basis: $x.basis, note: $x.note, claims: [$x.claim], unclaimed: IF $open.len() = 0 { NONE } ELSE { $open } }
	};
	-- the claims that cover the existence of the record decide about it. If none does, those that cover most of its values do
	LET $exists = ['active', 'candidate'].filter(|$s| $claims.any(|$x| $x.standing = $s AND $x.whole));
	LET $widest = |$s: string| math::max(($claims.filter(|$x| $x.standing = $s AND $x.differs = NONE)).map(|$x| $x.width)) ?? 0;
	LET $most = { active: $widest('active'), candidate: $widest('candidate') };
	LET $main = $claims.filter(|$x| $x.standing = 'disputed' OR (IF $x.standing IN $exists { $x.whole } ELSE { $x.width >= $most[$x.standing] }));
	LET $ranked = $main.map(|$x| object::extend($x, { rank: IF $x.level = 5 { 5 } ELSE IF $x.standing = 'disputed' { 2 } ELSE IF $x.standing = 'candidate' { 3 } ELSE { $x.level } }));
	LET $disputed = $ranked.filter(|$x| $x.rank = 2);
	LET $best = IF $disputed.len() > 0 { 2 } ELSE { math::min($ranked.map(|$x| $x.rank)) };
	LET $top = $ranked.filter(|$x| $x.rank = $best);
	LET $ids = array::concat($main.map(|$x| $x.claim), ($claims.filter(|$x| $x.claim NOT IN $main.map(|$y| $y.claim))).map(|$x| $x.claim));
	LET $parts = IF $disputed.any(|$x| $x.values = 'all') { ['all'] } ELSE { array::sort(array::distinct(array::flatten($disputed.map(|$x| $x.values)))) };
	-- if only some values are disputed, the others keep the status of the accepted claims
	LET $rest = IF $disputed.len() > 0 AND 'all' NOT IN $parts { $claims.filter(|$x| $x.standing = 'active') } ELSE { [] };
	-- values that no accepted claim covers
	LET $said = $claims.filter(|$x| $x.standing != 'candidate').map(|$x| $x.values);
	LET $open = IF $said.len() = 0 OR $said.any(|$x| $x = 'all') { [] } ELSE { fn::internal::without_claim((SELECT * FROM ONLY $r), $said) };
	LET $state = IF $ranked.len() = 0 { { level: 9, status: 'no claim supports it' } }
		ELSE IF $rest.len() > 0 {
			LET $level = math::min($rest.map(|$x| $x.level));
			{ level: $level, status: { `0`: 'known', `1`: 'possibly applicable', `5`: 'other context' }[<string> $level], disputed: $parts,
				note: IF $level = 0 { NONE } ELSE { array::first($rest.filter(|$x| $x.level = $level)).note }, basis: fn::internal::strongest($rest.map(|$x| $x.basis)) }
		} ELSE {
			{ level: $best, status: { `0`: 'known', `1`: 'possibly applicable', `2`: 'disputed', `3`: 'candidate, not accepted', `5`: 'other context' }[<string> $best],
				note: IF $best = 0 OR $best = 2 { NONE } ELSE { $top[0].note }, basis: fn::internal::strongest($top.map(|$x| $x.basis)) }
		};
	-- a statement that the record is absent
	LET $gone = (($c.absent ?? []).filter(|$x| $x.missing = $r)).map(|$x| object::extend({ claim: $x.id }, fn::internal::applies($x.id, $c)));
	LET $near = IF $gone.len() = 0 { NONE } ELSE { math::min($gone.map(|$x| $x.level)) };
	IF $near = NONE { RETURN object::extend($state, { claims: $ids, unclaimed: IF $open.len() = 0 { NONE } ELSE { $open } }) };
	LET $text = fn::internal::where_seen($gone.map(|$x| $x.claim), $c) + ': ' + array::distinct($gone.map(|$x| $x.claim.examined)).join('; ');
	IF $near = 0 AND $state.level > 0 { RETURN { level: 6, status: 'absent in this context', note: $text, claims: $gone.map(|$x| $x.claim), basis: fn::internal::strongest($gone.map(|$x| $x.claim.basis)) } };
	object::extend($state, { claims: $ids, unclaimed: IF $open.len() = 0 { NONE } ELSE { $open }, note: IF $near <= 1 AND $near = $state.level { array::filter([$state.note, 'also stated to be absent, ' + $text], |$x| $x != NONE).join('; ') } ELSE { $state.note } })
} COMMENT "The status of one statement in the context (section 8): level 0 known, 1 possibly applicable, 2 disputed, 3 candidate, 5 other context, 6 absent, 9 without a claim. disputed and unclaimed: the values that are disputed, or that no accepted claim covers.";

-- ============================================================================
-- How records, relationships and lists are shown
-- ============================================================================

DEFINE FUNCTION OVERWRITE fn::internal::words($x: any) -> any {
	IF type::is_record($x) { RETURN fn::internal::label($x) };
	IF type::is_array($x) {
		IF $x.len() > 0 AND $x.all(|$t| type::is_object($t) AND $t.subject != NONE AND type::is_string($t.comparison)) { RETURN fn::internal::test_words($x).join(' and ') };
		RETURN $x.map(|$y| fn::internal::words($y))
	};
	IF type::is_object($x) { RETURN object::from_entries(object::entries($x).map(|$e| [$e[0], fn::internal::words($e[1])])) };
	$x
} COMMENT "Replaces the records in a value by their names, and a condition by its words.";

DEFINE FUNCTION OVERWRITE fn::internal::present($o: object, $names: array<string>) -> object {
	LET $notes = { condition: 'condition_note', selector: 'selector_note', recognized_by: 'recognition_note' };
	object::from_entries($names.filter(|$n| $n NOT IN object::values($notes)).map(|$n| [$n,
		IF $notes[$n] = NONE { fn::internal::words($o[$n]) }
		ELSE IF type::is_object($o[$n]) { { either: $o[$n].either.map(|$x| { value: fn::internal::condition_words($x.value, NONE), where: $x.where }) } }
		ELSE { fn::internal::condition_words($o[$n], $o[$notes[$n]]) }
	]).filter(|$e| $e[1] != NONE AND $e[1] != [] AND !($e[1] = false AND $e[0] IN ['is_default', 'is_shape'])))
} COMMENT "The named values of a record in words. A condition and its note become one text.";

DEFINE FUNCTION OVERWRITE fn::internal::several($r: record, $revisions: option<array>, $c: object) -> bool {
	($revisions ?? []).len() > 1 OR (($c.differing ?? []).len() > 0 AND $c.differing.any(|$x| $x.record = $r))
} COMMENT "The values of the record can depend on the context: it has several revisions, or an accepted claim gives another value.";

DEFINE FUNCTION OVERWRITE fn::internal::values_here($r: record, $data: object, $c: object) -> object {
	LET $claims = array::concat((SELECT in AS claim, values, revision FROM $r<-covers WHERE differs = NONE AND in.missing = NONE AND in.standing IN ['active', 'disputed']), ($c.differing ?? []).filter(|$x| $x.record = $r))
		.map(|$x| object::extend($x, fn::internal::applies($x.claim, $c)));
	LET $names = array::distinct(array::flatten(array::concat(($data.revisions ?? []).map(|$x| object::keys($x.values)), $claims.filter(|$x| $x.level < 5).map(|$x| object::keys($x.differs ?? {})))));
	LET $all = $names.map(|$n| {
		LET $given = ($data.revisions ?? []).filter(|$x| $x.values[$n] != NONE);
		-- what each claim says about this value: the value of the revision to which it refers, or its own
		LET $told = $claims.filter(|$y| $y.differs[$n] != NONE OR ($y.differs = NONE AND ($y.values = 'all' OR $y.values.any(|$w| $w.split('/')[0] = $n AND $w != $n + '/unknown')))).map(|$y| {
			value: IF $y.differs[$n] != NONE { $y.differs[$n] } ELSE IF $given.len() = 0 { $data[$n] } ELSE { array::last($given.filter(|$x| $x.number <= $y.revision)).values[$n] }, level: $y.level, claim: $y.claim
		});
		-- a value that no claim states is shown as the record has it; the status of the record says so
		IF $told.len() = 0 { RETURN { name: $n, value: $data[$n] ?? NONE, elsewhere: [] } };
		LET $said = $told.filter(|$y| $y.level < 5 AND $y.value != NONE);
		LET $options = array::distinct($said.map(|$y| $y.value)).map(|$x| {
			LET $q = $said.filter(|$y| $y.value = $x);
			{ value: $x, level: math::min($q.map(|$y| $y.level)), claims: $q.map(|$y| $y.claim) }
		});
		-- a value that matches comes before one that is only possible
		LET $use = IF $options.any(|$x| $x.level = 0) { $options.filter(|$x| $x.level = 0) } ELSE { $options };
		LET $different = array::distinct($use.map(|$x| $x.value));
		{
			name: $n,
			-- null in a revision: there is no such value any more
			value: IF $different.len() < 2 { $different[0] ?? NONE } ELSE { { either: $use.map(|$x| { value: $x.value, where: fn::internal::where_seen($x.claims, $c) }) } },
			elsewhere: ($options.filter(|$x| $x.value NOT IN $different)).map(|$x| { value: $x.value, where: fn::internal::where_seen($x.claims, $c) })
		}
	});
	{ now: object::from_entries($all.map(|$x| [$x.name, $x.value])), elsewhere: object::from_entries($all.filter(|$x| $x.elsewhere.len() > 0).map(|$x| [$x.name, $x.elsewhere])) }
} COMMENT "The values of a record that depend on the context. If two could apply, both are given with where each one was seen.";

DEFINE FUNCTION OVERWRITE fn::internal::here($r: record, $c: object) -> object {
	LET $data = SELECT * FROM ONLY $r;
	IF fn::internal::several($r, $data.revisions, $c) { object::extend($data, fn::internal::values_here($r, $data, $c).now) } ELSE { $data }
} COMMENT "A record with the values that it has in the context.";

DEFINE FUNCTION OVERWRITE fn::internal::one_here($r: option<record>, $name: string, $c: object) -> any {
	IF $r = NONE { RETURN NONE };
	LET $data = SELECT * FROM ONLY $r;
	IF !fn::internal::several($r, $data.revisions, $c) { RETURN $data[$name] };
	LET $x = fn::internal::values_here($r, $data, $c).now[$name] ?? $data[$name];
	IF type::is_object($x) AND $x.either != NONE { $x.either.map(|$y| $y.value).join(' or ') } ELSE { $x }
} COMMENT "One text of a record, such as the label of a control, as it is in the context.";

DEFINE FUNCTION OVERWRITE fn::internal::values($r: record, $c: object) -> object {
	LET $data = SELECT * FROM ONLY $r;
	LET $names = $claimable_values[record::tb($r)] ?? [];
	IF !fn::internal::several($r, $data.revisions, $c) { RETURN fn::internal::present($data, $names) };
	LET $here = fn::internal::values_here($r, $data, $c);
	LET $shown = fn::internal::present(object::extend($data, $here.now), $names);
	IF $here.elsewhere = {} { $shown } ELSE { object::extend($shown, { values_elsewhere: fn::internal::words($here.elsewhere) }) }
} COMMENT "What a record says about the application, in the context.";

DEFINE FUNCTION OVERWRITE fn::internal::sides($r: record, $c: object) -> array {
	LET $own = array::sort((SELECT VALUE in FROM $r<-covers WHERE in.missing = NONE AND in.standing IN ['active', 'disputed', 'candidate']));
	LET $disputed = $own.filter(|$q| $q.standing = 'disputed' AND fn::internal::applies($q, $c).level < 5);
	LET $against = array::distinct(array::flatten($own.map(|$q| $q->contradicted_by->claim))).filter(|$q| $q NOT IN $own);
	array::concat($disputed.map(|$q| {
		LET $k = (SELECT values, differs FROM $q->covers WHERE out = $r)[0];
		{ claim: $q, basis: $q.basis, says: $k.differs ?? (IF $k.values = 'all' { 'the record as shown' } ELSE { fn::internal::present((SELECT * FROM ONLY $r), $k.values.map(|$x| $x.split('/')[0])) }), against: array::distinct(array::concat($q->contradicted_by.out, $q<-contradicted_by.in)).map(|$x| fn::internal::label($x)) }
	}), $against.map(|$q| { claim: $q, basis: $q.basis, says: ($q->covers.out).map(|$x| fn::internal::label($x)) }))
} COMMENT "Both sides of a dispute.";

DEFINE FUNCTION OVERWRITE fn::internal::value_words($names: array<string>) -> string {
	$names.map(|$n| {
		LET $entry = array::slice($n.split('/'), 1).join('/');
		LET $x = IF $entry = /^[a-z_]+:/ { type::record($entry) } ELSE { NONE };
		RETURN IF $x = NONE { $n } ELSE { $n.split('/')[0] + '/' + fn::internal::label($x) }
	}).join(', ')
} COMMENT "The names of values, where one that stands for a record gives its key.";

DEFINE FUNCTION OVERWRITE fn::internal::mark($r: record, $s: object, $c: object) -> object {
	-- without a release in the request, what was seen only with some releases names them
	LET $only = IF $c.release != NONE OR $c.releases.len() < 2 OR $s.claims.len() = 0 OR $s.claims.any(|$q| $q.applicability != NONE) { [] } ELSE {
		LET $with = array::distinct(array::flatten($s.claims.map(|$q| fn::internal::contexts($q).map(|$x| $x.release))));
		IF $with.len() = 0 OR $with.len() = $c.releases.len() { [] } ELSE { $with.map(|$x| fn::internal::label($x)) }
	};
	fn::internal::compact({
		status: $s.status + (IF $s.disputed = NONE { '' } ELSE { ', but disputed: ' + $s.disputed.join(', ') }) + (IF $s.unclaimed = NONE { '' } ELSE { ', but without an accepted claim: ' + fn::internal::value_words($s.unclaimed) }), basis: $s.basis, note: $s.note, claims: array::slice($s.claims, 0, 3),
		more_claims: IF $s.claims.len() > 3 { $s.claims.len() - 3 } ELSE { NONE }, seen_only_with: $only,
		both_sides: IF $s.disputed != NONE OR $s.level = 2 { fn::internal::sides($r, $c) } ELSE { NONE }
	})
} COMMENT "The status of a statement with its basis and claims.";

DEFINE FUNCTION OVERWRITE fn::internal::line($r: record, $c: object) -> object {
	LET $s = fn::internal::status($r, $c);
	object::extend(object::extend({ record: fn::internal::label($r), id: $r, name: $r.name }, fn::internal::values($r, $c)), fn::internal::mark($r, $s, $c))
} COMMENT "One record with its values, status, basis and claims.";

DEFINE FUNCTION OVERWRITE fn::internal::gone($r: record, $c: object) -> bool {
	($c.absent ?? []).len() > 0 AND $c.absent.any(|$x| $x.missing = $r) AND fn::internal::status($r, $c).level = 6
} COMMENT "The record is stated to be absent in this context.";

DEFINE FUNCTION OVERWRITE fn::internal::may_show($r: record, $c: object) -> bool {
	fn::internal::status($r, $c).level < 5
} COMMENT "The record is not limited to other contexts, absent, or without a claim.";

DEFINE FUNCTION OVERWRITE fn::internal::once($edges: array, $c: object) -> array {
	LET $known = $edges.filter(|$e| $e.s.level = 0);
	LET $same = |$a, $b| $a.condition != $b.condition AND $a.cause = $b.cause AND $a.outcome = $b.outcome AND $a.end = $b.end AND $a.choice = $b.choice;
	LET $aside = IF $known.len() = 0 { [] } ELSE { $edges.filter(|$e| $e.s.level = 1 AND $known.any(|$k| $same($k, $e))) };
	IF $aside.len() = 0 { RETURN $edges };
	$edges.filter(|$e| $e.id NOT IN $aside.id).map(|$e| {
		LET $other = $aside.filter(|$x| $e.s.level = 0 AND $same($e, $x));
		IF $other.len() = 0 { $e } ELSE { object::extend($e, { elsewhere: $other.map(|$x| { condition: fn::internal::condition_words($x.condition, $x.condition_note) ?? 'none', where: fn::internal::where_seen($x.s.claims, $c) }) }) }
	})
} COMMENT "Of the relationships between two records: what is known here under one condition is not repeated under a condition that was seen only elsewhere.";

DEFINE FUNCTION OVERWRITE fn::internal::links($edges: array, $c: object) -> object {
	LET $all = SELECT * FROM (SELECT *, fn::internal::status(id, $c) AS s, fn::internal::label(in) AS from, fn::internal::label(out) AS to FROM array::distinct(array::flatten($edges))) WHERE s.level != 9;
	LET $possible = SELECT * FROM $all WHERE s.level < 5 AND !fn::internal::gone(in, $c) AND !fn::internal::gone(out, $c);
	-- values that depend on the context
	LET $fits = IF !$possible.any(|$e| fn::internal::several($e.id, $e.revisions, $c)) { $possible } ELSE { $possible.map(|$e| IF !fn::internal::several($e.id, $e.revisions, $c) { $e } ELSE {
		LET $h = fn::internal::values_here($e.id, $e, $c);
		-- a value that could be one or another here is only shown; what follows from it is worked out with the latest one
		LET $open = |$x: any| type::is_object($x) AND $x.either != NONE;
		object::extend(object::extend($e, object::from_entries(object::entries($h.now).filter(|$x| !$open($x[1])))),
			{ values_open: object::from_entries(object::entries($h.now).filter(|$x| $open($x[1]))), values_elsewhere: IF $h.elsewhere = {} { NONE } ELSE { fn::internal::words($h.elsewhere) } })
	}) };
	LET $asked = $c.environment != NONE OR $c.release != NONE OR $c.actor != NONE OR $c.settings != NONE;
	LET $shown = IF $asked AND $fits.any(|$e| $e.s.level = 1) AND $fits.any(|$e| $e.s.level = 0) {
		array::flatten((SELECT VALUE fn::internal::once(e, $c) FROM (SELECT in, out, e FROM (SELECT in, out, $this AS e FROM $fits) GROUP BY in, out)))
	} ELSE { $fits };
	{ shown: (SELECT * FROM $shown ORDER BY from, to), left_out: $all.len() - $fits.len(), outside: array::complement($all.id, $fits.id) }
} COMMENT "The relationships that may be shown in the context, in a fixed order, and which were left out.";

DEFINE FUNCTION OVERWRITE fn::internal::names($links: object, $end: string) -> array<string> {
	array::distinct($links.shown.map(|$e| $e[$end] + (IF $e.s.level = 0 { '' } ELSE { ' (' + $e.s.status + ')' })))
} COMMENT "Only the names at one end of relationships, from or to. A status other than known follows in brackets.";

DEFINE FUNCTION OVERWRITE fn::internal::link($e: object, $c: object) -> object {
	object::extend(object::extend(fn::internal::present(object::extend($e, $e.values_open ?? {}), $claimable_values[record::tb($e.id)] ?? []), { elsewhere: $e.elsewhere, values_elsewhere: $e.values_elsewhere }), fn::internal::mark($e.id, $e.s, $c))
} COMMENT "The values and status of one relationship that fn::internal::links returned.";

DEFINE FUNCTION OVERWRITE fn::internal::notes($records: array, $c: object) -> array {
	LET $about = (SELECT in, out FROM $records<-about).map(|$x| {
		LET $n = SELECT * FROM ONLY $x.in;
		fn::internal::compact({ kind: record::tb($x.in), id: $x.in, name: $n.name ?? $n.question, about: fn::internal::label($x.out), text: $n.result ?? $n.rationale ?? $n.impact, status: $n.status })
	});
	LET $absent = (SELECT in, out FROM $records<-covers WHERE in.missing != NONE AND in.standing IN ['active', 'disputed']).map(|$x| object::extend($x, fn::internal::applies($x.in, $c))).filter(|$x| $x.level < 5).map(|$x|
		{ kind: 'stated absence', id: $x.in, about: fn::internal::label($x.out), text: fn::internal::label($x.in.missing), examined: $x.in.examined, status: $x.in.standing, basis: $x.in.basis, applies: fn::internal::where_seen([$x.in], $c) });
	array::distinct(array::concat($absent, $about))
} COMMENT "Probes, leads and findings about these records, and what is stated to be missing there.";

-- one request

DEFINE FUNCTION OVERWRITE fn::internal::open($view: string, $request: option<view_request>, $parts: array<string>, $records: array, $sizes: option<array<int>>) -> object {
	LET $r = $request ?? {};
	LET $refuse = |$text: string, $alternatives: array| { problem: fn::internal::compact({ view: $view, problem: $text, alternatives: $alternatives }) };
	LET $wrong = array::complement(array::union($r.parts ?? [], object::keys($r.continue ?? {})), $parts);
	IF $wrong.len() > 0 { RETURN $refuse($view + ' has no part ' + $wrong.join(', '), $parts) };
	-- the application: from the scope, from a record, or the only one
	LET $scope = IF $r.scope = NONE { [] } ELSE { fn::internal::find($r.scope, ['mapping_scope'], NONE, NONE) };
	IF $r.scope != NONE AND $scope.len() != 1 { RETURN $refuse('The mapping scope ' + <string> $r.scope + (IF $scope.len() = 0 { ' is not recorded' } ELSE { ' fits several records' }), (SELECT VALUE id FROM type::table('mapping_scope'))) };
	LET $given = array::first($records.filter(|$x| type::is_record($x[0]) AND $x[0].application != NONE));
	LET $applications = SELECT VALUE id FROM type::table('application');
	LET $application = $scope[0].application ?? $given[0].application ?? (IF $applications.len() = 1 { $applications[0] } ELSE { NONE });
	IF $application = NONE { RETURN $refuse('The database holds ' + <string> $applications.len() + ' applications. Name a mapping scope', (SELECT VALUE id FROM type::table('mapping_scope'))) };
	-- what is missing depends on the mapping scope. If there are several, the request names the one that counts
	LET $scopes = IF $r.scope != NONE { $scope } ELSE { SELECT VALUE id FROM type::table('mapping_scope') WHERE application = $application };
	LET $names = array::sort($scopes.map(|$x| fn::internal::label($x)));
	IF $scopes.len() > 1 AND $view = 'list_mapping_gaps' { RETURN $refuse('The application has several mapping scopes. Name the one that counts', $names) };
	-- a continued request returns only the lists that it continues
	LET $wanted = $r.parts ?? (IF ($r.continue ?? {}) = {} { $parts } ELSE { object::keys($r.continue) });
	LET $undecided = IF $scopes.len() > 1 { array::intersect($wanted, ['checklist', 'gaps']) } ELSE { [] };
	-- a record that belongs to one environment names it
	LET $environment = IF $r.context.environment = NONE { NONE } ELSE { fn::internal::find($r.context.environment, ['environment'], $application, NONE)[0] };
	LET $first = $records.map(|$x| IF $x[0] = NONE { [] } ELSE { fn::internal::find($x[0], $x[1], $application, $environment) });
	LET $implied = $first.filter(|$x| $x.len() = 1).map(|$x| {
		LET $t = record::tb($x[0]);
		IF $t IN ['object', 'identity'] { RETURN { environment: $x[0].environment, how: 'the ' + $t } };
		IF $t = 'host' { LET $e = array::distinct($x[0]<-served_by.environment); RETURN IF $e.len() = 1 { { environment: $e[0], how: 'the host' } } ELSE { NONE } };
		IF $t = 'interaction_occurrence' { RETURN IF type::is_record($x[0].context.environment) { { environment: $x[0].context.environment, release: IF type::is_record($x[0].context.release) { $x[0].context.release } ELSE { NONE }, how: 'the captured request' } } ELSE { NONE } };
		NONE
	}).find(|$x| $x != NONE);
	LET $c = fn::internal::context($application, $r.context, $implied);
	IF $c.problem != NONE { RETURN $refuse($c.problem, $c.alternatives) };
	LET $found = array::sequence(0, $records.len()).map(|$i| IF $first[$i].len() < 2 OR $c.environment = $environment { $first[$i] } ELSE { fn::internal::find($records[$i][0], $records[$i][1], $application, $c.environment) });
	LET $bad = array::sequence(0, $records.len()).find(|$i| $records[$i][0] != NONE AND $found[$i].len() != 1);
	IF $bad != NONE {
		LET $what = <string> $records[$bad][0];
		IF $found[$bad].len() > 1 { RETURN $refuse($what + ' fits several records. Name one of them', $found[$bad].map(|$x| fn::internal::label($x))) };
		RETURN $refuse('Nothing is recorded as ' + $what + '. ' + (IF $records[$bad][1] CONTAINS 'object' { fn::internal::nearest_object($records[$bad][0], $application) } ELSE { 'Use search_map to find it.' }), [])
	};
	LET $kind = array::sequence(0, $records.len()).find(|$i| $records[$i][0] != NONE AND $records[$i][1] != [] AND record::tb($found[$i][0]) NOT IN $records[$i][1]);
	IF $kind != NONE { RETURN $refuse(<string> $records[$kind][0] + ' is a ' + record::tb($found[$kind][0]) + '. ' + $view + ' needs ' + $records[$kind][1].join(' or '), []) };
	LET $most = $sizes[1] ?? 100;
	LET $size = $r.records ?? $sizes[0] ?? 25;
	{
		view: $view, application: $application, scope: IF $scopes.len() = 1 { $scopes[0] } ELSE { NONE },
		records: $found.map(|$x| $x[0]), context: $c, continue: $r.continue ?? {}, size: math::max([1, math::min([$size, $most])]),
		limited: IF $size <= $most AND $undecided.len() = 0 { NONE } ELSE {
			array::concat(IF $size > $most { ['records: ' + <string> $most + ' is the maximum'] } ELSE { [] }, IF $undecided.len() > 0 { [$undecided.join(' and ') + ': the application has several mapping scopes. Name the one that counts: ' + $names.join(', ')] } ELSE { [] }).join('; ')
		},
		parts: array::complement($wanted, $undecided)
	}
} COMMENT "Checks a request and finds the records and the context. problem says why it cannot be answered.";

DEFINE FUNCTION OVERWRITE fn::internal::nearest_object($what: any, $application: record<application>) -> string {
	LET $words = (<string> $what).split(' ');
	LET $type = SELECT VALUE id FROM type::table('domain_type') WHERE application = $application AND $words[0] IN [slug, key];
	IF $type.len() = 0 { RETURN 'An object is named by its domain type and reference, such as task 5. Recorded domain types: ' + (SELECT VALUE slug FROM type::table('domain_type') WHERE application = $application ORDER BY slug).join(', ') };
	LET $path = array::slice($words, 1).join(' ').split(' (')[0].split('/');
	LET $all = SELECT id, references FROM type::table('object') WHERE domain_type = $type[0];
	LET $part = array::sequence(1, $path.len()).map(|$n| array::slice($path, 0, $path.len() - $n).join('/')).find(|$p| $p != '' AND $all.any(|$o| $o.references.value CONTAINS $p));
	IF $part = NONE { RETURN 'Use search_map to find it.' };
	$all.filter(|$o| $o.references.value CONTAINS $part).map(|$o| {
		LET $ref = $o.references.find(|$x| $x.value = $part);
		$part + (IF $ref.until = NONE { ' belongs' } ELSE { ' belonged' }) + ' to ' + fn::internal::label($o.id) + (IF $ref.until = NONE { '' } ELSE { ' until ' + fn::internal::time($ref.until) })
	}).join('; ')
} COMMENT "For a path that is not recorded: its longest recorded beginning and to which object that belongs. For an unknown domain type: those that are recorded.";

DEFINE FUNCTION OVERWRITE fn::internal::page($v: object, $group: string, $list: array) -> object {
	LET $stamp = crypto::md5(<string> $list).slice(0, 8);
	LET $from = $v.continue[$group].from ?? 0;
	LET $to = $from + $v.size;
	fn::internal::compact({
		items: array::slice($list, $from, $to), paged: true, more: IF $to < $list.len() { { from: $to, total: $list.len(), list: $stamp } } ELSE { NONE },
		changed: IF $v.continue[$group].list != NONE AND $v.continue[$group].list != $stamp { true } ELSE { NONE }
	})
} COMMENT "One page of a list. more is what continues it.";

DEFINE FUNCTION OVERWRITE fn::internal::answer($v: object, $line: object, $parts: object, $left_out: int) -> object {
	LET $entries = object::entries($parts);
	LET $is_page = |$x| type::is_object($x) AND $x.paged = true;
	LET $content = fn::internal::compact(object::from_entries($entries.map(|$e| [$e[0], IF $is_page($e[1]) { $e[1].items } ELSE { $e[1] }])));
	LET $changed = $entries.filter(|$e| $is_page($e[1]) AND $e[1].changed = true).map(|$e| $e[0]);
	-- proposals that nobody has accepted are kept apart from knowledge
	LET $proposed = |$x| type::is_object($x) AND type::is_string($x.status) AND $x.status.starts_with('candidate');
	LET $lists = object::entries($content).filter(|$e| type::is_array($e[1]) AND $e[1].any(|$x| $proposed($x)));
	LET $accepted = fn::internal::compact(object::from_entries($lists.map(|$e| [$e[0], $e[1].filter(|$x| !$proposed($x))])));
	LET $aside = object::from_entries($lists.map(|$e| [$e[0], $e[1].filter(|$x| $proposed($x))]));
	-- what the record itself should say about the application but does not
	LET $silent = IF $line.id = NONE OR $line.record = NONE { [] } ELSE { ($claimable_values[record::tb($line.id)] ?? []).filter(|$n| $line[$n] = NONE AND !$n.ends_with('_note') AND $n NOT IN ['is_default', 'is_shape']) };
	object::extend(object::extend(object::extend($line, object::remove($content, $lists.map(|$e| $e[0]))), $accepted), fn::internal::compact({
		not_accepted: $aside,
		view: $v.view, context: $v.context.shown, nothing_recorded: array::concat($silent, $v.parts.filter(|$p| $content[$p] = NONE)),
		more: object::from_entries($entries.filter(|$e| $is_page($e[1]) AND $e[1].more != NONE).map(|$e| [$e[0], $e[1].more])),
		changed_since: IF $changed.len() = 0 { NONE } ELSE { 'The map changed since the first request, so items can be missing or repeated in: ' + $changed.join(', ') },
		for_other_contexts: IF $left_out = 0 { NONE } ELSE { $left_out }, limited: $v.limited
	}))
} COMMENT "Puts an answer together: the record, the parts about it, the parts for which nothing is recorded, and what continues each list that was cut.";

-- ============================================================================
-- describe_operation, and parts that several views share
-- ============================================================================

DEFINE FUNCTION OVERWRITE fn::internal::subjects($conditions: array) -> array {
	array::distinct(array::flatten(($conditions.filter(|$x| $x != NONE)).map(|$x| $x.map(|$t| $t.subject))).filter(|$x| type::is_record($x)))
} COMMENT "The records that conditions test.";

DEFINE FUNCTION OVERWRITE fn::internal::hosts($site: record<site>, $c: object) -> array<string> {
	-- the hosts of the requested environment, or of those in which the requested release was seen
	LET $ran = IF $c.environment != NONE { [$c.environment] } ELSE IF $c.release != NONE { array::distinct($c.here.map(|$x| $x.environment)) } ELSE { NONE };
	SELECT VALUE fn::internal::label(out) + ' in ' + fn::internal::label(environment) + (IF path = NONE { '' } ELSE { ', below ' + path })
		FROM $site->served_by WHERE $ran = NONE OR environment IN $ran
} COMMENT "The hosts of a site in the context.";

DEFINE FUNCTION OVERWRITE fn::internal::endpoint_line($endpoint: record<endpoint>, $binding: option<record<binds_to>>, $c: object) -> object {
	LET $sign_in = fn::internal::links(array::concat($endpoint->accepts_sign_in, IF $binding = NONE { [] } ELSE { $binding->accepts_sign_in }), $c);
	{ endpoint: fn::internal::label($endpoint), site: fn::internal::label($endpoint.site), hosts: fn::internal::hosts($endpoint.site, $c), sign_in: fn::internal::names($sign_in, 'to') }
} COMMENT "An endpoint with its site, hosts and sign-in methods.";

DEFINE FUNCTION OVERWRITE fn::internal::occurrences($of: record, $c: object) -> object {
	LET $all = SELECT in AS id, in.context AS context, in.origin AS origin, in.observed_at AS at FROM $of<-instance_of;
	LET $here = $all.filter(|$x| $x.context IN $c.here);
	LET $rows = $here.map(|$x| {
		actor: fn::internal::label($x.context.identity), origin: $x.origin,
		outcome: ($x.id->resulted_in.out).filter(|$y| $y.operation = $of).map(|$y| fn::internal::label($y)).join(', ')
	});
	fn::internal::compact({
		recorded: $here.len(), last_seen: time::max(array::filter($here.at, |$x| $x != NONE)), recorded_in_other_contexts: IF $all.len() = $here.len() { NONE } ELSE { $all.len() - $here.len() },
		by: (SELECT actor, origin, outcome, count() AS times FROM $rows GROUP BY actor, origin, outcome ORDER BY actor, origin, outcome).map(|$x| IF $x.outcome = '' { object::remove($x, 'outcome') } ELSE { $x }),
		examples: (SELECT id, at FROM $here ORDER BY at DESC LIMIT 3).id
	})
} COMMENT "What was recorded of an operation or event: how often, by whom, and with what outcome.";

DEFINE FUNCTION OVERWRITE fn::internal::permissions($operation: record<operation>, $c: object) -> object {
	LET $all = (SELECT id, role, operation, effect, reach, limited_by, fn::internal::status(id, $c) AS s FROM $operation<~permission).filter(|$x| $x.s.level != 9);
	LET $shown = $all.filter(|$x| $x.s.level < 5).map(|$x| {
		-- an inferred permission can rest on requests of another operation only
		LET $tried = IF $x.s.basis != 'inferred' { [] } ELSE { array::distinct(array::flatten($x.s.claims.map(|$q| $q->supported_by->interaction_occurrence->instance_of->operation))) };
		object::extend(fn::internal::compact({
			record: fn::internal::label($x.id), role: fn::internal::label($x.role), effect: $x.effect, reach: $x.reach, limited_by: fn::internal::label($x.limited_by), limit: fn::internal::one_here($x.limited_by, 'statement', $c) ?? $x.limited_by.name,
			inferred_only_from: IF $tried CONTAINS $operation { NONE } ELSE { $tried.map(|$y| fn::internal::label($y)) }
		}), fn::internal::mark($x.id, $x.s, $c))
	});
	{ shown: (SELECT * FROM $shown ORDER BY role, effect), left_out: $all.len() - $shown.len() }
} COMMENT "The expected permissions for an operation.";

DEFINE FUNCTION OVERWRITE fn::internal::started_by($operation: record<operation>, $c: object) -> object {
	LET $invokes = fn::internal::links($operation<-invokes, $c);
	-- a change without a user action, such as loading, starts it if it has one of its outcomes
	LET $outcomes = $operation<~outcome;
	LET $changes = fn::internal::links((SELECT VALUE id FROM type::table('leads_to') WHERE outcome IN $outcomes AND !(type::is_record(cause) AND record::tb(cause) = 'action')), $c);
	LET $direct = $invokes.shown.map(|$e| object::extend({ by: $e.from, kind: record::tb($e.in) }, fn::internal::link($e, $c)));
	{
		shown: array::concat($direct, ($changes.shown.map(|$e| object::extend({ by: IF type::is_record($e.cause) { fn::internal::label($e.cause) } ELSE { $e.from }, kind: IF type::is_record($e.cause) { 'event' } ELSE { $e.cause } }, object::remove(fn::internal::link($e, $c), 'cause')))).filter(|$x| $x.by NOT IN $direct.by)),
		left_out: $invokes.left_out + $changes.left_out
	}
} COMMENT "What starts an operation.";

DEFINE FUNCTION OVERWRITE fn::internal::types_here($f: record<field>, $types: array<string>, $c: object) -> object {
	LET $claims = SELECT in AS claim, values FROM $f<-covers WHERE differs = NONE AND in.missing = NONE AND in.standing IN ['active', 'disputed'];
	-- only if claims name single types can the types depend on the context
	IF !$claims.any(|$x| $x.values != 'all' AND $x.values.any(|$y| $y.starts_with('types/'))) { RETURN { types: $types } };
	LET $said = array::flatten($claims.map(|$x| {
		LET $named = IF $x.values = 'all' OR $x.values CONTAINS 'types' { $types } ELSE { $x.values.filter(|$y| $y.starts_with('types/')).map(|$y| $y.slice(6)) };
		IF $named.len() = 0 { [] } ELSE { LET $level = fn::internal::applies($x.claim, $c).level; $named.map(|$y| { type: $y, claim: $x.claim, level: $level }) }
	}));
	LET $here = $said.filter(|$x| $x.level = 0);
	LET $asked = $c.shown.left_out.len() < 4;
	IF $said.len() = 0 OR ($here.len() = $said.len() AND $asked) { RETURN { types: $types } };
	IF !$asked OR $here.len() = 0 { RETURN { types: $types, types_seen: $said.map(|$x| { type: $x.type, where: fn::internal::where_seen([$x.claim], $c) }) } };
	{ types: array::distinct($here.type), types_elsewhere: $said.filter(|$x| $x.level = 1 AND $x.type NOT IN $here.type).map(|$x| { type: $x.type, where: fn::internal::where_seen([$x.claim], $c) }) }
} COMMENT "The types of a field in the context, and those that were seen only elsewhere.";

DEFINE FUNCTION OVERWRITE fn::internal::field_line($f: record<field>, $c: object, $o: object) -> object {
	LET $s = fn::internal::status($f, $c);
	LET $x = fn::internal::values($f, $c);
	LET $raw = fn::internal::here($f, $c);
	LET $means = fn::internal::links($f->field_represents, $c);
	LET $sources = IF $o.input { fn::internal::links($f<-supplies_field, $c) } ELSE { { shown: [], left_out: 0 } };
	LET $uses = IF $o.input { { shown: [], left_out: 0 } } ELSE { fn::internal::links($f->supplies_field, $c) };
	LET $shape = fn::internal::links($f->uses_shape, $c);
	-- what holds for this operation alone; if that depends on an unknown context, all of it is shown
	LET $mine = |$list: any, $of: string| IF type::is_object($list) { { either: $list.either.map(|$z| { value: ($z.value ?? []).find(|$y| $y.operation = $o.operation)[$of], where: $z.where }).filter(|$z| $z.value != NONE) } } ELSE { ($list ?? []).find(|$y| $y.operation = $o.operation)[$of] };
	LET $own = $mine($raw.requirement_by_operation, 'requirement');
	LET $fixed = $mine($raw.fixed_by_operation, 'value');
	LET $count = $o.sent[<string> $f];
	fn::internal::compact(object::extend(object::extend(object::remove($x, IF $o.operation = NONE { [] } ELSE { ['requirement_by_operation', 'fixed_by_operation'] }), IF type::is_object($raw.types) { {} } ELSE { fn::internal::types_here($f, $raw.types ?? [], $c) }), object::extend({
		field: fn::internal::label($f), id: $f, name: $raw.name, at: $raw.place + '/' + $raw.path,
		requirement: IF $o.input { $own ?? $x.requirement ?? 'unknown' } ELSE { $x.requirement }, tested_by_selector: IF $o.selected_by CONTAINS $f { true } ELSE { NONE },
		fixed_value: $fixed ?? $x.fixed_value,
		represents: $means.shown.map(|$e| object::extend(fn::internal::compact({ record: $e.to, elsewhere: $e.elsewhere, role: IF $e.end = 'in' { $e.out.in_role } ELSE IF $e.end = 'out' { $e.out.out_role } ELSE { NONE } }), fn::internal::present($e, ['condition', 'end', 'within']))),
		value_source: IF $o.input { $x.value_source ?? (IF $sources.shown.len() > 0 { 'another field or control' } ELSE { 'unknown' }) } ELSE { NONE },
		supplied_by: $sources.shown.map(|$e| object::extend({ from: $e.from }, fn::internal::link($e, $c))),
		value_used_in: fn::internal::names($uses, 'to'), shape: array::first(fn::internal::names($shape, 'to')), examples: IF $x.value_source = NONE AND $sources.shown.len() = 0 { $raw.examples } ELSE { NONE },
		sent_in: IF $count = NONE OR $count = $o.requests { NONE } ELSE { <string> $count + ' of ' + <string> $o.requests + ' recorded requests' }
	}, object::remove(fn::internal::mark($f, $s, $c), 'claims'))))
} COMMENT "One contract field: its types, requirement, meaning, and where its value comes from or goes to.";

DEFINE FUNCTION OVERWRITE fn::internal::sent($fields: array, $requests: array) -> object {
	-- a request sent a field if it is evidence for the claim on the field, unless that claim is about the requirement
	LET $marks = SELECT out AS field, in AS claim FROM $fields<-covers WHERE in.standing IN ['active', 'candidate', 'disputed'] AND in.missing = NONE AND (values = 'all' OR !values[0].starts_with('requirement'));
	LET $seen = array::distinct($marks.claim).map(|$q| { claim: $q, requests: array::intersect($q->supported_by->interaction_occurrence, $requests) });
	object::from_entries($fields.map(|$f| {
		LET $q = $marks.filter(|$m| $m.field = $f).claim;
		[<string> $f, array::distinct(array::flatten($seen.filter(|$x| $x.claim IN $q).requests))]
	}))
} COMMENT "Which of these requests sent each field.";

-- describe_operation

DEFINE FUNCTION OVERWRITE fn::describe_operation($operation: string | record<operation | event>, $request: option<view_request>) -> object {
	LET $v = fn::internal::open('describe_operation', $request, ['effects', 'bindings', 'input_fields', 'response_fields', 'outcomes', 'started_by', 'features', 'permissions', 'rules', 'raised_by', 'interface_changes', 'workflow_steps', 'occurrences', 'gaps', 'notes'], [[$operation, ['operation', 'event']]]);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $c = $v.context;
	LET $o = $v.records[0];
	IF record::tb($o) = 'event' { RETURN fn::internal::describe_event($v, $o) };
	LET $want = |$part: string| $v.parts CONTAINS $part;
	LET $binds = fn::internal::links($o->binds_to, $c);
	LET $ways = $binds.shown.map(|$b| {
		bind: $b, accepts: fn::internal::links(array::concat($b.out->accepts_contract, $b.id->accepts_contract), $c), returns: fn::internal::links(array::concat($b.out->returns_contract, $b.id->returns_contract), $c)
	});
	LET $effects = fn::internal::links($o->concerns_object, $c);
	LET $rules = fn::internal::links($o->governed_by, $c);
	LET $permissions = IF $want('permissions') { fn::internal::permissions($o, $c) } ELSE { { shown: [], left_out: 0 } };
	LET $started = IF $want('started_by') { fn::internal::started_by($o, $c) } ELSE { { shown: [], left_out: 0 } };
	LET $inputs = IF $want('input_fields') { fn::internal::input_fields($v, $o, $ways) } ELSE { {} };
	LET $outputs = IF $want('response_fields') { fn::internal::response_fields($v, $ways) } ELSE { {} };
	fn::internal::answer(object::extend($v, { parts: array::complement($v.parts, ['raised_by', 'interface_changes', 'workflow_steps']) }), fn::internal::line($o, $c), {
		effects: IF $want('effects') { $effects.shown.map(|$e| object::extend({ on: $e.to }, fn::internal::link($e, $c))) } ELSE { NONE },
		bindings: IF $want('bindings') { $ways.map(|$w| object::extend(object::extend(fn::internal::endpoint_line($w.bind.out, $w.bind.id, $c), fn::internal::link($w.bind, $c)), fn::internal::compact({
			accepts: $w.accepts.shown.map(|$e| fn::internal::compact({ contract: $e.to, representation: $e.representation, shared_by_every_operation_here: IF record::tb($e.in) = 'endpoint' { true } ELSE { NONE } })),
			results: $w.returns.shown.map(|$e| object::extend({ contract: $e.to }, fn::internal::present($e, ['recognized_by', 'outcome'])))
		}))) } ELSE { NONE },
		input_fields: $inputs.fields, never_sent_by_this_operation: $inputs.never_sent, input_note: $inputs.note,
		response_fields: $outputs.fields, other_response_fields: $outputs.others,
		outcomes: IF $want('outcomes') { ($o<~outcome).filter(|$x| fn::internal::may_show($x, $c)).map(|$x| object::extend(fn::internal::line($x, $c), fn::internal::compact({
			triggers: fn::internal::links($x->triggers_transition, $c).shown.map(|$e| object::extend({ transition: $e.to }, fn::internal::link($e, $c))),
			raises: fn::internal::links($x->raises, $c).shown.map(|$e| object::extend({ event: $e.to }, fn::internal::link($e, $c))),
			shown_as: array::sort(fn::internal::names(fn::internal::links((SELECT VALUE id FROM type::table('leads_to') WHERE outcome = $x), $c), 'to'))
		}))) } ELSE { NONE },
		started_by: $started.shown, features: IF $want('features') { fn::internal::names(fn::internal::links($o<-exposes_operation, $c), 'from') } ELSE { NONE }, permissions: $permissions.shown,
		rules: IF $want('rules') { $rules.shown.map(|$e| fn::internal::line($e.out, $c)) } ELSE { NONE },
		occurrences: IF $want('occurrences') { fn::internal::occurrences($o, $c) } ELSE { NONE },
		gaps: IF $want('gaps') { fn::internal::gap_page($v, fn::internal::own_records($o, $c)) } ELSE { NONE },
		notes: IF $want('notes') { fn::internal::notes(array::concat([$o], $binds.shown.out), $c) } ELSE { NONE }
	}, $binds.left_out + $effects.left_out + $rules.left_out + $permissions.left_out + $started.left_out + math::sum($ways.map(|$w| $w.accepts.left_out + $w.returns.left_out)))
} COMMENT "An operation or event: what it is for, how requests reach it, what it takes and returns, what starts it, what follows, and who may use it.";

DEFINE FUNCTION OVERWRITE fn::internal::input_fields($v: object, $o: record<operation>, $ways: array) -> object {
	LET $c = $v.context;
	-- ordinary requests of the operation, in this context if there are any
	LET $all = SELECT in AS id, in.context AS context, in.endpoint AS endpoint FROM $o<-instance_of WHERE in.origin = 'normal';
	LET $here = $all.filter(|$x| $x.context IN $c.here);
	LET $requests = IF $here.len() > 0 { $here } ELSE { $all };
	LET $contracts = array::distinct(array::flatten($ways.map(|$w| $w.accepts.shown.out)));
	LET $fields = $contracts<~field;
	LET $sent = fn::internal::sent($fields, $requests.id);
	-- a field that every selector of the operation tests shows how the map recognizes the operation, not what the server requires
	LET $tests = ($ways.map(|$w| array::filter($w.bind.selector ?? [], |$t| $t.comparison NOT IN ['is not', 'is absent']))).map(|$x| fn::internal::subjects([$x]));
	LET $selected = IF $tests.len() = 0 { [] } ELSE { $tests.fold($tests[0], |$a, $x| array::intersect($a, $x)) };
	LET $conditions = fn::internal::subjects(array::flatten($ways.map(|$w| array::concat([$w.bind.selector], $w.returns.shown.recognized_by))));
	LET $rows = $contracts.map(|$contract| {
		LET $mine = $contract<~field;
		LET $by = $ways.filter(|$w| $w.accepts.shown.out CONTAINS $contract);
		LET $at = $requests.filter(|$r| $by.bind.out CONTAINS $r.endpoint).id;
		-- if the operation is sent in several forms to one endpoint, only the requests in this form count
		LET $forms = $ways.filter(|$w| $by.bind.out CONTAINS $w.bind.out);
		LET $filled = array::distinct(array::flatten($mine.map(|$f| $sent[<string> $f])));
		LET $of = IF $forms.len() > 1 AND array::distinct($forms.map(|$w| array::sort($w.accepts.shown.out))).len() > 1 { array::intersect($at, $filled) } ELSE { $at };
		$mine.map(|$f| { field: $f, contract: $contract, requests: $of.len(), sent: array::intersect($sent[<string> $f], $of).len(), tested: $conditions CONTAINS $f, place: $f.place, key: $f.key, requirement: $f.requirement_by_operation[WHERE operation = $o][0].requirement ?? $f.requirement })
	}).flatten();
	LET $visible = $rows.filter(|$x| fn::internal::may_show($x.field, $c));
	-- of a contract that operations share, a field that this one never sent is only named
	LET $never = $visible.filter(|$x| $x.requests > 0 AND $x.sent = 0 AND $x.requirement = NONE AND $selected CONTAINSNOT $x.field);
	LET $list = SELECT * FROM $visible WHERE field NOT IN $never.field ORDER BY tested DESC, place, key;
	LET $page = fn::internal::page($v, 'input_fields', $list);
	{
		fields: object::extend($page, { items: ($page.items ?? []).map(|$x| fn::internal::field_line($x.field, $c, { input: true, operation: $o, selected_by: $selected, requests: $x.requests, sent: IF $x.requests = 0 { {} } ELSE { object::from_entries([[<string> $x.field, $x.sent]]) } })) }),
		never_sent: $never.key,
		note: IF $requests.len() = 0 AND $visible.any(|$x| $x.place NOT IN ['path', 'host']) { 'No ordinary request of this operation is recorded, so it is not known which of these fields it sends.' } ELSE { NONE }
	}
} COMMENT "The input fields of an operation. Those that a selector or result tests come first.";

DEFINE FUNCTION OVERWRITE fn::internal::response_fields($v: object, $ways: array) -> object {
	LET $c = $v.context;
	LET $returned = array::distinct(array::flatten($ways.map(|$w| $w.returns.shown.out)));
	LET $accepted = array::distinct(array::flatten($ways.map(|$w| $w.accepts.shown.out)));
	-- shapes of nested objects are followed, each contract once
	LET $contracts = array::distinct(array::concat($returned, fn::internal::shapes($returned, 6), array::flatten($accepted<~field->uses_shape->contract)));
	LET $tested = fn::internal::subjects(array::flatten($ways.map(|$w| $w.returns.shown.recognized_by)));
	LET $all = SELECT id AS field, contract, key, count(->field_represents) + count(->supplies_field) + count(->uses_shape) + (IF meaning = NONE { 0 } ELSE { 1 }) AS uses, $tested CONTAINS id AS tested FROM $contracts<~field;
	LET $list = array::filter((SELECT * FROM $all WHERE uses > 0 OR tested ORDER BY tested DESC, key), |$x| fn::internal::may_show($x.field, $c));
	LET $page = fn::internal::page($v, 'response_fields', $list);
	{
		fields: object::extend($page, { items: ($page.items ?? []).map(|$x| fn::internal::field_line($x.field, $c, { input: false })) }),
		others: object::from_entries((SELECT contract, count() AS n FROM $all WHERE uses = 0 AND !tested GROUP BY contract).map(|$x| [fn::internal::label($x.contract), $x.n]))
	}
} COMMENT "The response fields with a recorded meaning or use, and how many others there are.";

DEFINE FUNCTION OVERWRITE fn::internal::shapes($contracts: array, $depth: int) -> array {
	LET $next = array::complement(array::distinct(array::flatten($contracts<~field->uses_shape->contract)), $contracts);
	IF $next.len() = 0 OR $depth = 0 { [] } ELSE { array::distinct(array::concat($next, fn::internal::shapes(array::concat($contracts, $next), $depth - 1))) }
} COMMENT "The shapes that the fields of contracts use, through several levels.";

DEFINE FUNCTION OVERWRITE fn::internal::describe_event($v: object, $o: record<event>) -> object {
	LET $c = $v.context;
	LET $want = |$part: string| $v.parts CONTAINS $part;
	LET $binds = fn::internal::links($o->binds_to, $c);
	LET $ways = array::concat([{ bind: NONE, accepts: { shown: [], left_out: 0 }, returns: fn::internal::links($o->returns_contract, $c) }], $binds.shown.map(|$b| {
		bind: $b, accepts: { shown: [], left_out: 0 }, returns: fn::internal::links(array::concat($b.out->returns_contract, $b.id->returns_contract), $c)
	}));
	LET $outputs = IF $want('response_fields') { fn::internal::response_fields($v, $ways) } ELSE { {} };
	LET $raised = fn::internal::links($o<-raises, $c);
	LET $changes = fn::internal::links((SELECT VALUE id FROM type::table('leads_to') WHERE cause = $o), $c);
	LET $steps = fn::internal::links(array::concat($o<-step_waits_for, $o<-step_performs), $c);
	fn::internal::answer(object::extend($v, { parts: array::intersect($v.parts, ['bindings', 'response_fields', 'raised_by', 'interface_changes', 'workflow_steps', 'occurrences', 'gaps', 'notes']) }), fn::internal::line($o, $c), {
		bindings: IF $want('bindings') { ($ways.filter(|$w| $w.bind != NONE)).map(|$w| object::extend(object::extend(fn::internal::endpoint_line($w.bind.out, $w.bind.id, $c), fn::internal::link($w.bind, $c)), {
			carries: $w.returns.shown.map(|$e| object::extend({ contract: $e.to }, fn::internal::present($e, ['recognized_by'])))
		})) } ELSE { NONE },
		response_fields: $outputs.fields, other_response_fields: $outputs.others,
		raised_by: IF $want('raised_by') { $raised.shown.map(|$e| object::extend({ record: $e.from }, fn::internal::link($e, $c))) } ELSE { NONE },
		interface_changes: IF $want('interface_changes') { $changes.shown.map(|$e| object::extend({ from: $e.from, to: $e.to }, fn::internal::link($e, $c))) } ELSE { NONE },
		workflow_steps: IF $want('workflow_steps') { fn::internal::names($steps, 'from') } ELSE { NONE },
		occurrences: IF $want('occurrences') { fn::internal::occurrences($o, $c) } ELSE { NONE },
		gaps: IF $want('gaps') { fn::internal::gap_page($v, fn::internal::own_records($o, $c)) } ELSE { NONE },
		notes: IF $want('notes') { fn::internal::notes([$o], $c) } ELSE { NONE }
	}, $binds.left_out + $raised.left_out + $changes.left_out + $steps.left_out)
} COMMENT "An event: where it arrives, what it carries, what raises it, and what follows.";

-- ============================================================================
-- describe_feature and describe_state, with the actions and changes in the interface
-- ============================================================================

DEFINE FUNCTION OVERWRITE fn::internal::changes($edges: array, $c: object) -> object {
	LET $links = fn::internal::links($edges, $c);
	LET $rows = $links.shown.map(|$e| object::extend(object::extend({ id: $e.id, from: $e.from, to: $e.to }, fn::internal::link($e, $c)), {
		cause_kind: IF type::is_record($e.cause) { record::tb($e.cause) } ELSE { $e.cause }
	}));
	{ shown: (SELECT * FROM $rows ORDER BY cause, to), left_out: $links.left_out }
} COMMENT "Changes from one state to another, with their cause, outcome and condition.";

DEFINE FUNCTION OVERWRITE fn::internal::fits_screen($condition: option<condition>, $screen: option<record<screen>>) -> bool {
	$screen = NONE OR ($condition ?? []).all(|$t| !type::is_record($t.subject) OR record::tb($t.subject) != 'screen' OR ($t.subject = $screen) = ($t.comparison = 'is present'))
} COMMENT "Tests on the current screen are the only ones that a view evaluates.";

DEFINE FUNCTION OVERWRITE fn::internal::action_line($action: record<action>, $changes: array, $c: object) -> object {
	LET $offered = fn::internal::links($action<-offers, $c);
	LET $controls = fn::internal::links($action->uses_control, $c);
	LET $results = fn::internal::changes($changes.filter(|$x| $x.cause = $action).map(|$x| $x.id), $c);
	LET $operations = fn::internal::links($action->invokes, $c);
	object::extend(fn::internal::line($action, $c), fn::internal::compact({
		offered_in: $offered.shown.map(|$e| object::extend({ at: $e.from }, object::remove(fn::internal::link($e, $c), 'claims'))),
		controls: $controls.shown.map(|$e| fn::internal::compact({ control: $e.to + (IF $e.s.level = 0 { '' } ELSE { ' (' + $e.s.status + ')' }), label: fn::internal::one_here($e.out, 'label', $c), role: $e.role })),
		results: IF $results.shown.len() = 0 { 'unknown' } ELSE { $results.shown.map(|$x| object::remove($x, ['cause', 'cause_kind'])) },
		operations: $operations.shown.map(|$e| object::extend({ operation: $e.to }, fn::internal::link($e, $c)))
	}))
} COMMENT "A user action: where it is offered, with which controls, where it leads, and what it starts.";

DEFINE FUNCTION OVERWRITE fn::internal::changes_of($application: record<application>) -> array {
	SELECT id, in, out, cause, outcome, condition FROM type::table('leads_to') WHERE application = $application
} COMMENT "All recorded changes between states, for looking them up by cause or outcome.";

-- describe_feature

DEFINE FUNCTION OVERWRITE fn::describe_feature($feature: string | record<feature>, $request: option<view_request>) -> object {
	LET $v = fn::internal::open('describe_feature', $request, ['part_of', 'contains', 'domain', 'entry_states', 'entry_operations', 'screens', 'actions', 'operations', 'changes_without_action', 'rules', 'permissions', 'workflows', 'completion', 'checklist', 'gaps', 'notes'], [[$feature, ['feature']]]);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $c = $v.context;
	LET $f = $v.records[0];
	LET $want = |$part: string| $v.parts CONTAINS $part;
	LET $changes = fn::internal::changes_of($v.application);
	LET $screens = fn::internal::links($f->has_screen, $c);
	LET $actions = fn::internal::links($f->has_action, $c);
	LET $operations = fn::internal::links($f->exposes_operation, $c);
	LET $domain = fn::internal::links($f->concerns_domain, $c);
	LET $entry = fn::internal::links($f->entry_state, $c);
	LET $workflows = fn::internal::links($f<-realizes, $c);
	LET $rules = fn::internal::links(array::concat($f->governed_by, $operations.shown.out->governed_by), $c);
	LET $areas = $screens.shown.map(|$e| { screen: $e.out, areas: fn::internal::links($e.out->includes_area, $c) });
	LET $places = array::distinct(array::concat(array::flatten($screens.shown.out<~(ui_state FIELD parent)), array::flatten($areas.map(|$x| $x.areas.shown.out)), array::flatten($areas.map(|$x| array::flatten($x.areas.shown.out<~(ui_state FIELD parent))))));
	LET $automatic = IF $want('changes_without_action') { fn::internal::changes($changes.filter(|$x| $x.in IN $places AND !(type::is_record($x.cause) AND record::tb($x.cause) = 'action')).map(|$x| $x.id), $c) } ELSE { { shown: [], left_out: 0 } };
	LET $permissions = IF $want('permissions') { $operations.shown.map(|$e| { operation: $e.to, all: fn::internal::permissions($e.out, $c) }) } ELSE { [] };
	LET $family = IF $want('gaps') OR $want('notes') { fn::internal::family($f, $c) } ELSE { [] };
	LET $action_page = fn::internal::page($v, 'actions', IF $want('actions') { $actions.shown.out } ELSE { [] });
	LET $operation_page = fn::internal::page($v, 'operations', IF $want('operations') { $operations.shown.map(|$e| { operation: $e.out, link: $e.id, role: $e.role }) } ELSE { [] });
	fn::internal::answer($v, fn::internal::line($f, $c), {
		part_of: IF $want('part_of') { fn::internal::names(fn::internal::links($f->part_of_feature, $c), 'to') } ELSE { NONE },
		contains: IF $want('contains') { fn::internal::names(fn::internal::links($f<-part_of_feature, $c), 'from') } ELSE { NONE },
		domain: IF $want('domain') { $domain.shown.map(|$e| object::extend(fn::internal::line($e.out, $c), fn::internal::compact({
			properties: ($e.out<~property).filter(|$x| fn::internal::may_show($x, $c)).map(|$x| fn::internal::label($x)),
			associations: (array::distinct(array::concat($e.out->association, $e.out<-association))).filter(|$x| fn::internal::may_show($x, $c)).map(|$x| fn::internal::label($x))
		}))) } ELSE { NONE },
		entry_states: IF $want('entry_states') { $entry.shown.map(|$e| fn::internal::line($e.out, $c)) } ELSE { NONE },
		entry_operations: IF $want('entry_operations') { ($operations.shown.filter(|$e| $e.role = 'entry')).map(|$e| $e.to) } ELSE { NONE },
		screens: IF $want('screens') { $screens.shown.map(|$e| object::extend(fn::internal::compact({
			screen: $e.to, name: $e.out.name, purpose: $e.out.purpose, addresses: fn::internal::names(fn::internal::links($e.out<-opens, $c), 'from'),
			states: ($e.out<~(ui_state FIELD parent)).filter(|$x| fn::internal::may_show($x, $c)).map(|$x| fn::internal::label($x)), areas: fn::internal::names($areas.find(|$x| $x.screen = $e.out).areas, 'to')
		}), fn::internal::link($e, $c))) } ELSE { NONE },
		actions: object::extend($action_page, { items: ($action_page.items ?? []).map(|$x| fn::internal::action_line($x, $changes, $c)) }),
		operations: object::extend($operation_page, { items: ($operation_page.items ?? []).map(|$x| object::extend(fn::internal::line($x.operation, $c), fn::internal::compact({
			role: $x.role, endpoints: fn::internal::names(fn::internal::links($x.operation->binds_to, $c), 'to'),
			outcomes: ($x.operation<~outcome).filter(|$y| fn::internal::may_show($y, $c)).map(|$y| fn::internal::label($y) + ' (' + ($y.class ?? 'unknown') + ')'),
			effects: fn::internal::links($x.operation->concerns_object, $c).shown.map(|$y| fn::internal::compact({ on: $y.to, effects: $y.effects, status: $y.s.status }))
		}))) }),
		changes_without_action: $automatic.shown,
		rules: IF $want('rules') { array::distinct($rules.shown.out).map(|$x| object::extend(fn::internal::line($x, $c), { governs: array::sort(array::distinct($rules.shown[WHERE out = $x].from)) })) } ELSE { NONE },
		permissions: IF $want('permissions') { fn::internal::page($v, 'permissions', array::flatten($permissions.map(|$x| $x.all.shown.map(|$y| object::extend({ operation: $x.operation }, $y))))) } ELSE { NONE },
		workflows: IF $want('workflows') { $workflows.shown.map(|$e| fn::internal::line($e.in, $c)) } ELSE { NONE },
		-- without a workflow, a change of an object that a success causes shows that the goal was reached
		completion: IF !$want('completion') { NONE } ELSE IF $workflows.shown.len() > 0 { array::filter($workflows.shown.in.completion, |$x| $x != NONE) } ELSE {
			array::flatten(array::flatten($operations.shown.out<~outcome).filter(|$x| $x.class = 'success').map(|$x| fn::internal::links($x->triggers_transition, $c).shown.map(|$y| fn::internal::label($x) + ' means that ' + $y.to + ' happened')))
		},
		checklist: IF $want('checklist') { fn::internal::checklist($f, fn::internal::gap_question($v)) } ELSE { NONE },
		gaps: IF $want('gaps') { fn::internal::gap_page($v, $family) } ELSE { NONE },
		notes: IF $want('notes') { fn::internal::notes($family, $c) } ELSE { NONE }
	}, $screens.left_out + $actions.left_out + $operations.left_out + $domain.left_out + $entry.left_out + $workflows.left_out + $rules.left_out + $automatic.left_out + math::sum($permissions.map(|$x| $x.all.left_out)))
} COMMENT "A feature: its purpose, the domain concepts it concerns, its screens, actions and operations, its rules and permissions, and what is still unknown.";

DEFINE FUNCTION OVERWRITE fn::internal::family($f: record<feature>, $c: object) -> array {
	LET $to = |$edges: array| fn::internal::links($edges, $c).shown.out;
	LET $screens = $to($f->has_screen);
	LET $actions = $to($f->has_action);
	LET $operations = $to($f->exposes_operation);
	LET $binds = fn::internal::links($operations->binds_to, $c).shown;
	LET $contracts = array::distinct(array::flatten(array::concat($binds.out->accepts_contract.out, $binds.id->accepts_contract.out, $binds.out->returns_contract.out, $binds.id->returns_contract.out)));
	-- probes whose requests performed one of the operations belong to it too
	LET $tried = array::filter(array::flatten($operations<-instance_of<-interaction_occurrence), |$x| $x.origin != 'normal');
	LET $probes = array::flatten($tried<-made_request<-probe);
	array::distinct(array::flatten([$f, $screens, $screens<~(ui_state FIELD parent), $actions, $to($actions->uses_control), $operations, $operations<~outcome, $operations<~permission, $to($operations->governed_by), $binds.out, $binds.id, $contracts, $contracts<~field, $probes]))
} COMMENT "The records that belong to a feature: its screens, actions and operations with what belongs to them, and the probes that tried its operations.";

-- describe_state

DEFINE FUNCTION OVERWRITE fn::describe_state($state: string | record<ui_state>, $request: option<view_request>) -> object {
	LET $v = fn::internal::open('describe_state', $request, ['belongs_to', 'addresses', 'presents', 'observations', 'controls', 'actions', 'next_states', 'loads', 'areas', 'gaps', 'notes'], [[$state, ['ui_state']]]);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $c = $v.context;
	LET $u = $v.records[0];
	LET $p = $u.parent;
	LET $want = |$part: string| $v.parts CONTAINS $part;
	-- for a state of an area, what is recorded for the area as a whole holds as well
	LET $from = IF record::tb($p) = 'area' { [$u, $p] } ELSE { [$u] };
	LET $changes = fn::internal::changes_of($v.application);
	LET $opens = fn::internal::links(array::concat($p<-opens, $u<-opens), $c);
	LET $presents = fn::internal::links(array::concat($u->presents, $p->presents), $c);
	LET $offers = fn::internal::links($from->offers, $c);
	LET $loads = fn::internal::links($from->invokes, $c);
	LET $next = fn::internal::changes($changes.filter(|$x| $x.in IN $from).map(|$x| $x.id), $c);
	LET $areas = IF record::tb($p) = 'screen' { fn::internal::links($p->includes_area, $c) } ELSE { { shown: [], left_out: 0 } };
	LET $all = SELECT in AS id, in.context AS context, in.observed_at AS at, in.unchanged_for AS unchanged, in.request_open AS open, in.at_rest AS rest FROM $u<-instance_of;
	LET $here = $all.filter(|$x| $x.context IN $c.here);
	LET $in_state = fn::internal::links($u<-control_in_state, $c);
	LET $used = array::concat(array::flatten($offers.shown.out->uses_control.out), fn::internal::subjects(array::concat([$u.recognized_by], $offers.shown.condition, $next.shown.id.condition)));
	LET $page = fn::internal::page($v, 'controls', IF $want('controls') { SELECT id, in, visible, enabled, required, values_open, values_elsewhere, s, $used CONTAINS in AS used, from FROM $in_state.shown ORDER BY used DESC, from } ELSE { [] });
	LET $load = |$links: object| $links.shown.map(|$e| object::extend({ operation: $e.to }, fn::internal::link($e, $c)));
	fn::internal::answer($v, fn::internal::line($u, $c), {
		belongs_to: IF $want('belongs_to') { fn::internal::label($p) } ELSE { NONE },
		addresses: IF $want('addresses') { $opens.shown.map(|$e| object::extend({ endpoint: $e.from }, fn::internal::link($e, $c))) } ELSE { NONE },
		presents: IF $want('presents') { fn::internal::names($presents, 'to') } ELSE { NONE },
		observations: IF $want('observations') { fn::internal::compact({
			recorded: $here.len(), last_seen: time::max(array::filter($here.at, |$x| $x != NONE)), recorded_in_other_contexts: IF $all.len() = $here.len() { NONE } ELSE { $all.len() - $here.len() },
			seen_at_rest: IF $here.rest CONTAINS true { 'yes' } ELSE IF $here.len() > 0 AND $here.all(|$x| $x.rest = false) { 'no' } ELSE { 'not known' },
			longest_unchanged: array::max(array::filter($here.unchanged, |$x| $x != NONE)), examples: (SELECT id, at FROM $here ORDER BY at DESC LIMIT 3).id
		}) } ELSE { NONE },
		controls: object::extend($page, { items: ($page.items ?? []).map(|$x| object::extend(fn::internal::compact({
			control: fn::internal::label($x.in), label: fn::internal::one_here($x.in, 'label', $c), type: $x.in.control_type,
			shown_in: IF $x.visible != 'sometimes' { NONE } ELSE { <string> array::intersect(array::distinct(array::flatten($x.id<-covers<-claim->supported_by->ui_observation)), $here.id).len() + ' of ' + <string> $here.len() + ' observations' }
		}), fn::internal::link($x, $c))) }),
		actions: IF $want('actions') { array::distinct($offers.shown.out).map(|$x| fn::internal::action_line($x, $changes, $c)) } ELSE { NONE },
		next_states: IF $want('next_states') { $next.shown.map(|$x| object::extend($x, fn::internal::differing_controls($u, $x.id.out, $c))) } ELSE { NONE },
		loads: IF $want('loads') { $load($loads) } ELSE { NONE },
		areas: IF $want('areas') { $areas.shown.map(|$e| {
			LET $opening = ($e.opening ?? []).find(|$x| $x.screen_state = $u).area_states;
			LET $starts = array::concat([$e.out], $opening ?? []);
			LET $more = fn::internal::links($starts->invokes, $c);
			IF $e.usable = false { RETURN fn::internal::compact({ area: $e.to, usable: 'no: it is only visible behind an open dialog', loads: $load($more) }) };
			IF ($opening ?? []).len() = 0 { RETURN { area: $e.to, appears_as: IF $opening = NONE { 'unknown' } ELSE { 'not there when the screen opens' } } };
			fn::internal::compact({
				area: $e.to, appears_as: $opening.map(|$x| fn::internal::label($x)), actions: fn::internal::names(fn::internal::links($starts->offers, $c), 'to'), loads: $load($more),
				next_states: fn::internal::changes($changes.filter(|$x| $x.in IN $starts AND fn::internal::fits_screen($x.condition, $p)).map(|$x| $x.id), $c).shown
			})
		}) } ELSE { NONE },
		gaps: IF $want('gaps') { fn::internal::gap_page($v, array::distinct(array::concat([$u, $p], $offers.shown.out))) } ELSE { NONE },
		notes: IF $want('notes') { fn::internal::notes([$u, $p], $c) } ELSE { NONE }
	}, $opens.left_out + $presents.left_out + $offers.left_out + $loads.left_out + $next.left_out + $areas.left_out + $in_state.left_out)
} COMMENT "A state of a screen or area: how to recognize it, what can be done there, which states follow, and why.";

DEFINE FUNCTION OVERWRITE fn::internal::differing_controls($a: record<ui_state>, $b: record, $c: object) -> object {
	IF $a = $b OR record::tb($b) != 'ui_state' OR $a.parent != $b.parent { RETURN {} };
	LET $of = |$state: record| { LET $all = (SELECT id, in, visible, revisions FROM $state<-control_in_state).map(|$e| IF fn::internal::several($e.id, $e.revisions, $c) { object::extend($e, { visible: fn::internal::here($e.id, $c).visible }) } ELSE { $e }); { always: $all[WHERE visible = 'yes'].in, ever: $all[WHERE visible != 'no'].in } };
	LET $x = $of($a);
	LET $y = $of($b);
	LET $list = |$l: array| { LET $n = array::sort($l.map(|$i| fn::internal::label($i))); IF $n.len() > 10 { array::slice($n, 0, 10).append('and ' + <string> ($n.len() - 10) + ' more') } ELSE { $n } };
	fn::internal::compact({ controls_that_appear: $list(array::complement($y.always, $x.ever)), controls_that_disappear: $list(array::complement($x.always, $y.ever)) })
} COMMENT "The controls that one state of a screen or area always has and another one never has.";

-- ============================================================================
-- describe_domain_type, with what is known about an object over time (section 6)
-- ============================================================================

DEFINE FUNCTION OVERWRITE fn::internal::seen($object: record<object>, $before: option<datetime>) -> array {
	SELECT * FROM (
		SELECT id, in, how, copy_of, states, excluded_states, values, no_container, in.observed_at AS at,
			IF copy_of = NONE { in.observed_at } ELSE IF copy_of = 'unknown' { NONE } ELSE { copy_of } AS counts_at
		FROM $object<-involves
	) WHERE $before = NONE OR (counts_at ?? at) < $before ORDER BY counts_at, at, in
} COMMENT "The observations of an object in the order of the times for which they count, all or those that tell something about the time before a moment. A copy counts for the time at which it was made.";

DEFINE FUNCTION OVERWRITE fn::internal::ends($changes: array, $state: any, $left: array) -> array {
	LET $fit = $changes.filter(|$x| $x.outcome IN $left AND $x.from = $state);
	LET $sure = $fit.filter(|$x| $x.certain);
	IF $sure.len() > 0 { RETURN array::distinct(array::flatten($sure.map(|$x| fn::internal::ends($changes, $x.to, array::complement($left, [$x.outcome]))))) };
	IF $fit.len() = 0 AND $state != 'nothing' AND ($changes.filter(|$x| $x.outcome IN $left AND $x.from != 'nothing')).all(|$x| $x.to = $state) { RETURN [$state] };
	['unknown']
} COMMENT "The states in which triggered transitions can leave an object. Every outcome counts once, in whichever order its changes fit together.";

DEFINE FUNCTION OVERWRITE fn::internal::state_after($changes: array, $state: any, $created: bool, $states: array) -> any {
	LET $all = array::distinct($changes.map(|$x| $x.outcome));
	LET $ends = IF $created { fn::internal::ends($changes, 'nothing', $all) }
		ELSE IF $state != NONE AND $state != 'unknown' { fn::internal::ends($changes, $state, $all) }
		-- an unknown earlier state: every one is tried
		ELSE { array::distinct(array::flatten($states.map(|$s| fn::internal::ends($changes, $s, $all)))) };
	IF $ends.len() = 1 { $ends[0] } ELSE { 'unknown' }
} COMMENT "The state that follows from a request, or unknown.";

DEFINE FUNCTION OVERWRITE fn::internal::history($object: record<object>, $before: option<datetime>, $absent: array) -> object {
	LET $type = $object.domain_type;
	LET $seen = fn::internal::seen($object, $before);
	LET $requests = $seen.filter(|$e| $e.how IN ['created', 'changed'] AND $e.copy_of = NONE AND record::tb($e.in) = 'interaction_occurrence');
	-- the state changes that the outcomes of these requests trigger, each judged in the context of its request
	LET $triggers = $requests.map(|$e| { request: $e.in, context: $e.in.context, all: (SELECT VALUE id FROM $e.in->resulted_in->outcome->triggers_transition WHERE out.domain_type = $type) });
	LET $rated = array::flatten(array::distinct($triggers.map(|$t| $t.context)).map(|$x| {
		LET $c = {
			environment: IF type::is_record($x.environment) { $x.environment } ELSE { NONE }, release: IF type::is_record($x.release) { $x.release } ELSE { NONE }, actor: NONE,
			settings: IF type::is_array($x.settings) { $x.settings } ELSE { NONE }, held: [], derived: ['release'], releases: [], here: [], absent: $absent
		};
		array::distinct(array::flatten(($triggers.filter(|$t| $t.context = $x)).map(|$t| $t.all))).map(|$e| {
			LET $level = fn::internal::status($e, $c).level;
			{ context: $x, trigger: $e, outcome: $e.in, from: $e.out.from_state, to: $e.out.to_state, lifecycle: $e.out.lifecycle, certain: $level = 0 AND $e.condition = NONE AND $e.condition_note = NONE, level: $level }
		})
	})).filter(|$x| $x.level < 5);
	LET $states = IF $rated.len() = 0 { [] } ELSE { SELECT id, lifecycle FROM $type<~state WHERE fn::internal::accepted(id) };
	LET $walk = $seen.fold({ now: {}, trail: [] }, |$w, $e| {
		LET $t = IF $rated.len() = 0 { NONE } ELSE { $triggers.find(|$x| $x.request = $e.in) };
		LET $changes = IF $t = NONE OR $e.how NOT IN ['created', 'changed'] OR $e.copy_of != NONE { [] } ELSE { $rated.filter(|$x| $x.context = $t.context AND $t.all CONTAINS $x.trigger) };
		LET $derived = IF $changes.len() = 0 { [] } ELSE {
			LET $same = SELECT out, how, states, out.domain_type AS type FROM $e.in->involves WHERE copy_of = NONE;
			LET $told = array::flatten(($same.filter(|$x| $x.out = $object)).map(|$x| $x.states)).map(|$s| $s.lifecycle);
			LET $alone = ($same.filter(|$x| $x.how = $e.how AND $x.type = $type)).len() = 1;
			-- if the answer to the request shows the state, that counts instead
			(array::sort(array::distinct($changes.map(|$x| $x.lifecycle))).filter(|$l| $l NOT IN $told)).map(|$l| {
				LET $these = $changes.filter(|$x| $x.lifecycle = $l);
				{
					lifecycle: $l, at: $e.counts_at, occurrence: $e.in, copy: false, changed_by: array::sort(array::distinct($these.map(|$x| fn::internal::label($x.outcome.operation)))),
					state: IF !$alone { 'unknown' } ELSE { fn::internal::state_after($these, $w.now[$l], $e.how = 'created', ($states.filter(|$s| $s.lifecycle = $l)).map(|$s| $s.id)) }
				}
			}).filter(|$x| $x.state != ($w.now[$x.lifecycle] ?? 'unknown') OR ($x.state = 'unknown' AND $w.now[$x.lifecycle] != NONE))
		};
		LET $rows = array::concat($derived, $e.states.map(|$s| { lifecycle: $s.lifecycle, state: $s, at: $e.counts_at, occurrence: $e.in, copy: $e.copy_of != NONE }));
		{ now: object::extend($w.now, object::from_entries($rows.map(|$x| [$x.lifecycle, $x.state]))), trail: array::concat($w.trail, $rows) }
	});
	object::extend(fn::internal::latest($seen, $walk.trail), { deleted_at: fn::internal::deleted_at($object, $before) })
} COMMENT "What was seen of an object, its states in the order of time, its last known states and values, the states ruled out since then, and when it was deleted. A state was seen, or it follows from a request that changed this object alone.";

DEFINE FUNCTION OVERWRITE fn::internal::latest($seen: array, $trail: array) -> object {
	{
		seen: $seen, trail: $trail,
		states: object::from_entries($trail.map(|$x| [$x.lifecycle, $x])),
		values: object::from_entries(array::flatten($seen.filter(|$e| $e.values != NONE).map(|$e| object::entries($e.values).map(|$v| [$v[0], { value: $v[1], at: $e.counts_at, copy: $e.copy_of != NONE }])))),
		ruled_out: object::values(object::from_entries(array::flatten($seen.map(|$e| $e.excluded_states.map(|$s| [<string> $s, { state: $s, at: $e.counts_at, occurrence: $e.in }])))))
	}
} COMMENT "The last known states and values that follow from observations.";

DEFINE FUNCTION OVERWRITE fn::internal::deleted_at($object: record<object>, $before: option<datetime>) -> option<datetime> {
	LET $end = time::max(SELECT VALUE in.observed_at FROM $object<-involves WHERE how = 'deleted' AND copy_of = NONE AND in.observed_at != NONE AND ($before = NONE OR in.observed_at < $before));
	IF $end = NONE { RETURN NONE };
	LET $later = SELECT VALUE id FROM $object<-involves WHERE how IN ['returned', 'created', 'changed', 'shown'] AND copy_of = NONE AND in.observed_at > $end AND ($before = NONE OR in.observed_at < $before) LIMIT 1;
	IF $later.len() = 0 { $end } ELSE { NONE }
} COMMENT "When the object was deleted, if nothing showed it again after that.";

DEFINE FUNCTION OVERWRITE fn::internal::state_words($x: object) -> string {
	LET $name = IF type::is_record($x.state) { fn::internal::label($x.state) } ELSE { 'not known' };
	$name + (IF $x.changed_by != NONE { ' since ' + $x.changed_by.join(' and ') + ' at ' } ELSE IF $x.copy { ', from a copy made at ' } ELSE { ', seen at ' }) + (IF $x.at = NONE { 'an unknown time' } ELSE { fn::internal::time($x.at) })
} COMMENT "The last known state in words.";

DEFINE FUNCTION OVERWRITE fn::internal::state_line($x: object) -> object {
	fn::internal::compact({
		state: fn::internal::label($x.state), since: IF $x.changed_by = NONE { NONE } ELSE { $x.at }, seen_at: IF $x.changed_by = NONE { $x.at ?? 'unknown' } ELSE { NONE },
		changed_by: $x.changed_by, occurrence: $x.occurrence, from_a_copy: IF $x.copy { true } ELSE { NONE }
	})
} COMMENT "A known state with when and how it is known.";

DEFINE FUNCTION OVERWRITE fn::internal::held($e: object) -> option<array> {
	-- a link ends at the latest when one of its objects is deleted
	LET $ends = [$e.held_on, $e.in, $e.out].filter(|$x| type::is_record($x) AND record::tb($x) = 'object').map(|$x| { object: $x, at: fn::internal::deleted_at($x, NONE) }).filter(|$x| $x.at != NONE);
	LET $first = (SELECT * FROM $ends ORDER BY at LIMIT 1)[0];
	LET $periods = $e.periods ?? [];
	IF $periods.len() = 0 AND $first = NONE { RETURN NONE };
	(IF $periods.len() = 0 { [{}] } ELSE { $periods }).map(|$p| fn::internal::compact({
		from: $p.from ?? 'the start', until: $p.until ?? $first.at ?? 'now', ended_by: IF $p.until = NONE AND $first != NONE { 'deletion of ' + fn::internal::label($first.object) } ELSE { NONE }
	}))
} COMMENT "When a role, owner or link held, if this has changed.";

-- describe_domain_type

DEFINE FUNCTION OVERWRITE fn::internal::lines($records: array, $c: object) -> object {
	LET $all = (SELECT id, fn::internal::status(id, $c) AS s, fn::internal::label(id) AS label FROM array::distinct($records)).filter(|$x| $x.s.level != 9);
	LET $shown = $all.filter(|$x| $x.s.level < 5);
	{ shown: (SELECT * FROM $shown ORDER BY label).map(|$x| object::extend(object::extend({ record: $x.label, id: $x.id, name: $x.id.name }, fn::internal::values($x.id, $c)), fn::internal::mark($x.id, $x.s, $c))), left_out: $all.len() - $shown.len() }
} COMMENT "Several records with their values and status, in the order of their names.";

DEFINE FUNCTION OVERWRITE fn::internal::rules_of($r: record, $c: object) -> option<array> {
	LET $links = fn::internal::links($r->governed_by, $c);
	IF $links.shown.len() = 0 { NONE } ELSE { $links.shown.map(|$e| fn::internal::line($e.out, $c)) }
} COMMENT "The rules that govern a record.";

DEFINE FUNCTION OVERWRITE fn::describe_domain_type($type: string | record<domain_type | object>, $request: option<view_request>) -> object {
	LET $of_type = ['properties', 'associations', 'identified_by', 'shown_in', 'lifecycles', 'operations', 'rules', 'objects'];
	LET $of_object = ['states', 'states_ruled_out', 'states_over_time', 'values', 'owners', 'links', 'roles_held_on_it', 'occurrences', 'same_reference'];
	LET $v = fn::internal::open('describe_domain_type', $request, array::concat($of_type, $of_object, ['gaps', 'notes']), [[$type, ['domain_type', 'object']]]);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $c = $v.context;
	LET $t = $v.records[0];
	LET $want = |$part: string| $v.parts CONTAINS $part;
	IF record::tb($t) = 'object' { RETURN fn::internal::describe_object(object::extend($v, { parts: array::complement($v.parts, $of_type) }), $t) };
	LET $properties = IF $want('properties') { fn::internal::lines($t<~property, $c) } ELSE { { shown: [], left_out: 0 } };
	LET $associations = IF $want('associations') { fn::internal::lines(array::concat($t->association, $t<-association), $c) } ELSE { { shown: [], left_out: 0 } };
	LET $states = IF $want('lifecycles') { fn::internal::lines($t<~state, $c) } ELSE { { shown: [], left_out: 0 } };
	LET $transitions = IF $want('lifecycles') { fn::internal::lines($t<~transition, $c) } ELSE { { shown: [], left_out: 0 } };
	LET $operations = fn::internal::links($t<-concerns_object, $c);
	LET $objects = SELECT id, environment FROM $t<~object;
	LET $here = $objects.filter(|$o| $c.environment = NONE OR $o.environment = $c.environment);
	LET $page = fn::internal::page($v, 'objects', IF $want('objects') { array::sort($here.id) } ELSE { [] });
	LET $means = |$x: record| fn::internal::names(fn::internal::links($x<-field_represents, $c), 'from');
	fn::internal::answer(object::extend($v, { parts: array::complement($v.parts, $of_object) }), fn::internal::line($t, $c), {
		properties: $properties.shown.map(|$x| object::extend($x, fn::internal::compact({
			controls: fn::internal::names(fn::internal::links($x.id<-represents_property, $c), 'from'), fields: $means($x.id), rules: fn::internal::rules_of($x.id, $c)
		}))),
		associations: $associations.shown.map(|$x| object::extend($x, fn::internal::compact({
			in: fn::internal::label($x.id.in), out: fn::internal::label($x.id.out),
			fields: fn::internal::links($x.id<-field_represents, $c).shown.map(|$e| { field: $e.from, names: IF $e.end = 'in' { $x.in_role ?? fn::internal::label($x.id.in) } ELSE { $x.out_role ?? fn::internal::label($x.id.out) } })
		}))),
		identified_by: IF $want('identified_by') { $means($t) } ELSE { NONE },
		shown_in: IF $want('shown_in') { fn::internal::names(fn::internal::links(array::concat($t<-presents, array::flatten($t<~state<-presents)), $c), 'from') } ELSE { NONE },
		lifecycles: array::sort(array::distinct(array::concat($states.shown.map(|$x| $x.id.lifecycle), $transitions.shown.map(|$x| $x.id.lifecycle)))).map(|$l| {
			lifecycle: $l, states: $states.shown.filter(|$x| $x.id.lifecycle = $l),
			transitions: ($transitions.shown.filter(|$x| $x.id.lifecycle = $l)).map(|$x| {
				LET $triggers = fn::internal::links($x.id<-triggers_transition, $c);
				object::extend($x, fn::internal::compact({
					triggered_by: IF $triggers.shown.len() = 0 { 'unknown' } ELSE { $triggers.shown.map(|$e| object::extend({ trigger: $e.from }, fn::internal::link($e, $c))) },
					raises: fn::internal::names(fn::internal::links($x.id->raises, $c), 'to'), rules: fn::internal::rules_of($x.id, $c)
				}))
			})
		}),
		operations: IF $want('operations') { $operations.shown.map(|$e| fn::internal::compact({ operation: $e.from, effects: $e.effects, status: $e.s.status })) } ELSE { NONE },
		rules: IF $want('rules') { fn::internal::rules_of($t, $c) } ELSE { NONE },
		objects: object::extend($page, { items: ($page.items ?? []).map(|$x| { object: fn::internal::label($x), id: $x }) }),
		objects_in_other_environments: IF $want('objects') AND $objects.len() > $here.len() { $objects.len() - $here.len() } ELSE { NONE },
		gaps: IF $want('gaps') { fn::internal::gap_page($v, fn::internal::own_records($t, $c)) } ELSE { NONE },
		notes: IF $want('notes') { fn::internal::notes([$t], $c) } ELSE { NONE }
	}, $properties.left_out + $associations.left_out + $states.left_out + $transitions.left_out + $operations.left_out)
} COMMENT "A domain type with its properties, associations, lifecycles and what changes them, or one object with its states, values, owners, links and history.";

DEFINE FUNCTION OVERWRITE fn::internal::object_line($o: record<object>) -> object {
	LET $x = SELECT * FROM ONLY $o;
	fn::internal::compact({
		record: fn::internal::label($o), id: $o, name: $x.name, type: fn::internal::label($x.domain_type), environment: fn::internal::label($x.environment), belongs_to: fn::internal::label($x.belongs_to),
		references: $x.references.map(|$r| fn::internal::compact({ value: fn::internal::reference($r), from: $r.from, until: $r.until }))
	})
} COMMENT "An object as it is identified.";

DEFINE FUNCTION OVERWRITE fn::internal::describe_object($v: object, $o: record<object>) -> object {
	LET $c = $v.context;
	LET $want = |$part: string| $v.parts CONTAINS $part;
	LET $x = SELECT environment, domain_type, references, reference_values FROM ONLY $o;
	LET $h = fn::internal::history($o, NONE, $c.absent);
	LET $owners = fn::internal::links($o->owned_by, $c);
	LET $links = fn::internal::links(array::concat($o->linked_to, $o<-linked_to), $c);
	LET $roles = fn::internal::links((SELECT VALUE id FROM type::table('has_role') WHERE held_on = $o), $c);
	LET $page = fn::internal::page($v, 'occurrences', IF $want('occurrences') { (SELECT id, in, at, how FROM $h.seen ORDER BY at DESC, in, how).map(|$e| $e.id) } ELSE { [] });
	LET $steps = $h.trail.fold({ now: {}, rows: [] }, |$w, $s| {
		LET $was = $w.now[$s.lifecycle];
		LET $new = $s.changed_by != NONE OR $was != $s.state;
		LET $by = IF $s.changed_by != NONE { $s.changed_by } ELSE IF !$new OR $s.copy { [] } ELSE {
			LET $did = SELECT VALUE id FROM $s.occurrence->involves WHERE out = $o AND how IN ['created', 'changed'] AND copy_of = NONE LIMIT 1;
			IF $did.len() = 0 { [] } ELSE { array::sort(array::distinct(($s.occurrence->instance_of->operation).map(|$y| fn::internal::label($y)))) }
		};
		LET $row = object::extend(object::remove(fn::internal::state_line($s), 'changed_by'), fn::internal::compact({
			lifecycle: $s.lifecycle, changed_by: $by, note: IF $by.len() = 0 AND !$s.copy AND type::is_record($was) { 'no recorded request explains this change' } ELSE { NONE }
		}));
		{ now: object::extend($w.now, object::from_entries([[$s.lifecycle, $s.state]])), rows: IF $new { $w.rows.append($row) } ELSE { $w.rows } }
	});
	LET $others = IF $want('same_reference') { array::flatten((SELECT id, references FROM $x.domain_type<~object WHERE id != $o AND environment = $x.environment AND reference_values CONTAINSANY $x.reference_values)
		.map(|$y| $y.references.filter(|$r| $x.references.any(|$z| $z.value = $r.value AND $z.within = $r.within)).map(|$r| fn::internal::compact({ reference: fn::internal::reference($r), object: fn::internal::label($y.id), from: $r.from, until: $r.until })))) } ELSE { [] };
	LET $linked = |$l: object, $more: any| $l.shown.map(|$e| object::extend(object::extend(IF $more = 'links' { { from: $e.from, to: $e.to } } ELSE IF $more = 'roles' { { identity: $e.from, role: $e.to } } ELSE { { identity: $e.to } },
		object::remove(fn::internal::link($e, $c), ['periods', 'held_on'])), fn::internal::compact({ held: fn::internal::held($e), association: fn::internal::label($e.association), kind: $e.kind })));
	fn::internal::answer($v, object::extend(fn::internal::object_line($o), fn::internal::compact({ deleted_at: $h.deleted_at })), {
		states: IF $want('states') { object::from_entries(object::entries($h.states).map(|$e| [$e[0], fn::internal::state_line($e[1])])) } ELSE { NONE },
		states_ruled_out: IF $want('states_ruled_out') { $h.ruled_out.filter(|$y| $h.states[$y.state.lifecycle] = NONE OR $h.states[$y.state.lifecycle].at < $y.at).map(|$y| { state: fn::internal::label($y.state), seen_at: $y.at, occurrence: $y.occurrence }) } ELSE { NONE },
		states_over_time: IF $want('states_over_time') { $steps.rows } ELSE { NONE },
		values: IF $want('values') { object::from_entries(object::entries($h.values).map(|$e| [$e[0], fn::internal::compact({ value: $e[1].value, seen_at: $e[1].at ?? 'unknown', from_a_copy: IF $e[1].copy { true } ELSE { NONE } })])) } ELSE { NONE },
		owners: IF $want('owners') { $linked($owners, 'owners') } ELSE { NONE },
		links: IF $want('links') { $linked($links, 'links') } ELSE { NONE },
		roles_held_on_it: IF $want('roles_held_on_it') { $linked($roles, 'roles') } ELSE { NONE },
		occurrences: object::extend($page, { items: ($page.items ?? []).map(|$i| {
			LET $e = SELECT in, how, copy_of, in.observed_at AS at, in.context.identity AS who, in.summary AS summary, in.title AS title FROM ONLY $i;
			fn::internal::compact({ occurrence: $e.in, how: $e.how, what: $e.summary ?? $e.title ?? fn::internal::label($e.in), copy_made_at: $e.copy_of, by: fn::internal::label($e.who), at: $e.at })
		}) }),
		same_reference: $others,
		gaps: IF $want('gaps') { fn::internal::gap_page($v, [$o]) } ELSE { NONE },
		notes: IF $want('notes') { fn::internal::notes([$o], $c) } ELSE { NONE }
	}, $owners.left_out + $links.left_out + $roles.left_out)
} COMMENT "One object: how it is identified, its last known states and values, how they changed, its owners, links and roles, and what involved it.";

-- ============================================================================
-- describe_workflow
-- ============================================================================

DEFINE FUNCTION OVERWRITE fn::internal::run_ended($condition: option<condition>, $note: option<string>, $history: any, $last: any, $next_run: any) -> object {
	IF $condition = NONE AND $note = NONE { RETURN { state: 'complete', why: 'the last step succeeded' } };
	LET $words = fn::internal::condition_words($condition, $note);
	LET $tests = ($condition ?? []).map(|$t| {
		LET $l = IF type::is_record($t.subject) AND record::tb($t.subject) = 'state' { $t.subject.lifecycle } ELSE { NONE };
		IF $l = NONE OR $history = NONE { RETURN { met: NONE, why: 'complete if ' + $words } };
		LET $later = $history.trail.filter(|$x| $x.lifecycle = $l AND $x.at >= $last AND ($next_run = NONE OR $x.at < $next_run));
		-- the state that follows from the last step itself counts only if nothing was seen before the next change
		LET $own = $later.find(|$x| $x.changed_by != NONE AND $x.at = $last);
		LET $rest = $later.filter(|$x| $x != $own);
		LET $change = array::sequence(0, $rest.len()).find(|$i| $rest[$i].changed_by != NONE);
		LET $got = array::first(array::slice($rest, 0, $change ?? $rest.len())) ?? $own;
		IF $got = NONE {
			RETURN { met: NONE, why: 'no ' + $l + ' state was seen after the last step' + (IF $rest.len() > 0 { ' and before ' + $rest[0].changed_by.join(' and ') + ' at ' + fn::internal::time($rest[0].at) } ELSE { '' }) }
		};
		IF $got.state = 'unknown' { RETURN { met: NONE, why: 'the ' + $l + ' state is ' + fn::internal::state_words($got) } };
		{ met: ($got.state = $t.subject) = ($t.comparison IN ['is', 'is present']), why: fn::internal::state_words($got), occurrence: $got.occurrence }
	});
	LET $failed = $tests.find(|$x| $x.met = false);
	IF $failed != NONE { RETURN fn::internal::compact({ state: 'not complete', why: $failed.why, occurrence: $failed.occurrence }) };
	LET $open = $tests.filter(|$x| $x.met = NONE);
	IF $open.len() > 0 OR $note != NONE OR $tests.len() = 0 { RETURN { state: 'unknown', why: IF $open.len() > 0 { ($open.map(|$x| $x.why)).join('; ') } ELSE { 'complete if ' + $words } } };
	fn::internal::compact({ state: 'complete', why: ($tests.map(|$x| $x.why)).join('; '), occurrence: array::last($tests).occurrence })
} COMMENT "Whether the completion condition was met when a run ended: judged by the first state seen after its last step, before another change and before the next run.";

DEFINE FUNCTION OVERWRITE fn::describe_workflow($workflow: string | record<workflow>, $request: option<view_request>) -> object {
	LET $v = fn::internal::open('describe_workflow', $request, ['features', 'steps', 'objects', 'rules', 'runs', 'steps_never_seen', 'gaps', 'notes'], [[$workflow, ['workflow']]]);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $c = $v.context;
	LET $w = $v.records[0];
	LET $want = |$part: string| $v.parts CONTAINS $part;
	LET $features = fn::internal::links($w->realizes, $c);
	LET $own = $w<~step;
	LET $lines = fn::internal::lines($own, $c);
	LET $then = fn::internal::links(array::flatten($own->step_transition), $c);
	LET $rules = fn::internal::links(array::concat($w->governed_by, array::flatten($own->governed_by)), $c);
	-- steps in the order in which they can follow each other
	LET $first = array::filter($lines.shown.id, |$s| $s NOT IN $then.shown.out);
	LET $order = array::sequence(0, $own.len()).fold({ done: IF $first.len() = 0 { array::slice($lines.shown.id, 0, 1) } ELSE { $first }, last: IF $first.len() = 0 { array::slice($lines.shown.id, 0, 1) } ELSE { $first } }, |$x, $i| {
		LET $next = array::distinct(($then.shown.filter(|$e| $x.last CONTAINS $e.in)).map(|$e| $e.out)).filter(|$s| $s NOT IN $x.done);
		{ done: array::concat($x.done, $next), last: $next }
	}).done;
	LET $steps = array::concat($order, array::complement($lines.shown.id, $order));
	LET $performs = fn::internal::links(array::flatten($own->step_performs), $c);
	LET $by = fn::internal::links(array::flatten($own->step_role), $c);
	LET $waits = fn::internal::links(array::flatten($own->step_waits_for), $c);
	LET $who = |$s: record| { LET $n = fn::internal::names({ shown: $by.shown.filter(|$e| $e.in = $s) }, 'to'); IF $n.len() = 0 { 'unknown' } ELSE { $n.join(', ') } };
	-- recorded runs, in the order of time
	LET $runs = SELECT * FROM ($w<-instance_of.in).map(|$r| {
		LET $parts = SELECT in, step, in.observed_at AS at, in.context.identity AS who, in.summary AS summary, in.title AS title FROM $r<-part_of_run ORDER BY at, in;
		{ run: $r, object: $r.object, parts: $parts, start: $parts[0].at, last: array::last($parts) }
	}) ORDER BY start, run;
	LET $numbered = array::sequence(0, $runs.len()).map(|$i| {
		LET $r = $runs[$i];
		object::extend($r, { nth: IF $r.object = NONE { NONE } ELSE { (array::slice($runs, 0, $i + 1).filter(|$x| $x.object = $r.object)).len() } })
	});
	LET $page = fn::internal::page($v, 'runs', IF $want('runs') { $numbered.run } ELSE { [] });
	LET $seen_steps = array::distinct(array::flatten($runs.map(|$r| $r.parts.map(|$p| $p.step))));
	fn::internal::answer($v, fn::internal::line($w, $c), {
		features: IF $want('features') { fn::internal::names($features, 'to') } ELSE { NONE },
		steps: IF $want('steps') { $steps.map(|$s| object::extend($lines.shown.find(|$x| $x.id = $s), fn::internal::compact({
			performed_by: fn::internal::names({ shown: $by.shown.filter(|$e| $e.in = $s) }, 'to'), performs: fn::internal::names({ shown: $performs.shown.filter(|$e| $e.in = $s) }, 'to'),
			waits_for_what: fn::internal::names({ shown: $waits.shown.filter(|$e| $e.in = $s) }, 'to'),
			then: $then.shown.filter(|$e| $e.in = $s).map(|$e| object::extend({ step: $e.to }, fn::internal::link($e, $c)))
		}))) } ELSE { NONE },
		objects: IF $want('objects') { fn::internal::names(fn::internal::links(array::flatten(array::filter($performs.shown.out, |$x| record::tb($x) = 'operation')->concerns_object), $c), 'to') } ELSE { NONE },
		rules: IF $want('rules') { $rules.shown.map(|$e| object::extend(fn::internal::line($e.out, $c), { governs: $e.from })) } ELSE { NONE },
		runs: object::extend($page, { items: ($page.items ?? []).map(|$id| {
			LET $r = $numbered.find(|$x| $x.run = $id);
			LET $h = IF $r.object = NONE { NONE } ELSE { fn::internal::history($r.object, NONE, $c.absent) };
			LET $next = $then.shown.filter(|$e| $e.in = $r.last.step);
			LET $wait = $next.filter(|$e| $e.out.kind = 'wait condition');
			LET $done = $next.filter(|$e| $e.out.kind = 'completion condition');
			LET $state = IF $r.last.step = NONE { NONE } ELSE IF $wait.len() > 0 {
				LET $s = $wait[0].out;
				{ state: 'waiting', why: 'for ' + fn::internal::names({ shown: $waits.shown.filter(|$e| $e.in = $s) }, 'to').join(IF $s.waits_for = 'all' { ' and ' } ELSE IF $s.waits_for = 'one' { ' or ' } ELSE { ', ' }),
					next: $then.shown.filter(|$e| $e.in = $s).map(|$e| $e.to + ' by ' + $who($e.out)) }
			} ELSE IF $done.len() > 0 AND $done.len() = $next.len() {
				LET $other = array::min(array::filter($runs, |$x| $x.start > $r.last.at AND $x.run != $r.run AND $r.object != NONE AND array::flatten($x.parts.map(|$p| $p.in->involves.out)) CONTAINS $r.object).map(|$x| $x.start));
				fn::internal::run_ended($done[0].condition, $done[0].condition_note, $h, $r.last.at, $other)
			} ELSE IF $next.len() > 0 { { state: 'open', next: $next.map(|$e| $e.to + ' by ' + $who($e.out)) } } ELSE { NONE };
			LET $touched = array::distinct(array::flatten($r.parts.map(|$p| (SELECT VALUE out FROM $p.in->involves WHERE how IN ['requested', 'created', 'changed'])))).filter(|$x| $x != $r.object);
			fn::internal::compact({
				id: $r.run, run: IF $r.object = NONE { $r.run.name } ELSE { fn::internal::label($r.object) + ', run ' + <string> $r.nth }, object: IF $r.object = NONE { NONE } ELSE { fn::internal::label($r.object) },
				other_objects: $touched.map(|$x| fn::internal::label($x)), unresolved: $r.run.unresolved,
				steps: $r.parts.map(|$p| fn::internal::compact({ step: fn::internal::label($p.step), what: $p.summary ?? $p.title ?? fn::internal::label($p.in), by: fn::internal::label($p.who), at: $p.at, occurrence: $p.in })),
				ended: $state, object_now: IF $h = NONE { NONE } ELSE { object::from_entries(object::entries($h.states).map(|$e| [$e[0], fn::internal::state_words($e[1])])) }
			})
		}) }),
		steps_never_seen: IF $want('steps_never_seen') { ($lines.shown.filter(|$x| $x.kind NOT IN ['wait condition', 'completion condition'] AND $x.id NOT IN $seen_steps)).map(|$x| $x.record) } ELSE { NONE },
		gaps: IF $want('gaps') { fn::internal::gap_page($v, array::concat([$w], $own)) } ELSE { NONE },
		notes: IF $want('notes') { fn::internal::notes(array::concat([$w], $own), $c) } ELSE { NONE }
	}, $features.left_out + $lines.left_out + $then.left_out + $rules.left_out)
} COMMENT "A workflow: its goal, steps and branches, who performs each, what a wait is for, and the recorded runs with how each one ended.";

-- ============================================================================
-- explain_claim and show_evidence
-- ============================================================================

DEFINE FUNCTION OVERWRITE fn::internal::part_of_values($data: object, $names: array<string>) -> object {
	-- a name such as types/text or requirement_by_operation/operation:x stands for one entry
	LET $whole = $names.filter(|$n| $n != 'existence' AND !($n CONTAINS '/'));
	object::extend(fn::internal::present($data, $whole), object::from_entries($names.filter(|$n| $n CONTAINS '/').map(|$n| {
		LET $name = $n.split('/')[0];
		LET $entry = array::slice($n.split('/'), 1).join('/');
		LET $has = $data[$name];
		LET $x = IF type::is_array($has) { $has.find(|$y| fn::internal::entry_name($y) = $entry OR (type::is_object($y) AND $y.operation.key = $entry)) } ELSE { NONE };
		[IF $x.operation = NONE { $n } ELSE { $name + '/' + fn::internal::label($x.operation) }, IF $entry = 'unknown' { NONE } ELSE IF $x = NONE OR $x.operation = NONE { $x != NONE } ELSE { fn::internal::words($x.requirement ?? $x.value) }]
	}).filter(|$e| $e[1] != NONE)))
} COMMENT "Some values of a record in words.";

DEFINE FUNCTION OVERWRITE fn::internal::covered($k: object) -> object {
	LET $data = SELECT * FROM ONLY $k.out;
	LET $several = ($data.revisions ?? []).len() > 1;
	LET $then = IF $several { fn::at_revision($k.out, $k.revision) } ELSE { $data ?? {} };
	LET $all = $claimable_values[record::tb($k.out)] ?? [];
	LET $names = IF $k.values = 'all' { $all } ELSE { $k.values };
	fn::internal::compact({
		record: fn::internal::label($k.out), id: $k.out, values: IF $k.values = 'all' { 'all' } ELSE { $names },
		says: IF $k.differs = NONE { fn::internal::part_of_values($then, $names) } ELSE { fn::internal::present(object::extend($then, $k.differs), object::keys($k.differs)) },
		the_record_says: IF $k.differs = NONE { NONE } ELSE { fn::internal::present($then, object::keys($k.differs)) },
		passage: $k.passage, revision: IF $several { $k.revision } ELSE { NONE },
		revisions: IF !$several { NONE } ELSE { $data.revisions.map(|$x| fn::internal::compact(object::extend(object::remove($x, 'values'), { values: fn::internal::present($x.values, $all), correction: IF $x.correction { true } ELSE { NONE } }))) }
	})
} COMMENT "What a claim says about one record, and all revisions of the record.";

DEFINE FUNCTION OVERWRITE fn::internal::explained($q: record<claim>, $only: option<record>, $v: object, $short: bool) -> object {
	LET $c = $v.context;
	LET $x = SELECT * FROM ONLY $q;
	LET $covers = SELECT id, out, values, revision, passage, differs FROM $q->covers ORDER BY out, revision;
	LET $mine = IF $only = NONE { $covers } ELSE { $covers.filter(|$k| $k.out = $only) };
	LET $evidence = SELECT VALUE out FROM $q->supported_by ORDER BY observed_at, out;
	LET $page = |$group: string, $list: array| IF $short { { paged: true, items: array::slice($list, 0, 5) } } ELSE { fn::internal::page($v, $group, $list) };
	LET $about = $page('covers', $mine);
	LET $support = $page('supported_by', $evidence);
	LET $rule = IF $x.inference_rule = NONE { NONE } ELSE { array::first(array::flatten(SELECT VALUE inference_rules FROM type::table('mapping_scope') WHERE application = $x.application).filter(|$r| $r.name = $x.inference_rule)) ?? { name: $x.inference_rule } };
	LET $fit = fn::internal::applies($q, $c);
	{
		line: fn::internal::compact({
			claim: $q, basis: $x.basis, standing: $x.standing, source: $x.source, author: $x.author, missing: fn::internal::label($x.missing), examined: $x.examined,
			applies: IF $x.applicability = NONE { NONE } ELSE { fn::internal::words($x.applicability) },
			seen_in: IF $x.applicability = NONE { LET $all = fn::internal::contexts($q); IF $all.len() = 0 { 'no context is recorded' } ELSE { array::sort(array::distinct($all.map(|$y| fn::internal::context_words($y, $c.releases.len() > 1)))) } } ELSE { NONE },
			in_this_context: IF $c.shown.left_out.len() = 4 { NONE } ELSE { { `0`: 'applies', `1`: 'possibly applies', `5`: 'does not apply' }[<string> $fit.level] + (IF $fit.note = NONE { '' } ELSE { ': ' + $fit.note }) },
			inference_rule: $rule, reasoning: $x.reasoning,
			contradicted_by: ($q->contradicted_by.out).map(|$y| { id: $y, what: fn::internal::label($y) }), contradicts: $q<-contradicted_by.in, supersedes: $q->supersedes.out, superseded_by: $q<-supersedes.in, history: $x.history,
			also_covers: IF $mine.len() < $covers.len() { <string> ($covers.len() - $mine.len()) + ' other records' } ELSE { NONE }, pieces_of_evidence: IF $short AND $evidence.len() > 5 { $evidence.len() } ELSE { NONE }
		}),
		parts: {
			covers: object::extend($about, { items: ($about.items ?? []).map(|$k| fn::internal::covered($k)) }),
			supported_by: object::extend($support, { items: ($support.items ?? []).map(|$y| { id: $y, what: fn::internal::label($y) }) })
		}
	}
} COMMENT "One claim with what it covers, where it applies, what supports it, and its history.";

DEFINE FUNCTION OVERWRITE fn::explain_claim($claim: option<string | record>, $record: option<string | record>, $request: option<view_request>) -> object {
	-- a record in the first place is accepted as well
	LET $is_claim = IF $claim = NONE { false } ELSE IF type::is_record($claim) { record::tb($claim) = 'claim' } ELSE { $claim.starts_with('claim:') };
	LET $what = IF $is_claim { $record } ELSE { $record ?? $claim };
	IF $claim = NONE AND $record = NONE { RETURN { view: 'explain_claim', problem: 'Name a claim, a record, or both' } };
	IF $is_claim {
		LET $v = fn::internal::open('explain_claim', $request, ['covers', 'supported_by'], [[$claim, ['claim']], [$what, []]], NONE);
		IF $v.problem != NONE { RETURN $v.problem };
		IF $what != NONE AND (SELECT VALUE id FROM $v.records[0]->covers WHERE out = $v.records[1]).len() = 0 { RETURN { view: 'explain_claim', problem: <string> $v.records[0] + ' says nothing about ' + fn::internal::label($v.records[1]) } };
		LET $x = fn::internal::explained($v.records[0], $v.records[1], $v, false);
		RETURN fn::internal::answer($v, $x.line, $x.parts, 0)
	};
	LET $v = fn::internal::open('explain_claim', $request, ['claims'], [[$what, []]], NONE);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $r = $v.records[0];
	LET $page = fn::internal::page($v, 'claims', SELECT VALUE in FROM $r<-covers ORDER BY in.recorded_at, in);
	fn::internal::answer($v, { record: fn::internal::label($r) }, {
		claims: object::extend($page, { items: ($page.items ?? []).map(|$q| { LET $x = fn::internal::explained($q, $r, $v, true); object::extend($x.line, { covers: $x.parts.covers.items, supported_by: $x.parts.supported_by.items }) }) })
	}, 0)
} COMMENT "A claim with what it covers, its basis, evidence, contradictions and history: fn::explain_claim('claim:x'). Every claim about a record in short form: fn::explain_claim(NONE, 'operation:close-task'). With both: what the claim says about this record.";

-- show_evidence

DEFINE TYPE OVERWRITE evidence_request AS {
	scope: option<string | record<mapping_scope>>,
	context: option<view_context>,
	records: option<int>,
	continue: option<object>,
	words: option<string | array<string>>,
	bytes: option<int>
}
	COMMENT "What show_evidence accepts: records are the pieces of evidence (5, at most 25), bytes the captured content of each (20000, at most 200000), words the text around which long content is cut.";

DEFINE FUNCTION OVERWRITE fn::internal::telling_words($r: record) -> array<string> {
	LET $of = IF record::tb($r) = 'claim' { array::slice($r->covers.out, 0, 60) } ELSE { [$r] };
	LET $name = |$x: record| { LET $t = record::tb($x); IF $t = 'field' { [array::last($x.path.replace('[]', '').split('.'))] } ELSE IF $t = 'control' { [$x.label] } ELSE { [] } };
	LET $tested = |$t: any| ($t ?? []).map(|$y| array::concat(IF type::is_string($y.value) { [$y.value] } ELSE { [] }, IF type::is_record($y.subject) { $name($y.subject) } ELSE { [] }));
	LET $all = $of.map(|$x| {
		LET $o = SELECT recognized_by, selector, condition, in, out FROM ONLY $x;
		LET $results = IF record::tb($x) = 'outcome' { array::flatten($x.operation->binds_to.map(|$b| array::concat($b->returns_contract, $b.out->returns_contract))).filter(|$e| $e.outcome = $x).map(|$e| $tested($e.recognized_by)) } ELSE { [] };
		[$name($x), IF $o.in != NONE AND record::tb($o.in) IN ['field', 'control'] { $name($o.in) } ELSE { [] }, IF $o.out != NONE AND record::tb($o.out) IN ['field', 'control'] { $name($o.out) } ELSE { [] },
			$tested($o.recognized_by), $tested($o.selector), $tested($o.condition), $results]
	});
	array::distinct(array::flatten(array::flatten(array::flatten(array::flatten(array::flatten($all)))).filter(|$w| type::is_string($w)).map(|$w| $w.split('*'))).filter(|$w| string::len($w.trim()) > 1))
} COMMENT "What a record tests or names, so that long content can be cut around it.";

DEFINE FUNCTION OVERWRITE fn::internal::cut_text($text: string, $size: int, $words: array<string>) -> string {
	IF string::len($text) <= $size { RETURN $text };
	LET $low = $text.lowercase();
	LET $places = array::sort($words.map(|$w| { LET $p = $low.split($w.lowercase()); IF $p.len() > 1 { string::len($p[0]) } ELSE { NONE } }).filter(|$p| $p != NONE));
	IF $places.len() = 0 { RETURN $text.slice(0, $size) + ' … cut' };
	LET $near = array::slice($places.fold([], |$l, $p| IF $l.len() = 0 OR $p - array::last($l) > $size / 6 { $l.append($p) } ELSE { $l }), 0, 6);
	LET $each = <int> math::floor($size / $near.len());
	LET $lead = <int> math::floor($each / 3);
	$near.map(|$p| $text.slice(math::max([0, $p - $lead]), $p - $lead + $each)).join(' … ') + ' … cut around these places'
} COMMENT "A long text, cut to the parts around the words that matter.";

DEFINE FUNCTION OVERWRITE fn::internal::cut($x: any, $size: int, $words: array<string>) -> any {
	IF type::is_string($x) { RETURN fn::internal::cut_text($x, $size, $words) };
	IF type::is_object($x) { RETURN object::from_entries(object::entries($x).map(|$e| [$e[0], fn::internal::cut($e[1], $size, $words)])) };
	IF type::is_array($x) AND string::len(encoding::json::encode($x)) > $size {
		LET $hit = $x.filter(|$y| { LET $t = encoding::json::encode($y).lowercase(); $words.any(|$w| $t CONTAINS $w.lowercase()) });
		IF $hit.len() > 0 AND string::len(encoding::json::encode($hit)) <= $size { RETURN { shown: <string> $hit.len() + ' of ' + <string> $x.len(), items: $hit } };
		RETURN fn::internal::cut_text(encoding::json::encode($x), $size, $words)
	};
	$x
} COMMENT "Captured content, with each long text or list in it cut.";

DEFINE FUNCTION OVERWRITE fn::internal::altered($x: record<interaction_occurrence>, $base: record<interaction_occurrence>) -> array<string> {
	LET $of = |$o: record| (SELECT content, in.context.identity AS who, in.method AS method, in.url AS url, in.endpoint AS endpoint FROM $o->captured_in LIMIT 1)[0];
	LET $a = $of($base);
	LET $b = $of($x);
	LET $say = |$y: any| { LET $t = encoding::json::encode($y); IF string::len($t) > 120 { $t.slice(0, 120) + ' …' } ELSE { $t } };
	LET $one = |$l: any| IF ($l ?? []).len() = 1 { $say($l[0]) } ELSE { $say($l) };
	LET $server = |$u: string| parse::url::host($u) + (IF parse::url::port($u) = NONE { '' } ELSE { ':' + <string> parse::url::port($u) });
	LET $who = IF $a.who != $b.who { ['sent by ' + fn::internal::label($b.who) + ' instead of ' + fn::internal::label($a.who)] } ELSE { [] };
	LET $line = array::concat(
		IF $a.method != $b.method { ['method ' + $b.method + ' instead of ' + $a.method] } ELSE { [] },
		IF $a.url = NONE OR $b.url = NONE OR $server($a.url) = $server($b.url) { [] } ELSE { ['host ' + $server($b.url) + ' instead of ' + $server($a.url)] },
		IF $a.url = NONE OR $b.url = NONE OR parse::url::path($a.url) = parse::url::path($b.url) { [] } ELSE { ['address ' + (parse::url::path($b.url) ?? '/') + ' instead of ' + (parse::url::path($a.url) ?? '/')] }
	);
	LET $f = IF $a = NONE { NONE } ELSE { fn::internal::captured_values($a.content, $a.endpoint) };
	LET $g = IF $b = NONE { NONE } ELSE { fn::internal::captured_values($b.content, $b.endpoint) };
	LET $rest = IF $f = NONE OR $g = NONE { ['the content of one of the two requests is not stored, so its fields cannot be compared'] } ELSE {
		-- a host header matters only if it names another host than the address
		LET $as_addressed = |$y: any, $u: any| $y['header/host'] = NONE OR $u = NONE OR [parse::url::host($u), $server($u)] CONTAINS $y['header/host'][0];
		LET $same_host = $as_addressed($f, $a.url) AND $as_addressed($g, $b.url);
		LET $values = |$y: any| object::from_entries(object::entries($y).filter(|$e| !($e[0].starts_with('header/') AND (fn::internal::client_header($e[0].slice(7)) OR ($same_host AND $e[0] = 'header/host')))));
		LET $f = $values($f);
		LET $g = $values($g);
		-- the sign-in data of another person is no separate change
		LET $carried = array::flatten((SELECT VALUE array::concat([carried_in], revisions.values.carried_in) FROM type::table('sign_in'))).filter(|$y| $y != NONE AND $y != NULL).map(|$y| $y.lowercase());
		LET $is_sign_in = |$k: string| $carried.any(|$y| $y CONTAINS $k.split('/')[1].lowercase() AND $k.split('/')[0] IN ['header', 'cookie']);
		array::sort(array::union(object::keys($f), object::keys($g))).filter(|$k| $f[$k] != $g[$k] AND $k.split('/')[0] NOT IN ['path', 'host']).map(|$k| {
			IF $is_sign_in($k) { RETURN IF $who.len() > 0 { NONE } ELSE { 'the sign-in data in ' + $k + ' differs, but the identity is the same' } };
			LET $name = $k.split('/')[0] + ' field ' + array::slice($k.split('/'), 1).join('/');
			IF $f[$k] = NONE { $name + ' added with ' + $one($g[$k]) } ELSE IF $g[$k] = NONE { $name + ' left out (it was ' + $one($f[$k]) + ')' } ELSE { $name + ' is ' + $one($g[$k]) + ' instead of ' + $one($f[$k]) }
		}).filter(|$y| $y != NONE)
	};
	LET $all = array::concat($who, $line, $rest);
	IF $all.len() = 0 { ['nothing: the same request was sent again'] } ELSE { $all }
} COMMENT "What an altered request changed, compared with the request on which it was based.";

DEFINE FUNCTION OVERWRITE fn::internal::evidence_item($r: record, $o: object) -> object {
	LET $t = record::tb($r);
	LET $x = SELECT * FROM ONLY $r;
	IF $t = 'artifact' { RETURN fn::internal::compact({
		id: $r, kind: $x.artifact_type, what: $x.name, reference: $x.reference, version: $x.version, availability: $x.availability, passages: $o.passages,
		note: 'The map holds only the passages. The whole document is at the reference.'
	}) };
	IF $t IN ['claim', 'probe', 'lead'] {
		LET $behind = IF $t = 'claim' { $r->supported_by.out } ELSE IF $t = 'probe' { $r->made_request.out } ELSE { $r->arises_from.out };
		RETURN fn::internal::compact({ id: $r, kind: $t, name: $x.name, text: $x.question ?? $x.rationale ?? $x.reasoning, result: $x.result, status: $x.status ?? $x.standing,
			evidence: array::slice($behind, 0, 5).map(|$y| IF record::tb($y) IN ['interaction_occurrence', 'ui_observation', 'artifact'] { fn::internal::evidence_item($y, object::extend($o, { size: <int> math::floor($o.size / 2), short: true })) } ELSE { { id: $y, what: fn::internal::label($y) } }) })
	};
	LET $at = (SELECT out, position, part, content FROM $r->captured_in LIMIT 1)[0];
	LET $own = fn::internal::compact({
		id: $r, kind: IF $t = 'ui_observation' { 'page' } ELSE { $x.kind + ' interaction' }, what: fn::internal::label($r), origin: $x.origin, direction: $x.direction,
		context: fn::internal::context_words($x.context, true), session: $x.session.name,
		artifact: IF $at = NONE { 'no captured material is recorded' } ELSE { $at.out.reference }, position: $at.position, part: $at.part, availability: $at.out.availability,
		address_requested: IF $x.address_requested != $x.address_shown { $x.address_requested } ELSE { NONE },
		page_unchanged_for: IF $t = 'ui_observation' { IF $x.unchanged_for = NONE { 'not recorded' } ELSE { <string> $x.unchanged_for + (IF $x.request_open = true { ', but a request was open' } ELSE { '' }) } } ELSE { NONE },
		at_rest: IF $t != 'ui_observation' { NONE } ELSE IF $x.at_rest = NONE { 'not known' } ELSE IF $x.at_rest { 'yes' } ELSE { 'no: the page may still have changed after that' },
		content: IF $at.content = NONE { 'not stored; the artifact holds it at this position' } ELSE { fn::internal::cut(IF type::is_object($at.content) { object::remove($at.content, 'values') } ELSE { $at.content }, <int> math::floor($o.size / 3), $o.words) }
	});
	IF $o.short { RETURN $own };
	LET $other = array::distinct(array::concat($r->correlated_with.map(|$e| { id: $e.out, how: $e.how }), $r<-correlated_with.map(|$e| { id: $e.in, how: $e.how })));
	object::extend($own, fn::internal::compact({
		before: IF $x.before = NONE { NONE } ELSE { { id: $x.before, what: fn::internal::label($x.before) } }, after: IF $x.after = NONE { NONE } ELSE { { id: $x.after, what: fn::internal::label($x.after) } },
		correlated_with: array::slice($other, 0, 10).map(|$e| object::extend($e, { what: fn::internal::label($e.id) })), more_correlated: IF $other.len() > 10 { $other.len() - 10 } ELSE { NONE },
		based_on: IF $x.altered_from != NONE { fn::internal::evidence_item($x.altered_from, object::extend($o, { size: <int> math::floor($o.size / 2), short: true })) } ELSE IF $x.origin = 'altered' { 'no recorded request' } ELSE { NONE },
		what_was_changed: IF $x.altered_from = NONE { NONE } ELSE { fn::internal::altered($r, $x.altered_from) }
	}))
} COMMENT "One piece of evidence with what was captured.";

DEFINE FUNCTION OVERWRITE fn::show_evidence($of: string | record, $request: option<evidence_request>) -> object {
	LET $v = fn::internal::open('show_evidence', IF $request = NONE { NONE } ELSE { object::remove($request, ['words', 'bytes']) }, ['evidence'], [[$of, []]], [5, 25]);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $r = $v.records[0];
	LET $t = record::tb($r);
	LET $x = SELECT * FROM ONLY $r;
	LET $bytes = $request.bytes ?? 20000;
	LET $claims = IF $t = 'claim' { [$r] } ELSE IF $t IN ['ui_observation', 'interaction_occurrence', 'artifact', 'workflow_occurrence', 'probe', 'lead', 'finding'] { [] } ELSE { SELECT VALUE in FROM $r<-covers WHERE in.standing IN ['active', 'candidate', 'disputed'] ORDER BY in.recorded_at, in };
	-- the passages that state it, for each document
	LET $stated = $claims.map(|$q| { documents: array::filter($q->supported_by.out, |$y| record::tb($y) = 'artifact'), passages: array::distinct(SELECT VALUE passage FROM $q->covers WHERE passage != NONE AND ($t = 'claim' OR out = $r)) });
	LET $pieces = IF $t IN ['ui_observation', 'interaction_occurrence', 'artifact'] { [$r] }
		ELSE IF $t = 'workflow_occurrence' { SELECT VALUE in FROM $r<-part_of_run ORDER BY in.observed_at, in }
		ELSE IF $t = 'probe' { $r->made_request.out } ELSE IF $t = 'lead' { $r->arises_from.out } ELSE IF $t = 'finding' { array::concat($r->supported_by.out, $r->arises_from.out) }
		ELSE { array::distinct(array::flatten($claims.map(|$q| (SELECT VALUE out FROM $q->supported_by ORDER BY observed_at, out)))) };
	LET $page = fn::internal::page($v, 'evidence', $pieces);
	LET $words = IF $request.words = NONE { fn::internal::telling_words($r) } ELSE IF type::is_array($request.words) { $request.words } ELSE { [$request.words] };
	LET $o = { size: math::max([300, math::min([$bytes, 200000])]), words: $words, short: false };
	LET $checks = array::filter($r<-about.in, |$y| record::tb($y) = 'probe');
	fn::internal::answer(object::extend($v, { limited: IF $bytes > 200000 { 'bytes: 200000 is the maximum' } ELSE { $v.limited } }), fn::internal::compact({
		of: fn::internal::label($r), id: $r, workflow: IF $t = 'workflow_occurrence' { ($r->instance_of.out).map(|$y| fn::internal::label($y)) } ELSE { NONE }, object: fn::internal::label(IF $t = 'workflow_occurrence' { $x.object } ELSE { NONE }),
		question: $x.question, result: $x.result, rationale: $x.rationale, status: IF $t = 'lead' { $x.status } ELSE { NONE }, impact: $x.impact, total: $pieces.len(),
		checks: $checks.map(|$y| { id: $y, check: $y.question, result: $y.result })
	}), {
		evidence: object::extend($page, { items: ($page.items ?? []).map(|$y| fn::internal::evidence_item($y, object::extend($o, { passages: array::distinct(array::flatten($stated.filter(|$z| $z.documents CONTAINS $y).map(|$z| $z.passages))) }))) })
	}, 0)
} COMMENT "What was captured behind a record: requests and responses, messages, pages or passages, at their recorded position: fn::show_evidence('operation:close-task', { words: 'status' }).";

-- ============================================================================
-- search_map
-- ============================================================================

DEFINE PARAM OVERWRITE $searchable VALUE [
	'site', 'host', 'environment', 'release', 'setting', 'component', 'feature', 'domain_type', 'property', 'association', 'state', 'transition', 'rule', 'screen', 'area',
	'ui_state', 'control', 'action', 'operation', 'outcome', 'event', 'endpoint', 'contract', 'field', 'sign_in', 'workflow', 'step', 'role', 'permission', 'object', 'identity',
	'probe', 'lead', 'finding', 'application', 'mapping_scope'
] COMMENT "The kinds of record that search_map finds, in the order in which it lists equal matches.";

DEFINE FUNCTION OVERWRITE fn::internal::edges_of($r: record) -> array {
	-- evidence and claims are not links between records
	array::filter(array::concat($r->?, $r<-?), |$e| $e.in != NONE AND $e.id != NONE AND record::tb($e) NOT IN ['covers', 'supported_by', 'contradicted_by', 'supersedes', 'captured_in'])
} COMMENT "The relationships of a record with other records.";

DEFINE FUNCTION OVERWRITE fn::internal::belonging($r: record) -> array {
	-- of an application only the parts that give an overview. A record that only names this one, such as a rule in its condition, does not belong to it
	LET $below = array::filter($r<~?, |$x| $x.in = NONE AND $r IN [$x.application, $x.environment, $x.domain_type, $x.parent, $x.operation, $x.site, $x.at, $x.for_operation, $x.contract, $x.workflow, $x.role, $x.limited_by, $x.scope] AND (IF record::tb($r) = 'application' { record::tb($x) IN ['site', 'environment', 'setting', 'component', 'feature', 'domain_type', 'workflow', 'role', 'mapping_scope'] }
		ELSE { record::tb($x) NOT IN ['observation_context', 'ui_observation', 'interaction_occurrence'] })).map(|$x| [record::tb($x), $x]);
	-- the records that it belongs to or names in a field of its own
	LET $own = object::entries(SELECT * OMIT id, application FROM ONLY $r).filter(|$e| type::is_record($e[1]));
	-- a state is named by its transitions
	LET $moves = IF record::tb($r) = 'state' { array::filter($r.domain_type<~transition, |$x| $r IN [$x.from_state, $x.to_state]).map(|$x| ['transition', $x]) } ELSE { [] };
	array::concat($below, $own, $moves)
} COMMENT "The records that belong to a record and those that it names itself, each with its kind or the name of the field.";

DEFINE FUNCTION OVERWRITE fn::internal::linked($r: record) -> array {
	array::distinct(array::concat((SELECT VALUE IF in = $r { out } ELSE { in } FROM fn::internal::edges_of($r)), fn::internal::belonging($r).map(|$x| $x[1])))
} COMMENT "The records linked directly to a record.";

DEFINE FUNCTION OVERWRITE fn::internal::linked_to($r: record, $c: object, $most: int) -> object {
	LET $edges = fn::internal::links(array::filter(fn::internal::edges_of($r), |$e| record::tb($e) NOT IN ['about', 'instance_of', 'same_as']), $c).shown.map(|$e| [
		record::tb($e.id), (IF $e.in = $r { $e.to } ELSE { $e.from }) + (IF type::is_record($e.held_on) { ' on ' + fn::internal::label($e.held_on) } ELSE { '' }) + (IF $e.s.level = 0 { '' } ELSE { ' (' + $e.s.status + ')' })
	]);
	-- a result names its parent anyway
	LET $others = fn::internal::belonging($r).filter(|$x| $x[0] NOT IN ['parent', 'site', 'contract', 'workflow', 'domain_type'] OR $x[1].parent = $r OR $x[1].site = $r OR $x[1].contract = $r OR $x[1].workflow = $r OR $x[1].domain_type = $r).filter(|$x| record::tb($x[1]) NOT IN $definitions OR fn::internal::status($x[1], $c).level NOT IN [5, 6]).map(|$x| [$x[0], fn::internal::label($x[1])]);
	LET $all = array::distinct(array::concat($edges, $others));
	object::from_entries(array::sort(array::distinct($all.map(|$x| $x[0]))).map(|$n| {
		LET $names = array::sort(($all.filter(|$x| $x[0] = $n)).map(|$x| $x[1]));
		[$n, IF $names.len() <= $most { $names } ELSE { array::slice($names, 0, $most).append('and ' + <string> ($names.len() - $most) + ' more: search with this record as the related one') }]
	}))
} COMMENT "The names of the records linked directly to a record, by relationship.";

DEFINE FUNCTION OVERWRITE fn::internal::match($x: object, $text: string, $words: array<string>) -> option<object> {
	LET $low = |$list: array| array::filter($list, |$y| $y != NONE).map(|$y| string::lowercase(<string> $y));
	LET $key = string::lowercase($x.key ?? '');
	LET $label = string::lowercase(fn::internal::label($x.id));
	LET $names = $low([$x.name, $x.label, $x.question, $label]);
	IF $text = string::lowercase(<string> $x.id) { RETURN { rank: 0, matched: 'record id' } };
	IF $text = $key OR $text = array::slice($key.split(':'), 1).join(':') { RETURN { rank: 0, matched: 'key' } };
	LET $earlier = $low($x.aliases ?? []);
	IF $earlier.any(|$y| $text = $y OR $text = array::slice($y.split(':'), 1).join(':')) { RETURN { rank: 0, matched: 'alias' } };
	LET $had = IF type::is_array($x.references) { $x.references.find(|$y| string::lowercase($y.value) = $text OR $low(fn::internal::reference_forms($y)) CONTAINS $text) } ELSE { NONE };
	IF $had != NONE { RETURN { rank: 0, matched: 'reference' + (IF $had.from = NONE { '' } ELSE { ' since ' + fn::internal::time($had.from) }) + (IF $had.until = NONE { '' } ELSE { ' until ' + fn::internal::time($had.until) }) } };
	IF type::is_object($x.references) AND $low(object::values($x.references)) CONTAINS $text { RETURN { rank: 0, matched: 'reference' } };
	IF $names CONTAINS $text { RETURN { rank: 0, matched: 'name' } };
	-- the shown name of an object begins with its type, so a single word would find every object of the type
	LET $shown = array::concat(IF record::tb($x.id) = 'object' AND $words.len() < 2 { $low([$x.name]) } ELSE { $names }, [$key], IF record::tb($x.id) = 'object' { $low(array::flatten(array::map(array::filter($x.id<-involves.values, |$y| $y != NONE), |$y| object::values($y)))) } ELSE { [] }).join(' ');
	IF $shown CONTAINS $text OR ($words.len() > 0 AND $words.all(|$w| $shown CONTAINS $w)) { RETURN { rank: 1, matched: 'name or key' } };
	IF $earlier.any(|$y| $y CONTAINS $text OR ($words.len() > 0 AND $words.all(|$w| $y CONTAINS $w))) { RETURN { rank: 1, matched: 'alias' } };
	IF ($low($x.hosts ?? [])).any(|$y| $y CONTAINS $text) { RETURN { rank: 1, matched: 'host' } };
	IF ($low([$x.statement])).any(|$y| $y CONTAINS $text) { RETURN { rank: 1, matched: 'statement' } };
	IF ($low(array::flatten([$x.examples, $x.allowed_values, $x.fixed_value]))).any(|$y| $y CONTAINS $text) { RETURN { rank: 1, matched: 'a value of this field' } };
	-- what it was in another revision, such as the label of a control in an older release
	IF ($x.revisions ?? []).len() > 1 {
		LET $now = object::values($x);
		LET $other = $low(array::flatten($x.revisions.map(|$y| object::values($y.values).filter(|$z| type::is_string($z) AND $z NOT IN $now))));
		IF $other.any(|$y| $y CONTAINS $text) { RETURN { rank: 1, matched: 'a value in another revision' } };
	};
	LET $means = array::concat([$shown], ($low([$x.purpose, $x.goal, $x.meaning, $x.statement, $x.completion, $x.description, $x.rationale, $x.impact, $x.result]))).join(' ');
	IF $words.len() > 0 AND $words.all(|$w| $means CONTAINS $w) { RETURN { rank: 2, matched: 'purpose or meaning' } };
	NONE
} COMMENT "Whether a record fits a search, and what matched: rank 0 its key, alias, reference or name, 1 a part of them, a statement or a value, 2 its purpose or meaning.";

DEFINE FUNCTION OVERWRITE fn::internal::search_line($r: record, $hit: object, $v: object) -> object {
	LET $c = $v.context;
	LET $table = record::tb($r);
	LET $x = SELECT * FROM ONLY $r;
	-- kinds that another view describes are listed in short
	LET $has_view = $table IN ['feature', 'domain_type', 'ui_state', 'operation', 'event', 'endpoint', 'workflow', 'object', 'probe', 'lead', 'finding'];
	LET $values = IF $has_view { {} } ELSE IF $table IN ['application', 'host', 'environment', 'release', 'identity', 'mapping_scope'] {
		fn::internal::words(SELECT * OMIT id, application, slug, key, all_keys, aliases, environment, name, names, turn, description, recorded_at, decisions, inference_rules FROM ONLY $r)
	} ELSE { fn::internal::values($r, $c) };
	LET $belongs_to = $x.parent ?? $x.site ?? $x.contract ?? $x.workflow ?? $x.operation ?? $x.domain_type;
	LET $twins = SELECT VALUE IF in = $r { out } ELSE { in } FROM array::concat($r->same_as, $r<-same_as) WHERE id<-covers<-claim.standing CONTAINSANY ['candidate', 'disputed'];
	LET $status = IF $hit.s = NONE { { status: $x.status } } ELSE IF $hit.s.level = 9 AND $table IN ['application', 'host', 'environment', 'release'] { {} } ELSE { fn::internal::mark($r, $hit.s, $c) };
	LET $linked = IF $has_view OR $hit.rank > 0 { {} } ELSE { fn::internal::linked_to($r, $c, $v.size) };
	fn::internal::compact(object::extend(object::extend(object::extend($values, {
		record: fn::internal::label($r), id: $r, kind: $table, name: $x.name ?? $x.label ?? $x.question, matched: $hit.matched, parent: fn::internal::label($belongs_to),
		purpose: $x.purpose, goal: $x.goal, meaning: $x.meaning
	}), $status), {
		environment: fn::internal::label($x.environment),
		hosts: IF $table = 'site' { fn::internal::hosts($r, $c) } ELSE { NONE },
		effects: IF $table = 'operation' { object::from_entries(fn::internal::links($r->concerns_object, $c).shown.map(|$e| [$e.to, $e.effects])) } ELSE { NONE },
		result: IF $table = 'probe' { $x.result ?? 'not recorded' } ELSE { NONE }, requests: IF $table = 'probe' { count($r->made_request) } ELSE { NONE },
		text: $x.rationale ?? $x.impact ?? $x.description,
		checked_by: IF $table = 'lead' { (SELECT VALUE in FROM $r<-about WHERE record::tb(in) = 'probe').map(|$p| { probe: $p, question: $p.question, result: $p.result }) } ELSE { NONE },
		perhaps_the_same_as: $twins.map(|$y| fn::internal::label($y)), linked_to: $linked, notes: IF $has_view OR $hit.rank > 0 { NONE } ELSE { fn::internal::notes([$r], $c) }
	}))
} COMMENT "One result of a search, with enough to choose it. A record of a kind that no other view describes is shown with its values and, if it matched exactly, with what is linked to it.";

DEFINE FUNCTION OVERWRITE fn::search_map($text: option<string>, $kinds: option<string | array<string>>, $related: option<string | record>, $request: option<view_request>) -> object {
	LET $v = fn::internal::open('search_map', $request, ['results'], [[$related, []]]);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $c = $v.context;
	LET $wanted = (IF $kinds = NONE { [] } ELSE IF type::is_string($kinds) { [$kinds] } ELSE { $kinds }).map(|$k| string::replace(string::lowercase($k), /[ -]/, '_'));
	LET $wrong = array::complement($wanted, $searchable);
	IF $wrong.len() > 0 { RETURN { view: 'search_map', problem: 'search_map knows no kind ' + $wrong.join(', '), alternatives: $searchable } };
	LET $low = string::trim(string::lowercase($text ?? ''));
	IF $low = '' AND $wanted.len() = 0 { RETURN { view: 'search_map', problem: 'search_map needs a text or a kind', alternatives: $searchable } };
	LET $words = string::replace($low, /[\s\/:_-]+/, ' ').split(' ').filter(|$w| $w != '');
	LET $in = IF $wanted.len() = 0 { $searchable } ELSE { $searchable.filter(|$k| $k IN $wanted) };
	LET $near = IF $v.records[0] = NONE { NONE } ELSE { fn::internal::linked($v.records[0]) };
	LET $found = array::flatten($in.map(|$kind| {
		LET $place = array::find_index($searchable, $kind);
		LET $rows = IF $near != NONE { SELECT * FROM $near.filter(|$x| record::tb($x) = $kind) } ELSE { SELECT * FROM type::table($kind) WHERE application = NONE OR application = $v.application };
		array::map(array::filter(array::map($rows, |$x| { x: $x, hit: IF $low = '' { { rank: 3, matched: 'kind' } } ELSE { fn::internal::match($x, $low, $words) } }), |$y| $y.hit != NONE), |$y| {
			id: $y.x.id, key: $y.x.key ?? '', kind: $place, rank: $y.hit.rank, matched: $y.hit.matched, at: $y.x.created_at,
			-- an object of another environment does not belong to the context, unless the text is its full name; probes, leads and findings need no claim
			s: IF $kind IN ['object', 'identity'] { IF $c.environment = NONE OR $y.x.environment = $c.environment OR string::lowercase(fn::internal::label($y.x.id)) = $low { NONE } ELSE { { level: 5 } } } ELSE IF $kind NOT IN $definitions { NONE } ELSE { fn::internal::status($y.x.id, $c) }
		})
	}));
	LET $shown = SELECT * FROM $found WHERE s = NONE OR s.level != 5 ORDER BY rank, kind, key, at DESC, id DESC;
	LET $page = fn::internal::page($v, 'results', $shown);
	fn::internal::answer($v, fn::internal::compact({
		searched_for: $text, kinds: $wanted, related_to: fn::internal::label($v.records[0]),
		note: IF $shown.len() > 0 { NONE } ELSE { 'Nothing matching is recorded. This does not mean that the application lacks it. Captured content is not searched: show_evidence looks for words in it.' }
	}), { results: object::extend($page, { items: ($page.items ?? []).map(|$x| fn::internal::search_line($x.id, $x, $v)) }) }, $found.len() - $shown.len())
} COMMENT "The starting point when no key is known. It compares a text with keys, aliases, names, references, values and meanings, or lists every record of a kind. A related record limits the results to what is linked directly to it.";

-- ============================================================================
-- check_access: what an identity can be expected to do (section 5)
-- ============================================================================
-- $q is the question: { application, context, at, trust, containment }. at is the moment just before which it is asked, or NONE for now.
-- trust says which uncertain links the present attempt takes for right.

DEFINE FUNCTION OVERWRITE fn::internal::standing($r: record, $c: object) -> option<string> {
	LET $all = (SELECT VALUE in FROM $r<-covers WHERE in.missing = NONE).map(|$q| IF $q.standing = 'disputed' AND fn::internal::applies($q, $c).level = 5 { 'active' } ELSE { $q.standing });
	LET $best = ['disputed', 'active', 'candidate'].find(|$s| $s IN $all);
	IF $best = 'active' AND fn::internal::periods_open($r) { 'candidate' } ELSE { $best }
} COMMENT "The standing of a statement: that of its claims. A dispute about another context does not count in the requested one.";

DEFINE FUNCTION OVERWRITE fn::internal::periods_open($link: record) -> bool {
	IF record::tb($link) NOT IN ['has_role', 'owned_by', 'linked_to'] OR ($link.periods ?? []).len() = 0 { RETURN false };
	LET $said = SELECT VALUE values FROM $link<-covers WHERE in.missing = NONE AND in.standing IN ['active', 'disputed'];
	$said.len() > 0 AND fn::internal::without_claim((SELECT * FROM ONLY $link), $said).any(|$n| $n.starts_with('periods'))
} COMMENT "No accepted claim says when this role, owner or link held.";

DEFINE FUNCTION OVERWRITE fn::internal::holding($links: array, $q: object) -> array {
	(SELECT * FROM $links WHERE $q.any_time = true OR fn::internal::holds(periods, $q.at) OR fn::internal::periods_open(id)).filter(|$e| {
		LET $s = fn::internal::standing($e.id, $q.context);
		$s = 'active' OR ($s != NONE AND ($q.trust_all = true OR $q.trust[<string> $e.id] = true))
	})
} COMMENT "The roles, owners or links that hold at the moment in question. One that is only a candidate, or disputed, holds if the present attempt takes it for right.";

-- what contains an object

DEFINE FUNCTION OVERWRITE fn::internal::at_top($object: record<object>, $association: record<association>, $q: object) -> bool {
	LET $start = d'0001-01-01T00:00:00Z';
	LET $free = (fn::internal::seen($object, NONE)).filter(|$e| $e.no_container CONTAINS $association).map(|$e| $e.counts_at ?? $start);
	IF $free.len() = 0 { RETURN false };
	LET $links = fn::internal::holding($object->linked_to, object::extend($q, { any_time: true })).filter(|$e| $e.association = $association);
	LET $moves = array::flatten($links.map(|$e| IF $e.periods.len() = 0 { [$start] } ELSE { array::flatten($e.periods.map(|$p| IF $p.until = NONE { [$p.from ?? $start] } ELSE { [$p.from ?? $start, $p.until] })) }));
	LET $last = |$list: array| time::max($list.filter(|$t| $q.at = NONE OR $t < $q.at));
	LET $top = $last($free);
	LET $moved = $last($moves);
	-- before anything was seen, the first thing counts
	IF $top = NONE AND $moved = NONE { RETURN $moves.len() = 0 OR time::min($free) <= time::min($moves) };
	$top != NONE AND ($moved = NONE OR $top >= $moved)
} COMMENT "The last thing that was seen about the container of an object is that it has none.";

DEFINE FUNCTION OVERWRITE fn::internal::containers($objects: array, $known: array, $q: object) -> array {
	LET $rows = array::flatten($objects.map(|$o| {
		LET $type = $o.domain_type;
		LET $kinds = $q.containment.filter(|$k| $k.part = $type);
		LET $links = IF $kinds.len() = 0 { [] } ELSE { fn::internal::holding($o->linked_to, $q) };
		$kinds.map(|$k| {
			LET $to = ($links.filter(|$e| $e.association = $k.id)).map(|$e| $e.out);
			-- a type that can contain itself has a top
			{ object: $o, whole: $k.whole, to: $to, open: $to.len() = 0 AND !($k.whole = $k.part AND fn::internal::at_top($o, $k.id, $q)) }
		})
	}));
	LET $next = array::complement(array::distinct(array::flatten($rows.map(|$x| $x.to))), $known);
	IF $next.len() = 0 { $rows } ELSE { array::concat($rows, fn::internal::containers($next, array::concat($known, $next), $q)) }
} COMMENT "For an object and everything that contains it: the containers by kind, and whether one is missing in the map.";

DEFINE FUNCTION OVERWRITE fn::internal::upward($types: array, $containment: array) -> array {
	LET $next = array::complement(array::distinct(($containment.filter(|$k| $types CONTAINS $k.part)).map(|$k| $k.whole)), $types);
	IF $next.len() = 0 { $types } ELSE { fn::internal::upward(array::concat($types, $next), $containment) }
} COMMENT "Types and everything that can contain them, at any level.";

DEFINE FUNCTION OVERWRITE fn::internal::around($object: record<object | application>, $q: object) -> object {
	LET $rows = IF record::tb($object) = 'object' { fn::internal::containers([$object], [$object], $q) } ELSE { [] };
	{
		chain: array::distinct(array::concat([$object], array::flatten($rows.map(|$x| $x.to)))),
		-- the types that could contain it as well, because no such link is recorded, each with the object of the chain that could be inside
		open: array::distinct(array::flatten(($rows.filter(|$x| $x.open)).map(|$x| fn::internal::upward([$x.whole], $q.containment).map(|$t| { type: $t, object: $x.object }))))
	}
} COMMENT "An object with everything that contains it, and the types of containers that are not known.";

-- does a condition hold for an object?

DEFINE FUNCTION OVERWRITE fn::internal::setting_of($setting: record<setting>, $who: record<identity>, $q: object) -> option<object> {
	LET $asked = ($q.context.settings ?? []).find(|$s| $s.setting = $setting);
	IF $asked != NONE { RETURN { value: $asked.value, how: IF $q.at = NONE { 'is in the requested context' } ELSE { 'was in the captured request' } } };
	LET $rows = array::flatten((SELECT id, settings FROM type::table('observation_context') WHERE identity = $who AND type::is_array(settings)).filter(|$x| $x.settings.any(|$s| $s.setting = $setting)).map(|$x| {
		LET $had = $x.settings.find(|$s| $s.setting = $setting).value;
		LET $seen = SELECT VALUE last_seen FROM type::table('context_seen') WHERE context = $x.id;
		LET $last = IF $q.at = NONE OR $seen[0] < $q.at { $seen[0] } ELSE { time::max(SELECT VALUE observed_at FROM array::concat($x.id<~interaction_occurrence, $x.id<~ui_observation) WHERE observed_at < $q.at) };
		IF $last = NONE { [] } ELSE { [{ value: $had, at: $last }] }
	}));
	LET $newest = (SELECT * FROM $rows ORDER BY at DESC LIMIT 1)[0];
	IF $newest = NONE { NONE } ELSE { { value: $newest.value, how: 'was last seen at ' + fn::internal::time($newest.at) } }
} COMMENT "The value of a setting: the one that the request names, or else the one last recorded for this identity.";

DEFINE FUNCTION OVERWRITE fn::internal::compare($seen: any, $comparison: string, $value: any) -> option<bool> {
	IF $comparison = 'is' { RETURN $seen = $value };
	IF $comparison = 'is not' { RETURN $seen != $value };
	IF $comparison = 'is present' { RETURN $seen != NONE AND $seen != NULL AND $seen != '' };
	IF $comparison = 'is absent' { RETURN $seen = NONE OR $seen = NULL OR $seen = '' };
	IF $comparison = 'contains' { RETURN string::contains(<string> $seen, <string> $value) };
	LET $number = |$x: any| IF type::is_number($x) { <float> $x } ELSE IF type::is_string($x) AND string::is_numeric($x) { <float> $x } ELSE { NONE };
	LET $a = $number($seen);
	LET $b = $number($value);
	IF $a = NONE OR $b = NONE { NONE } ELSE IF $comparison = 'is less than' { $a < $b } ELSE { $a > $b }
} COMMENT "One comparison of a value that was seen. NONE if the two cannot be compared.";

DEFINE FUNCTION OVERWRITE fn::internal::test_object($t: object, $o: record<object>, $q: object) -> object {
	LET $words = fn::internal::condition_words([$t], NONE);
	LET $x = $t.subject;
	LET $present = $t.comparison IN ['is present', 'is'];
	IF record::tb($x) = 'state' {
		LET $h = fn::internal::history($o, $q.at, $q.context.absent ?? []);
		LET $now = $h.states[$x.lifecycle];
		LET $out = $h.ruled_out.find(|$y| $y.state = $x AND ($now = NONE OR $y.at > $now.at));
		IF $out != NONE { RETURN { ok: !$present, why: fn::internal::label($x) + ' was ruled out at ' + fn::internal::time($out.at) } };
		IF $now = NONE { RETURN { why: $words + ': the ' + $x.lifecycle + ' state of this object is not recorded' } };
		RETURN { ok: IF type::is_record($now.state) { ($now.state = $x) = $present } ELSE { NONE }, why: 'its ' + $x.lifecycle + ' state is ' + fn::internal::state_words($now) }
	};
	IF record::tb($x) = 'property' {
		LET $values = fn::internal::history($o, $q.at, $q.context.absent ?? []).values;
		LET $path = $x.domain_type.slug + '/' + $x.slug;
		LET $seen = $values[$path] ?? $values[$x.slug];
		IF $seen = NONE { RETURN { why: $words + ': the last ' + $x.slug + ' of this object is not recorded' } };
		RETURN { ok: fn::internal::compare($seen.value, $t.comparison, $t.value), why: $x.slug + ' was last seen as ' + <string> $seen.value + ' at ' + (fn::internal::time($seen.at) ?? 'an unknown time') }
	};
	-- an association: which end is this object?
	LET $a = SELECT id, in, out, out_role, kind FROM ONLY $x;
	LET $end = IF $a.in = $a.out { $t.value } ELSE IF $a.in = $o.domain_type { 'in' } ELSE { 'out' };
	IF $end NOT IN ['in', 'out'] OR $t.comparison NOT IN ['is present', 'is absent'] { RETURN { why: $words + ': no such link of this object is recorded' } };
	LET $linked = (fn::internal::holding(IF $end = 'in' { $o->linked_to } ELSE { $o<-linked_to }, $q)).filter(|$e| $e.association = $x).map(|$e| IF $end = 'in' { $e.out } ELSE { $e.in });
	LET $owned = IF $end = 'in' AND $a.out_role != NONE { (fn::internal::holding($o->owned_by, $q)).filter(|$e| $e.kind = $a.out_role).map(|$e| $e.out) } ELSE { [] };
	LET $all = array::concat($linked, $owned);
	IF $all.len() > 0 { RETURN { ok: $t.comparison = 'is present', why: 'linked by ' + $x.key + ' to ' + fn::internal::label($all[0]) } };
	IF $end = 'in' AND $a.in = $a.out AND $a.kind = 'containment' AND fn::internal::at_top($o, $x, $q) { RETURN { ok: $t.comparison = 'is absent', why: 'not linked by ' + $x.key + ': it is at the top' } };
	{ why: $words + ': no such link of this object is recorded' }
} COMMENT "One test of a condition for one object: { ok, why }. ok is missing if it is not known.";

DEFINE FUNCTION OVERWRITE fn::internal::test($t: object, $object: record<object | application>, $who: record<identity>, $around: object, $q: object) -> object {
	LET $words = fn::internal::condition_words([$t], NONE);
	LET $kind = IF type::is_record($t.subject) { record::tb($t.subject) } ELSE { NONE };
	IF $kind = 'setting' {
		LET $s = fn::internal::setting_of($t.subject, $who, $q);
		IF $s = NONE { RETURN { why: $words + ': no value of this setting is recorded for ' + fn::internal::label($who) } };
		RETURN { ok: IF $t.comparison IN ['is', 'is not', 'is present', 'is absent'] { fn::internal::compare($s.value, $t.comparison, $t.value) } ELSE { NONE }, why: fn::internal::label($t.subject) + ' = ' + $s.value + ' ' + $s.how }
	};
	IF $kind NOT IN ['state', 'property', 'association'] { RETURN { why: $words } };
	LET $types = IF $kind = 'association' { [$t.subject.in, $t.subject.out] } ELSE { [$t.subject.domain_type] };
	IF record::tb($object) = 'object' AND $types CONTAINS $object.domain_type { RETURN fn::internal::test_object($t, $object, $q) };
	-- a test about another type concerns every object of that type that contains this one
	LET $about = array::slice($around.chain, 1).filter(|$x| $types CONTAINS $x.domain_type);
	LET $more = $around.open.any(|$x| $types CONTAINS $x.type);
	IF $about.len() = 0 AND !$more { RETURN { why: $words + ': how this object is related to it is not recorded' } };
	LET $all = array::concat($about.map(|$x| { LET $r = fn::internal::test_object($t, $x, $q); { ok: $r.ok, why: fn::internal::label($x) + ': ' + $r.why } }), IF $more { [{ ok: NONE, why: $words + ': what contains this object is not recorded' }] } ELSE { [] });
	-- is not and is absent must hold for each of them, the others for one of them
	LET $first = $t.comparison NOT IN ['is not', 'is absent'];
	$all.find(|$x| $x.ok = $first) ?? $all.find(|$x| $x.ok = NONE) ?? $all[0]
} COMMENT "One test of a condition for an object or for what contains it: { ok, why }.";

DEFINE FUNCTION OVERWRITE fn::internal::condition_holds($condition: option<condition>, $object: record<object | application>, $who: record<identity>, $around: object, $q: object) -> object {
	IF ($condition ?? []).len() = 0 { RETURN { why: 'it has no condition that can be compared' } };
	LET $all = $condition.map(|$t| fn::internal::test($t, $object, $who, $around, $q));
	-- one test that fails is enough, even if another one is not known
	LET $fails = $all.find(|$x| $x.ok = false);
	IF $fails != NONE { RETURN $fails };
	LET $open = $all.filter(|$x| $x.ok = NONE);
	IF $open.len() > 0 { { why: $open.map(|$x| $x.why).join('; ') } } ELSE { { ok: true, why: $all.map(|$x| $x.why).join('; ') } }
} COMMENT "Whether a condition holds for an object: { ok, why }. ok is missing if it is not known.";

DEFINE FUNCTION OVERWRITE fn::internal::rule_holds($rule: record<rule>, $object: record<object | application>, $who: record<identity>, $around: object, $q: object) -> object {
	LET $condition = fn::internal::here($rule, $q.context).condition ?? $rule.condition;
	IF !type::is_object($condition) { RETURN fn::internal::condition_holds($condition, $object, $who, $around, $q) };
	-- which revision applies here is not known: each one is tried
	LET $each = $condition.either.map(|$x| fn::internal::condition_holds($x.value, $object, $who, $around, $q));
	IF $each[0].ok != NONE AND $each.all(|$x| $x.ok = $each[0].ok) { $each[0] } ELSE { { why: 'which revision of ' + $rule.key + ' applies here is not known' } }
} COMMENT "Whether a rule holds for an object, with the revision that applies in the context.";

DEFINE FUNCTION OVERWRITE fn::internal::can_be_checked($rule: record<rule>) -> bool {
	LET $all = array::concat([$rule.condition], $rule.revisions.values.condition).filter(|$x| $x != NONE AND $x != NULL);
	$all.len() > 0 AND $all.all(|$c| $c.all(|$t| type::is_record($t.subject) AND record::tb($t.subject) IN ['state', 'property', 'association', 'setting']))
} COMMENT "The condition of a rule can be checked against an object at all.";

-- the permissions and rules of an operation

DEFINE FUNCTION OVERWRITE fn::internal::places($claims: array) -> array {
	array::distinct(array::flatten($claims.map(|$q| {
		LET $a = $q.applicability;
		IF $a != NONE { RETURN [{ stated: true, environment: $a.environment, release: $a.release, settings: IF $a.settings = 'all' { [] } ELSE { $a.settings } }] };
		(fn::internal::contexts($q)).map(|$x| {
			stated: false, environment: IF type::is_record($x.environment) { [$x.environment] } ELSE { 'unknown' }, release: IF type::is_record($x.release) { [$x.release] } ELSE { 'unknown' },
			settings: IF type::is_array($x.settings) { $x.settings.map(|$s| { setting: $s.setting, values: [$s.value] }) } ELSE { 'unknown' }
		})
	})))
} COMMENT "Where claims apply: what they state, or where their evidence was seen. Who was signed in is left aside.";

DEFINE FUNCTION OVERWRITE fn::internal::shared_place($a: object, $b: object) -> string {
	LET $of = |$x: object, $setting: any| IF type::is_array($x.settings) { $x.settings.find(|$s| $s.setting = $setting).values } ELSE { NONE };
	LET $both = |$x: any, $y: any| IF !type::is_array($x) OR !type::is_array($y) { 'possible' } ELSE IF array::intersect($x, $y).len() > 0 { 'yes' } ELSE { 'no' };
	LET $parts = array::concat(
		['environment', 'release'].map(|$d| IF $a[$d] = 'all' OR $b[$d] = 'all' { 'yes' } ELSE { $both($a[$d], $b[$d]) }),
		array::distinct(array::flatten([$a, $b].map(|$x| IF type::is_array($x.settings) { $x.settings.map(|$s| $s.setting) } ELSE { [] }))).map(|$k| {
			LET $x = $of($a, $k);
			LET $y = $of($b, $k);
			-- a statement that does not name a setting does not depend on it; a request during which it was not recorded can
			IF $x = NONE { IF $a.stated { 'yes' } ELSE { 'possible' } } ELSE IF $y = NONE { IF $b.stated { 'yes' } ELSE { 'possible' } } ELSE { $both($x, $y) }
		})
	);
	['no', 'possible'].find(|$w| $parts CONTAINS $w) ?? 'yes'
} COMMENT "Two places share a context: yes, possible, or no.";

DEFINE FUNCTION OVERWRITE fn::internal::overlap($a: object, $b: object) -> bool {
	fn::internal::shared_place($a, $b) = 'yes'
} COMMENT "It is certain that two places share a context.";

DEFINE FUNCTION OVERWRITE fn::internal::law($operation: record<operation>, $c: object) -> object {
	LET $permissions = (SELECT id, role, effect, reach, limited_by, fn::internal::status(id, $c) AS s FROM $operation<~permission).filter(|$x| $x.s.level < 3).map(|$x| object::extend($x, {
		disputed: $x.s.level = 2 OR $x.s.disputed != NONE, possible: $x.s.level = 1,
		-- what no accepted claim says is not known
		reach: IF ($x.s.unclaimed ?? []) CONTAINS 'reach' { 'unknown' } ELSE { $x.reach },
		-- a limit that is itself uncertain
		limit_doubt: IF $x.limited_by = NONE OR record::tb($x.limited_by) != 'rule' { NONE } ELSE {
			LET $s = fn::internal::status($x.limited_by, $c);
			IF fn::internal::standing($x.limited_by, $c) = 'candidate' OR ($x.s.unclaimed ?? []) CONTAINS 'limited_by' { 'only a candidate' } ELSE IF $s.level = 2 OR ($s.disputed ?? []) CONTAINS 'condition' { 'disputed' } ELSE IF ($s.unclaimed ?? []) CONTAINS 'condition' { 'without an accepted claim for its condition' } ELSE { NONE }
		}
	}));
	LET $rules = (SELECT id, out FROM $operation->governed_by).map(|$e| {
		LET $s = [fn::internal::status($e.id, $c), fn::internal::status($e.out, $c)];
		{ rule: $e.out, s: $s[1], keep: $s.all(|$x| $x.level < 3), disputed: $s.any(|$x| $x.level = 2 OR ($x.disputed ?? []) CONTAINS 'condition'), possible: $s.any(|$x| $x.level = 1), checkable: fn::internal::can_be_checked($e.out), open: ($s[1].unclaimed ?? []) CONTAINS 'condition' }
	}).filter(|$x| $x.keep);
	-- two permissions of one role that contradict each other, although nothing says that both hold in one context
	LET $pairs = array::flatten($permissions.filter(|$x| $x.effect = 'allow').map(|$x| $permissions.filter(|$y| {
		LET $r = [$x.reach, $y.reach].map(|$z| { kind: $z.split('-')[0], of: array::slice($z.split('-'), 1).join('-') });
		$y.effect = 'none' AND $y.role = $x.role AND $y.limited_by = $x.limited_by AND !(array::sort($r.map(|$z| $z.kind)) = ['others', 'own'] AND $r[0].of = $r[1].of)
	}).map(|$y| {
		LET $sides = [$x.id, $y.id].map(|$p| fn::internal::places(SELECT VALUE in FROM $p<-covers WHERE in.missing = NONE AND in.standing IN ['active', 'disputed']));
		LET $together = $sides.any(|$z| $z.len() = 0) OR $sides[0].any(|$a| $sides[1].any(|$b| fn::internal::overlap($a, $b)));
		{ allow: $x.id, none: $y.id, together: $together, wins: IF ($x.s.level = 0) != ($y.s.level = 0) { IF $x.s.level = 0 { 'allow' } ELSE { 'none' } } ELSE { NONE } }
	}).filter(|$z| !$z.together)));
	{ permissions: $permissions, rules: $rules, pairs: $pairs }
} COMMENT "The permissions and rules that decide about an operation in the context, and the permissions that contradict each other.";

DEFINE FUNCTION OVERWRITE fn::internal::has_owners($type: record<domain_type>, $kind: string) -> bool {
	($kind = 'anyone' AND $type->association.kind CONTAINS 'ownership') OR (SELECT VALUE id FROM array::flatten($type<~object->owned_by) WHERE $kind = 'anyone' OR kind = $kind).any(|$e| {
		LET $s = SELECT VALUE in.standing FROM $e<-covers WHERE in.missing = NONE;
		$s CONTAINS 'active' AND $s CONTAINSNOT 'disputed'
	})
} COMMENT "The map shows that objects of this type have an owner of this kind.";

DEFINE FUNCTION OVERWRITE fn::internal::held_by($role: record<role>, $c: object) -> option<string> {
	IF !fn::internal::several($role, $role.revisions, $c) { RETURN $role.held_by };
	-- if the context does not decide it, the latest revision counts
	LET $x = fn::internal::here($role, $c).held_by;
	IF type::is_object($x) { $role.held_by } ELSE { $x }
} COMMENT "Whether everybody holds a role in the context.";

DEFINE FUNCTION OVERWRITE fn::internal::roles_held($who: record<identity>, $q: object) -> array {
	LET $wide = (SELECT VALUE id FROM type::table('role') WHERE application = $q.application AND (held_by != NONE OR revisions != [])).map(|$r| { role: $r, by: fn::internal::held_by($r, $q.context) });
	array::concat((fn::internal::holding($who->has_role, $q)).map(|$e| { role: $e.out, on: $e.held_on, link: $e.id }),
		$wide.filter(|$x| $x.by = 'every visitor' OR ($x.by = 'every signed-in user' AND $who.signed_in = true)).map(|$x| { role: $x.role, on: 'application' }))
} COMMENT "The roles of an identity with the place where each is held, including those that everybody holds.";

-- one attempt. A fact that is not known has a name, such as limit:rule:x. Everything that could decide lists what it needs: pairs of a fact, or true or false, and what it must be.

DEFINE FUNCTION OVERWRITE fn::internal::attempt($who: record<identity>, $object: record<object | application>, $law: object, $q: object) -> object {
	LET $around = fn::internal::around($object, $q);
	LET $name = fn::internal::label($object);
	LET $held = fn::internal::roles_held($who, $q).map(|$h| object::extend($h, { here: IF $h.on = 'application' OR $around.chain CONTAINS $h.on { true } ELSE {
		-- it could contain the object if such a container is missing in the map, and if it does not lie inside the object itself
		LET $may = $around.open.filter(|$x| $x.type = $h.on.domain_type);
		LET $up = IF $may.len() = 0 { [] } ELSE { fn::internal::around($h.on, $q).chain };
		IF $may.any(|$x| $up CONTAINSNOT $x.object) { NONE } ELSE { false }
	} }));
	LET $certain = array::distinct(($held.filter(|$h| $h.here = true)).map(|$h| $h.role));
	LET $maybe = array::distinct(($held.filter(|$h| $h.here = NONE AND $certain CONTAINSNOT $h.role)).map(|$h| $h.on)).map(|$on| {
		on: $on, roles: array::complement(array::sort(array::distinct(($held.filter(|$h| $h.on = $on)).map(|$h| $h.role))), $certain)
	});
	-- objects on which the same roles are held count as one
	LET $groups = array::distinct($maybe.map(|$x| $x.roles)).map(|$r| {
		LET $on = array::sort(($maybe.filter(|$x| $x.roles = $r)).map(|$x| $x.on));
		{ fact: 'inside:' + <string> $on, roles: $r, on: $on }
	});
	LET $roles = array::concat($certain.map(|$r| { role: $r, here: true, on: array::distinct(($held.filter(|$h| $h.role = $r AND $h.here = true)).map(|$h| $h.on)) }),
		array::flatten($groups.map(|$g| $g.roles.map(|$r| { role: $r, here: $g.fact, on: $g.on }))));

	LET $mine = $law.permissions.filter(|$p| $held.any(|$h| $h.role = $p.role)).map(|$p| {
		LET $r = $p.reach.split('-');
		object::extend($p, { word: $r[0], of: IF $r.len() > 1 { array::slice($r, 1).join('-') } ELSE { 'anyone' } })
	});
	LET $owners = IF record::tb($object) = 'object' { fn::internal::holding($object->owned_by, $q) } ELSE { [] };
	LET $own = object::from_entries(array::distinct(($mine.filter(|$p| $p.word IN ['own', 'others'])).map(|$p| $p.of)).map(|$k| {
		LET $all = $owners.filter(|$e| $k = 'anyone' OR $e.kind = $k);
		[$k, IF $all.any(|$e| $e.out = $who) { true } ELSE IF $all.len() = 0 AND record::tb($object) = 'object' AND fn::internal::has_owners($object.domain_type, $k) { 'owner:' + $k } ELSE { false }]
	}));
	-- a permission for a single property does not take part
	LET $general = $mine.filter(|$p| $p.limited_by = NONE OR record::tb($p.limited_by) = 'rule');
	LET $limits = object::from_entries(array::distinct(($general.filter(|$p| $p.limited_by != NONE)).map(|$p| { rule: $p.limited_by, doubt: $p.limit_doubt })).map(|$x| [<string> $x.rule,
		IF $x.doubt != NONE { { why: fn::internal::label($x.rule) + ' is ' + $x.doubt } } ELSE { fn::internal::rule_holds($x.rule, $object, $who, $around, $q) }]));
	LET $used = array::flatten($general.map(|$p| {
		LET $id = <string> $p.id;
		LET $reach = IF $p.word = 'own' { [[$own[$p.of], true]] } ELSE IF $p.word = 'others' { [[$own[$p.of], false]] } ELSE IF $p.word = 'unknown' { [['reach:' + $id, true]] } ELSE { [] };
		LET $counts = IF $p.disputed { [['counts:' + $id, true]] } ELSE IF $p.possible { [['applies:' + $id, true]] } ELSE { [] };
		LET $limit = IF $p.limited_by = NONE { NONE } ELSE { $limits[<string> $p.limited_by] };
		LET $where = IF $p.word IN ['any', 'unknown'] { [{ here: true, on: array::distinct(($held.filter(|$h| $h.role = $p.role)).map(|$h| $h.on)) }] } ELSE { $roles.filter(|$r| $r.role = $p.role) };
		$where.map(|$x| {
			permission: $p.id, role: $p.role, effect: $p.effect, on: $x.on, s: $p.s, limited_by: $p.limited_by, limit_why: $limit.why,
			limit: IF $p.limited_by = NONE { true } ELSE { $limit.ok ?? 'limit:' + <string> $p.limited_by },
			reach: array::concat($reach, [[$x.here, true]]), needs: array::concat($counts, $reach, [[$x.here, true]])
		})
	})).filter(|$x| $x.reach.all(|$n| type::is_string($n[0]) OR $n[0] = $n[1]));
	LET $rules = $law.rules.map(|$x| {
		LET $id = <string> $x.rule;
		LET $h = IF $x.open { { why: fn::internal::label($x.rule) + ' is without an accepted claim for its condition' } } ELSE { fn::internal::rule_holds($x.rule, $object, $who, $around, $q) };
		object::extend($x, { ok: $h.ok, why: $h.why, aside: $h.ok = NONE AND !$x.checkable, broken: [
			[IF $x.disputed { 'counts:' + $id } ELSE { true }, true], [IF $x.possible { 'applies:' + $id } ELSE { true }, true], [$h.ok ?? 'limit:' + $id, false]
		] })
	});
	LET $gone = array::slice($around.chain, 1).filter(|$x| fn::internal::deleted_at($x, $q.at) != NONE);
	LET $names = |$list: array| { LET $n = $list.map(|$x| fn::internal::label($x)); IF $n.len() > 5 { array::slice($n, 0, 5).join(', ') + ' and ' + <string> ($n.len() - 5) + ' more' } ELSE { $n.join(', ') } };
	LET $asked = array::distinct(array::flatten(array::flatten([$used.map(|$x| $x.needs), $rules.filter(|$x| !$x.aside).map(|$x| $x.broken)])).map(|$n| $n[0]));
	LET $words = object::from_entries(array::concat(
		$gone.map(|$x| ['gone:' + <string> $x, 'whether it was deleted together with ' + fn::internal::label($x)]),
		array::flatten($general.map(|$p| [
			['counts:' + <string> $p.id, fn::internal::label($p.id) + ' is disputed'], ['applies:' + <string> $p.id, 'whether ' + fn::internal::label($p.id) + ' applies here: ' + ($p.s.note ?? 'not known')],
			['reach:' + <string> $p.id, 'the reach of ' + fn::internal::label($p.id) + (IF ($p.s.unclaimed ?? []) CONTAINS 'reach' { ', for which there is no accepted claim' } ELSE { '' })], ['limit:' + <string> $p.limited_by, $limits[<string> $p.limited_by].why]
		])),
		array::flatten($rules.map(|$x| [['counts:' + <string> $x.rule, fn::internal::label($x.rule) + ' is disputed'], ['applies:' + <string> $x.rule, 'whether ' + fn::internal::label($x.rule) + ' applies here'], ['limit:' + <string> $x.rule, $x.why]])),
		$law.pairs.map(|$x| ['which:' + <string> $x.allow + <string> $x.none, 'which of two permissions that contradict each other applies here: ' + fn::internal::label($x.allow) + ' or ' + fn::internal::label($x.none)]),
		$groups.map(|$g| [$g.fact, 'whether ' + $name + ' is inside ' + $names($g.on) + ', because what contains it is not recorded']),
		object::keys($own).map(|$k| ['owner:' + $k, IF $k = 'anyone' { 'who owns it' } ELSE { 'who its ' + $k + ' is' }])
	).filter(|$x| $x[1] != NONE));
	LET $pairs = $law.pairs.map(|$x| { allow: $x.allow, none: $x.none, first: IF $x.wins = NONE { 'which:' + <string> $x.allow + <string> $x.none } ELSE { $x.wins = 'allow' } });
	LET $facts = array::distinct(array::concat($gone.map(|$x| 'gone:' + <string> $x), array::filter($asked, |$f| type::is_string($f)), array::filter($used.map(|$x| $x.limit), |$f| type::is_string($f)), $groups.map(|$g| $g.fact),
		array::filter($pairs.filter(|$x| $used.any(|$u| $u.permission = $x.allow) AND $used.any(|$u| $u.permission = $x.none)).map(|$x| $x.first), |$f| type::is_string($f))));
	{
		around: $around, held: $held, used: $used, rules: $rules, pairs: $pairs, roles: $roles, words: $words, gone: $gone.map(|$x| 'gone:' + <string> $x),
		single: $mine.filter(|$p| $p.limited_by != NONE AND record::tb($p.limited_by) = 'property'),
		wide: object::from_entries($held.map(|$h| [<string> $h.role, { `every visitor`: 0, `every signed-in user`: 1 }[fn::internal::held_by($h.role, $q.context) ?? ''] ?? 2])),
		-- the order in which unknown facts are tried
		order: array::flatten(['gone', 'counts', 'applies', 'which', 'limit', 'inside', 'owner', 'reach'].map(|$k| array::sort($facts.filter(|$f| $f.starts_with($k + ':')))))
	}
} COMMENT "The roles, permissions and rules that could decide, if the uncertain links are as assumed, and the facts on which this depends.";

DEFINE FUNCTION OVERWRITE fn::internal::access_if($a: object, $known: object) -> object {
	LET $is = |$x: any| IF type::is_bool($x) { $x } ELSE { $known[$x] };
	LET $met = |$needs: array| {
		LET $each = $needs.map(|$n| { LET $v = $is($n[0]); IF $v = NONE { 'open' } ELSE { $n[1] = $v } });
		IF $each CONTAINS false { false } ELSE IF $each CONTAINS 'open' { NONE } ELSE { true }
	};
	LET $gone = $a.gone.map(|$x| $is($x));
	IF $gone CONTAINS true { RETURN { result: 'no longer there' } };
	LET $rules = $a.rules.filter(|$x| !$x.aside).map(|$x| { broken: $x.broken, is: $met($x.broken) });
	LET $live = $a.used.map(|$x| { permission: $x.permission, role: $x.role, effect: $x.effect, limit: $x.limit, needs: $x.needs, live: $met($x.needs), ok: $is($x.limit) }).filter(|$x| $x.live != false AND ($x.effect != 'block' OR $x.ok != false));
	IF $gone CONTAINSNOT NONE {
		-- a rule that does not hold, or a block, refuses whatever the roles are
		IF $rules.any(|$x| $x.is = true) OR $live.any(|$x| $x.effect = 'block' AND $x.live = true AND $x.ok = true) { RETURN { result: 'refused' } };
		LET $could_refuse = $rules.any(|$x| $x.is = NONE) OR $live.any(|$x| $x.effect = 'block');
		IF !$could_refuse AND $live.any(|$x| $x.effect = 'allow' AND $x.live = true AND $x.ok = true AND !$a.pairs.any(|$p| $p.allow = $x.permission AND $is($p.first) != true AND $live.any(|$y| $y.permission = $p.none))) { RETURN { result: 'allowed' } }
	};
	LET $open = array::filter(array::distinct(array::concat(
		$a.gone, array::flatten($rules.filter(|$x| $x.is = NONE).map(|$x| $x.broken.map(|$n| $n[0]))), array::flatten($live.filter(|$x| $x.live = NONE OR $x.ok = NONE).map(|$x| $x.needs.map(|$n| $n[0]).append($x.limit))),
		$a.roles.map(|$r| $r.here), $a.pairs.filter(|$p| $live.any(|$x| $x.permission = $p.allow) AND $live.any(|$x| $x.permission = $p.none)).map(|$p| $p.first)
	)), |$f| type::is_string($f) AND $known[$f] = NONE);
	IF $open.len() > 0 { RETURN { next: $a.order.find(|$f| $open CONTAINS $f) } };
	-- everything is known. Of two permissions that contradict each other one counts, and an allow whose limit does not hold counts as none
	LET $ids = $live.map(|$x| $x.permission);
	LET $lost = $a.pairs.filter(|$p| $ids CONTAINS $p.allow AND $ids CONTAINS $p.none).map(|$p| IF $is($p.first) { $p.none } ELSE { $p.allow });
	LET $says = $live.filter(|$x| $lost CONTAINSNOT $x.permission AND ($x.ok OR $x.effect = 'allow')).map(|$x| { role: $x.role, effect: IF $x.ok { $x.effect } ELSE { 'none' } });
	IF $says.any(|$x| $x.effect = 'allow') { RETURN { result: 'allowed' } };
	LET $none = array::distinct($says.map(|$x| $x.role));
	LET $here = array::distinct(array::concat($none, ($a.roles.filter(|$r| $is($r.here))).map(|$r| $r.role)));
	-- a none also covers the wider roles that everyone with its own role holds
	LET $top = array::max($none.map(|$r| $a.wide[<string> $r])) ?? -1;
	LET $silent = $here.filter(|$r| $none CONTAINSNOT $r AND $a.wide[<string> $r] >= $top);
	{ result: IF $none.len() > 0 AND $silent.len() = 0 { 'not given' } ELSE { 'unknown' }, silent: $silent }
} COMMENT "The result if some of the unknown facts are as given. next is a fact on which it still depends.";

DEFINE FUNCTION OVERWRITE fn::internal::access_tree($a: object, $known: object) -> string | object {
	LET $r = fn::internal::access_if($a, $known);
	IF $r.result != NONE { RETURN $r.result };
	fn::internal::branch($r.next, fn::internal::access_tree($a, object::extend($known, object::from_entries([[$r.next, true]]))), fn::internal::access_tree($a, object::extend($known, object::from_entries([[$r.next, false]]))))
} COMMENT "The result for every combination of the unknown facts: a result, or { fact, yes, no }. A fact that makes no difference does not appear.";

DEFINE FUNCTION OVERWRITE fn::internal::branch($fact: string, $yes: string | object, $no: string | object) -> string | object {
	IF $yes = $no { $yes } ELSE { { fact: $fact, yes: $yes, no: $no } }
} COMMENT "One step of a decision, unless both ways lead to the same.";

DEFINE FUNCTION OVERWRITE fn::internal::settle($tree: string | object, $names: object) -> string | object {
	IF type::is_string($tree) { $names[$tree] ?? $tree } ELSE { fn::internal::branch($tree.fact, fn::internal::settle($tree.yes, $names), fn::internal::settle($tree.no, $names)) }
} COMMENT "Replaces results in a decision and joins what has become equal.";

DEFINE FUNCTION OVERWRITE fn::internal::join_attempts($tries: array, $links: array) -> string | object {
	IF $links.len() = 0 { RETURN $tries[0].tree };
	LET $l = <string> $links[0];
	LET $rest = array::slice($links, 1);
	fn::internal::branch('link:' + $l, fn::internal::join_attempts($tries.filter(|$t| $t.trust[$l]), $rest), fn::internal::join_attempts($tries.filter(|$t| !$t.trust[$l]), $rest))
} COMMENT "Joins the decisions of the attempts, one for every assumption about the uncertain links.";

DEFINE FUNCTION OVERWRITE fn::internal::ends_of($tree: string | object, $all_apply: bool) -> array {
	IF type::is_string($tree) { RETURN [{ result: $tree, all_apply: $all_apply }] };
	array::distinct(array::concat(fn::internal::ends_of($tree.yes, $all_apply), fn::internal::ends_of($tree.no, $all_apply AND !$tree.fact.starts_with('applies:'))))
} COMMENT "The possible results of a decision. all_apply: every permission and rule that might not apply in the context does.";

DEFINE FUNCTION OVERWRITE fn::internal::facts_of($tree: string | object) -> array<string> {
	IF type::is_string($tree) { [] } ELSE { array::distinct(array::concat([$tree.fact], fn::internal::facts_of($tree.yes), fn::internal::facts_of($tree.no))) }
} COMMENT "The facts on which a decision depends.";

DEFINE FUNCTION OVERWRITE fn::internal::given($tree: string | object, $known: object) -> string | object {
	IF type::is_string($tree) { RETURN $tree };
	LET $is = $known[$tree.fact];
	IF $is = NONE { fn::internal::branch($tree.fact, fn::internal::given($tree.yes, $known), fn::internal::given($tree.no, $known)) } ELSE IF $is { fn::internal::given($tree.yes, $known) } ELSE { fn::internal::given($tree.no, $known) }
} COMMENT "What is left of a decision if some of its facts are as given.";

DEFINE FUNCTION OVERWRITE fn::internal::ways($facts: array) -> array {
	$facts.fold([{}], |$all, $f| array::flatten($all.map(|$t| [true, false].map(|$b| object::extend($t, object::from_entries([[<string> $f, $b]]))))))
} COMMENT "Every combination of facts that can be true or false.";

-- roles that may be missing in the map

DEFINE FUNCTION OVERWRITE fn::internal::opening($type: record<domain_type>) -> array {
	-- operations whose requests name an object of the type; a list or a search opens nothing
	LET $ends = array::distinct($type<-field_represents.in.contract)<-accepts_contract.in;
	LET $takes = array::flatten(array::flatten($ends).map(|$x| IF record::tb($x) = 'endpoint' { $x<-binds_to.in } ELSE { [$x.in] }));
	LET $operations = array::intersect(array::distinct($takes), array::distinct($type<-concerns_object.in));
	(SELECT id, role, reach FROM array::flatten($operations<~permission) WHERE effect = 'allow').filter(|$p| {
		LET $s = SELECT VALUE in.standing FROM $p.id<-covers WHERE in.missing = NONE;
		$s CONTAINS 'active' AND $s CONTAINSNOT 'disputed'
	}).map(|$p| { LET $r = $p.reach.split('-'); { role: $p.role, word: $r[0], of: IF $r.len() > 1 { array::slice($r, 1).join('-') } ELSE { 'anyone' } } })
} COMMENT "The permissions that allow an operation on an object of this type.";

DEFINE FUNCTION OVERWRITE fn::internal::gives_access($who: record<identity>, $object: record<object>, $q: object) -> bool {
	LET $rights = fn::internal::opening($object.domain_type);
	LET $chain = fn::internal::around($object, $q).chain;
	LET $kinds = (fn::internal::holding($object->owned_by, $q)).filter(|$e| $e.out = $who).map(|$e| $e.kind);
	fn::internal::roles_held($who, $q).any(|$h| {
		LET $here = $h.on = 'application' OR $chain CONTAINS $h.on;
		$rights.any(|$p| $p.role = $h.role AND ($p.word IN ['any', 'unknown'] OR ($here AND ($p.word = 'within' OR ($kinds.any(|$k| $p.of = 'anyone' OR $k = $p.of) = ($p.word = 'own'))))))
	})
} COMMENT "A role that the identity held at that moment allows an operation on this object.";

DEFINE FUNCTION OVERWRITE fn::internal::role_missing($who: record<identity>, $chain: array, $q: object, $only: option<array>) -> bool {
	LET $objects = array::filter($chain, |$x| record::tb($x) = 'object');
	LET $seen = SELECT out, in, how, in.observed_at AS at FROM array::flatten(($only ?? $objects)<-involves) WHERE copy_of = NONE AND in.context.identity = $who AND (in.origin = NONE OR in.origin = 'normal');
	-- opened: a request or page address that names the object returned, showed or changed it
	LET $opened = (SELECT out, in, at, array::group(how) AS how FROM $seen GROUP BY out, in, at).filter(|$x| $x.at != NONE AND ($x.how CONTAINS 'changed' OR ($x.how CONTAINS 'requested' AND $x.how CONTAINSANY ['returned', 'shown'])));
	-- between two changes of roles, owners and links, one look is enough
	LET $turns = array::filter(array::flatten(array::concat($who->has_role.periods, array::flatten($objects->owned_by.periods), array::flatten($objects->linked_to.periods)).flatten().map(|$p| [$p.from, $p.until])), |$t| $t != NONE);
	LET $looks = array::distinct($opened.map(|$x| { object: $x.out, before: $turns.filter(|$t| $t < $x.at).len(), with: $turns.filter(|$t| $t <= $x.at).len() })).map(|$y| {
		object: $y.object, at: $opened.find(|$x| $x.out = $y.object AND $turns.filter(|$t| $t < $x.at).len() = $y.before AND $turns.filter(|$t| $t <= $x.at).len() = $y.with).at
	});
	-- just before the request or just after it, because the request itself can have changed the links
	$looks.any(|$x| !fn::internal::gives_access($who, $x.object, object::extend($q, { at: $x.at })) AND !fn::internal::gives_access($who, $x.object, object::extend($q, { at: $x.at + 1ms })))
} COMMENT "The identity opened the object, or something that contains it, in ordinary use, although none of its recorded roles gave access to it then. With a fourth argument, only these objects count.";

-- the expected result

DEFINE FUNCTION OVERWRITE fn::internal::uncertain_links($who: record<identity>, $object: record<object | application>, $law: object, $q: object) -> array {
	LET $doubtful = |$links: array| array::filter(array::distinct($links), |$e| fn::internal::standing($e, $q.context) IN ['candidate', 'disputed']);
	LET $all = fn::internal::around($object, object::extend($q, { trust_all: true })).chain;
	LET $objects = array::filter($all, |$x| record::tb($x) = 'object');
	LET $could = IF $objects.len() = 0 { [] } ELSE { fn::internal::upward([$object.domain_type], $q.containment) };
	-- a role that says nothing about this operation matters only where it is held on something that contains the object
	LET $held = SELECT VALUE id FROM $who->has_role WHERE fn::internal::holds(periods, $q.at) OR fn::internal::periods_open(id);
	LET $roles = ($doubtful($held)).filter(|$e| $e.held_on = 'application' OR $could CONTAINS $e.held_on.domain_type OR $law.permissions.any(|$p| $p.role = $e.out));
	LET $links = array::concat(array::flatten($objects->linked_to), array::flatten($objects->owned_by), IF $objects.len() > 0 { $objects[0]<-linked_to } ELSE { [] });
	array::sort(array::concat($roles, $doubtful($links)))
} COMMENT "The roles, owners and links that could decide but are only candidates or disputed.";

DEFINE FUNCTION OVERWRITE fn::internal::link_words($link: record, $c: object) -> string {
	LET $e = SELECT in, out, held_on FROM ONLY $link;
	fn::internal::label($e.in) + { has_role: ' has the role ', owned_by: ' is owned by ', linked_to: ' is linked to ' }[record::tb($link)] + fn::internal::label($e.out)
		+ (IF type::is_record($e.held_on) { ' on ' + fn::internal::label($e.held_on) } ELSE { '' }) + (IF fn::internal::periods_open($link) { ' (without an accepted claim about when)' } ELSE IF fn::internal::standing($link, $c) = 'candidate' { ' (only a candidate)' } ELSE { ' (disputed)' })
} COMMENT "An uncertain role, owner or link in words.";

DEFINE FUNCTION OVERWRITE fn::internal::expected($who: record<identity>, $object: record<object | application>, $law: object, $q: object) -> object {
	LET $nothing = { used: [], rules: [], single: [], silent: [], possible: [], held: [], chain: [$object], hidden: 0 };
	LET $deleted = IF record::tb($object) = 'object' { fn::internal::deleted_at($object, $q.at) } ELSE { NONE };
	IF $deleted != NONE { RETURN object::extend($nothing, { result: 'no longer there', because: [fn::internal::label($object) + ' was deleted at ' + fn::internal::time($deleted) + ', and nothing showed it later'] }) };
	LET $links = fn::internal::uncertain_links($who, $object, $law, $q);
	LET $about = $links.map(|$l| fn::internal::link_words($l, $q.context));
	IF $links.len() > 6 { RETURN object::extend($nothing, { result: 'depends on unknown facts', because: array::concat(['there are too many uncertain links to try them all'], $about) }) };
	LET $tries = (fn::internal::ways($links)).map(|$t| {
		LET $mine = object::extend($q, { trust: $t });
		{ trust: $t, q: $mine, a: fn::internal::attempt($who, $object, $law, $mine) }
	});
	LET $first = $tries[0].a;
	LET $words = object::extend($tries.fold({}, |$all, $x| object::extend($all, $x.a.words)), object::from_entries(array::sequence(0, $links.len()).map(|$i| ['link:' + <string> $links[$i], $about[$i]])));
	-- a permission that does not apply in every attempt is not certain
	LET $used = array::distinct(array::flatten($tries.map(|$x| $x.a.used.map(|$u| { permission: $u.permission, on: $u.on })))).map(|$k| {
		LET $each = $tries.map(|$x| $x.a.used.find(|$u| $u.permission = $k.permission AND $u.on = $k.on));
		LET $u = $each.find(|$x| $x != NONE);
		LET $open = array::distinct(array::flatten(array::filter($each, |$x| $x != NONE).map(|$x| $x.reach.map(|$n| $n[0])))).filter(|$f| type::is_string($f));
		LET $always = $each.all(|$x| $x != NONE AND $x.limit = $u.limit);
		object::extend($u, { reaches: $open.len() = 0 AND $always, reach_why: IF $open.len() > 0 { $open.map(|$f| $words[$f]).join('; ') } ELSE IF $always { NONE } ELSE { $about.join('; ') } })
	});
	-- of two that contradict each other, the one that is only known elsewhere is left out where the other reaches the object
	LET $hidden = $used.filter(|$x| $first.pairs.any(|$p| ($p.first = true AND $p.none = $x.permission AND $used.any(|$y| $y.permission = $p.allow AND $y.reaches)) OR ($p.first = false AND $p.allow = $x.permission AND $used.any(|$y| $y.permission = $p.none AND $y.reaches)))).map(|$x| $x.permission);
	LET $base = {
		used: $used.filter(|$x| $hidden CONTAINSNOT $x.permission), hidden: array::distinct($hidden).len(), rules: $first.rules, single: array::distinct(array::flatten($tries.map(|$x| $x.a.single))),
		held: $first.held, chain: $tries[$tries.len() - 1].a.around.chain, silent: [], possible: []
	};
	LET $most = array::max($tries.map(|$x| $x.a.order.len()));
	IF $most > 12 { RETURN object::extend($base, { result: 'depends on unknown facts', because: array::concat(['there are too many unknown facts to try them all'], object::values($words)) }) };
	LET $trees = $tries.map(|$x| {
		LET $tree = fn::internal::access_tree($x.a, {});
		-- a refusal because no role gives the permission is not certain if a role may be missing
		{ trust: $x.trust, tree: IF fn::internal::ends_of($tree, true).any(|$y| $y.result = 'not given') {
			fn::internal::settle($tree, { `not given`: IF fn::internal::role_missing($who, $x.a.around.chain, $x.q) { 'a role may be missing' } ELSE { 'refused' } })
		} ELSE { $tree } }
	});
	LET $tree = fn::internal::join_attempts($trees, $links);
	LET $plain = fn::internal::settle($tree, { `a role may be missing`: 'unknown' });
	LET $facts = fn::internal::facts_of($plain);
	LET $because = array::distinct($facts.map(|$f| $words[$f]));
	-- disputed, if the result is not the same whichever side of a dispute is right
	LET $disputes = $facts.filter(|$f| $f.starts_with('counts:'));
	IF $disputes.len() > 6 OR ($disputes.len() > 0 AND array::distinct((fn::internal::ways($disputes)).map(|$w| array::sort(array::distinct(fn::internal::ends_of(fn::internal::given($plain, $w), true).map(|$x| $x.result))))).len() > 1) {
		RETURN object::extend($base, { result: 'disputed', because: $because })
	};
	LET $ends = fn::internal::ends_of(IF $disputes.len() = 0 { $tree } ELSE { fn::internal::given($tree, object::from_entries($disputes.map(|$f| [$f, true]))) }, true);
	IF type::is_string($plain) { RETURN object::extend($base, {
		result: $plain, silent: fn::internal::access_if($tries[$tries.len() - 1].a, object::from_entries($tries[$tries.len() - 1].a.order.map(|$f| [$f, false]))).silent ?? [],
		because: IF $plain = 'unknown' AND $ends.any(|$x| $x.result = 'a role may be missing') { ['the identity opened the object in ordinary use, but no recorded role gave access to it, so a role may be missing'] } ELSE { [] }
	}) };
	-- if the only alternative is that nothing is recorded, because a permission or rule might not apply here, the result is possibly applicable
	LET $full = array::distinct(($ends.filter(|$x| $x.all_apply)).map(|$x| IF $x.result = 'a role may be missing' { 'unknown' } ELSE { $x.result }));
	LET $may = $facts.filter(|$f| $f.starts_with('applies:'));
	IF $may.len() > 0 AND $full.len() = 1 AND $ends.all(|$x| $x.result IN ['unknown', $full[0]]) { RETURN object::extend($base, { result: $full[0], possible: array::distinct($may.map(|$f| $words[$f])), because: [] }) };
	object::extend($base, { result: 'depends on unknown facts', because: $because })
} COMMENT "The expected result for an identity, an object and the operation behind $law, with what decides it. Every combination of facts that are not known is tried.";

-- check_access

DEFINE FUNCTION OVERWRITE fn::internal::context_of($x: record<observation_context>, $absent: array) -> object {
	{
		environment: IF type::is_record($x.environment) { $x.environment } ELSE { NONE }, release: IF type::is_record($x.release) { $x.release } ELSE { NONE }, actor: NONE,
		settings: IF type::is_array($x.settings) { $x.settings } ELSE { NONE }, held: [], derived: ['release'], releases: [], here: [], absent: $absent
	}
} COMMENT "The context of a captured request, for judging it by what was true then. Who was signed in is left aside.";

DEFINE FUNCTION OVERWRITE fn::internal::deciding($r: object) -> array {
	LET $sure = |$x| $x.reaches AND type::is_bool($x.limit);
	LET $blocks = $r.used.filter(|$x| $x.effect = 'block' AND $x.limit != false);
	LET $effects = IF $r.result = 'allowed' { ['allow'] } ELSE IF $r.result != 'refused' { ['allow', 'none', 'block'] } ELSE IF $blocks.any(|$x| $sure($x)) { ['block'] } ELSE { ['none', 'allow'] };
	IF $r.result NOT IN ['allowed', 'refused'] { RETURN $r.used };
	LET $fit = $r.used.filter(|$x| $effects CONTAINS $x.effect AND (IF $x.effect != 'allow' OR $r.result = 'allowed' { $x.limit != false } ELSE { $x.limit != true }));
	-- those that certainly apply, or, if the result is the same whichever way an unknown fact turns out, those that could
	LET $certain = $fit.filter(|$x| $sure($x));
	IF $certain.len() > 0 { $certain } ELSE { $fit }
} COMMENT "The permissions that gave the expected result.";

DEFINE FUNCTION OVERWRITE fn::internal::broken_rules($r: object) -> array {
	IF $r.result = 'refused' { $r.rules.filter(|$x| $x.ok = false AND !$x.possible AND !$x.disputed) } ELSE { [] }
} COMMENT "The rules that certainly prevent the operation.";

DEFINE FUNCTION OVERWRITE fn::internal::permission_used($x: object, $c: object) -> object {
	LET $rule = IF $x.limited_by = NONE { {} } ELSE { fn::internal::values($x.limited_by, $c) };
	object::extend(fn::internal::compact({
		permission: fn::internal::label($x.permission), id: $x.permission, role: fn::internal::label($x.role), held_on: fn::internal::words($x.on), effect: $x.effect, reach_not_known: $x.reach_why,
		limit: $rule.statement, limit_applies_when: $rule.condition, limit_holds: IF $x.limited_by = NONE { NONE } ELSE IF $x.limit = true { 'yes' } ELSE IF $x.limit = false { 'no' } ELSE { 'not known' }, why: $x.limit_why
	}), fn::internal::mark($x.permission, $x.s, $c))
} COMMENT "A permission that was considered for one object.";

DEFINE FUNCTION OVERWRITE fn::internal::rule_used($rule: record<rule>, $holds: option<object>, $c: object) -> object {
	LET $says = fn::internal::values($rule, $c);
	object::extend(fn::internal::compact({
		rule: fn::internal::label($rule), id: $rule, statement: $says.statement, applied: $says.applied, holds: IF $holds = NONE { 'cannot be checked' } ELSE IF $holds.ok = NONE { 'not known' } ELSE IF $holds.ok { 'yes' } ELSE { 'no' }, why: $holds.why
	}), fn::internal::mark($rule, fn::internal::status($rule, $c), $c))
} COMMENT "A rule and whether it holds for one object.";

DEFINE FUNCTION OVERWRITE fn::internal::results_of($operation: record<operation>, $who: record<identity>, $object: record<object | application>, $all: bool) -> array {
	LET $whole = record::tb($object) = 'application';
	LET $rows = SELECT in AS id, in.context AS context, in.context.identity AS who, in.observed_at AS at, in.origin AS origin FROM $operation<-instance_of WHERE $all OR in.context.identity = $who;
	array::flatten($rows.map(|$x| {
		LET $outcome = ($x.id->resulted_in.out).find(|$y| $y.operation = $operation);
		LET $named = SELECT out, how FROM $x.id->involves WHERE how IN ['requested', 'changed', 'created', 'deleted'];
		LET $targets = array::distinct($named.map(|$y| $y.out));
		LET $here = $whole OR $targets CONTAINS $object;
		LET $class = $outcome.class;
		LET $gone = $class = 'not found' AND $targets.any(|$y| (SELECT VALUE id FROM $y<-involves WHERE how = 'deleted' AND in.observed_at < $x.at LIMIT 1).len() > 0);
		LET $result = IF $class = 'success' { 'allowed' } ELSE IF $class = 'refused' OR ($class = 'not signed in' AND $x.who.signed_in = false) OR ($class = 'not found' AND $targets.len() > 0 AND !$gone) { 'refused' } ELSE IF $gone AND $here { 'not there' } ELSE { NONE };
		IF $result = NONE { [] } ELSE { [object::extend($x, { outcome: $outcome.id, class: $class, targets: $targets, here: $here, result: $result })] }
	}))
} COMMENT "The recorded requests of an operation that say something about access. An answer that the object was not found counts as refused, unless it had been deleted.";

DEFINE FUNCTION OVERWRITE fn::internal::shows($x: object, $operation: record<operation>, $object: record<object | application>) -> string {
	IF $x.result = 'not there' { RETURN $x.result };
	LET $one = $x.here AND record::tb($object) = 'object';
	IF $x.result = 'allowed' {
		-- a success that changed another object than the one that was named shows nothing about the one named
		IF !$one { RETURN $x.result };
		LET $rows = SELECT out, how FROM $x.id->involves;
		LET $twins = array::distinct(($rows.filter(|$y| $y.how = 'changed' AND $y.out != $object AND $y.out.domain_type = $object.domain_type)).map(|$y| $y.out));
		IF $twins.len() = 0 OR $rows.any(|$y| $y.out = $object AND $y.how NOT IN ['requested', 'returned']) { RETURN $x.result };
		RETURN 'allowed, but the request changed ' + $twins.map(|$y| fn::internal::label($y)).join(' and ') + ' instead, so it shows nothing about this object'
	};
	IF $one AND ($x.targets.filter(|$y| $y.domain_type = $object.domain_type)).len() > 1 { RETURN 'refused, but the request named several objects, so it does not show which one was refused' };
	-- a request that only named the object and was not successful shows nothing about whether it exists
	IF $one AND $x.class = 'not found' AND (SELECT VALUE id FROM $object<-involves WHERE in.observed_at < $x.at AND (how != 'requested' OR in->resulted_in->outcome.class CONTAINS 'success') LIMIT 1).len() = 0 {
		RETURN 'not found, but nothing had shown the object before, so it may not have existed yet'
	};
	LET $more = array::complement($x.id->instance_of->operation, [$operation]);
	-- unless this operation never came without the others at this endpoint
	IF $more.len() > 0 AND (SELECT VALUE id FROM $x.id.endpoint<~interaction_occurrence).any(|$y| { LET $did = $y->instance_of->operation; $did CONTAINS $operation AND !($did CONTAINSALL $more) }) {
		RETURN 'refused, but the request performed several operations, so it does not show which one was refused'
	};
	$x.result
} COMMENT "What the result of a request shows about one operation and object.";

DEFINE FUNCTION OVERWRITE fn::internal::result_line($x: object, $shows: string) -> object {
	fn::internal::compact({
		result: $shows, outcome: fn::internal::label($x.outcome), identity: fn::internal::label($x.who), objects: $x.targets.map(|$y| fn::internal::label($y)), origin: $x.origin, occurrence: $x.id, at: $x.at,
		made_by_check: (SELECT question, result FROM $x.id<-made_request<-probe).map(|$y| fn::internal::compact($y))
	})
} COMMENT "One observed result.";

DEFINE FUNCTION OVERWRITE fn::internal::expected_at($who: record<identity>, $object: record<object | application>, $operation: record<operation>, $law: object, $q: object) -> object {
	IF fn::internal::gone($operation, $q.context) { { result: 'absent', because: [fn::internal::status($operation, $q.context).note], used: [], rules: [], single: [], silent: [], possible: [], hidden: 0, chain: [$object], held: [] } }
	ELSE { fn::internal::expected($who, $object, $law, $q) }
} COMMENT "The expected result, also for an operation that is stated not to exist in the context.";

DEFINE FUNCTION OVERWRITE fn::check_access($actor: string | record<identity | role>, $operation: string | record<operation>, $object: option<string | record<object>>, $request: option<view_request>) -> object {
	LET $v = fn::internal::open('check_access', $request, ['decided_by', 'rules', 'also_considered', 'for_single_properties', 'related_rules', 'permissions', 'roles_held', 'contained_in', 'observed', 'other_results', 'notes'],
		[[$object, ['object']], [$actor, ['identity', 'role']], [$operation, ['operation']]]);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $c = $v.context;
	LET $who = $v.records[1];
	LET $o = $v.records[2];
	LET $want = |$part: string| $v.parts CONTAINS $part;
	LET $only = |$parts: array| object::extend($v, { parts: array::intersect($v.parts, $parts) });

	-- a role, or no object: the permissions with their reach
	IF record::tb($who) = 'role' {
		LET $all = fn::internal::permissions($o, $c);
		LET $mine = $all.shown.filter(|$x| $x.role = fn::internal::label($who));
		RETURN fn::internal::answer($only(['permissions']), fn::internal::compact({
			role: fn::internal::label($who), operation: fn::internal::label($o), expected: IF $mine.len() = 0 { 'unknown' } ELSE { NONE }, because: IF $mine.len() = 0 { ['no permission is recorded for this role and operation'] } ELSE { NONE }
		}), { permissions: $mine }, $all.left_out)
	};
	IF $v.records[0] = NONE AND (SELECT VALUE id FROM $o->concerns_object LIMIT 1).len() > 0 {
		LET $q = { application: $v.application, context: $c, at: NONE, trust: {} };
		LET $held = fn::internal::roles_held($who, $q);
		LET $names = $held.map(|$h| fn::internal::label($h.role));
		LET $all = fn::internal::permissions($o, $c);
		LET $mine = $all.shown.filter(|$x| $names CONTAINS $x.role);
		RETURN fn::internal::answer($only(['permissions', 'roles_held']), fn::internal::compact({
			identity: fn::internal::label($who), operation: fn::internal::label($o), note: 'No object was named, so this lists the permissions with their reach.', because: IF $mine.len() = 0 { ['no permission is recorded for these roles and this operation'] } ELSE { NONE }
		}), { permissions: $mine, roles_held: $held.map(|$h| { role: fn::internal::label($h.role), on: fn::internal::label($h.on) }) }, $all.left_out)
	};

	LET $whole = $v.records[0] = NONE;
	LET $x = $v.records[0] ?? $v.application;
	IF !$whole AND $x.environment != $who.environment { RETURN { view: 'check_access', problem: fn::internal::label($who) + ' and ' + fn::internal::label($x) + ' belong to different environments.' } };
	LET $q = { application: $v.application, context: $c, at: NONE, trust: {}, containment: (SELECT id, in AS part, out AS whole FROM type::table('association') WHERE kind = 'containment' AND in.application = $v.application) };
	LET $law = fn::internal::law($o, $c);
	LET $now = fn::internal::expected_at($who, $x, $o, $law, $q);
	LET $deciding = fn::internal::deciding($now);
	LET $broken = fn::internal::broken_rules($now);
	LET $rule_lines = IF $want('rules') OR $want('decided_by') { $now.rules.map(|$r| { rule: $r.rule, line: fn::internal::rule_used($r.rule, IF $r.aside { NONE } ELSE { $r }, $c) }) } ELSE { [] };
	LET $ids = $deciding.map(|$y| $y.permission);

	-- what was observed for this identity and object, each judged by what held just before the request
	LET $results = fn::internal::results_of($o, $who, $x, $want('other_results'));
	LET $mine = SELECT * FROM $results WHERE who = $who AND here ORDER BY at DESC, id;
	LET $laws = IF $want('observed') { array::distinct($mine.map(|$y| $y.context)).map(|$k| { LET $then = fn::internal::context_of($k, $c.absent); { context: $k, then: $then, law: fn::internal::law($o, $then) } }) } ELSE { [] };
	LET $observed = IF $want('observed') { array::slice($mine, 0, 100).map(|$y| {
		LET $l = $laws.find(|$z| $z.context = $y.context);
		LET $then = fn::internal::expected_at($who, $x, $o, $l.law, object::extend($q, { context: $l.then, at: $y.at }));
		LET $shows = IF $then.result != 'absent' { fn::internal::shows($y, $o, $x) } ELSE IF $y.result = 'allowed' { 'allowed' } ELSE IF $y.class = 'not found' { 'not there' } ELSE { fn::internal::shows($y, $o, $x) };
		LET $rules = fn::internal::broken_rules($then);
		LET $by = IF $rules.len() > 0 { $rules.map(|$r| $r.rule) } ELSE { fn::internal::deciding($then).map(|$u| $u.permission) };
		-- what was inferred from this request cannot be confirmed by it
		LET $same = $shows = $then.result AND $by.len() > 0 AND $by.all(|$r| {
			LET $claims = SELECT VALUE in FROM $r<-covers WHERE in.standing = 'active' AND in.missing = NONE;
			$claims.len() > 0 AND $claims.all(|$k| $k.basis = 'inferred' AND $k->supported_by.out CONTAINS $y.id)
		});
		object::extend(fn::internal::result_line($y, $shows), fn::internal::compact({
			expected_then: $then.result, certainty: IF $then.possible.len() > 0 { 'possibly applicable' } ELSE { NONE }, note: IF $same { 'the expected rule was inferred from this request, so the agreement shows nothing new' } ELSE { NONE }
		}))
	}) } ELSE { [] };

	-- other results that the same roles decided
	LET $base = array::sort(array::distinct($now.used.filter(|$u| $u.reaches AND fn::internal::held_by($u.role, $c) = NONE).map(|$u| $u.role)));
	LET $could = IF $base.len() = 0 OR !$want('other_results') { [] } ELSE {
		LET $people = array::distinct($results.map(|$y| $y.who)).filter(|$y| $y->has_role->role CONTAINSALL $base);
		SELECT * FROM $results WHERE who IN $people AND !(who = $who AND here) AND (targets.len() > 0 OR $whole) ORDER BY at DESC, id
	};
	LET $others = $could.fold([], |$list, $y| IF $list.len() >= 10 { $list } ELSE {
		LET $then = object::extend($q, { at: $y.at });
		LET $fits = (IF $y.targets.len() = 0 { [$v.application] } ELSE { $y.targets }).any(|$z| {
			LET $used = fn::internal::attempt($y.who, $z, $law, $then).used.filter(|$u| $u.reach.all(|$n| type::is_bool($n[0])) AND fn::internal::held_by($u.role, $c) = NONE);
			array::sort(array::distinct($used.map(|$u| $u.role))) = $base
		});
		IF $fits { $list.append(fn::internal::result_line($y, fn::internal::shows($y, $o, $x))) } ELSE { $list }
	});

	-- rules that did not take part, but concern the feature, the type, or another role's permission
	LET $told = array::concat($now.rules.map(|$r| $r.rule), array::filter($now.used.map(|$u| $u.limited_by), |$r| $r != NONE));
	LET $near = IF !$want('related_rules') { [] } ELSE { array::concat(
		array::flatten(array::concat(fn::internal::links($o<-exposes_operation, $c).shown.map(|$e| $e.in), IF $whole { [] } ELSE { [$x.domain_type] }).map(|$r| fn::internal::links($r->governed_by, $c).shown.map(|$e| { rule: $e.out, at: $e.from }))),
		(SELECT id, limited_by FROM $o<~permission WHERE limited_by != NONE).filter(|$p| record::tb($p.limited_by) = 'rule' AND fn::internal::status($p.id, $c).level < 3).map(|$p| { rule: $p.limited_by, at: fn::internal::label($p.id) })
	).filter(|$r| $told CONTAINSNOT $r.rule) };
	LET $around = IF $near.len() = 0 { NONE } ELSE { fn::internal::around($x, $q) };

	LET $both = $observed.filter(|$y| $y.result IN ['allowed', 'refused'] AND $y.expected_then IN ['allowed', 'refused']);
	LET $tried = $observed.filter(|$y| $y.result IN ['allowed', 'refused']);
	LET $different = array::sort(array::distinct($observed.filter(|$y| ($y.result IN ['allowed', 'refused'] AND $y.expected_then IN ['allowed', 'refused'] AND $y.result != $y.expected_then) OR ($y.expected_then = 'no longer there' AND $y.result = 'allowed'))
		.map(|$y| 'expected ' + $y.expected_then + ', observed ' + $y.result)));
	LET $verdict = IF $now.result = 'absent' { IF $observed.any(|$y| $y.expected_then = 'absent' AND $y.result = 'allowed') { 'DIFFERENT: stated to be absent, but a request was accepted' } ELSE { 'nothing that was observed contradicts the statement that it is absent' } }
		ELSE IF $now.result = 'disputed' { 'the permission or rule is disputed; an analyst has to settle it' }
		ELSE IF $different.len() > 0 { 'DIFFERENT: ' + $different.join(' and ') }
		ELSE IF $now.result = 'unknown' { IF $now.because.len() > 0 { 'gap: a role may be missing' } ELSE { 'gap: the permission is not recorded' } }
		ELSE IF $now.result = 'no longer there' { 'it was deleted; ' + (IF $both.len() > 0 { 'every request before that agrees with what was expected then' } ELSE { 'no earlier result can be compared' }) }
		ELSE IF $now.result = 'depends on unknown facts' { 'depends on something that is not recorded' }
		ELSE IF $tried.len() = 0 { 'expected only; it has not been tried' }
		ELSE IF $both.len() = 0 { 'expected now; what held at the time of the recorded requests is not known' }
		ELSE { 'both agree' + (IF $both.all(|$y| $y.note != NONE) { ', but the expected rule was inferred from these same requests' } ELSE { '' }) + (IF $both.all(|$y| $y.expected_then = $now.result) { '' } ELSE { '; each request is judged by what held just before it' }) };

	LET $doubtful = SELECT id, out, held_on FROM $who->has_role WHERE fn::internal::holds(periods, NONE) AND fn::internal::standing(id, $c) IN ['candidate', 'disputed'];
	LET $page = fn::internal::page($v, 'observed', $observed);
	fn::internal::answer(object::extend($v, { parts: array::intersect($v.parts, ['decided_by', 'roles_held', 'observed']) }), fn::internal::compact({
		identity: fn::internal::label($who), operation: fn::internal::label($o), object: IF $whole { 'the whole application, because no domain type is recorded for this operation' } ELSE { fn::internal::label($x) },
		expected: IF $now.result = 'absent' { 'absent: this operation is stated not to exist in this context' } ELSE { $now.result },
		certainty: IF $now.possible.len() > 0 { 'possibly applicable; not certain is ' + $now.possible.join('; ') } ELSE { NONE },
		because: IF $now.because.len() > 0 { $now.because } ELSE IF $now.result != 'unknown' { NONE } ELSE IF $now.silent.len() = 0 { ['no recorded role applies to this object'] } ELSE { $now.silent.map(|$r| 'no permission that includes this object is recorded for ' + fn::internal::label($r)) },
		comparison: IF $want('observed') { $verdict } ELSE { NONE }
	}), {
		decided_by: IF !$want('decided_by') { NONE } ELSE IF $broken.len() > 0 { $rule_lines.filter(|$l| $broken.any(|$r| $r.rule = $l.rule)).map(|$l| $l.line) } ELSE { $deciding.map(|$u| fn::internal::permission_used($u, $c)) },
		rules: IF $want('rules') { $rule_lines.map(|$l| $l.line) } ELSE { NONE },
		also_considered: IF $want('also_considered') { $now.used.filter(|$u| $broken.len() > 0 OR !$deciding.any(|$d| $d.permission = $u.permission AND $d.on = $u.on)).map(|$u| fn::internal::permission_used($u, $c)) } ELSE { NONE },
		for_single_properties: IF $want('for_single_properties') { $now.single.map(|$p| object::extend({ permission: fn::internal::label($p.id), effect: $p.effect, reach: $p.reach, property: fn::internal::label($p.limited_by) }, fn::internal::mark($p.id, $p.s, $c))) } ELSE { NONE },
		related_rules: array::distinct($near.map(|$r| $r.rule)).map(|$r| object::extend(fn::internal::rule_used($r, IF !$whole AND fn::internal::can_be_checked($r) { fn::internal::rule_holds($r, $x, $who, $around, $q) } ELSE { NONE }, $c), { attached_to: array::distinct(($near.filter(|$y| $y.rule = $r)).map(|$y| $y.at)) })),
		roles_held: IF $want('roles_held') { array::concat(
			fn::internal::roles_held($who, $q).map(|$h| fn::internal::compact({ role: fn::internal::label($h.role), on: fn::internal::label($h.on), through: fn::internal::label($h.link.through), held: IF $h.link = NONE { NONE } ELSE { fn::internal::held((SELECT * FROM ONLY $h.link)) } })),
			$doubtful.map(|$e| { role: fn::internal::label($e.out), on: fn::internal::label($e.held_on), not_certain: fn::internal::link_words($e.id, $c) })
		) } ELSE { NONE },
		contained_in: IF $want('contained_in') AND !$whole { array::slice(fn::internal::around($x, $q).chain, 1).map(|$y| fn::internal::label($y)) } ELSE { NONE },
		observed: IF $want('observed') { $page } ELSE { NONE }, other_results: $others,
		not_judged: IF $want('observed') AND $mine.len() > 100 { <string> ($mine.len() - 100) + ' earlier results were not compared' } ELSE { NONE },
		notes: IF $want('notes') { fn::internal::notes(array::distinct(array::concat([$o], IF $whole { [] } ELSE { [$x] }, IF $broken.len() > 0 { $broken.map(|$r| $r.rule) } ELSE { $ids })), $c) } ELSE { NONE }
	}, $now.hidden)
} COMMENT "Whether an identity can be expected to do something to an object, what decides this, and what was observed. Without an object, the permissions with their reach.";

-- ============================================================================
-- trace_endpoint: from an address or a request back to the feature
-- ============================================================================

DEFINE TYPE OVERWRITE traced_request AS {
	method: option<string>,
	url: string,
	headers: option<object>,
	body: any,
	values: option<object>,
	message: option<'sent' | 'received'>
}
	COMMENT "A request as it was captured or written. body is the text that was sent, or the JSON value itself. values adds fields that are already taken apart, named by place and path, such as { \"body/title\": [\"x\"] }. message marks a message of a connection that stays open, sent to or received from the application.";

-- the values of a request

DEFINE FUNCTION OVERWRITE fn::internal::decoded($text: string) -> string {
	IF !($text CONTAINS '%') { RETURN $text };
	LET $digit = |$d: string| string::len('0123456789abcdef'.split($d.lowercase())[0]);
	-- only what is valid UTF-8 becomes text, the rest stays as it was sent
	LET $plain = |$run: string| IF $run = '' { '' }
		ELSE IF $run.matches(/^(?:%[0-7][0-9A-Fa-f]|%(?:[Cc][2-9A-Fa-f]|[Dd][0-9A-Fa-f])%[89ABab][0-9A-Fa-f]|%[Ee][0-9A-Fa-f](?:%[89ABab][0-9A-Fa-f]){2}|%[Ff][0-4](?:%[89ABab][0-9A-Fa-f]){3})+$/) {
			<string> <bytes> array::slice($run.split('%'), 1).map(|$h| 16 * $digit($h.slice(0, 1)) + $digit($h.slice(1, 2)))
		} ELSE { $run };
	LET $parts = $text.split('%');
	LET $end = array::slice($parts, 1).fold({ text: $parts[0], run: '' }, |$s, $p| {
		IF $p.matches(/^[0-9A-Fa-f]{2}/) {
			LET $run = $s.run + '%' + $p.slice(0, 2);
			IF string::len($p) = 2 { { text: $s.text, run: $run } } ELSE { { text: $s.text + $plain($run) + $p.slice(2), run: '' } }
		} ELSE { { text: $s.text + $plain($s.run) + '%' + $p, run: '' } }
	});
	$end.text + $plain($end.run)
} COMMENT "Text from an address or form with its percent codes resolved.";

DEFINE FUNCTION OVERWRITE fn::internal::is_id($text: string) -> bool {
	$text.matches(/^(?:-?\d+|[0-9a-f]{8}-[0-9a-f-]{27}|\d{4}-\d\d-\d\d)$/) OR ($text.matches(/^[A-Za-z0-9_-]{24,}$/) AND $text.matches(/\d/))
} COMMENT "A number, a date or a generated identifier: a value and not a word of the address.";

DEFINE FUNCTION OVERWRITE fn::internal::take_apart($x: any, $place: string, $path: string, $item: array, $o: object) -> array {
	IF type::is_object($x) {
		LET $inside = array::flatten(object::entries($x).map(|$e| {
			LET $varies = fn::internal::is_id($e[0]) OR $o.varying CONTAINS (IF $path = '' { '{}' } ELSE { $path + '.{}' });
			LET $name = IF $varies { '{}' } ELSE { $e[0] };
			fn::internal::take_apart($e[1], $place, IF $path = '' { $name } ELSE { $path + '.' + $name }, $item, $o)
		}));
		RETURN IF $path = '' { $inside } ELSE { array::concat([{ at: $place + '/' + $path, item: $item, value: $x }], $inside) }
	};
	IF type::is_array($x) {
		IF $x.len() = 0 { RETURN [{ at: $place + '/' + $path + '[]', item: $item, value: [] }] };
		LET $key = $o.lists[$path + '[]'];
		RETURN array::flatten(array::sequence(0, $x.len()).map(|$i| {
			LET $y = $x[$i];
			IF $key != NONE AND type::is_object($y) AND type::is_string($y[$key]) {
				LET $name = $y[$key].split('/').map(|$w| IF fn::internal::is_id($w) { '{}' } ELSE { $w }).join('/');
				fn::internal::take_apart(object::remove($y, $key), $place, $path + '[' + $key + '=' + $name + ']', $item, $o)
			} ELSE { fn::internal::take_apart($y, $place, $path + '[]', $item.append($i), $o) }
		}))
	};
	[{ at: $place + '/' + $path, item: $item, value: $x }]
} COMMENT "The values inside a JSON value, each with its place and path as contract fields name them, and the numbers of the list items in which it lies.";

DEFINE FUNCTION OVERWRITE fn::internal::form_values($text: string, $place: string) -> array {
	array::filter($text.split('&'), |$p| $p != '').map(|$p| {
		LET $two = $p.split('=');
		{ at: $place + '/' + fn::internal::decoded(string::replace($two[0], '+', ' ')), item: [], value: fn::internal::decoded(string::replace(array::slice($two, 1).join('='), '+', ' ')) }
	})
} COMMENT "The values of a query string or a form.";

DEFINE FUNCTION OVERWRITE fn::internal::body_values($body: any, $type: string, $place: string, $o: object) -> array {
	IF $body = NONE OR $body = NULL OR $body = '' { RETURN [] };
	IF !type::is_string($body) { RETURN fn::internal::take_apart($body, $place, '', [], $o) };
	LET $start = $body.trim().slice(0, 1);
	IF $type CONTAINS 'json' OR $start IN ['{', '['] { RETURN fn::internal::take_apart(encoding::json::decode($body), $place, '', [], $o) };
	IF $body.starts_with('--') {
		-- a form in several parts: each names its field, then follows an empty line and the value
		LET $line = $body.split('\n')[0].trim();
		RETURN array::flatten($body.split($line).map(|$p| {
			LET $gap = IF $p CONTAINS '\r\n\r\n' { '\r\n\r\n' } ELSE { '\n\n' };
			LET $two = $p.split($gap);
			LET $name = $two[0].split(' name="');
			IF $name.len() < 2 OR $two.len() < 2 OR $two[0] CONTAINS 'filename=' { [] } ELSE { [{ at: $place + '/' + $name[1].split('"')[0], item: [], value: string::replace(array::slice($two, 1).join($gap), /\r?\n$/, '') }] }
		}))
	};
	IF $body.matches(/^[^=&\s<]+=/) { fn::internal::form_values($body, $place) } ELSE { [] }
} COMMENT "The values of a body: JSON, a form, or a form in several parts.";

DEFINE FUNCTION OVERWRITE fn::internal::request_values($r: object, $contracts: array) -> array {
	LET $url = IF $r.url CONTAINS '://' { $r.url } ELSE { 'http://unknown' + $r.url };
	LET $query = parse::url::query($url);
	LET $headers = object::entries($r.headers ?? {}).map(|$e| [$e[0].lowercase(), <string> $e[1]]);
	LET $type = ($headers.find(|$e| $e[0] = 'content-type')[1] ?? '').lowercase();
	-- lists whose items each name a field, and places where the name varies, as the recorded fields show them
	LET $paths = array::distinct(array::flatten($contracts<~field.path));
	LET $lists = array::flatten($paths.filter(|$p| $p.matches(/\[[^\]=]+=/)).map(|$p| {
		LET $pieces = $p.split('[');
		array::sequence(1, $pieces.len() - 1).filter(|$i| $pieces[$i] CONTAINS '=').map(|$i| [array::slice($pieces, 0, $i).join('[') + '[]', $pieces[$i].split('=')[0]])
	}));
	LET $varying = array::flatten($paths.filter(|$p| $p.matches(/(?:^|\.)\{\}/)).map(|$p| {
		LET $pieces = $p.split('.');
		array::sequence(0, $pieces.len()).filter(|$i| $pieces[$i].starts_with('{}')).map(|$i| array::append(array::slice($pieces, 0, $i), '{}').join('.'))
	}));
	LET $o = { lists: object::extend(object::from_entries($lists), IF $type CONTAINS 'json-patch' { { `[]`: 'path' } } ELSE { {} }), varying: $varying };
	array::concat(
		IF $query = NONE { [] } ELSE { fn::internal::form_values($query, 'query') },
		$headers.map(|$e| { at: 'header/' + $e[0], item: [], value: $e[1] }),
		array::flatten(($headers.filter(|$e| $e[0] = 'cookie')).map(|$e| $e[1].split(';').filter(|$c| $c CONTAINS '=').map(|$c| { at: 'cookie/' + $c.split('=')[0].trim(), item: [], value: array::slice($c.split('='), 1).join('=').trim() }))),
		fn::internal::body_values($r.body, $type, IF $r.message = NONE { 'body' } ELSE { 'message' }, $o),
		-- values that were taken apart before: in a single list the position is the number of the item
		array::flatten(object::entries($r.values ?? {}).map(|$e| {
			LET $all = IF type::is_array($e[1]) { $e[1] } ELSE { [$e[1]] };
			LET $in_list = $e[0].split('[]').len() = 2;
			array::sequence(0, $all.len()).map(|$i| { at: $e[0], item: IF $in_list { [$i] } ELSE { [] }, value: $all[$i] })
		}))
	)
} COMMENT "The values that a request carries: { at: place and path, item: the numbers of the list items, value }.";

DEFINE FUNCTION OVERWRITE fn::internal::by_name($values: array) -> object {
	-- of objects and lists only the empty ones are values themselves
	LET $own = $values.filter(|$x| !((type::is_object($x.value) AND $x.value != {}) OR (type::is_array($x.value) AND $x.value != [])));
	object::from_entries(array::distinct($own.map(|$x| $x.at)).map(|$n| [$n, ($own.filter(|$x| $x.at = $n)).map(|$x| $x.value)]))
} COMMENT "The values of a request as captured_in.content.values holds them.";

DEFINE FUNCTION OVERWRITE fn::internal::client_header($name: string) -> bool {
	$name.starts_with('sec-') OR $name IN ['accept', 'accept-encoding', 'accept-language', 'cache-control', 'connection', 'content-length', 'cookie', 'dnt', 'pragma', 'priority', 'upgrade-insecure-requests', 'user-agent']
} COMMENT "Headers that a browser or tool adds by itself. The cookies are compared one by one.";

DEFINE FUNCTION OVERWRITE fn::internal::ordinary_header($name: string) -> bool {
	fn::internal::client_header($name) OR $name IN ['authorization', 'content-type', 'host', 'origin', 'referer']
} COMMENT "Headers that every browser sends, and those that only carry the sign-in.";

DEFINE FUNCTION OVERWRITE fn::internal::captured_values($content: any, $endpoint: option<record<endpoint>>) -> option<object> {
	IF !type::is_object($content) OR ($content.request = NONE AND $content.message = NONE) { RETURN NONE };
	LET $headers = object::from_entries(object::entries($content.request.headers ?? {}).map(|$e| ['header/' + $e[0].lowercase(), [<string> $e[1]]]));
	IF $content.values != NONE { RETURN object::extend($headers, $content.values) };
	-- not taken apart by the ingestion
	LET $contracts = IF $endpoint = NONE { [] } ELSE { array::distinct(array::flatten([$endpoint->accepts_contract->contract, array::flatten($endpoint<-binds_to->accepts_contract->contract)])) };
	fn::internal::by_name(fn::internal::request_values(IF $content.message != NONE { { url: $content.request.url ?? '/', body: $content.body, message: $content.message } } ELSE { object::extend({ url: '/' }, $content.request) }, $contracts))
} COMMENT "The values of a captured request or message, from captured_in.content.";

-- does a condition hold for these values?

DEFINE FUNCTION OVERWRITE fn::internal::three($all: array, $every: bool) -> bool | 'unknown' {
	-- every: one that fails is enough to fail; otherwise one that holds is enough to hold
	IF $all CONTAINS !$every { !$every } ELSE IF $all CONTAINS 'unknown' { 'unknown' } ELSE { $every }
} COMMENT "Several results together, each true, false or unknown.";

DEFINE FUNCTION OVERWRITE fn::internal::alike($a: any, $b: any) -> bool {
	IF type::is_bool($a) OR type::is_bool($b) { RETURN string::lowercase(<string> $a) = string::lowercase(<string> $b) };
	LET $empty = |$x: any| $x = NONE OR $x = NULL OR $x = '';
	IF $empty($a) OR $empty($b) { RETURN $empty($a) AND $empty($b) };
	IF type::is_number($a) OR type::is_number($b) { RETURN string::is_numeric(<string> $a) AND string::is_numeric(<string> $b) AND <float> $a = <float> $b };
	IF type::is_string($a) AND type::is_string($b) { RETURN string::replace($a, '\r\n', '\n') = string::replace($b, '\r\n', '\n') };
	RETURN $a = $b
} COMMENT "A value of a request and one of an earlier response. A form sends text, an empty field stands for no value, and line ends differ.";

DEFINE FUNCTION OVERWRITE fn::internal::judge($seen: any, $t: object) -> bool | 'unknown' {
	IF $t.comparison = 'is present' { RETURN $seen != NONE };
	IF $t.comparison = 'is absent' { RETURN $seen = NONE };
	IF $seen = NONE { RETURN $t.comparison = 'is not' };
	IF $t.earlier = 'unknown' { RETURN 'unknown' };
	IF $t.comparison IN ['is', 'is not'] { RETURN (IF $t.earlier = true { fn::internal::alike($seen, $t.value) } ELSE { $t.value = $seen }) = ($t.comparison = 'is') };
	fn::internal::compare($seen, $t.comparison, $t.value) ?? 'unknown'
} COMMENT "One test of one value.";

DEFINE FUNCTION OVERWRITE fn::internal::list_holds($tests: array, $values: array, $list: string, $around: array) -> bool | 'unknown' {
	LET $depth = $list.split('[]').len() - 1;
	LET $items = array::distinct($values.filter(|$x| $x.at.starts_with($list) AND $x.item.len() >= $depth AND array::slice($x.item, 0, $depth - 1) = $around).map(|$x| array::slice($x.item, 0, $depth)));
	LET $own = $tests.filter(|$t| $t.at.split('[]').len() - 1 = $depth);
	LET $inner = $tests.filter(|$t| $t.at.split('[]').len() - 1 > $depth).map(|$t| object::extend($t, { list: array::slice($t.at.split('[]'), 0, $depth + 1).join('[]') + '[]' }));
	fn::internal::three($items.map(|$q| fn::internal::three(array::concat(
		$own.map(|$t| fn::internal::judge($values.find(|$x| $x.at = $t.at AND $x.item = $q).value, $t)),
		array::distinct($inner.map(|$t| $t.list)).map(|$l| fn::internal::list_holds($inner.filter(|$t| $t.list = $l), $values, $l, $q))
	), true)), $tests.all(|$t| $t.comparison IN ['is not', 'is absent']))
} COMMENT "Tests on the items of one list. One item has to meet all of them; if all are negative, every item has to.";

DEFINE FUNCTION OVERWRITE fn::internal::earlier($property: record<property>, $named: array, $absent: array) -> option<object> {
	-- the object in the address comes first
	LET $fit = array::flatten(($named.filter(|$n| $n.type = $property.domain_type)).map(|$n| $n.records.map(|$r| { record: $r, first: $n.at.starts_with('path/') })));
	LET $use = array::distinct((IF $fit.any(|$x| $x.first) { $fit.filter(|$x| $x.first) } ELSE { $fit }).map(|$x| $x.record));
	IF $use.len() != 1 { RETURN NONE };
	LET $values = fn::internal::history($use[0], NONE, $absent).values;
	$values[$property.domain_type.slug + '/' + $property.slug] ?? $values[$property.slug]
} COMMENT "The last value of a property that was seen for the object that a request names: { value, at }.";

DEFINE FUNCTION OVERWRITE fn::internal::request_meets($condition: option<condition>, $values: array, $named: array, $absent: array) -> bool | 'unknown' {
	LET $tests = ($condition ?? []).map(|$t| {
		LET $at = IF type::is_record($t.subject) AND record::tb($t.subject) = 'field' { $t.subject.place + '/' + $t.subject.path } ELSE { '' };
		IF type::is_record($t.value) AND record::tb($t.value) = 'property' {
			LET $was = fn::internal::earlier($t.value, $named, $absent);
			{ at: $at, comparison: $t.comparison, value: $was.value, earlier: IF $was = NONE { 'unknown' } ELSE { true } }
		} ELSE { { at: $at, comparison: $t.comparison, value: $t.value, earlier: false } }
	});
	LET $single = $tests.filter(|$t| $t.at.split('[]').len() = 1);
	LET $listed = $tests.filter(|$t| $t.at.split('[]').len() > 1).map(|$t| object::extend($t, { list: $t.at.split('[]')[0] + '[]' }));
	fn::internal::three(array::concat(
		$single.map(|$t| {
			LET $seen = ($values.filter(|$x| $x.at = $t.at)).map(|$x| fn::internal::judge($x.value, $t));
			IF $t.at = '' { 'unknown' } ELSE { fn::internal::three(IF $seen.len() = 0 { [fn::internal::judge(NONE, $t)] } ELSE { $seen }, $t.comparison IN ['is not', 'is absent']) }
		}),
		array::distinct($listed.map(|$t| $t.list)).map(|$l| fn::internal::list_holds($listed.filter(|$t| $t.list = $l), $values, $l, []))
	), true)
} COMMENT "Whether a request meets a condition: true, false, or unknown if that depends on an earlier value that is not known.";

-- finding the endpoint (section 4)

DEFINE FUNCTION OVERWRITE fn::internal::varying($pattern: string, $segment: string) -> option<array<string>> {
	IF $pattern = '{*}' { RETURN IF $segment = '' { NONE } ELSE { [$segment] } };
	IF !($pattern CONTAINS '{}') { RETURN IF $pattern = $segment { [] } ELSE { NONE } };
	LET $fixed = $pattern.split('{}');
	LET $last = $fixed.len() - 1;
	IF !$segment.starts_with($fixed[0]) { RETURN NONE };
	LET $end = array::sequence(1, $last).fold({ rest: $segment.slice(string::len($fixed[0])), found: [] }, |$w, $i| {
		IF $w.rest = NONE { RETURN $w };
		LET $f = $fixed[$i];
		-- each varying part has at least one character
		LET $size = IF $i = $last { IF $w.rest.ends_with($f) { string::len($w.rest) - string::len($f) } ELSE { 0 } } ELSE {
			LET $pieces = $w.rest.slice(1).split($f);
			IF $pieces.len() < 2 { 0 } ELSE { 1 + string::len($pieces[0]) }
		};
		IF $size < 1 { { rest: NONE, found: [] } } ELSE { { rest: $w.rest.slice($size + string::len($f)), found: $w.found.append($w.rest.slice(0, $size)) } }
	});
	IF $end.rest = NONE { NONE } ELSE { $end.found }
} COMMENT "The varying parts of an address segment if it fits a segment of a route: file-{}.txt and file-7.txt give 7.";

DEFINE FUNCTION OVERWRITE fn::internal::route_fit($route: string, $path: array<string>) -> option<object> {
	LET $q = $route.split('/');
	LET $many = array::last($q) = '{*}';
	-- a last {*} takes everything that is left
	LET $p = IF $many AND $path.len() > $q.len() { array::append(array::slice($path, 0, $q.len() - 1), array::slice($path, $q.len() - 1).join('/')) } ELSE { $path };
	IF $p.len() != $q.len() { RETURN NONE };
	LET $found = array::sequence(0, $q.len()).map(|$i| { varies: $q[$i] CONTAINS '{', parts: fn::internal::varying($q[$i], $p[$i]), segment: $p[$i], number: $i });
	IF $found.any(|$x| $x.parts = NONE) { RETURN NONE };
	{
		values: $found.filter(|$x| $x.varies),
		-- few variable segments, then much fixed text, then no {*}
		weight: [$route.split('{}').len() - 1 + (IF $many { $path.len() - $q.len() + 1 } ELSE { 0 }), 0 - string::len(string::replace(string::replace($route, '{}', ''), '{*}', '')), $many]
	}
} COMMENT "How an address, split at its slashes, fits a route: its varying segments and a weight that is lowest for the best match. NONE if it does not fit.";

DEFINE FUNCTION OVERWRITE fn::internal::parameter_names($route: string) -> array<string> {
	$route.split('/').fold({ last: '', names: [] }, |$w, $x| {
		IF !($x CONTAINS '{') { RETURN { last: IF $x = '' { $w.last } ELSE { $x }, names: $w.names } };
		LET $n = $w.names.filter(|$y| $y.last = $w.last).len() + 1;
		{ last: $w.last, names: $w.names.append({ last: $w.last, name: IF $w.last = '' { <string> $n } ELSE IF $n = 1 { $w.last } ELSE { $w.last + '.' + <string> $n } }) }
	}).names.map(|$y| $y.name)
} COMMENT "The names of the variable segments of a route: the last fixed segment before each, with a number if it already names one.";

DEFINE FUNCTION OVERWRITE fn::internal::below($path: string, $starts: array) -> string {
	LET $fit = SELECT VALUE s FROM $starts.map(|$s| { s: $s, n: string::len($s) }) WHERE $path = s OR $path.starts_with(s + '/') ORDER BY n DESC LIMIT 1;
	LET $rest = $path.slice(string::len($fit[0] ?? ''));
	IF $rest = '' { '/' } ELSE { $rest }
} COMMENT "An address below the path at which its site starts.";

DEFINE FUNCTION OVERWRITE fn::internal::is_other_address($endpoint: record<endpoint>, $fit: object) -> bool {
	-- a word in a position where only numbers were recorded is an address of its own
	LET $sign = |$x: string| string::replace($x, /^[@~]|\.[A-Za-z]{2,5}$/, '');
	LET $words = $fit.values.filter(|$x| !fn::internal::is_id($sign($x.segment)) AND !($x.segment CONTAINS '/'));
	IF $words.len() = 0 { RETURN false };
	LET $starts = array::distinct(($endpoint.site->served_by).map(|$e| string::replace($e.path ?? '', /\/$/, '')));
	LET $route = $endpoint.route;
	LET $seen = array::flatten((SELECT VALUE url FROM $endpoint<~interaction_occurrence WHERE url != NONE).map(|$u| {
		LET $path = fn::internal::below(string::replace(parse::url::path($u), /(.)\/$/, ''), $starts);
		LET $f = fn::internal::route_fit($route, $path.split('/'));
		IF $f = NONE { [] } ELSE { $f.values.map(|$x| [$x.number, fn::internal::is_id(fn::internal::decoded($x.parts[0]))]) }
	}));
	$words.any(|$w| { LET $here = $seen.filter(|$s| $s[0] = $w.number).map(|$s| $s[1]); $here CONTAINS true AND $here CONTAINSNOT false })
} COMMENT "Whether an address has a word where the recorded requests of an endpoint had only numbers.";

DEFINE FUNCTION OVERWRITE fn::internal::without_slash($path: string) -> string {
	IF string::len($path) > 1 AND $path.ends_with('/') { $path.slice(0, string::len($path) - 1) } ELSE { $path }
} COMMENT "A path without a slash at its end.";

DEFINE FUNCTION OVERWRITE fn::internal::server_of($url: string) -> option<object> {
	IF !($url CONTAINS '://') { NONE } ELSE { { hostname: parse::url::host($url).lowercase(), port: parse::url::port($url) } }
} COMMENT "Hostname and port of an address.";

DEFINE FUNCTION OVERWRITE fn::internal::endpoints_at($r: object, $host: option<record<host>>, $v: object) -> object {
	LET $c = $v.context;
	LET $url = IF $r.url CONTAINS '://' { $r.url } ELSE { 'http://unknown' + $r.url };
	LET $path = fn::internal::without_slash(parse::url::path($url) ?? '/');
	LET $fragment = parse::url::fragment($url);
	LET $protocol = IF parse::url::scheme($url) IN ['ws', 'wss'] { 'ws' } ELSE { 'http' };
	LET $method = ($r.method ?? 'GET').uppercase();
	LET $sites = $v.application<~site;
	-- a recorded host decides which sites can answer, and where they start; otherwise every site is compared
	LET $served = (SELECT in AS site, path, environment FROM (IF $host = NONE { array::flatten($sites->served_by) } ELSE { $host<-served_by }) WHERE in IN $sites AND ($c.environment = NONE OR environment = $c.environment))
		.map(|$e| object::extend($e, { start: string::replace($e.path ?? '', /\/$/, '') })).filter(|$e| $e.start = '' OR $path = $e.start OR $path.starts_with($e.start + '/'));
	LET $longest = math::max(array::append($served.map(|$e| string::len($e.start)), 0));
	LET $at = IF $host = NONE { $served } ELSE { $served.filter(|$e| string::len($e.start) = $longest) };
	LET $fits = array::flatten(array::distinct($at.map(|$e| $e.site)).map(|$site| {
		LET $endpoints = SELECT id, route FROM $site<~endpoint WHERE protocol = $protocol AND (method = NONE OR method = $method);
		LET $pages = $endpoints.any(|$e| $e.route CONTAINS '#');
		LET $below = fn::internal::below($path, [($at.find(|$e| $e.site = $site)).start]) + (IF $pages AND ($fragment ?? '').starts_with('/') { '#' + fn::internal::without_slash($fragment) } ELSE { '' });
		array::filter(array::map($endpoints, |$e| { endpoint: $e.id, fit: fn::internal::route_fit($e.route, $below.split('/')) }), |$x| $x.fit != NONE)
	}));
	LET $usable = $fits.map(|$x| object::extend($x, { level: fn::internal::status($x.endpoint, $c).level })).filter(|$x| $x.level NOT IN [5, 9] AND !fn::internal::is_other_address($x.endpoint, $x.fit));
	-- a candidate only if nothing else matches
	LET $sure = $usable.filter(|$x| $x.level NOT IN [3, 6]);
	LET $use = SELECT * FROM (IF $sure.len() > 0 { $sure } ELSE { $usable }) ORDER BY fit.weight, endpoint;
	{ found: $use.filter(|$x| $x.fit.weight = $use[0].fit.weight), environments: IF $host = NONE { [] } ELSE { array::sort(array::distinct($at.map(|$e| $e.environment))) }, path: $path, method: $method }
} COMMENT "The endpoints that fit an address best, and the environments that its host serves.";

-- the objects that a request names

DEFINE FUNCTION OVERWRITE fn::internal::objects_by_reference($type: record<domain_type>, $value: string, $environment: option<record<environment>>, $within: option<array>) -> array {
	LET $had = (SELECT id, environment, references FROM $type<~object WHERE $environment = NONE OR environment = $environment).map(|$o| {
		id: $o.id, environment: $o.environment, until: (($o.references ?? []).filter(|$r| $r.value = $value AND (IF $within = NONE { $r.within = NONE } ELSE { $r.within IN $within }))).map(|$r| $r.until ?? 'now')
	}).filter(|$o| $o.until.len() > 0);
	-- in each environment the object that has the reference now, or else the one that had it last
	array::flatten(array::distinct($had.map(|$o| $o.environment)).map(|$e| {
		LET $here = $had.filter(|$o| $o.environment = $e);
		LET $now = $here.filter(|$o| $o.until CONTAINS 'now');
		IF $now.len() > 0 { RETURN $now.map(|$o| $o.id) };
		LET $last = array::max(array::flatten($here.map(|$o| $o.until)));
		($here.filter(|$o| $o.until CONTAINS $last)).map(|$o| $o.id)
	}))
} COMMENT "The objects of a domain type to which a reference belongs or last belonged.";

DEFINE FUNCTION OVERWRITE fn::internal::objects_named($contracts: array, $values: array, $environments: array) -> array {
	LET $fields = SELECT id, contract, place + '/' + path AS at, (SELECT out, within FROM ->field_represents) AS means FROM $contracts<~field;
	LET $given = |$at: string| array::distinct(($values.filter(|$x| $x.at = $at AND $x.value != NONE AND $x.value != NULL AND $x.value != '' AND !type::is_object($x.value) AND !type::is_array($x.value))).map(|$x| <string> $x.value));
	array::flatten($fields.map(|$f| {
		LET $type = ($f.means.filter(|$m| record::tb($m.out) = 'domain_type'))[0].out;
		IF $type = NONE { RETURN [] };
		LET $box = ($f.means.filter(|$m| $m.within != NONE))[0].within;
		LET $box_type = IF $box = NONE { NONE } ELSE { array::first(array::filter($box->field_represents->domain_type, |$t| $t != NONE)) };
		LET $box_value = IF $box = NONE { NONE } ELSE { array::first($given($box.place + '/' + $box.path)) ?? '?' };
		LET $boxes = IF $box = NONE { NONE } ELSE { array::flatten((IF $environments = [] { [NONE] } ELSE { $environments }).map(|$e| fn::internal::objects_by_reference($box_type, $box_value, $e, NONE))) };
		array::map($given($f.at), |$x| {
			field: $f.id, contract: $f.contract, at: $f.at, type: $type, reference: $x, inside: $boxes, text: $type.slug + ' ' + $x + (IF $box = NONE { '' } ELSE { ' in ' + $box_type.slug + ' ' + $box_value }),
			records: array::flatten((IF $environments = [] { [NONE] } ELSE { $environments }).map(|$e| fn::internal::objects_by_reference($type, $x, $e, $boxes)))
		})
	}))
} COMMENT "The objects that the values of a request name, where the meaning of the field is recorded.";

DEFINE FUNCTION OVERWRITE fn::internal::named_line($n: object, $c: object, $application: record<application>) -> array {
	IF $n.records.len() = 0 { RETURN [fn::internal::compact({ field: fn::internal::label($n.field), object: $n.text, recorded: 'no; nothing is known about this object', nearest: IF $n.reference CONTAINS '/' { fn::internal::nearest_object($n.text, $application) } ELSE { NONE } })] };
	$n.records.map(|$o| {
		LET $h = fn::internal::history($o, NONE, $c.absent);
		LET $x = SELECT environment, references FROM ONLY $o;
		LET $had = ($x.references ?? []).find(|$r| $r.value = $n.reference AND (IF $n.inside = NONE { $r.within = NONE } ELSE { $r.within IN $n.inside }));
		LET $others = array::flatten((SELECT id, references FROM $n.type<~object WHERE id != $o AND environment = $x.environment AND reference_values CONTAINS $n.reference)
			.map(|$y| ($y.references.filter(|$r| $r.value = $n.reference AND $r.within = $had.within)).map(|$r| fn::internal::compact({ object: fn::internal::label($y.id), from: $r.from, until: $r.until }))));
		fn::internal::compact({
			field: fn::internal::label($n.field), object: fn::internal::label($o), id: $o,
			has_this_reference_since: $had.from, had_this_reference_until: $had.until, note: IF $had.until = NONE { NONE } ELSE { 'No recorded object has this reference now.' },
			same_reference: $others, deleted_at: $h.deleted_at,
			last_known_states: IF $h.states = {} { 'not recorded' } ELSE { object::from_entries(object::entries($h.states).map(|$e| [$e[0], fn::internal::state_words($e[1])])) }
		})
	})
} COMMENT "An object that a request names, with its last known states.";

-- how a request differs from the recorded ones

DEFINE FUNCTION OVERWRITE fn::internal::differences($endpoint: record<endpoint>, $bind: option<object>, $values: array, $given: array<string>, $c: object) -> array<string> {
	LET $operation = $bind.in;
	LET $who = fn::internal::label($operation ?? $endpoint);
	LET $every = (SELECT id, context, observed_at FROM $endpoint<~interaction_occurrence WHERE origin = 'normal' AND direction != 'from application' AND ($operation = NONE OR ->instance_of.out CONTAINS $operation) ORDER BY observed_at DESC);
	LET $here = $every.filter(|$x| $x.context IN $c.here);
	LET $sent = array::filter(array::map(array::flatten(array::slice($here, 0, 200).id->captured_in.content), |$x| fn::internal::captured_values($x, $endpoint)), |$x| $x != NONE);
	IF $here.len() = 0 { RETURN ['no ordinary request of ' + $who + ' is recorded' + (IF $every.len() = 0 { '' } ELSE { ' in this context' }) + ', so nothing can be compared'] };
	IF $sent.len() = 0 { RETURN ['the content of the recorded requests of ' + $who + ' is not stored, so nothing can be compared'] };
	LET $all = |$n: int| IF $n = 1 { 'the only recorded request' } ELSE { 'all ' + <string> $n + ' recorded requests' };
	LET $say = |$x: any| { LET $t = encoding::json::encode($x); IF string::len($t) > 80 { $t.slice(0, 80) + ' …' } ELSE { $t } };
	LET $one = |$l: any| IF $l.len() = 1 { $l[0] } ELSE { $l };
	LET $now = fn::internal::by_name($values);
	LET $fields = (SELECT id, place + '/' + path AS at, fixed_value, fixed_by_operation, revisions FROM array::distinct(array::flatten([$endpoint->accepts_contract->contract, IF $bind = NONE { [] } ELSE { $bind.id->accepts_contract->contract }]))<~field)
		.map(|$f| IF fn::internal::several($f.id, $f.revisions, $c) { LET $h = fn::internal::here($f.id, $c); object::extend($f, { fixed_value: $h.fixed_value, fixed_by_operation: IF type::is_object($h.fixed_by_operation) { $h.fixed_by_operation.either[0].value } ELSE { $h.fixed_by_operation } }) } ELSE { $f });
	-- cookies that a response sets or that only show who sends the request
	LET $cookies = array::concat(
		array::flatten(array::concat($endpoint.application<~sign_in.carried_in, array::flatten($endpoint.application<~sign_in.revisions.values.carried_in))).filter(|$x| $x != NONE AND $x.lowercase().starts_with('cookie ')).map(|$x| $x.split(' ')[1]),
		(SELECT VALUE path FROM array::flatten($endpoint.application<~contract<~field) WHERE place = 'cookie' AND contract<-returns_contract != []));
	LET $named = |$k: string| $k.split('/')[0] + ' field ' + array::slice($k.split('/'), 1).join('/');
	LET $changed = object::entries($now).filter(|$e| $given CONTAINS $e[0].split('/')[0]).map(|$e| {
		LET $k = $e[0];
		LET $place = $k.split('/')[0];
		LET $path = array::slice($k.split('/'), 1).join('/');
		LET $f = $fields.find(|$x| $x.at = $k);
		IF ($place = 'header' AND fn::internal::ordinary_header($path)) OR ($place = 'cookie' AND $f = NONE AND $cookies CONTAINS $path) { RETURN NONE };
		LET $had = ($sent.filter(|$s| $s[$k] != NONE)).map(|$s| $s[$k]);
		-- an empty object or list that was sent with something inside
		IF $had.len() = 0 AND $e[1] IN [[[]], [{}]] AND $sent.any(|$s| object::keys($s).any(|$y| $y.starts_with($k + '.') OR $y.starts_with($k + '['))) { RETURN NONE };
		IF $had.len() = 0 { RETURN $named($k) + ' was not sent in ' + $all($sent.len()) + ' of ' + $who + (IF $f != NONE AND fn::internal::status($f.id, $c).level = 3 { ', only in altered ones' } ELSE { '' }) };
		-- only a value that is otherwise fixed is compared; others change from request to request
		LET $fixed = IF $f = NONE { NONE } ELSE IF ($f.fixed_by_operation ?? []).len() > 0 { ($f.fixed_by_operation.find(|$y| $y.operation = $operation)).value } ELSE { $f.fixed_value };
		IF $fixed = NONE OR $had CONTAINS $e[1] { RETURN NONE };
		$named($k) + ' is ' + $say($one($e[1])) + '; it was ' + array::distinct($had).map(|$x| $say($one($x))).join(' or ') + ' in ' + $all($had.len()) + ' of ' + $who + (IF $had.len() < $sent.len() { ' that had it' } ELSE { '' })
	});
	LET $missing = object::keys($sent[0]).filter(|$k| {
		LET $place = $k.split('/')[0];
		$given CONTAINS $place AND $now[$k] = NONE AND ($fields.any(|$x| $x.at = $k) OR $place NOT IN ['header', 'cookie']) AND $sent.all(|$s| $s[$k] != NONE)
			AND !object::keys($now).any(|$y| $y.starts_with($k + (IF $k.ends_with(']') { '' } ELSE { '.' })))
	}).map(|$k| $named($k) + ' is missing; it was sent in ' + $all($sent.len()) + ' of ' + $who);
	array::filter(array::concat($changed, $missing, IF $here.len() > 200 { ['only the latest 200 of ' + <string> $here.len() + ' recorded requests were compared'] } ELSE { [] }), |$x| $x != NONE)
} COMMENT "What a request has, lacks or sets differently from every recorded ordinary request of an operation.";

-- which operations a request performs

DEFINE FUNCTION OVERWRITE fn::internal::always_sent($bind: object) -> array<string> {
	LET $fields = SELECT id, place + '/' + path AS at FROM $bind.id->accepts_contract->contract<~field;
	LET $requests = SELECT VALUE in FROM $bind.in<-instance_of WHERE in.endpoint = $bind.out AND in.origin = 'normal';
	IF $requests.len() = 0 OR $fields.len() = 0 { RETURN [] };
	LET $sent = fn::internal::sent($fields.id, $requests);
	-- if the operation is sent in several forms, only the requests in this form count
	LET $form = array::distinct(array::flatten($fields.map(|$f| $sent[<string> $f.id])));
	($fields.filter(|$f| $sent[<string> $f.id].len() = $form.len() AND $form.len() > 0)).map(|$f| $f.at)
} COMMENT "The fields that every recorded ordinary request of a binding had.";

DEFINE FUNCTION OVERWRITE fn::internal::performed($binds: array, $values: array, $named: array, $c: object) -> object {
	LET $is_late = |$t: object| type::is_record($t.value) AND record::tb($t.value) = 'property';
	LET $rated = $binds.map(|$e| {
		LET $late = array::filter($e.selector ?? [], |$t| $is_late($t));
		LET $met = fn::internal::request_meets($e.selector, $values, $named, $c.absent);
		object::extend($e, {
			met: $met, late: $late, known: $e.s.level IN [0, 2],
			-- only an earlier value excludes it
			unchanged: $met = false AND $late.len() > 0 AND !$e.is_default AND fn::internal::request_meets(array::filter($e.selector, |$t| !$is_late($t)), $values, $named, $c.absent) != false
		})
	});
	LET $own = $rated.filter(|$e| !$e.is_default);
	-- the forms known in this context first; if none of them certainly matches, also those that are only possible, and the default
	LET $first = $own.filter(|$e| $e.known AND $e.met != false);
	LET $sure = $first.any(|$e| $e.met = true);
	LET $names = array::distinct($values.map(|$x| $x.at));
	LET $same = IF $sure { [] } ELSE { ($own.filter(|$e| $e.known AND $e.unchanged)).filter(|$e| { LET $a = fn::internal::always_sent($e); $a.len() > 0 AND $a.all(|$x| $names CONTAINS $x) }).map(|$e| $e.in) };
	LET $second = IF $sure { [] } ELSE { $own.filter(|$e| !$e.known AND $e.met != false AND $e.in NOT IN $first.map(|$x| $x.in) AND $e.in NOT IN $same) };
	LET $both = array::concat($first, $second);
	LET $hit = IF $sure { $both } ELSE { array::concat($both, $rated.filter(|$e| $e.is_default AND $e.met != false AND $e.in NOT IN $both.map(|$x| $x.in))) };
	LET $was = |$e: object| object::from_entries($e.late.map(|$t| { LET $y = fn::internal::earlier($t.value, $named, $c.absent); [fn::internal::label($t.value), IF $y = NONE { 'not known for the object that the request names' } ELSE { { value: $y.value, seen: fn::internal::time($y.at) ?? 'unknown' } }] }));
	{
		hit: $hit.map(|$e| object::extend($e, {
			earlier_value: $was($e),
			certainty: IF $e.met = true AND $e.known AND (!$e.is_default OR $hit.len() = 1) { NONE } ELSE { 'possible: ' + (IF $e.is_default { 'it applies only if no other operation does' } ELSE IF !$e.known { 'its form is known only from another context' } ELSE { 'the selector could not be decided' }) }
		})),
		unchanged: ($own.filter(|$e| $e.unchanged)).map(|$e| object::extend({ operation: $e.from, last_known_values: $was($e) }, fn::internal::link($e, $c)))
	}
} COMMENT "The bindings whose selector fits the values of a request, and those that only an earlier value excludes.";

-- one endpoint

DEFINE FUNCTION OVERWRITE fn::internal::screens_of($x: record) -> array {
	LET $t = record::tb($x);
	LET $at = IF $t = 'ui_state' { $x.parent } ELSE IF $t IN ['screen', 'area'] { $x } ELSE { NONE };
	IF $at = NONE { [] } ELSE IF record::tb($at) = 'screen' { [$at] } ELSE { $at<-includes_area.in }
} COMMENT "The screens on which a state or area can be seen.";

DEFINE FUNCTION OVERWRITE fn::internal::trace($endpoint: record<endpoint>, $x: object, $v: object) -> object {
	LET $c = $v.context;
	LET $want = |$part: string| $v.parts CONTAINS $part;
	LET $binds = fn::internal::links($endpoint<-binds_to, $c);
	LET $address = fn::internal::links($endpoint->accepts_contract, $c);
	LET $contracts = array::distinct(array::flatten([$address.shown.out, array::flatten($binds.shown.id->accepts_contract->contract)]));
	-- the values of the request, with those in its address
	LET $route = fn::internal::parameter_names($endpoint.route);
	LET $in_address = IF $x.fit = NONE { [] } ELSE { array::sequence(0, $x.fit.values.len()).map(|$i| { at: 'path/' + $route[$i], item: [], value: fn::internal::decoded($x.fit.values[$i].parts[0]) }) };
	LET $carried = IF $x.request = NONE { [] } ELSE { fn::internal::request_values($x.request, $contracts) };
	LET $server = IF $x.request = NONE { NONE } ELSE { fn::internal::server_of($x.request.url) };
	LET $values = array::concat($carried, $in_address, IF $server = NONE { [] } ELSE { [{ at: 'host/1', item: [], value: $server.hostname.split('.')[0] }] });
	LET $direction = $x.request.message;
	LET $possible = IF $direction = NONE { $binds.shown } ELSE { $binds.shown.filter(|$e| (record::tb($e.in) = 'operation') = ($direction = 'sent')) };
	LET $named = IF $x.request = NONE { [] } ELSE { fn::internal::objects_named(array::distinct(array::flatten([$address.shown.out, array::flatten($possible.map(|$e| $e.id->accepts_contract->contract))])), $values, $x.environments) };
	-- which operations
	LET $did = IF $x.occurrence = NONE { [] } ELSE { SELECT id, out, fn::internal::status(id, $c).level AS level FROM $x.occurrence->instance_of };
	LET $match = IF $x.occurrence != NONE {
		LET $of = $possible.filter(|$e| $did.any(|$d| $d.out = $e.in));
		{ hit: $of.filter(|$e| $e.s.level IN [0, 2] OR !$of.any(|$y| $y.in = $e.in AND $y.s.level IN [0, 2])).map(|$e| object::extend($e, { certainty: IF ($did.find(|$d| $d.out = $e.in)).level = 3 { 'possible: nobody has accepted yet that this request performed it' } ELSE { NONE } })), unchanged: [] }
	} ELSE IF $x.complete { fn::internal::performed($possible, $values, $named, $c) } ELSE { { hit: $possible, unchanged: [] } };
	LET $hit = $match.hit;
	LET $used = array::flatten([$address.shown.out, array::flatten($hit.map(|$e| $e.id->accepts_contract->contract))]);
	-- the screens that it opens
	LET $opens = fn::internal::links($endpoint->opens, $c);
	LET $screens = $opens.shown.filter(|$e| {
		LET $tests = array::filter($e.condition ?? [], |$t| type::is_record($t.subject) AND record::tb($t.subject) = 'field' AND $t.subject.place IN ['query', 'path', 'body']);
		!$x.complete OR $tests.len() = 0 OR fn::internal::request_meets($tests, $values, [], $c.absent) != false
	});
	LET $shown = array::distinct(array::flatten(($screens.filter(|$e| $e.new_address = NONE)).map(|$e| IF record::tb($e.out) = 'screen' { [$e.out] } ELSE { [$e.out.parent] })));
	LET $of_screen = |$screen: record| fn::internal::links($screen<-has_screen, $c).shown.map(|$e| $e.in);
	LET $by_page = $shown.map(|$g| { screen: $g, features: $of_screen($g) });
	-- each operation with what starts it, and the features found that way
	LET $ways = $hit.map(|$e| {
		LET $is_event = record::tb($e.in) = 'event';
		LET $invokes = fn::internal::links($e.in<-invokes, $c);
		LET $direct = IF $is_event { [] } ELSE { fn::internal::links($e.in<-exposes_operation, $c).shown.map(|$y| $y.in) };
		LET $starts = $invokes.shown.map(|$z| {
			LET $t = record::tb($z.in);
			LET $offers = IF $t = 'action' { fn::internal::links($z.in<-offers, $c) } ELSE { { shown: [] } };
			{
				from: $z.in, kind: $t, offered_in: fn::internal::names($offers, 'from'), has: IF $t = 'action' { fn::internal::links($z.in<-has_action, $c).shown.map(|$y| $y.in) } ELSE { [] },
				near: array::distinct(array::flatten(array::flatten((IF $t = 'action' { $offers.shown.map(|$y| $y.in) } ELSE { [$z.in] }).map(|$y| fn::internal::screens_of($y))).map(|$g| $of_screen($g))))
			}
		});
		LET $changes = IF $is_event { fn::internal::links((SELECT VALUE id FROM type::table('leads_to') WHERE cause = $e.in), $c).shown } ELSE { [] };
		{ bind: $e, is_event: $is_event, direct: $direct, starts: $starts, started_by: IF $is_event { { shown: [] } } ELSE { fn::internal::started_by($e.in, $c) }, changed: array::distinct(array::flatten(array::flatten($changes.map(|$y| fn::internal::screens_of($y.out))).map(|$g| $of_screen($g)))) }
	});
	LET $order = ['page', 'direct', 'through an action', 'through a screen that starts it', 'through a change that it causes', 'through a shared screen'];
	LET $found = array::flatten([
		array::flatten($by_page.map(|$y| $y.features)).map(|$f| [$f, 0]),
		array::flatten($ways.map(|$w| array::flatten([
			$w.direct.map(|$f| [$f, 1]), $w.changed.map(|$f| [$f, 4]),
			array::flatten($w.starts.map(|$s| array::concat($s.has.map(|$f| [$f, 2]), $s.near.map(|$f| [$f, IF $s.kind = 'action' { 5 } ELSE { 3 }]))))
		])))
	]);
	LET $features = (SELECT * FROM array::distinct($found.map(|$y| $y[0])).map(|$f| { LET $n = array::sort(array::distinct(($found.filter(|$y| $y[0] = $f)).map(|$y| $y[1]))); { feature: fn::internal::label($f), first: $n[0], found_by: $n.map(|$i| $order[$i]) } }) ORDER BY first, feature).map(|$y| object::remove($y, 'first'));
	LET $gaps = array::distinct(array::flatten([
		($by_page.filter(|$y| $y.features.len() = 0)).map(|$y| 'no feature uses ' + fn::internal::label($y.screen)),
		array::flatten($ways.map(|$w| array::concat(
			($w.starts.filter(|$s| $s.kind = 'action' AND $s.has.len() = 0)).map(|$s| 'no feature has ' + fn::internal::label($s.from)),
			IF !$w.is_event AND $w.direct.len() = 0 AND !$w.starts.any(|$s| $s.has.len() > 0) { ['no feature uses ' + $w.bind.from] } ELSE { [] },
			IF !$w.is_event AND $w.started_by.shown.len() = 0 { ['nothing is recorded that starts ' + $w.bind.from] } ELSE { [] }
		))),
		IF $hit.len() = 0 AND $screens.len() = 0 { ['this address has no operation and opens no screen'] } ELSE { [] }
	]));
	-- what was recorded here
	LET $all = SELECT id, context, origin, observed_at, direction, method, url FROM $endpoint<~interaction_occurrence;
	LET $here = $all.filter(|$y| $y.context IN $c.here);
	LET $who = SELECT identity, origin, count() AS times FROM $here.map(|$y| { identity: fn::internal::label($y.context.identity), origin: $y.origin }) GROUP BY identity, origin ORDER BY identity, origin;
	LET $target = IF $server = NONE { NONE } ELSE { { path: parse::url::path($x.request.url), query: parse::url::query($x.request.url), method: ($x.request.method ?? 'GET').uppercase() } };
	LET $same = IF $target = NONE OR $direction != NONE OR !$want('recorded_requests') { [] } ELSE { SELECT id, observed_at, context, origin FROM $all WHERE direction = 'request' AND url != NONE AND (method ?? 'GET') = $target.method AND fn::internal::server_of(url) = $server AND parse::url::path(url) = $target.path AND ($target.query = NONE OR parse::url::query(url) = $target.query) ORDER BY observed_at DESC };
	LET $given = array::distinct(array::flatten([['query'], IF $x.request.body = NONE { [] } ELSE { [IF $direction = NONE { 'body' } ELSE { 'message' }] }, IF $x.request.headers = NONE { [] } ELSE { ['header', 'cookie'] }, object::keys($x.request.values ?? {}).map(|$k| $k.split('/')[0])]));
	LET $differs = IF $x.request = NONE OR !$want('differences') OR ($hit.len() = 0 AND $screens.len() > 0) { [] } ELSE { array::distinct(array::flatten((IF $hit.len() = 0 { [NONE] } ELSE { $hit }).map(|$e| fn::internal::differences($endpoint, $e, $carried, $given, $c)))) };
	LET $watched = IF $shown.len() = 0 OR !$want('opens') { [] } ELSE { SELECT VALUE in.context.identity FROM array::flatten($shown<~(ui_state FIELD parent)<-instance_of) WHERE record::tb(in) = 'ui_observation' AND in.context IN $c.here };
	LET $sign_in = fn::internal::endpoint_line($endpoint, NONE, $c);
	LET $page = fn::internal::page($v, 'operations', IF $want('operations') { $ways } ELSE { [] });
	LET $answer = fn::internal::answer(object::extend($v, { parts: array::complement($v.parts, array::concat(['differences', 'missing_links'], IF $x.request = NONE { ['recorded_requests'] } ELSE { [] }, IF $x.request = NONE AND $x.occurrence = NONE { ['objects_named'] } ELSE { [] })) }),
		object::extend(object::extend(fn::internal::line($endpoint, $c), { site: $sign_in.site, hosts: $sign_in.hosts }), {
			sign_in: IF $sign_in.sign_in.len() > 0 { $sign_in.sign_in } ELSE IF array::flatten($endpoint<-binds_to->accepts_sign_in).len() > 0 { 'differs between the operations' } ELSE { 'unknown' },
			match: IF $x.uncertain { 'possible: the host is not recorded' } ELSE { NONE }
		}), {
		opens: IF $want('opens') { $screens.map(|$e| object::extend({ screen: $e.to }, fn::internal::link($e, $c))) } ELSE { NONE },
		screen_seen_by: IF $watched.len() = 0 { NONE } ELSE { object::from_entries((SELECT who, count() AS n FROM $watched.map(|$i| { who: fn::internal::label($i) }) GROUP BY who).map(|$y| [$y.who, $y.n])) },
		address_parameters: IF $want('address_parameters') { array::flatten($address.shown.map(|$e| (SELECT VALUE id FROM $e.out<~field ORDER BY key).filter(|$f| fn::internal::may_show($f, $c)).map(|$f| fn::internal::field_line($f, $c, { input: true })))) } ELSE { NONE },
		which_operations: IF $x.occurrence != NONE { 'the operations that this request performed' } ELSE IF $x.complete { 'operations whose selector matches the request' } ELSE { 'every operation bound here, with its selector' },
		operations: object::extend($page, { items: ($page.items ?? []).map(|$w| {
			LET $e = $w.bind;
			LET $o = $e.in;
			LET $own = fn::internal::links($e.id->accepts_sign_in, $c);
			LET $steps = IF $w.is_event { { shown: [] } } ELSE { fn::internal::links($o<-step_performs, $c) };
			object::extend(object::extend({ operation: $e.from, purpose: $o.purpose, meaning: $o.meaning }, fn::internal::link($e, $c)), fn::internal::compact({
				certainty: $e.certainty, earlier_value: $e.earlier_value, sign_in: fn::internal::names($own, 'to'),
				started_by: $w.started_by.shown.map(|$s| { LET $k = $w.starts.find(|$y| $y.kind = 'action' AND fn::internal::label($y.from) = $s.by); IF $k = NONE OR $k.offered_in = [] { $s } ELSE { object::extend($s, { offered_in: $k.offered_in }) } }),
				outcomes: IF $w.is_event { NONE } ELSE { ($o<~outcome).filter(|$y| fn::internal::may_show($y, $c)).map(|$y| fn::internal::label($y) + ' (' + ($y.class ?? 'unknown') + ')') },
				contracts: array::distinct(array::flatten([$endpoint->accepts_contract, $e.id->accepts_contract, $endpoint->returns_contract, $e.id->returns_contract]).map(|$y| fn::internal::label($y.out))),
				permissions: IF $w.is_event { NONE } ELSE { fn::internal::permissions($o, $c).shown },
				workflow_steps: fn::internal::names($steps, 'from')
			}))
		}) }),
		if_the_earlier_value_was_different: $match.unchanged,
		features: IF $want('features') { $features } ELSE { NONE },
		objects_named: IF !$want('objects_named') { NONE } ELSE IF $x.occurrence != NONE { (SELECT out, how FROM $x.occurrence->involves WHERE how != 'returned').map(|$y| { object: fn::internal::label($y.out), how: $y.how }) } ELSE { array::flatten(($named.filter(|$n| $n.contract IN $used)).map(|$n| fn::internal::named_line($n, $c, $v.application))) },
		differences: IF $x.request = NONE OR !$want('differences') { NONE } ELSE IF $hit.len() = 0 AND $screens.len() > 0 { NONE } ELSE IF $differs.len() = 0 { 'none: it has the form of the recorded requests' } ELSE { $differs },
		recorded_requests: IF $same.len() = 0 { NONE } ELSE { { with_this_address: $same.len(), latest: array::slice($same, 0, 5).map(|$y| fn::internal::compact({ occurrence: $y.id, by: fn::internal::label($y.context.identity), at: $y.observed_at, origin: $y.origin, outcome: ($y.id->resulted_in.out).map(|$z| fn::internal::label($z)) })) } },
		recorded_interactions: IF !$want('recorded_interactions') OR $here.len() = 0 { NONE } ELSE { { recorded: $here.len(), last_seen: time::max(array::filter($here.observed_at, |$t| $t != NONE)), by: $who, examples: array::slice($here.id, 0, 3) } },
		missing_links: IF $want('missing_links') AND $gaps.len() > 0 { $gaps } ELSE { NONE },
		notes: IF $want('notes') { fn::internal::notes(array::concat([$endpoint], $hit.map(|$e| $e.in)), $c) } ELSE { NONE },
		page_note: IF $shown.len() > 0 AND $sign_in.sign_in = ['sign-in:none'] { 'A browser sends no sign-in data with this address, even if the person is signed in, so these page requests are recorded for the visitor. screen_seen_by shows who was signed in.' } ELSE { NONE }
	}, $binds.left_out + $address.left_out + $opens.left_out);
	object::remove($answer, ['view', 'context'])
} COMMENT "One endpoint with the operations, screens and features to which it leads.";

DEFINE FUNCTION OVERWRITE fn::trace_endpoint($what: string | record<endpoint | interaction_occurrence> | traced_request, $request: option<view_request>) -> object {
	-- an address can stand alone or after its method: GET https://app.example.com/tasks/5
	LET $text = IF type::is_string($what) { $what.trim() } ELSE { '' };
	LET $words = $text.split(' ');
	LET $r = IF type::is_object($what) { $what }
		ELSE IF $words.len() = 2 AND $words[0].matches(/^[A-Za-z]+$/) AND ($words[1].starts_with('/') OR $words[1] CONTAINS '://') { { method: $words[0], url: $words[1] } }
		ELSE IF $text.starts_with('/') OR $text.matches(/^(?:https?|wss?):\/\//) { { url: $text } } ELSE { NONE };
	IF $r != NONE AND !$r.url.starts_with('/') AND !$r.url.matches(/^(?:https?|wss?):\/\//) { RETURN { view: 'trace_endpoint', problem: 'The url begins with http://, https://, ws://, wss:// or /. It is: ' + $r.url } };
	LET $server = IF $r = NONE { NONE } ELSE { fn::internal::server_of($r.url) };
	LET $host = IF $server = NONE { NONE } ELSE { (SELECT VALUE id FROM type::table('host') WHERE hostname = $server.hostname AND port = $server.port)[0] };
	-- the host names the application if it serves only one
	LET $sites = IF $host = NONE { [] } ELSE { $host<-served_by.in };
	LET $parts = ['opens', 'address_parameters', 'operations', 'features', 'objects_named', 'differences', 'recorded_requests', 'recorded_interactions', 'missing_links', 'notes'];
	LET $v = fn::internal::open('trace_endpoint', $request, $parts, IF $r = NONE { [[$what, ['endpoint', 'interaction_occurrence']]] } ELSE { [[$host, ['host']], [IF $request.scope = NONE AND array::distinct($sites.application).len() = 1 { $sites[0] } ELSE { NONE }, ['site']]] }, NONE);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $c = $v.context;
	LET $top = { view: 'trace_endpoint', context: $c.shown };
	IF $r = NONE {
		LET $x = $v.records[0];
		IF record::tb($x) = 'endpoint' { RETURN object::extend($top, { endpoints: [fn::internal::trace($x, { complete: false, uncertain: false, environments: [] }, $v)] }) };
		LET $o = SELECT endpoint, origin FROM ONLY $x;
		LET $line = object::extend($top, { interaction: fn::internal::compact({ id: $x, what: fn::internal::label($x), origin: $o.origin }) });
		IF $o.endpoint != NONE { RETURN object::extend($line, { endpoints: [fn::internal::trace($o.endpoint, { complete: false, uncertain: false, occurrence: $x, environments: [] }, $v)] }) };
		RETURN object::extend($line, fn::internal::compact({
			note: 'This interaction has no recorded endpoint.', what_it_was: array::distinct(($x->instance_of.out).map(|$y| fn::internal::label($y))),
			objects: (SELECT out, how FROM $x->involves).map(|$y| { object: fn::internal::label($y.out), how: $y.how })
		}))
	};
	LET $at = fn::internal::endpoints_at($r, $host, $v);
	LET $asked = object::extend($top, fn::internal::compact({
		request: $at.method + ' ' + $r.url, host: IF $server = NONE { 'not given; every endpoint in scope was compared' } ELSE { $server.hostname + ':' + <string> $server.port + (IF $host = NONE { ' is not recorded; every endpoint in scope was compared, so a match is only possible' } ELSE { '' }) }
	}));
	IF $at.found.len() = 0 {
		LET $path = parse::url::path(IF $server = NONE { 'http://unknown' + $r.url } ELSE { $r.url });
		LET $same = SELECT id, observed_at, context FROM type::table('interaction_occurrence') WHERE path = $path AND method = $at.method AND application = $v.application AND context IN $c.here ORDER BY observed_at DESC;
		RETURN object::extend($asked, fn::internal::compact({
			problem: 'No recorded endpoint fits this address. This does not mean that the application lacks it.', requests_with_the_same_method_and_path: array::slice($same, 0, $v.size).map(|$y| { occurrence: $y.id, what: fn::internal::label($y.id) }), total: IF $same.len() > $v.size { $same.len() } ELSE { NONE }
		}))
	};
	-- a request is complete if it was given with its content, or if it has none
	LET $complete = $r.body != NONE OR $r.headers != NONE OR ($r.values ?? {}) != {} OR (parse::url::query(IF $server = NONE { 'http://unknown' + $r.url } ELSE { $r.url }) != NONE AND $at.method IN ['GET', 'HEAD']);
	object::extend($asked, {
		note: IF $at.found[0].level = 6 { 'The endpoint is recorded, but stated to be absent in this context.' } ELSE IF $at.found[0].level = 3 { 'The endpoint is recorded only as a candidate; nobody has accepted it yet.' } ELSE IF $at.found.len() > 1 { 'Several endpoints fit this address equally.' } ELSE { NONE },
		endpoints: $at.found.map(|$x| fn::internal::trace($x.endpoint, { request: $r, fit: $x.fit, complete: $complete, uncertain: $host = NONE, environments: $at.environments }, $v))
	})
} COMMENT "From an address or request back to the feature: fn::trace_endpoint('GET https://app.example.com/tasks/5'), the same as an object with method, url, headers and body, an endpoint key, or a captured interaction.";

-- ============================================================================
-- find_route: how to get from one state to another
-- ============================================================================

DEFINE TYPE OVERWRITE route_request AS {
	scope: option<string | record<mapping_scope>>,
	context: option<view_context>,
	parts: option<array<string>>,
	steps: option<int>,
	routes: option<int>,
	records: option<int>,
	continue: option<object>
}
	COMMENT "What find_route accepts: steps is the length of the longest route (10, at most 20), routes the number that is returned of each kind (3, at most 10), and the rest as in view_request.";

DEFINE FUNCTION OVERWRITE fn::internal::states_meant($r: record<ui_state | screen | feature>, $c: object) -> array {
	LET $t = record::tb($r);
	IF $t = 'ui_state' { [$r] } ELSE IF $t = 'screen' { $r<~(ui_state FIELD parent) } ELSE { array::map(fn::internal::links($r->entry_state, $c).shown, |$e| $e.out) }
} COMMENT "The states for which a state, a screen or a feature stands: itself, any of its states, or any of its entry states.";

DEFINE FUNCTION OVERWRITE fn::internal::first_states($application: record<application>) -> array {
	LET $seen = array::filter((SELECT session AS visit, observed_at, array::first(array::filter(->instance_of.out, |$x| record::tb($x) = 'ui_state' AND record::tb($x.parent) = 'screen')) AS state
		FROM type::table('ui_observation') WHERE application = $application AND session != NONE ORDER BY observed_at), |$x| $x.state != NONE);
	array::distinct((SELECT visit, state FROM $seen GROUP BY visit).map(|$x| $x.state[0]))
} COMMENT "The states in which the recorded exploration sessions began.";

DEFINE FUNCTION OVERWRITE fn::internal::is_part_of($a: array, $b: array) -> bool {
	$a.fold(0, |$n, $x| {
		IF $n < 0 { RETURN -1 };
		LET $at = array::find_index(array::slice($b, $n), $x);
		IF $at = NONE { -1 } ELSE { $n + $at + 1 }
	}) >= 0
} COMMENT "The elements of one list occur in the other in the same order.";

DEFINE FUNCTION OVERWRITE fn::internal::plain_words($texts: array) -> array<string> {
	LET $filler = ['the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'one', 'all', 'any', 'its', 'has', 'have', 'not', 'can', 'into', 'their', 'which', 'when', 'where', 'who', 'you', 'your', 'our', 'new'];
	array::distinct(array::flatten(array::filter($texts, |$t| $t != NONE).map(|$t| string::replace(string::lowercase(<string> $t), /[^\p{L}\p{N}]+/, ' ').split(' ').filter(|$w| string::len($w) > 2 AND $w NOT IN $filler)
		.map(|$w| IF $w.ends_with('s') { $w.slice(0, string::len($w) - 1) } ELSE { $w }))))
} COMMENT "The words of some texts, for finding what they have in common.";

DEFINE FUNCTION OVERWRITE fn::internal::untried($place: record<screen | area>) -> array {
	SELECT VALUE id FROM $place<~control WHERE <-uses_control = [] AND ->supplies_field = [] AND ->control_in_state.any(|$x| $x.visible != 'no')
} COMMENT "Controls that were visible, but that no recorded action uses and that supply no field.";

DEFINE FUNCTION OVERWRITE fn::internal::addresses_of($goals: array, $screens: array, $c: object) -> array {
	array::flatten($screens.map(|$screen| {
		LET $links = fn::internal::links(array::concat($screen<-opens, array::flatten(array::filter($goals, |$g| $g.parent = $screen).map(|$g| $g<-opens))), $c);
		$links.shown.map(|$e| {
			LET $endpoint = SELECT method, route FROM ONLY $e.in;
			LET $line = fn::internal::endpoint_line($e.in, NONE, $c);
			LET $fields = array::flatten(fn::internal::links($e.in->accepts_contract, $c).shown.map(|$y| $y.out<~field));
			LET $otherwise = fn::internal::links($e.in->opens, $c).shown.filter(|$y| $y.id != $e.id AND $y.out NOT IN $goals AND $y.out != $screen);
			object::extend(fn::internal::compact({
				address: $e.from, method: $endpoint.method, route: $endpoint.route, hosts: $line.hosts, opens: $e.to,
				values_to_fill_in: $fields.map(|$f| { LET $h = fn::internal::here($f, $c); fn::internal::compact({ at: $f.place + '/' + $f.path, requirement: IF ($h.requirement_by_operation ?? []) != [] { fn::internal::words($h.requirement_by_operation) } ELSE { fn::internal::words($h.requirement) ?? 'unknown' }, means: fn::internal::names(fn::internal::links($f->field_represents, $c), 'to') }) }),
				sign_in: $line.sign_in,
				otherwise: $otherwise.map(|$y| fn::internal::compact({ opens: $y.to, condition: fn::internal::condition_words($y.condition, $y.condition_note), new_address: fn::internal::label($y.new_address) }))
			}), fn::internal::link($e, $c))
		})
	}))
} COMMENT "The addresses that open one of these states or its screen.";

-- The search. Two properties of the engine decide how it is written:
-- * A list that is read inside a closure is copied each time. Large lists are therefore read in SELECT statements.
-- * If $this occurs anywhere in a closure, $list[field] finds nothing in all SELECT statements of that closure. These statements therefore stand in functions of their own.

DEFINE FUNCTION OVERWRITE fn::internal::hops($all: array, $c: object, $visitor: option<object>) -> object {
	LET $links = fn::internal::links($all, $c);
	LET $pairs = IF $visitor = NONE { SELECT id, $this AS here, NONE AS visitor FROM $links.shown } ELSE {
		LET $second = fn::internal::links($all, $visitor).shown;
		SELECT id, array::filter(here, |$x| $x != NONE)[0] AS here, array::filter(visitor, |$x| $x != NONE)[0] AS visitor
			FROM (SELECT id, here, visitor FROM array::concat((SELECT id, $this AS here FROM $links.shown), (SELECT id, $this AS visitor FROM $second)) GROUP BY id)
	};
	-- outcomes whose response issues the sign-in data
	LET $signs = array::distinct(array::flatten((SELECT VALUE array::flatten(array::flatten([<-supplies_field.in.contract<-returns_contract.outcome])) FROM type::table('sign_in') WHERE application = $c.application)));
	LET $changing = SELECT VALUE in FROM type::table('concerns_object') WHERE application = $c.application AND effects.any(|$x| $x != 'read');
	LET $rows = SELECT id, here, visitor, e.in AS start, e.out AS to, e.from AS from, e.to AS name, fn::internal::label(e.cause) AS cause,
			e.outcome != NONE AND e.outcome IN $signs AS signs,
			IF record::tb(e.out) = 'ui_state' AND record::tb(e.out.parent) = 'area' { e.out.parent } ELSE { NONE } AS area,
			IF (e.condition ?? []).any(|$t| type::is_record($t.subject) AND record::tb($t.subject) = 'screen') { e.condition } ELSE { NONE } AS tests,
			-- how well a way with this change would rank: first what is known, then what changes no data
			(IF e.s.level IN [2, 3] { 4 } ELSE IF e.s.level = 1 { 2 } ELSE { 0 }) + (IF (IF e.outcome != NONE { e.outcome.class = 'success' AND e.outcome.operation IN $changing }
				ELSE { type::is_record(e.cause) AND record::tb(e.cause) = 'action' AND e.cause->invokes.out CONTAINSANY $changing }) { 1 } ELSE { 0 }) AS rank
		FROM (SELECT *, here ?? visitor AS e FROM $pairs);
	LET $sorted = SELECT * FROM $rows ORDER BY cause, name, from;
	LET $ids = $sorted.id;
	{ all: (SELECT *, array::find_index($ids, id) AS n FROM $sorted), outside: array::complement($all, $ids) }
} COMMENT "The changes that a route can use, each with its status for the requested actor and for a visitor who is not signed in yet.";

DEFINE FUNCTION OVERWRITE fn::internal::situation($p: object, $goals: array) -> object {
	LET $h = $p.hop;
	LET $at = IF $h.area = NONE { $h.to } ELSE { $p.at };
	LET $areas = IF $h.area = NONE { $h.areas } ELSE { object::extend($p.areas, object::from_entries([[<string> $h.area, [$h.to]]])) };
	{
		from: $p.key, hop: $h.n, last: $h.to, key: <string> $at + <string> $areas, at: $at, areas: $areas, has: IF $h.area = NONE { $h.has } ELSE { $p.has }, screen: IF $h.area = NONE { $h.screen } ELSE { $p.screen },
		done: $goals CONTAINS $h.to OR ($h.area = NONE AND array::flatten(object::values($areas)) CONTAINSANY $goals)
	}
} COMMENT "The state of the screen and of its areas after a change.";

DEFINE FUNCTION OVERWRITE fn::internal::move($w: object, $visitor: bool) -> option<object> {
	LET $z = $w.arc;
	-- a: as the requested actor. v: still as a visitor, which is of use only if the route signs in later
	LET $v = $w.v AND $z.v;
	LET $a = IF $z.signs AND $visitor { $v } ELSE { $w.a AND $z.a };
	IF !$a AND !$v { RETURN NONE };
	-- one track for every start from which these steps work; none returns to a situation
	LET $t = $z.t;
	LET $tracks = SELECT VALUE array::append($this, $t) FROM $w.tracks WHERE $this CONTAINSNOT $t;
	IF $tracks.len() = 0 { RETURN NONE };
	LET $way = array::append($w.way, $z.hop);
	{ at: $t, tail: $z.hop, node: <string> $z.t + <string> $a + <string> $v, way: $way, text: <string> $way, tracks: $tracks, a: $a, v: $v, rank: math::max([$w.rank, $z.rank]), last: $z.last, done: $z.done }
} COMMENT "A way with one more change, or nothing if the change does not fit the actor or leads back.";

DEFINE FUNCTION OVERWRITE fn::internal::adds_only($way: array, $earlier: array) -> bool {
	$earlier.any(|$z| $way CONTAINSALL $z AND fn::internal::is_part_of($z, $way))
} COMMENT "The way contains one of the earlier ways and only adds steps to it.";

DEFINE FUNCTION OVERWRITE fn::internal::fresh($old: array, $new: array) -> object {
	-- a way that only adds steps to an earlier one with the same end is dropped. Of each rank, at most 16 ways are kept for one situation, and at most 100 are examined in one round.
	LET $parts = array::distinct($new.rank).map(|$q| {
		LET $room = 16 - array::len((SELECT VALUE rank FROM $old WHERE rank = $q));
		LET $some = SELECT * FROM $new WHERE rank = $q;
		IF $room <= 0 { RETURN { ways: [], cut: true } };
		-- an earlier way can only be a part of this one if its last change occurs in it
		LET $good = SELECT * FROM (SELECT *, (SELECT VALUE way FROM $old WHERE tail IN $parent.way) AS earlier FROM array::slice($some, 0, 100)) WHERE earlier = [] OR !fn::internal::adds_only(way, earlier);
		{ ways: array::slice($good, 0, $room), cut: $good.len() > $room OR $some.len() > 100 }
	});
	{ ways: array::flatten($parts.ways), cut: $parts.any(|$x| $x.cut) }
} COMMENT "The new ways to a situation that are worth following.";

DEFINE FUNCTION OVERWRITE fn::internal::shortest($ways: array) -> array {
	SELECT * FROM $ways WHERE !fn::internal::adds_only(way, (SELECT VALUE way FROM $ways WHERE length < $parent.length AND way ALLINSIDE $parent.way))
} COMMENT "Without the ways that only add steps to a shorter one.";

DEFINE FUNCTION OVERWRITE fn::internal::spread($x: object, $next: object, $goals: array) -> object {
	LET $places = SELECT key, at, areas, has, screen, place FROM (SELECT *, array::concat([<string> at], object::keys(areas), array::flatten(object::values(areas)).map(|$s| <string> $s)) AS place FROM $x.front) SPLIT place;
	LET $pairs = SELECT key, at, areas, has, screen, hop FROM (SELECT *, $next[place] AS hop FROM $places WHERE $next[place] != NONE) SPLIT hop;
	-- an area need not be there when the screen opens, but it has to belong to the screen
	LET $rows = SELECT VALUE fn::internal::situation($this, $goals) FROM $pairs WHERE (hop.area = NONE OR hop.area IN has) AND (hop.tests = NONE OR fn::internal::fits_screen(hop.tests, screen));
	LET $new = SELECT key, at[0] AS at, areas[0] AS areas, has[0] AS has, screen[0] AS screen FROM (SELECT key, at, areas, has, screen FROM (SELECT * FROM $rows WHERE !done AND key NOT IN $x.keys) GROUP BY key);
	LET $few = array::slice($new, 0, 400 - $x.keys.len());
	{ front: $few, nodes: array::concat($x.nodes, $few), keys: array::concat($x.keys, $few.key), arcs: array::concat($x.arcs, (SELECT from, hop, last, key, done FROM $rows)), cut: $x.cut OR $few.len() < $new.len() }
} COMMENT "One round of finding the situations that can be reached.";

DEFINE FUNCTION OVERWRITE fn::internal::advance($x: object, $arcs: object, $visitor: bool, $many: bool) -> object {
	LET $moves = SELECT way, tracks, a, v, rank, arc FROM (SELECT *, $arcs[<string> at] AS arc FROM $x.front WHERE $arcs[<string> at] != NONE) SPLIT arc;
	LET $new = SELECT * FROM (SELECT VALUE fn::internal::move($this, $visitor) FROM $moves) WHERE node != NONE;
	-- the same steps from several states of the start are one way
	LET $merged = IF !$many { $new } ELSE {
		SELECT at[0] AS at, tail[0] AS tail, node, way[0] AS way, text, array::flatten(tracks) AS tracks, a[0] AS a, v[0] AS v, rank[0] AS rank, last[0] AS last, done[0] AS done FROM (SELECT node, text, at, tail, way, tracks, a, v, rank, last, done FROM $new GROUP BY node, text)
	};
	LET $sorted = SELECT * FROM $merged ORDER BY rank, way;
	LET $best = $x.best;
	LET $judged = SELECT node, fn::internal::fresh($best[node] ?? [], w) AS kept FROM (SELECT node, w FROM (SELECT node, $this AS w FROM $sorted) GROUP BY node);
	LET $kept = array::flatten($judged.map(|$g| $g.kept.ways));
	LET $open = SELECT * FROM $kept WHERE !done ORDER BY rank, way;
	{
		front: array::slice($open, 0, 400), found: array::concat($x.found, (SELECT * FROM $kept WHERE done AND a)), reached: array::distinct(array::concat($x.reached, $kept.at)),
		best: object::extend($best, object::from_entries((SELECT VALUE [node, array::concat($best[node] ?? [], (SELECT way, rank, tail FROM $parent.kept.ways))] FROM $judged))),
		work: $x.work + $moves.len(), cut: $x.cut OR $open.len() > 400 OR $judged.any(|$g| $g.kept.cut)
	}
} COMMENT "One round of following the ways, each with one more change.";

DEFINE FUNCTION OVERWRITE fn::internal::find_ways($hops: array, $starts: array, $goals: array, $includes: array, $steps: int, $visitor: bool) -> object {
	LET $has = object::from_entries((SELECT VALUE [<string> in, out] FROM (SELECT in, out FROM $includes GROUP BY in)));
	-- which states of its areas appear with a state of a screen when it opens
	LET $opening = SELECT opening.screen_state AS state, [<string> out, array::sort(opening.area_states)] AS pair FROM (SELECT out, opening FROM $includes WHERE opening != NONE AND opening != [] SPLIT opening) WHERE opening.area_states != [];
	LET $entered = object::from_entries((SELECT VALUE [<string> state, object::from_entries(pair)] FROM (SELECT state, pair FROM $opening GROUP BY state)));
	LET $light = SELECT n, start, to, area, tests,
			IF area = NONE { $entered[<string> to] ?? {} } ELSE { NONE } AS areas,
			IF area = NONE AND record::tb(to) = 'ui_state' { to.parent } ELSE { NONE } AS screen,
			IF area = NONE AND record::tb(to) = 'ui_state' { $has[<string> to.parent] ?? [] } ELSE { [] } AS has
		FROM $hops;
	LET $next = object::from_entries((SELECT VALUE [<string> start, hop] FROM (SELECT start, hop FROM (SELECT start, $this AS hop FROM $light) GROUP BY start)));
	LET $first = array::flatten($starts.map(|$u| {
		LET $p = $u.parent;
		IF record::tb($p) = 'area' {
			array::flatten((SELECT VALUE in<~(ui_state FIELD parent) FROM $includes WHERE out = $p)).map(|$z| { at: $z, areas: object::extend($entered[<string> $z] ?? {}, object::from_entries([[<string> $p, [$u]]])) })
		} ELSE { [{ at: $u, areas: $entered[<string> $u] ?? {} }] }
	}));
	LET $all = SELECT at, areas, <string> at + <string> areas AS key, (IF record::tb(at) = 'ui_state' { at.parent } ELSE { NONE }) AS screen, (IF record::tb(at) = 'ui_state' { $has[<string> at.parent] ?? [] } ELSE { [] }) AS has FROM $first;
	-- nobody needs a route from a start that already is the destination
	LET $there = $all.filter(|$w| $goals CONTAINS $w.at OR object::values($w.areas).any(|$s| $s.len() = 1 AND $goals CONTAINS $s[0]));
	LET $begin = SELECT * FROM $all WHERE key NOT IN $there.key;
	-- first, every situation that can be reached, each once
	LET $net = array::sequence(0, $steps).fold({ front: $begin, nodes: $begin, keys: $begin.key, arcs: [], cut: false }, |$x, $i| IF $x.front.len() = 0 { $x } ELSE { fn::internal::spread($x, $next, $goals) });
	-- then the ways between them, with numbers instead of names
	LET $names = array::distinct(array::concat($net.keys, $net.arcs.key));
	LET $number = object::from_entries((SELECT VALUE [$names[n], n] FROM array::sequence(0, $names.len()).map(|$n| { n: $n })));
	LET $numbered = SELECT $number[from] AS f, $number[key] AS t, hop, last, done, $hops[hop].signs AS signs, $hops[hop].here != NONE AS a, $hops[hop].visitor != NONE AS v, $hops[hop].rank AS rank FROM $net.arcs ORDER BY f, hop;
	LET $arcs = object::from_entries((SELECT VALUE [<string> f, arc] FROM (SELECT f, arc FROM (SELECT f, $this AS arc FROM $numbered) GROUP BY f)));
	LET $many = $begin.len() > 1;
	LET $end = array::sequence(0, $steps).fold({ front: (SELECT $number[key] AS at, [] AS way, [[$number[key]]] AS tracks, true AS a, $visitor AS v, 0 AS rank FROM $begin), best: {}, found: [], reached: [], work: 0, cut: false }, |$x, $i|
		-- the limit is for maps in which everything is linked with everything
		IF $x.front.len() = 0 { $x } ELSE IF $x.work > 12000 { object::extend($x, { front: [], cut: true }) } ELSE { fn::internal::advance($x, $arcs, $visitor, $many) });
	LET $found = SELECT last[0] AS last, way[0] AS way, rank[0] AS rank, array::flatten(tracks) AS tracks FROM (SELECT text, last, way, rank, tracks FROM $end.found GROUP BY text);
	LET $short = array::flatten((SELECT VALUE fn::internal::shortest(w) FROM (SELECT last, w FROM (SELECT last, $this AS w FROM (SELECT *, array::len(way) AS length FROM $found ORDER BY rank, length, way LIMIT 300)) GROUP BY last)));
	{
		ways: (SELECT way, last, (SELECT VALUE $net.nodes[$this].at FROM array::slice($parent.tracks[0], 0, array::len($parent.way))) AS places, array::distinct((SELECT VALUE $net.nodes[$this[0]].at FROM $parent.tracks)) AS origins FROM $short),
		there: array::distinct(array::flatten($there.map(|$w| IF $goals CONTAINS $w.at { [$w.at] } ELSE { array::intersect(array::flatten(object::values($w.areas)), $goals) }))),
		others: $begin.filter(|$w| !(array::flatten(object::values($w.areas)) CONTAINSANY $goals)).len(),
		reached: array::distinct(array::concat($begin.at, (SELECT VALUE $net.nodes[$this].at FROM $end.reached WHERE $this < $net.nodes.len()), (SELECT VALUE last FROM $numbered WHERE t IN $end.reached))),
		-- if no change at all leads to the destination, a shorter search does not hide a route
		cut: $net.cut OR (($end.cut OR $found.len() > 300) AND $net.arcs.any(|$z| $z.done))
	}
} COMMENT "Every way from the starts to the goals, as lists of numbers of changes. A situation is a state of a screen with the states of its areas; a way does not return to a situation.";

-- one route

DEFINE FUNCTION OVERWRITE fn::internal::changed_by($e: object, $c: object) -> array {
	LET $by_action = type::is_record($e.cause) AND record::tb($e.cause) = 'action';
	LET $operations = IF $e.outcome != NONE { IF $e.outcome.class = 'success' { [$e.outcome.operation] } ELSE { [] } } ELSE IF $by_action { array::map(fn::internal::links($e.cause->invokes, $c).shown, |$y| $y.out) } ELSE { [] };
	$operations.filter(|$o| (fn::internal::links($o->concerns_object, $c).shown).any(|$y| $y.effects.any(|$z| $z != 'read'))).map(|$o| fn::internal::label($o))
} COMMENT "The operations of a step that can change something. A step with another outcome than success changes nothing.";

DEFINE FUNCTION OVERWRITE fn::internal::seen_together($sets: array) -> option<string> {
	LET $common = |$all: array| $all.fold($all[0] ?? [], |$i, $s| array::intersect($i, $s));
	LET $one = $common($sets);
	LET $use = IF $one.len() > 0 { $one } ELSE {
		LET $people = array::distinct(array::flatten($sets).map(|$x| $x[2])).filter(|$i| type::is_record($i));
		LET $roles = object::from_entries($people.map(|$i| [<string> $i, (SELECT VALUE out FROM $i->has_role WHERE fn::internal::accepted(id) AND fn::internal::holds(periods, NONE))]));
		$common($sets.map(|$s| array::distinct(array::flatten($s.map(|$x| ($roles[<string> $x[2]] ?? []).map(|$r| [$x[0], $x[1], $r]))))))
	};
	IF $use.len() = 0 { NONE } ELSE { array::sort($use.map(|$x| $x.map(|$y| fn::internal::label($y)).join(', ')))[0] }
} COMMENT "One environment, release, and identity or role in which every one of these changes was seen. Each set holds the contexts of one change.";

DEFINE FUNCTION OVERWRITE fn::internal::rate($w: object, $list: array, $asked: bool, $visitor: bool) -> object {
	-- the steps up to the last sign-in are those of a visitor
	LET $signed = $list.fold([-1, 0], |$n, $x| [IF $x.signs { $n[1] } ELSE { $n[0] }, $n[1] + 1])[0];
	LET $levels = array::sequence(0, $list.len()).map(|$i| IF $visitor AND $i <= $signed { $list[$i].visitor } ELSE { $list[$i].here });
	LET $weak = $levels.any(|$x| $x IN [2, 3]);
	LET $later = array::slice($list, $signed + 1);
	LET $together = IF $asked OR $weak { NONE } ELSE { fn::internal::seen_together(array::map(IF $later.len() = 0 { $list } ELSE { $later }, |$x| $x.contexts)) };
	LET $changes = array::distinct(array::flatten($list.map(|$x| $x.changes)));
	object::extend($w, {
		class: IF $weak { 2 } ELSE IF $together != NONE OR ($asked AND $levels.all(|$x| $x = 0)) { 0 } ELSE { 1 },
		changes_data: $changes.len() > 0, length: $list.len(), names: $list.map(|$x| $x.name), signed: $signed, together: $together, changes: $changes
	})
} COMMENT "The class of a route and what else decides its place in the list.";

DEFINE FUNCTION OVERWRITE fn::internal::route_step($e: object, $at: record, $areas: array, $others: array, $c: object) -> object {
	LET $screen = IF record::tb($at) = 'ui_state' { $at.parent } ELSE { NONE };
	LET $by_action = type::is_record($e.cause) AND record::tb($e.cause) = 'action';
	LET $outside = record::tb($e.in) = 'component';
	-- the controls that the action uses here
	LET $near = array::flatten(array::concat([$at, $e.in], array::flatten($areas<~(ui_state FIELD parent)))<-control_in_state.in);
	LET $own = [$screen, $e.in, $e.in.parent];
	LET $controls = IF $by_action { array::filter(fn::internal::links($e.cause->uses_control, $c).shown, |$k| $near CONTAINS $k.out OR $own CONTAINS $k.out.parent) } ELSE { [] };
	LET $text = |$k: object| ($k.out.control_type ?? 'control') + ' "' + (fn::internal::one_here($k.out, 'label', $c) ?? '') + '" (' + $k.to + ')';
	LET $inputs = $controls.filter(|$k| $k.role = 'input' OR $k.role = 'trigger and input').map(|$k| {
		LET $needed = array::distinct($k.out->control_in_state.required);
		{ parent: $k.out.parent, text: $text($k) + (IF $needed CONTAINS 'yes' { ' (required)' } ELSE IF $needed CONTAINS 'sometimes' { ' (sometimes required)' } ELSE { '' }) }
	});
	LET $triggers = $controls.filter(|$k| $k.role != 'input');
	LET $offers = IF $by_action { array::filter(fn::internal::links($e.cause<-offers, $c).shown, |$k| $k.in IN [$at, $e.in] OR $areas CONTAINS $k.in OR $areas CONTAINS $k.in.parent) } ELSE { [] };
	LET $operations = IF $by_action { array::map(fn::internal::links($e.cause->invokes, $c).shown, |$k| [$k.to, fn::internal::permissions($k.out, $c).shown.map(|$p| $p.role + ': ' + $p.effect + ', ' + $p.reach + (IF $p.limited_by = NONE { '' } ELSE { ', limited by ' + $p.limited_by }))]) } ELSE { [] };
	-- what was seen in the requested context comes first
	LET $seen = SELECT out, observed_at, context IN $c.here AS here FROM array::flatten($e.s.claims->supported_by) WHERE record::tb(out) IN ['interaction_occurrence', 'ui_observation', 'workflow_occurrence'] ORDER BY here DESC, observed_at DESC;
	LET $times = array::distinct($seen.map(|$x| $x.out));
	LET $times_here = array::distinct($seen.filter(|$x| $x.here).map(|$x| $x.out));
	{
		at: $at, automatic: !$by_action AND !$outside, cause: fn::internal::label($e.cause), inputs: $inputs, triggers: array::distinct($triggers.map(|$k| $k.out.parent)),
		line: object::extend(fn::internal::compact({
			at: fn::internal::label($at), in: IF $e.in = $at { NONE } ELSE { $e.from }, cause: fn::internal::label($e.cause), automatic: IF !$by_action AND !$outside { true } ELSE { NONE },
			note: IF $outside { 'What the user does there is not recorded, because it belongs to an external component.' } ELSE { NONE },
			action: IF $by_action { $e.cause.name } ELSE { NONE }, use: $triggers.map(|$k| $text($k)),
			offered_if: array::distinct(array::filter($offers.map(|$k| fn::internal::condition_words($k.condition, $k.condition_note)), |$x| $x != NONE)),
			expected_permissions: object::from_entries($operations.filter(|$o| $o[1].len() > 0)),
			outcome: fn::internal::label($e.outcome), condition: fn::internal::condition_words($e.condition, $e.condition_note), leads_to: $e.to,
			can_also_lead_to: $others.filter(|$x| fn::internal::fits_screen($x.condition, $screen)).map(|$x| fn::internal::compact({
				state: $x.name, outcome: fn::internal::label($x.outcome), condition: fn::internal::condition_words($x.condition, $x.condition_note), status: $x.status
			})),
			evidence: array::slice($times, 0, 3), recorded: $times_here.len(), recorded_in_other_contexts: IF $times.len() = $times_here.len() { NONE } ELSE { $times.len() - $times_here.len() },
			last_seen: time::max(array::filter($seen.map(|$x| $x.observed_at), |$x| $x != NONE))
		}), object::remove(fn::internal::mark($e.id, $e.s, $c), []))
	}
} COMMENT "One step of a route: what to use and fill in, under which conditions, where it leads, and where else it can lead.";

DEFINE FUNCTION OVERWRITE fn::internal::route_lines($steps: array) -> array {
	-- the first step on the same screen, before any menu or dialog was opened there
	LET $first = array::sequence(0, $steps.len()).map(|$i| {
		LET $s = $steps[$i];
		IF $s.automatic OR $s.inputs.len() = 0 OR !$s.triggers.any(|$p| record::tb($p) = 'area') { RETURN $i };
		array::reverse(array::sequence(0, $i)).fold({ at: $i, go: true }, |$w, $j| IF $w.go AND $steps[$j].at = $s.at AND !$steps[$j].automatic { { at: $j, go: true } } ELSE { { at: $w.at, go: false } }).at
	});
	array::sequence(0, $steps.len()).map(|$i| {
		LET $s = $steps[$i];
		LET $stay = $s.inputs.filter(|$x| $first[$i] = $i OR $s.triggers CONTAINS $x.parent).map(|$x| $x.text);
		LET $come = array::flatten(array::sequence($i + 1, $steps.len() - $i - 1).filter(|$j| $first[$j] = $i).map(|$j| {
			LET $z = $steps[$j];
			$z.inputs.filter(|$x| $z.triggers CONTAINSNOT $x.parent).map(|$x| $x.text + ' (for ' + $z.cause + ')')
		}));
		object::extend($s.line, fn::internal::compact({ fill_in: array::concat($stay, $come) }))
	})
} COMMENT "The steps of a route. An input outside the area of the control to use moves to the first step on that screen, because filling it in can close a menu or dialog.";

DEFINE FUNCTION OVERWRITE fn::find_route($destination: string | record<ui_state | screen | feature>, $start: option<string | record<ui_state | screen | feature>>, $request: option<route_request>) -> object {
	LET $kinds = ['ui_state', 'screen', 'feature'];
	LET $v = fn::internal::open('find_route', IF $request = NONE { NONE } ELSE { object::remove($request, ['steps', 'routes']) },
		['direct_addresses', 'routes', 'unconfirmed_routes', 'reachable_states', 'states_that_lead_there', 'actions_with_unknown_result', 'untried_controls', 'gaps'], [[$destination, $kinds], [$start, $kinds]], NONE);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $c = $v.context;
	LET $goal = $v.records[0];
	LET $want = |$part: string| $v.parts CONTAINS $part;
	LET $steps = math::max([1, math::min([$request.steps ?? 10, 20])]);
	LET $most = math::max([1, math::min([$request.routes ?? 3, 10])]);
	LET $goals = fn::internal::states_meant($goal, $c);
	LET $starts = IF $start = NONE { fn::internal::first_states($v.application) } ELSE { fn::internal::states_meant($v.records[1], $c) };
	-- an area that is only visible behind an open dialog cannot be used
	LET $includes = array::filter(fn::internal::links((SELECT VALUE id FROM type::table('includes_area') WHERE application = $v.application), $c).shown, |$e| $e.usable != false);
	-- a state of an area counts only on screens on which it was observed
	LET $screens = array::distinct(array::flatten($goals.map(|$g| {
		LET $p = $g.parent;
		IF record::tb($p) = 'screen' { RETURN [$p] };
		LET $with = array::distinct(array::flatten($g<-instance_of<-ui_observation->instance_of->ui_state.parent));
		$includes.filter(|$i| $i.out = $p AND $with CONTAINS $i.in).map(|$i| $i.in)
	})));
	LET $direct = IF $want('direct_addresses') OR $want('untried_controls') { fn::internal::addresses_of($goals, (SELECT VALUE s FROM $screens.map(|$s| { s: $s, name: fn::internal::label($s) }) ORDER BY name), $c) } ELSE { [] };
	-- until the route signs in, its steps are those of a visitor
	LET $visitor = IF $c.actor = NONE OR record::tb($c.actor) != 'identity' OR $c.actor.signed_in = false { NONE } ELSE { (SELECT VALUE id FROM type::table('identity') WHERE environment = $c.actor.environment AND signed_in = false)[0] };
	LET $at_first = IF $visitor = NONE { NONE } ELSE { fn::internal::context($v.application, object::extend($request.context ?? {}, { actor: $visitor }), { environment: $c.environment, release: $c.release }) };
	LET $all = SELECT VALUE id FROM type::table('leads_to') WHERE application = $v.application;
	LET $hops = fn::internal::hops($all, $c, $at_first);
	LET $search = fn::internal::find_ways($hops.all, $starts, $goals, $includes, $steps, $visitor != NONE);
	LET $asked = $c.environment != NONE OR $c.release != NONE OR $c.actor != NONE OR $c.settings != NONE;
	LET $used = array::distinct(array::flatten($search.ways.way));
	LET $facts = object::from_entries((SELECT VALUE [<string> n, {
			signs: signs, here: here.s.level, visitor: visitor.s.level, name: from + ' -leads_to-> ' + name, changes: fn::internal::changed_by(here ?? visitor, $c),
			contexts: IF $asked { [] } ELSE { array::distinct(array::flatten(here.s.claims.map(|$q| fn::internal::contexts($q))).map(|$x| [$x.environment, $x.release, $x.identity])) }
		}] FROM $hops.all WHERE n IN $used));
	LET $rated = SELECT VALUE fn::internal::rate($this, (SELECT VALUE $facts[<string> $this] FROM $parent.way), $asked, $visitor != NONE) FROM $search.ways;
	LET $ranked = SELECT * FROM $rated ORDER BY class, changes_data, length, names;
	LET $good = $ranked.filter(|$w| $w.class < 2);
	LET $weak = $ranked.filter(|$w| $w.class = 2);
	LET $names = |$list: array| array::sort($list.map(|$x| fn::internal::label($x)));
	-- the changes of the routes that are shown, each with where the same cause can lead instead
	LET $told = array::distinct(array::flatten(array::concat(IF $want('routes') { array::slice($good, 0, $most) } ELSE { [] }, IF $want('unconfirmed_routes') { array::slice($weak, 0, $most) } ELSE { [] }).map(|$w| $w.way)));
	LET $known = SELECT start, to, name, here.cause AS by, here.outcome AS outcome, here.condition AS condition, here.condition_note AS condition_note, here.s.status AS status FROM $hops.all WHERE here != NONE;
	LET $full = object::from_entries((SELECT VALUE [<string> n, { here: here, visitor: visitor, others: (SELECT * FROM $known WHERE start = $parent.start AND to != $parent.to AND by = ($parent.here ?? $parent.visitor).cause) }] FROM $hops.all WHERE n IN $told));
	LET $show = |$w: object| {
		LET $lines = fn::internal::route_lines(array::sequence(0, $w.length).map(|$i| {
			LET $x = $full[<string> $w.way[$i]];
			LET $early = $visitor != NONE AND $i <= $w.signed;
			LET $at = $w.places[$i];
			fn::internal::route_step(IF $early { $x.visitor } ELSE { $x.here }, $at, (SELECT VALUE out FROM $includes WHERE in = $at.parent), $x.others, IF $early { $at_first } ELSE { $c })
		}));
		LET $others = array::complement($w.origins, [$w.places[0]]);
		-- the destination can be a state of an area that appears when the last step opens a screen
		LET $arrival = IF $goals CONTAINS $w.last { [] } ELSE { array::flatten($includes.map(|$i| {
			LET $there = $i.opening.find(|$o| $o.screen_state = $w.last).area_states ?? [];
			$there.filter(|$s| $goals CONTAINS $s).map(|$s| fn::internal::compact({ state: fn::internal::label($s), appears_when_this_opens: fn::internal::label($w.last), or_instead: $there.filter(|$z| $z != $s).map(|$z| fn::internal::label($z)), status: $i.s.status }))
		})) };
		fn::internal::compact({ class: ['known', 'possible', 'unconfirmed'][$w.class], changes_data_with: $w.changes, signs_in_at_step: IF $w.signed < 0 { NONE } ELSE { $w.signed + 1 }, also_from: array::slice($names($others), 0, 5), and_from_others: IF $others.len() > 5 { $others.len() - 5 } ELSE { NONE }, steps: $lines, there_on_arrival: $arrival, seen_in_one_context: $w.together })
	};
	LET $opened = $starts.filter(|$s| $includes.any(|$i| ($i.opening ?? []).any(|$o| $o.screen_state = $s AND $o.area_states CONTAINSANY $goals)));
	LET $none = $ranked.len() = 0 AND ($search.others > 0 OR $starts.len() = 0);
	-- where the map stops
	LET $back = IF $none AND $want('states_that_lead_there') {
		LET $first = array::union($goals, array::flatten($includes.map(|$i| ($i.opening ?? []).filter(|$o| $o.area_states CONTAINSANY $goals).map(|$o| $o.screen_state))));
		LET $changes = SELECT start, to, (IF record::tb(to) = 'ui_state' { to.parent } ELSE { NONE }) AS parent FROM $hops.all WHERE here != NONE;
		array::sequence(0, 100).fold({ all: $first, new: $first }, |$x, $i| {
			IF $x.new.len() = 0 { RETURN $x };
			LET $from = array::distinct((SELECT VALUE start FROM $changes WHERE to IN $x.new OR (parent != NONE AND parent IN $x.new)));
			LET $new = array::complement(array::union($from, (SELECT VALUE in FROM $includes WHERE out IN $from)), $x.all);
			{ all: array::concat($x.all, $new), new: $new }
		}).all
	} ELSE { [] };
	LET $states = $search.reached.filter(|$x| record::tb($x) = 'ui_state');
	LET $screens_there = array::distinct($states.map(|$x| $x.parent));
	LET $places = array::union($screens_there, (SELECT VALUE out FROM $includes WHERE in IN $screens_there));
	LET $aim = IF $none { fn::internal::plain_words(array::concat(array::flatten([[$goal], IF record::tb($goal) = 'ui_state' { [$goal.parent] } ELSE { [] }].flatten().map(|$x| [array::last($x.key.split(':')), $x.name, $x.label, $x.meaning, $x.purpose])), $direct.map(|$x| $x.route))) } ELSE { [] };
	LET $alike = |$texts: array| array::sort(array::intersect($aim, fn::internal::plain_words($texts)));
	LET $unknown = IF $none AND $want('actions_with_unknown_result') {
		LET $results = array::distinct((SELECT VALUE here.cause FROM $hops.all WHERE here != NONE));
		LET $elsewhere = SELECT VALUE cause FROM type::table('leads_to') WHERE application = $v.application;
		(SELECT * FROM fn::internal::links(array::flatten([$search.reached->offers, $places->offers]), $c).shown WHERE out NOT IN $results).map(|$o| {
			LET $words = $alike([array::last($o.to.split('/')), $o.out.name, $o.out.meaning]);
			{ n: 0 - $words.len(), action: $o.to, in: $o.from, words_in_common_with_the_destination: $words, note: IF $elsewhere CONTAINS $o.out { 'its result is known only in other contexts' } ELSE { NONE } }
		})
	} ELSE { [] };
	LET $untried = IF $none AND $want('untried_controls') { array::flatten($places.map(|$p| fn::internal::untried($p).map(|$k| {
		LET $name = fn::internal::label($k);
		LET $words = $alike([array::last($name.split('/')), $k.label]);
		{ n: 0 - $words.len(), control: $name, label: fn::internal::one_here($k.id, 'label', $c), in: fn::internal::label($p), words_in_common_with_the_destination: $words }
	}))) } ELSE { [] };
	fn::internal::answer(object::extend($v, { parts: array::intersect($v.parts, IF $none { ['direct_addresses', 'routes', 'gaps'] } ELSE { ['direct_addresses', 'routes'] }) }), fn::internal::compact({
		destination: fn::internal::label($goal), starts: $names($starts), started_from: IF $start = NONE { 'the states in which recorded sessions began' } ELSE { NONE },
		note: IF $goals.len() = 0 { 'No state is recorded for this destination.' }
			ELSE IF $starts.len() = 0 { IF $start = NONE { 'No start is known, because no exploration session with a screen is recorded. Name a start.' } ELSE { 'No state is recorded for this start.' } }
			ELSE IF $opened.len() > 0 { 'The destination is already there when ' + array::join($names($opened), ' or ') + ' opens.' + (IF $none { ' From the other starts, no route is recorded.' } ELSE { '' }) }
			ELSE IF $search.there.len() > 0 {
				IF $search.others = 0 { IF $start = NONE { 'Recorded sessions already begin at the destination.' } ELSE { 'The start is already the destination.' } }
				ELSE { 'Already the destination: ' + array::join($names($search.there), ', ') + '. ' + (IF $ranked.len() = 0 { 'From the other starts, no route is recorded. The parts below show where the map stops.' } ELSE { 'The routes begin at the other starts.' }) }
			} ELSE IF $none { 'No route is recorded. This does not mean that there is none. The parts below show where the map stops.' } ELSE { NONE },
		search: IF $search.cut { 'cut short, because very many states are linked with each other; there can be more routes' } ELSE { NONE }
	}), {
		direct_addresses: IF $want('direct_addresses') { $direct } ELSE { NONE },
		routes: IF $want('routes') { array::slice($good, 0, $most).map(|$w| $show($w)) } ELSE { NONE },
		further_routes: IF $good.len() > $most { $good.len() - $most } ELSE { NONE },
		unconfirmed_routes: IF $want('unconfirmed_routes') { array::slice($weak, 0, $most).map(|$w| $show($w)) } ELSE { NONE },
		further_unconfirmed_routes: IF $weak.len() > $most { $weak.len() - $most } ELSE { NONE },
		reachable_states: IF $none AND $want('reachable_states') { $names($search.reached) } ELSE { NONE },
		states_that_lead_there: $names(array::complement($back, $goals)),
		actions_with_unknown_result: fn::internal::page($v, 'actions_with_unknown_result', (SELECT * FROM $unknown ORDER BY n, action, in).map(|$x| fn::internal::compact(object::remove($x, 'n')))),
		untried_controls: fn::internal::page($v, 'untried_controls', (SELECT * FROM $untried ORDER BY n, control).map(|$x| fn::internal::compact(object::remove($x, 'n')))),
		gaps: IF $none AND $want('gaps') { fn::internal::page($v, 'gaps', fn::internal::gaps(['no known way in'], fn::internal::own_records($goal, $c), fn::internal::gap_question($v)).open) } ELSE { NONE }
	}, array::len((SELECT VALUE id FROM $hops.outside WHERE in IN $search.reached OR in IN $places)))
} COMMENT "How to get from one state, screen or feature to another: addresses that open it, then the recorded routes, known ones first. Without a route it shows where the map stops. Conditions are returned, not evaluated.";

-- ============================================================================
-- list_mapping_gaps (section 9): what the map does not say yet. The gaps are calculated for each request and never stored
-- ============================================================================
-- $g is the question: { application, context, features, other_features, roles, requirements, decisions, scope }. Each function gets the records that it examines.

DEFINE PARAM OVERWRITE $gap_kinds VALUE [
	'unexplained address', 'unplaced operation', 'no known way in', 'untried controls', 'unsettled state', 'unknown result', 'unknown value source', 'untested requirement',
	'unclassified occurrence', 'unknown access', 'missing role', 'waiting for review', 'conflict', 'unsupported statement', 'checklist item not met'
] COMMENT "The kinds of gap, in the order in which they are listed.";

DEFINE FUNCTION OVERWRITE fn::internal::counts($r: record, $c: object) -> bool {
	LET $s = fn::internal::standing($r, $c);
	RETURN $s = 'active' OR $s = 'disputed'
} COMMENT "The statement is accepted, or was until something contradicted it. A gap does not ask for it again; the dispute is a gap of its own.";

DEFINE FUNCTION OVERWRITE fn::internal::gap($kind: gap_kind, $r: record, $close: string, $more: object, $others: array) -> object {
	object::extend({ gap: $kind, record: fn::internal::label($r), id: $r, would_close_it: $close, records: array::distinct(array::concat([$r], $others)) }, $more)
} COMMENT "One gap. A decision that closes it names its kind and its records.";

DEFINE FUNCTION OVERWRITE fn::internal::first_names($records: array, $most: int) -> array<string> {
	LET $names = array::sort(array::distinct($records.map(|$x| fn::internal::label($x))));
	IF $names.len() <= $most { $names } ELSE { array::slice($names, 0, $most).append('and ' + <string> ($names.len() - $most) + ' more') }
} COMMENT "The names of some records in a fixed order, and how many more there are.";

-- addresses, operations and the interface

DEFINE FUNCTION OVERWRITE fn::internal::address_explained($endpoint: record<endpoint>, $c: object) -> bool {
	array::concat($endpoint<-binds_to, $endpoint->opens).any(|$e| fn::internal::counts($e, $c))
} COMMENT "An operation uses the address, or it opens a screen.";

DEFINE FUNCTION OVERWRITE fn::internal::gap_placing($operation: record<operation>, $c: object) -> option<object> {
	IF !($operation->binds_to).any(|$e| fn::internal::counts($e, $c)) { RETURN fn::internal::gap('unplaced operation', $operation, 'a binding to an endpoint', {}, []) };
	IF ($operation<-exposes_operation).any(|$e| fn::internal::counts($e, $c)) { RETURN NONE };
	IF ($operation<-invokes).any(|$e| record::tb($e.in) = 'action' AND fn::internal::counts($e, $c) AND ($e.in<-has_action).any(|$y| fn::internal::counts($y, $c))) { RETURN NONE };
	fn::internal::gap('unplaced operation', $operation, 'a feature that uses it', {}, [])
} COMMENT "The operation has no binding, or no feature uses it.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_way_in($links: array, $g: object) -> array {
	LET $c = $g.context;
	LET $edges = SELECT id, in AS feature, out AS screen FROM $links WHERE fn::internal::counts(id, $c);
	IF $edges.len() = 0 { RETURN [] };
	-- a change that starts in another place, or an address that leads on to this one
	LET $ways = array::concat(
		(SELECT id, out.parent AS screen FROM type::table('leads_to') WHERE application = $g.application AND record::tb(out) = 'ui_state' AND in.parent != out.parent),
		(SELECT id, IF record::tb(out) = 'ui_state' { out.parent } ELSE { out } AS screen FROM type::table('opens') WHERE application = $g.application AND new_address != NONE)
	);
	LET $reached = array::distinct((SELECT VALUE screen FROM $ways WHERE screen IN $edges.screen AND fn::internal::counts(id, $c)));
	(SELECT feature, screen FROM $edges WHERE screen NOT IN $reached).map(|$e|
		fn::internal::gap('no known way in', $e.screen, 'a recorded step from another screen; so far it was opened only by its address', { feature: fn::internal::label($e.feature) }, [$e.feature]))
} COMMENT "Screens of features to which no recorded step leads from another place.";

DEFINE FUNCTION OVERWRITE fn::internal::gap_controls($place: record<screen | area>) -> option<object> {
	LET $open = fn::internal::untried($place);
	IF $open.len() = 0 { RETURN NONE };
	LET $names = array::sort((SELECT VALUE control_type + (IF label = NONE { '' } ELSE { ' "' + label + '"' }) FROM $open));
	fn::internal::gap('untried controls', $place, 'a try of each control, or a decision that it does not matter', {
		number: $open.len(), controls: IF $names.len() > 25 { array::slice($names, 0, 25).append('and ' + <string> ($names.len() - 25) + ' more') } ELSE { $names }
	}, $open)
} COMMENT "The controls of a screen or area that nobody has tried.";

DEFINE FUNCTION OVERWRITE fn::internal::unsettled($state: record<ui_state>, $c: object) -> bool {
	-- if the state is left by itself, it is not expected to come to rest
	fn::internal::counts($state, $c) AND $state<-instance_of.in.at_rest CONTAINSNOT true
		AND !(SELECT VALUE id FROM $state->leads_to WHERE !(type::is_record(cause) AND record::tb(cause) = 'action')).any(|$e| fn::internal::counts($e, $c))
} COMMENT "No observation shows the state at rest, and no recorded change without a user action leads on from it.";

DEFINE FUNCTION OVERWRITE fn::internal::together($a: record, $b: record) -> bool {
	LET $places = [$a, $b].map(|$r| fn::internal::places(SELECT VALUE in FROM $r<-covers WHERE in.missing = NONE AND in.standing IN ['active', 'disputed']));
	$places[0].any(|$x| $places[1].any(|$y| fn::internal::overlap($x, $y)))
} COMMENT "It is certain that two statements hold in one context. Who was signed in is left aside.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_result($actions: array, $g: object) -> array {
	LET $c = $g.context;
	LET $all = SELECT id, cause, in AS start, out AS end, [outcome, fn::internal::condition_text(condition)] AS sign FROM type::table('leads_to') WHERE application = $g.application AND cause IN $actions;
	LET $silent = (SELECT VALUE id FROM $actions WHERE id NOT IN $all.cause AND <-offers != []).map(|$x| fn::internal::gap('unknown result', $x, 'an observation of what happens after this action', {}, []));
	-- several results from one start, between which neither an outcome nor a condition decides
	LET $groups = SELECT cause, start, id, end, sign FROM (SELECT * FROM $all WHERE fn::internal::counts(id, $c)) GROUP BY cause, start;
	array::concat($silent, $groups.filter(|$x| array::distinct($x.end).len() > 1).map(|$x| {
		LET $n = array::sequence(0, $x.id.len());
		LET $open = $n.filter(|$i| $n.any(|$j| $x.end[$i] != $x.end[$j] AND $x.sign[$i] = $x.sign[$j] AND fn::internal::together($x.id[$i], $x.id[$j]))).map(|$i| $x.end[$i]);
		IF $open.len() = 0 { RETURN NONE };
		fn::internal::gap('unknown result', $x.cause, 'what decides between these results', { from: fn::internal::label($x.start), results: fn::internal::first_names($open, 25) }, array::concat([$x.start], array::sort(array::distinct($open))))
	}).filter(|$x| $x != NONE))
} COMMENT "Offered actions of which it is not known where they lead.";

-- input fields

DEFINE FUNCTION OVERWRITE fn::internal::field_here($field: record<field>, $c: object) -> object {
	LET $here = fn::internal::here($field, $c);
	-- if two releases differ, what one of them requires counts
	LET $all = |$x: any| (IF type::is_object($x) AND $x.either != NONE { $x.either.map(|$y| $y.value) } ELSE { [$x] }).filter(|$y| $y NOT IN [NONE, NULL]);
	LET $needs = $all($here.requirement);
	{
		id: $field, open: $here.value_source = NONE AND $field<-supplies_field = [],
		requirement: IF $needs CONTAINS 'required' { 'required' } ELSE { $needs[0] },
		own: SELECT * FROM array::flatten($all($here.requirement_by_operation)) ORDER BY requirement DESC
	}
} COMMENT "What is known about an input field whose values depend on the context.";

DEFINE FUNCTION OVERWRITE fn::internal::usage($contract: record<contract>, $c: object) -> array {
	LET $other = array::concat((SELECT VALUE id FROM $contract<~field WHERE revisions.len() > 1), array::intersect($contract<~field, ($c.differing ?? []).record));
	LET $fields = array::concat(
		(SELECT id, (value_source = NONE AND <-supplies_field = []) AS open, requirement, requirement_by_operation AS own FROM $contract<~field WHERE id NOT IN $other),
		array::distinct($other).map(|$f| fn::internal::field_here($f, $c)));
	-- a contract at a binding belongs to its operation, one at an endpoint to every operation there, or to the endpoint itself if none is known
	LET $ways = array::distinct(array::flatten((SELECT in FROM $contract<-accepts_contract WHERE fn::internal::counts(id, $c)).map(|$a| {
		LET $binding = IF record::tb($a.in) = 'binds_to' { $a.in } ELSE { NONE };
		LET $endpoint = IF $binding = NONE { $a.in } ELSE { $binding.out };
		LET $by = IF $binding = NONE { array::distinct($endpoint<-binds_to.in) } ELSE { [$binding.in] };
		(IF $by.len() = 0 { [$endpoint] } ELSE { $by }).map(|$o| { sender: $o, endpoint: $endpoint, binding: $binding })
	})));
	IF $fields.len() = 0 OR $ways.len() = 0 { RETURN [] };
	-- the ordinary requests of each sender
	LET $asked = array::distinct($ways.map(|$w| [$w.sender, $w.endpoint])).map(|$x| {
		LET $all = IF $x[0] = $x[1] { SELECT id, origin, direction FROM $x[0]<~interaction_occurrence } ELSE { SELECT in AS id, in.origin AS origin, in.direction AS direction FROM $x[0]<-instance_of WHERE in.endpoint = $x[1] };
		LET $arrives = record::tb($x[0]) = 'event';
		{ sender: $x[0], endpoint: $x[1], requests: (SELECT VALUE id FROM $all WHERE origin = 'normal' AND ($arrives OR direction != 'from application')) }
	});
	LET $sent = fn::internal::sent($fields.id, array::distinct(array::flatten($asked.requests)));
	LET $full = SELECT *, $sent[<string> id] AS sent_by FROM $fields;
	array::flatten($ways.map(|$w| {
		LET $all = ($asked.find(|$x| $x.sender = $w.sender AND $x.endpoint = $w.endpoint)).requests;
		-- if the operation is sent in several forms to one endpoint, only the requests in this form count
		LET $forms = IF $w.binding = NONE { [] } ELSE { array::distinct((SELECT VALUE array::sort(array::distinct(->accepts_contract.out)) FROM $w.sender->binds_to WHERE out = $w.endpoint)) };
		LET $requests = IF $forms.len() < 2 { $all } ELSE { array::intersect($all, array::distinct(array::flatten(object::values(fn::internal::sent(array::flatten(($w.binding->accepts_contract.out)<~field), $all))))) };
		-- a field that every selector of the operation tests shows how the map recognizes the operation, not what the server requires
		LET $binds = (SELECT id, out, selector FROM $w.sender->binds_to).filter(|$b| array::concat($b.out->accepts_contract.out, $b.id->accepts_contract.out) CONTAINS $contract);
		LET $tests = $binds.map(|$b| fn::internal::subjects([array::filter($b.selector ?? [], |$t| $t.comparison NOT IN ['is not', 'is absent'])]));
		LET $tested = IF $tests.len() = 0 { [] } ELSE { $tests.fold($tests[0], |$a, $x| array::intersect($a, $x)) };
		LET $bound = IF $w.binding = NONE { (SELECT VALUE id FROM $w.sender->binds_to WHERE out = $w.endpoint) } ELSE { [$w.binding] };
		LET $counts = $bound.any(|$b| fn::internal::counts($b, $c));
		LET $sender = $w.sender;
		SELECT id AS field, open, $sender AS sender, $counts AS bound, id IN $tested AS tested, own[WHERE operation = $sender][0].requirement ?? requirement AS requirement,
			$requests.len() AS requests, array::intersect(sent_by, $requests).len() AS sent FROM $full
	}))
} COMMENT "For each input field of a contract and each operation that sends it: in how many of its ordinary requests, and what is known about it.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_source($rows: array) -> array {
	LET $needs = SELECT field, sender, IF requirement = 'required' { 0 } ELSE { 1 } AS rank, IF requirement = 'required' { 'required' } ELSE IF requests = 1 { 'sent in the only recorded request' } ELSE { 'sent in all ' + <string> requests + ' recorded requests' } AS why
		FROM $rows WHERE open AND (requirement = 'required' OR (requests > 0 AND sent = requests)) ORDER BY rank;
	LET $each = SELECT field, sender, why[0] AS why, fn::internal::label(sender) AS name FROM (SELECT field, sender, why FROM $needs GROUP BY field, sender) ORDER BY name;
	(SELECT field, sender, name, why FROM $each GROUP BY field).map(|$x| fn::internal::gap('unknown value source', $x.field, 'a second value, or a control or response that holds the same value', {
		needed_by: array::sequence(0, $x.name.len()).map(|$i| { record: $x.name[$i], why: $x.why[$i] })
	}, $x.sender))
} COMMENT "Input fields without a known source, although an operation needs them.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_requirement($rows: array) -> array {
	(SELECT sender, field FROM (SELECT * FROM $rows WHERE bound AND record::tb(sender) = 'operation' AND requirement = NONE AND !tested AND sent > 0) GROUP BY sender).map(|$x|
		fn::internal::gap('untested requirement', $x.sender, 'a request without the field, or a document that states it', { fields: fn::internal::first_names($x.field, 25) }, array::sort(array::distinct($x.field))))
} COMMENT "Operations with fields of which it is not known whether the server requires them.";

-- occurrences

DEFINE FUNCTION OVERWRITE fn::internal::is_certain($match: record<instance_of>, $c: object) -> bool {
	-- a match without a claim was made by the import
	$match<-covers = [] OR fn::internal::counts($match, $c)
} COMMENT "What an occurrence was recognized as is certain.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_occurrence($occurrences: array, $c: object) -> array {
	LET $loose = SELECT id, endpoint FROM $occurrences WHERE record::tb(id) = 'interaction_occurrence' AND kind = 'network' AND origin NOT IN ['altered', 'crawled'] AND !(->instance_of.any(|$e| fn::internal::is_certain($e, $c)));
	-- a request for a page is explained by the screen that it opens, and an unexplained address is a gap of its own
	LET $told = array::filter(array::distinct($loose.endpoint), |$e| $e != NONE AND ($e->opens != [] OR !fn::internal::address_explained($e, $c)));
	LET $pages = SELECT VALUE id FROM $occurrences WHERE record::tb(id) = 'ui_observation' AND !(->instance_of.any(|$e| fn::internal::is_certain($e, $c) AND (record::tb($e.out) = 'component' OR record::tb($e.out.parent) = 'screen')));
	array::concat((SELECT VALUE id FROM $loose WHERE endpoint = NONE OR endpoint NOT IN $told), $pages).map(|$x| fn::internal::gap('unclassified occurrence', $x, IF record::tb($x) = 'ui_observation' { 'the state of a screen that it shows' } ELSE { 'the operation or event that it belongs to' }, {}, []))
} COMMENT "Pages and ordinary requests of which it is not certain what they show.";

-- access

DEFINE FUNCTION OVERWRITE fn::internal::roles_covered($permissions: array, $roles: array, $c: object) -> array {
	-- what everyone who holds a role may do anyway, on every object and without a limit, needs no permission of its own
	LET $open = (SELECT VALUE role FROM $permissions WHERE effect = 'allow' AND reach = 'any' AND limited_by = NONE).map(|$r| fn::internal::held_by($r, $c));
	array::distinct(array::concat($permissions.role, $roles.filter(|$r| $open CONTAINS 'every visitor' OR ($open CONTAINS 'every signed-in user' AND fn::internal::held_by($r, $c) != 'every visitor'))))
} COMMENT "The roles for which these permissions of an operation say something.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_access($operation: record<operation>, $roles: array, $g: object) -> array {
	IF $operation->concerns_object = [] { RETURN [] };
	LET $c = $g.context;
	LET $have = fn::internal::roles_covered((SELECT id, role, effect, reach, limited_by FROM $operation<~permission WHERE fn::internal::counts(id, $c)), $g.roles, $c);
	array::complement($roles, $have).map(|$r| fn::internal::gap('unknown access', $operation, 'a permission for this role, from documentation or from tries', { role: fn::internal::label($r) }, [$r]))
} COMMENT "The roles in scope for which nothing says whether they may use an operation.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_role($objects: option<array>, $people: option<array>, $g: object) -> array {
	LET $q = { application: $g.application, context: $g.context, at: NONE, trust: {}, containment: (SELECT id, in AS part, out AS whole FROM type::table('association') WHERE kind = 'containment' AND in.application = $g.application) };
	LET $all = SELECT id, environment FROM ($objects ?? (SELECT VALUE id FROM type::table('object') WHERE application = $g.application));
	LET $chains = SELECT id, environment, fn::internal::around(id, $q).chain AS chain FROM $all;
	-- who opened what, each pair once
	LET $seen = SELECT who, object FROM (SELECT in.context.identity AS who, out AS object FROM array::flatten(array::distinct(array::flatten($chains.chain))<-involves) WHERE copy_of = NONE AND (in.origin = NONE OR in.origin = 'normal')) GROUP BY who, object;
	LET $denied = (SELECT * FROM $seen WHERE type::is_record(who) AND ($people = NONE OR who IN $people)).filter(|$x| fn::internal::role_missing($x.who, fn::internal::around($x.object, $q).chain, $q, [$x.object]));
	array::distinct(array::flatten($denied.map(|$x| (SELECT VALUE id FROM $chains WHERE environment = $x.who.environment AND chain CONTAINS $x.object).map(|$o| [$o, $x.who])))).map(|$x|
		fn::internal::gap('missing role', $x[0], 'a share, group, or role field that explains the access', { identity: fn::internal::label($x[1]) }, [$x[1]]))
} COMMENT "Objects that an identity opened in ordinary use, although none of its recorded roles allowed it.";

-- claims

DEFINE FUNCTION OVERWRITE fn::internal::gap_review($claim: record<claim>) -> object {
	LET $about = SELECT VALUE out FROM $claim->covers ORDER BY out;
	fn::internal::gap('waiting for review', $claim, 'an analyst accepts or withdraws it', { basis: $claim.basis, covers: fn::internal::first_names($about, 3) }, $about)
} COMMENT "A claim that nobody has accepted or withdrawn yet.";

DEFINE FUNCTION OVERWRITE fn::internal::says($claim: record<claim>) -> array {
	(SELECT out, values, differs FROM $claim->covers ORDER BY out).map(|$k| {
		LET $names = IF $k.values != 'all' { array::distinct($k.values.filter(|$v| !$v.ends_with('/unknown')).map(|$v| $v.split('/')[0])) } ELSE IF record::tb($k.out) = 'permission' { ['effect'] } ELSE { [] };
		object::extend({ record: fn::internal::label($k.out) }, IF $k.differs != NONE { { differs: fn::internal::words($k.differs) } } ELSE { fn::internal::present((SELECT * FROM ONLY $k.out), $names) })
	})
} COMMENT "What a claim says about each record: the values that it names, or how it differs from the record.";

DEFINE FUNCTION OVERWRITE fn::internal::shared($a: record<claim>, $b: record<claim>) -> string {
	LET $nowhere = { stated: false, environment: 'unknown', release: 'unknown', settings: 'unknown' };
	LET $places = [$a, $b].map(|$q| { LET $p = fn::internal::places([$q]); IF $p.len() = 0 { [$nowhere] } ELSE { $p } });
	LET $all = array::flatten($places[0].map(|$x| $places[1].map(|$y| fn::internal::shared_place($x, $y))));
	['yes', 'possible'].find(|$w| $all CONTAINS $w) ?? 'no'
} COMMENT "Do two claims share a context: yes, possible or no? Who was signed in is left aside.";

DEFINE FUNCTION OVERWRITE fn::internal::listed($words: array<string>) -> string {
	IF $words.len() < 2 { $words.join('') } ELSE { array::slice($words, 0, $words.len() - 1).join(', ') + ' and ' + array::last($words) }
} COMMENT "a, b and c";

DEFINE FUNCTION OVERWRITE fn::internal::not_said($claims: array) -> array<string> {
	['environment', 'release', 'actor', 'settings'].filter(|$d| $claims.any(|$q| $q.applicability[$d] = 'unknown'))
} COMMENT "The parts of a context that one of these claims leaves open.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_dispute($claims: array) -> array {
	LET $told = $claims.map(|$q| {
		-- everything that is linked by contradictions is one conflict. It is listed with the first of its disputed claims.
		LET $both = array::sort(array::distinct(array::flatten([$q, array::flatten($q.{..+collect}(<->contradicted_by<->claim))])));
		IF array::first($both.filter(|$x| $x.standing = 'disputed')) = $q { { claim: $q, both: $both } } ELSE { NONE }
	});
	(SELECT * FROM $told WHERE claim != NONE).map(|$x| {
		LET $about = array::distinct(array::flatten($x.both->covers.out));
		LET $evidence = array::filter(array::distinct(array::flatten($x.both->contradicted_by.out)), |$e| record::tb($e) != 'claim');
		fn::internal::gap('conflict', $x.claim, 'an analyst compares the evidence of both sides', {
			covers: fn::internal::first_names($about, 3), sides: array::concat($x.both.map(|$q| { claim: $q, basis: $q.basis, standing: $q.standing, says: fn::internal::says($q) }), $evidence.map(|$e| { evidence: $e, shows: fn::internal::label($e) }))
		}, array::concat($about, $x.both))
	})
} COMMENT "Claims that contradict each other, each conflict once with both sides.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_doubt($differing: array) -> array {
	$differing.map(|$k| {
		LET $names = object::keys($k.differs);
		LET $several = ($k.record.revisions ?? []).len() > 1;
		-- what the other accepted claims say about the same values. Two claims that both differ from the record are compared once
		LET $others = (SELECT in AS claim, values, differs, revision FROM $k.record<-covers WHERE in != $k.claim AND in.standing = 'active' AND in.missing = NONE AND (differs = NONE OR <string> in > <string> $k.claim)).map(|$x| {
			LET $says = IF $x.differs != NONE { $x.differs } ELSE {
				LET $then = IF $several { fn::at_revision($k.record, $x.revision) } ELSE { SELECT * FROM ONLY $k.record };
				object::from_entries($names.filter(|$n| $x.values = 'all' OR $x.values.any(|$w| $w.split('/')[0] = $n AND $w != $n + '/unknown')).map(|$n| [$n, $then[$n]]))
			};
			{ claim: $x.claim, says: $says, against: $names.any(|$n| $says[$n] != NONE AND $says[$n] != $k.differs[$n]) }
		}).filter(|$x| $x.against).map(|$x| object::extend($x, { shared: fn::internal::shared($k.claim, $x.claim) }));
		LET $near = $others.filter(|$x| $x.shared != 'no');
		LET $open = fn::internal::not_said(array::concat([$k.claim], $near.map(|$x| $x.claim)));
		-- no conflict if they hold in different contexts, or if no claim supports the other value and this one says where it applies
		IF $near.len() = 0 AND ($others.len() > 0 OR $open.len() = 0) { RETURN NONE };
		LET $sure = $near.any(|$x| $x.shared = 'yes');
		fn::internal::gap('conflict', $k.claim, IF $sure { 'an analyst compares the evidence of both sides' } ELSE { 'the ' + (IF $open.len() = 0 { 'context' } ELSE { fn::internal::listed($open) }) + ' that each of these statements describes' }, {
			possible: IF $sure { NONE } ELSE { true }, covers: [fn::internal::label($k.record)],
			sides: array::concat([{ claim: $k.claim, basis: $k.claim.basis, says: fn::internal::words($k.differs) }],
				IF $near.len() = 0 { [{ the_record_says: fn::internal::present((SELECT * FROM ONLY $k.record), $names) }] } ELSE { $near.map(|$x| { claim: $x.claim, basis: $x.claim.basis, says: fn::internal::words($x.says) }) })
		}, [$k.record])
	}).filter(|$x| $x != NONE)
} COMMENT "Accepted claims that give different values for the same part of a record, although nothing shows that they are for different contexts.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_permission($permissions: array) -> array {
	LET $groups = SELECT operation, role, p FROM (SELECT operation, role, { id: id, effect: effect, reach: reach, limited_by: limited_by } AS p FROM $permissions WHERE effect IN ['allow', 'none']) GROUP BY operation, role;
	array::flatten(array::flatten($groups.filter(|$x| $x.p.effect CONTAINSALL ['allow', 'none']).map(|$x| $x.p.filter(|$y| $y.effect = 'allow').map(|$a| $x.p.filter(|$y| $y.effect = 'none').map(|$b| {
		LET $r = [$a.reach, $b.reach].map(|$z| { kind: $z.split('-')[0], of: array::slice($z.split('-'), 1).join('-') });
		-- what holds for own objects and what holds for those of others do not contradict each other
		IF $a.limited_by != $b.limited_by OR (array::sort($r.map(|$z| $z.kind)) = ['others', 'own'] AND $r[0].of = $r[1].of) { RETURN NONE };
		LET $claims = [$a.id, $b.id].map(|$p| (SELECT in AS claim, in.standing AS standing FROM $p<-covers WHERE in.missing = NONE));
		IF $claims.any(|$l| $l.standing CONTAINS 'disputed') { RETURN NONE };
		LET $sides = $claims.map(|$l| $l.filter(|$q| $q.standing = 'active').map(|$q| $q.claim));
		LET $pairs = array::flatten($sides[0].map(|$q| $sides[1].filter(|$z| fn::internal::shared($q, $z) = 'possible').map(|$z| [$q, $z])));
		IF $pairs.len() = 0 { RETURN NONE };
		LET $open = fn::internal::not_said(array::distinct(array::flatten($pairs)));
		fn::internal::gap('conflict', $a.id, 'the ' + (IF $open.len() = 0 { 'settings' } ELSE { fn::internal::listed($open) }) + ' that each of these statements describes', {
			possible: true, sides: [[$a.id, $pairs[0][0]], [$b.id, $pairs[0][1]]].map(|$s| { claim: $s[1], basis: $s[1].basis, says: fn::internal::label($s[0]) })
		}, [$b.id, $x.role, $x.operation])
	}))))).filter(|$x| $x != NONE)
} COMMENT "Two permissions of one role of which one allows and the other does not, although nothing shows that they are for different contexts.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_reference($objects: array) -> array {
	LET $rows = SELECT domain_type, environment, r.value AS value, r.within AS within, { id: id, from: r.from, until: r.until } AS o FROM (SELECT id, domain_type, environment, references AS r FROM $objects WHERE references != [] SPLIT r);
	(SELECT * FROM (SELECT domain_type, environment, value, within, o FROM $rows GROUP BY domain_type, environment, value, within) WHERE o.len() > 1).map(|$x| {
		-- one reference can belong to several objects one after the other
		LET $earlier = |$a: option<datetime>, $b: option<datetime>| $a = NONE OR $b = NONE OR $a < $b;
		LET $twice = array::sort(array::distinct($x.o.filter(|$a| $x.o.any(|$b| $a.id != $b.id AND $earlier($a.from, $b.until) AND $earlier($b.from, $a.until))).map(|$a| $a.id)));
		IF $twice.len() < 2 { RETURN NONE };
		fn::internal::gap('conflict', $twice[0], 'what the field with this reference means: "' + $x.value + '" is given for ' + $twice.map(|$o| fn::internal::label($o)).join(' and ') + ' at the same time', { sides: $twice.map(|$o| { object: fn::internal::label($o) }) }, $twice)
	}).filter(|$x| $x != NONE)
} COMMENT "One reference is given for two objects of one type in one environment at the same time.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_support($records: option<array>, $g: object) -> array {
	LET $bare = IF $records = NONE {
		array::flatten(array::concat(array::complement($definitions, ['application']), ['object'], $statements).map(|$t| (SELECT VALUE id FROM type::table($t) WHERE (application = $g.application OR ($t = 'host' AND <-served_by.application CONTAINS $g.application)) AND <-covers = [])))
	} ELSE {
		LET $links = array::filter(array::distinct(array::flatten(array::concat($records->?, $records<-?))), |$e| record::tb($e) IN $statements);
		array::distinct(array::concat(array::filter($records, |$r| record::tb($r) = 'object' OR record::tb($r) IN $statements OR (record::tb($r) IN $definitions AND record::tb($r) != 'application')), $links)).filter(|$r| $r<-covers = [])
	};
	-- of the records that no claim covers as a whole, the values that none states
	LET $partly = SELECT out, array::group([values]) AS said FROM (IF $records = NONE { type::table('covers') } ELSE { array::distinct(array::flatten([$records<-covers, $records->?<-covers, $records<-?<-covers].flatten())) })
		WHERE application = $g.application AND in.missing = NONE AND in.standing NOT IN ['withdrawn', 'superseded'] GROUP BY out;
	LET $open = $partly.filter(|$x| $x.said CONTAINSNOT 'all').map(|$x| { id: $x.out, names: fn::internal::without_claim((SELECT * FROM ONLY $x.out), $x.said) }).filter(|$x| $x.names.len() > 0);
	array::concat($bare.map(|$r| fn::internal::gap('unsupported statement', $r, 'evidence and a claim', {}, [])),
		$open.map(|$x| fn::internal::gap('unsupported statement', $x.id, 'evidence and a claim that covers ' + fn::internal::value_words($x.names), { values: $x.names }, [])))
} COMMENT "Statements and single values that no claim covers.";

-- the checklist

DEFINE FUNCTION OVERWRITE fn::internal::fact($r: record, $c: object, $value: option<string>) -> string {
	LET $s = fn::internal::standing($r, $c);
	IF $s = 'active' { RETURN 'yes' };
	IF $s != 'disputed' { RETURN 'no' };
	-- a dispute about one value leaves the rest of the statement
	LET $parts = fn::internal::status($r, $c).disputed;
	IF $parts != NONE AND ($value = NONE OR $value NOT IN $parts) { 'yes' } ELSE { 'disputed' }
} COMMENT "For the checklist: is a statement, or one value of it, accepted (yes), contradicted (disputed), or neither (no)?";

DEFINE FUNCTION OVERWRITE fn::internal::facts($edges: array, $c: object) -> array {
	SELECT *, fn::internal::fact(id, $c) AS fact FROM $edges
} COMMENT "Relationships with what the checklist makes of each.";

DEFINE FUNCTION OVERWRITE fn::internal::best($facts: array) -> string {
	['yes', 'disputed'].find(|$x| $facts CONTAINS $x) ?? 'no'
} COMMENT "One accepted statement is enough.";

DEFINE FUNCTION OVERWRITE fn::internal::item($item: string, $facts: array, $why: string) -> object {
	-- $facts: { name, fact } for everything that the item needs
	LET $open = $facts.filter(|$x| $x.fact = 'no');
	LET $disputed = $facts.filter(|$x| $x.fact = 'disputed');
	LET $names = |$list: array| { LET $n = array::sort(array::distinct($list.map(|$x| $x.name))); (IF $n.len() > 5 { array::slice($n, 0, 5).append('and ' + <string> ($n.len() - 5) + ' more') } ELSE { $n }).join(', ') };
	IF $disputed.len() > 0 { RETURN { item: $item, state: 'conflicting', why: 'disputed: ' + $names($disputed) } };
	IF $open.len() = 0 { RETURN { item: $item, state: 'sufficient' } };
	{ item: $item, state: IF $open.len() = $facts.len() { 'unknown' } ELSE { 'partial' }, why: $why + ' ' + $names($open) }
} COMMENT "The state of an item that needs several facts: conflicting if one is disputed, else sufficient, partial or unknown.";

DEFINE FUNCTION OVERWRITE fn::internal::inputs_of($operation: record<operation>, $c: object) -> array {
	LET $ways = SELECT VALUE [id, out] FROM $operation->binds_to WHERE fn::internal::fact(id, $c) != 'no';
	LET $accepts = array::flatten(array::flatten($ways)->accepts_contract);
	array::flatten(array::distinct((SELECT VALUE out FROM $accepts WHERE fn::internal::fact(id, $c) != 'no'))<~field)
} COMMENT "The input fields of an operation.";

DEFINE FUNCTION OVERWRITE fn::internal::source_known($field: record<field>, $c: object) -> string {
	fn::internal::best(array::concat(IF $field.value_source = NONE { [] } ELSE { [fn::internal::fact($field, $c, 'value_source')] }, ($field<-supplies_field).map(|$e| fn::internal::fact($e, $c))))
} COMMENT "Is it known where the value of a field comes from?";

DEFINE FUNCTION OVERWRITE fn::internal::checklist($f: record<feature>, $g: object) -> array {
	LET $c = $g.context;
	LET $exposed = fn::internal::facts($f->exposes_operation, $c);
	LET $operations = (SELECT VALUE out FROM $exposed WHERE fact = 'yes').map(|$o| {
		LET $permissions = SELECT id, role, effect, reach, limited_by, fn::internal::fact(id, $c) AS fact FROM $o<~permission;
		{
			id: $o, name: fn::internal::label($o), changes: array::complement(array::flatten($o->concerns_object.effects), ['read', 'unknown']).len() > 0, concerns: $o->concerns_object != [],
			binding: fn::internal::best(fn::internal::facts($o->binds_to, $c).fact), inputs: fn::internal::inputs_of($o, $c), permissions: $permissions,
			outcomes: SELECT class, fn::internal::fact(id, $c, 'class') AS fact FROM $o<~outcome
		}
	});
	LET $changing = $operations.filter(|$o| $o.changes);
	LET $concerned = $operations.filter(|$o| $o.concerns);
	LET $any = |$item: string, $facts: array, $why: string| { LET $b = fn::internal::best($facts); fn::internal::compact({ item: $item, state: { yes: 'sufficient', disputed: 'conflicting', no: 'unknown' }[$b], why: IF $b = 'no' { $why } ELSE { NONE } }) };

	-- the domain types, and what the fields stand for with which a control changes something
	LET $domain = $any('Domain meaning', fn::internal::facts($f->concerns_domain, $c).fact, 'no domain type is recorded');
	LET $filled = array::distinct(array::flatten($changing.inputs)).filter(|$x| ($x<-supplies_field).any(|$e| record::tb($e.in) = 'control'));
	LET $meaning = IF $domain.state != 'sufficient' OR $filled.len() = 0 { $domain } ELSE {
		LET $item = fn::internal::item('Domain meaning', array::concat([{ name: 'domain type', fact: 'yes' }], $filled.map(|$x| { name: fn::internal::label($x), fact: fn::internal::best(($x->field_represents).map(|$e| fn::internal::fact($e, $c))) })), 'no meaning is recorded for');
		$item
	};

	LET $inputs = array::distinct(array::flatten($operations.inputs)).map(|$x| { name: fn::internal::label($x), fact: fn::internal::source_known($x, $c) });
	LET $results = $changing.map(|$o| {
		LET $success = fn::internal::best($o.outcomes.filter(|$x| $x.class = 'success').map(|$x| $x.fact));
		LET $other = fn::internal::best($o.outcomes.filter(|$x| $x.class != 'success').map(|$x| $x.fact));
		{ name: $o.name + (IF $success = 'no' AND $other = 'no' { ' (no outcome is recorded)' } ELSE IF $success = 'no' { ' (no success is recorded)' } ELSE IF $other = 'no' { ' (only success is recorded)' } ELSE { '' }),
			fact: IF $success = 'no' AND $other = 'no' { 'no' } ELSE IF 'disputed' IN [$success, $other] { 'disputed' } ELSE IF 'no' IN [$success, $other] { 'part' } ELSE { 'yes' } }
	});
	-- one fact for each role in scope and each operation that concerns a domain type
	LET $pairs = array::flatten($concerned.map(|$o| {
		LET $covered = fn::internal::roles_covered($o.permissions.filter(|$p| $p.fact = 'yes'), $g.roles, $c);
		LET $dispute = $o.permissions.any(|$p| $p.fact = 'disputed');
		$g.roles.map(|$r| { name: $o.name + ' for ' + fn::internal::label($r), fact: IF $dispute { 'disputed' } ELSE IF $covered CONTAINS $r { 'yes' } ELSE { 'no' } })
	}));
	LET $flows = (fn::internal::facts($f<-realizes, $c)).filter(|$e| $e.fact != 'no');
	LET $acting = array::flatten($flows.in<~step).filter(|$s| $s.kind IN ['action', 'operation']);
	LET $none = |$item: string, $why: string| { item: $item, state: 'not applicable', why: $why };
	-- a decision that no rules are known meets this item
	LET $decided = $g.decisions.filter(|$d| $d.gap = 'checklist item not met' AND $d.records = [$f]);
	LET $rules = $any('Rules', fn::internal::facts(array::concat($f->governed_by, array::flatten($operations.id->governed_by)), $c).fact, 'no rule is recorded, and no decision says that none are known');
	LET $unruled = IF $rules.state = 'unknown' { $decided.find(|$d| $d.item = 'Rules') } ELSE { NONE };

	LET $default = [
		$any('Purpose', IF $f.purpose = NONE { [] } ELSE { [fn::internal::fact($f, $c, 'purpose')] }, 'no purpose is recorded'),
		$meaning,
		$any('Entry surface', array::concat(fn::internal::facts($f->entry_state, $c).fact, $exposed.filter(|$e| $e.role = 'entry').map(|$e| $e.fact)), 'neither an entry state nor an entry operation is recorded'),
		IF $operations.len() = 0 { $any('Operations', $exposed.fact, 'no operation is recorded') } ELSE { fn::internal::item('Operations', array::concat([{ name: '', fact: 'yes' }], $operations.map(|$o| { name: $o.name, fact: $o.binding })), 'no binding is recorded for') },
		IF $operations.len() = 0 { { item: 'Contracts', state: 'unknown', why: 'no operation is recorded' } } ELSE { fn::internal::item('Contracts', array::concat([{ name: '', fact: 'yes' }], $inputs), <string> $inputs.filter(|$x| $x.fact = 'no').len() + ' of ' + <string> $inputs.len() + ' input fields have no known source:') },
		IF $changing.len() = 0 { $none('Outcomes', 'no operation that changes data is recorded') } ELSE {
			LET $item = fn::internal::item('Outcomes', $results.map(|$x| { name: $x.name, fact: IF $x.fact = 'part' { 'no' } ELSE { $x.fact } }), 'incomplete for');
			IF $item.state = 'unknown' AND $results.any(|$x| $x.fact = 'part') { object::extend($item, { state: 'partial' }) } ELSE { $item }
		},
		IF $concerned.len() = 0 { $none('Access', 'no operation that concerns a domain type is recorded') } ELSE { fn::internal::item('Access', $pairs, <string> $pairs.filter(|$x| $x.fact = 'no').len() + ' of ' + <string> $pairs.len() + ' pairs of role and operation have no permission:') },
		IF $unruled = NONE { $rules } ELSE { { item: 'Rules', state: 'sufficient', why: 'a decision says that none are known', decision: $unruled.reason } },
		IF $flows.len() = 0 { $none('Workflow', 'no workflow is recorded for it') } ELSE { fn::internal::item('Workflow', array::concat([{ name: '', fact: fn::internal::best($flows.fact) }], $acting.map(|$s| { name: fn::internal::label($s), fact: fn::internal::best(($s->step_role).map(|$e| fn::internal::fact($e, $c))) })), 'not known is who performs') }
	];
	-- stored requirements add, change or exclude items
	LET $stored = fn::internal::requirements($f, $operations.id, $g);
	LET $list = array::concat($default.map(|$x| $stored.find(|$y| $y.item = $x.item) ?? $x), $stored.filter(|$y| $y.item NOT IN $default.item));
	-- if a decision closed the gap of an item, the item says why. What is known does not change by that
	LET $all = IF $decided.len() = 0 { $list } ELSE { $list.map(|$x| {
		LET $d = IF $x.state IN ['sufficient', 'excluded', 'not applicable'] { NONE } ELSE { $decided.find(|$y| $y.item = $x.item) };
		IF $d = NONE { $x } ELSE { object::extend($x, { decision: $d.reason }) }
	}) };
	-- if nothing is recorded for an item, what the smaller features have counts
	LET $smaller = IF $all.state CONTAINSNOT 'unknown' { [] } ELSE { (fn::internal::facts($f<-part_of_feature, $c)).filter(|$e| $e.fact = 'yes').map(|$e| fn::internal::checklist($e.in, $g)) };
	IF $smaller.len() = 0 { RETURN $all };
	$all.map(|$x| {
		LET $states = array::flatten($smaller.map(|$l| $l.filter(|$y| $y.item = $x.item))).map(|$y| $y.state);
		IF $x.state = 'unknown' AND $states CONTAINS 'sufficient' AND ['sufficient', 'excluded', 'not applicable'] CONTAINSALL $states { { item: $x.item, state: 'sufficient', why: 'each smaller feature to which it applies meets it' } } ELSE { $x }
	})
} COMMENT "The checklist of a feature: for each item whether it is sufficient, partial, unknown, conflicting, not applicable or excluded, and what is missing.";

DEFINE FUNCTION OVERWRITE fn::internal::requirements($target: record, $operations: array, $g: object) -> array {
	LET $c = $g.context;
	LET $kind = record::tb($target);
	(SELECT * FROM $g.requirements WHERE target = $target OR (target = NONE AND $kind = 'feature')).map(|$x| {
		LET $a = $x.contexts;
		-- a requirement for other contexts than the requested one says nothing here
		IF $a != NONE AND ((type::is_array($a.environment) AND $c.environment != NONE AND $c.environment NOT IN $a.environment) OR (type::is_array($a.release) AND $c.release != NONE AND $c.release NOT IN $a.release)
			OR (type::is_array($a.actor) AND $c.actor != NONE AND array::intersect($a.actor, array::union([$c.actor], $c.held)).len() = 0)) { RETURN NONE };
		IF $x.change = 'exclude' { RETURN { item: $x.item, state: 'excluded', why: $x.reason } };
		IF $x.applicability = 'not applicable' { RETURN { item: $x.item, state: 'not applicable', why: $x.reason } };
		IF $x.applicability = 'undetermined' { RETURN fn::internal::compact({ item: $x.item, state: 'undetermined', why: $x.reason, needed: $x.needed }) };
		LET $s = $x.sufficient;
		LET $of = IF $operations.len() > 0 { $operations } ELSE IF $kind = 'operation' { [$target] } ELSE { [] };
		LET $subjects = IF $s.for_each = 'target' { [[$target]] }
			ELSE IF $s.for_each = 'screen' { ($target->has_screen.out).map(|$y| [$y]) }
			ELSE IF $s.for_each = 'action' { ($target->has_action.out).map(|$y| [$y]) }
			ELSE IF $s.for_each = 'operation' { $of.map(|$y| [$y]) }
			ELSE IF $s.for_each = 'operation that concerns a domain type' { $of.filter(|$y| $y->concerns_object != []).map(|$y| [$y]) }
			ELSE IF $s.for_each = 'operation that changes data' { $of.filter(|$y| array::complement(array::flatten($y->concerns_object.effects), ['read', 'unknown']).len() > 0).map(|$y| [$y]) }
			ELSE IF $s.for_each = 'outcome' { array::flatten($of<~outcome).map(|$y| [$y]) }
			ELSE IF $s.for_each = 'endpoint' { array::flatten($of->binds_to).filter(|$y| fn::internal::may_show($y, $c)).map(|$y| [$y.out, $y]) }
			ELSE { array::distinct(array::flatten($of.map(|$y| fn::internal::inputs_of($y, $c)))).map(|$y| [$y]) };
		LET $facts = array::flatten($subjects.filter(|$y| $y.all(|$z| $z NOT IN ($s.exceptions ?? []) AND !fn::internal::gone($z, $c) AND fn::internal::status($z, $c).level != 5)).map(|$y| {
			LET $links = IF $s.relationship = 'permission' { array::flatten($y<~permission) } ELSE { array::filter(array::flatten(array::concat($y->?, $y<-?)), |$e| record::tb($e) = $s.relationship) };
			(IF ($s.roles ?? []).len() = 0 { [NONE] } ELSE { $s.roles }).map(|$r| {
				LET $claims = array::flatten($links.filter(|$e| ($r = NONE OR $r IN [$e.role, $e.out, $e.in]) AND fn::internal::status($e, $c).level NOT IN [5, 6]).map(|$e| (SELECT in.standing AS standing, in.basis AS basis FROM $e<-covers WHERE in.missing = NONE)));
				{ name: fn::internal::label($y[0]) + (IF $r = NONE { '' } ELSE { ' for ' + fn::internal::label($r) }), fact: IF $claims.any(|$q| $q.standing = 'disputed') { 'disputed' } ELSE IF $claims.any(|$q| $q.standing = 'active' AND $q.basis IN $s.basis) { 'yes' } ELSE { 'no' } }
			})
		}));
		-- without any operation nothing is known yet; an operation that changes data need not exist
		IF $subjects.len() = 0 { RETURN { item: $x.item, state: IF $of.len() > 0 AND $s.for_each IN ['operation that concerns a domain type', 'operation that changes data', 'input field'] { 'not applicable' } ELSE { 'unknown' }, why: 'no ' + $s.for_each + ' is recorded', needed: $x.needed } };
		IF $facts.len() = 0 { RETURN { item: $x.item, state: 'not applicable', why: 'each ' + $s.for_each + ' is an exception, or does not exist in this context', needed: $x.needed } };
		object::extend(fn::internal::item($x.item, array::distinct($facts), 'no ' + $s.basis.join(' or ') + ' ' + $s.relationship + ' for'), { needed: $x.needed })
	}).filter(|$x| $x != NONE)
} COMMENT "The stored requirements for a feature or another record, each judged like an item of the checklist.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_checklist($targets: array, $g: object) -> array {
	LET $closes = {
		Purpose: 'the purpose of the feature, from a document or an analyst', `Domain meaning`: 'the domain type or property that each of these fields stands for', `Entry surface`: 'the state or operation in which the feature begins',
		Operations: 'the operations of the feature, each with the endpoint it uses', Contracts: 'where the values of these fields come from', Outcomes: 'a recorded request with the missing kind of outcome, such as a refusal',
		Access: 'a permission for each of these pairs, from a document or from tries', Rules: 'the rules that apply, or a decision that none are known', Workflow: 'the steps and who performs each of them'
	};
	array::flatten($targets.map(|$t| {
		LET $items = IF record::tb($t) = 'feature' { fn::internal::checklist($t, $g) } ELSE { fn::internal::requirements($t, [], $g) };
		-- what only a decision meets stays a gap that a decision closed
		$items.filter(|$x| $x.state NOT IN ['sufficient', 'excluded', 'not applicable'] OR $x.decision != NONE).map(|$x|
			fn::internal::gap('checklist item not met', $t, IF $x.state = 'undetermined' { 'a decision whether this item applies here' } ELSE { $x.needed ?? $closes[$x.item] ?? 'the information that the item asks for' }, fn::internal::compact({ item: $x.item, state: $x.state, why: $x.why }), []))
	}))
} COMMENT "The items of the checklist that are not met, and the stored requirements of other records.";

-- the scope

DEFINE FUNCTION OVERWRITE fn::internal::used_from($next: array, $known: array, $c: object) -> array {
	LET $on = {
		feature: ['has_screen', 'has_action', 'exposes_operation', 'concerns_domain', 'entry_state', 'governed_by'], screen: ['includes_area', 'invokes', 'presents'], area: ['invokes', 'presents'], ui_state: ['invokes', 'presents'], action: ['invokes'],
		operation: ['binds_to', 'concerns_object', 'governed_by'], event: ['binds_to', 'returns_contract'], outcome: ['raises', 'triggers_transition'], endpoint: ['accepts_contract', 'returns_contract'], binds_to: ['accepts_contract', 'returns_contract'],
		field: ['uses_shape', 'field_represents'], workflow: ['governed_by'], step: ['step_performs', 'step_waits_for', 'governed_by'], transition: ['raises', 'governed_by'], domain_type: ['governed_by'], property: ['governed_by']
	};
	LET $in = |$tables: array| array::filter($next, |$x| record::tb($x) IN $tables);
	LET $features = $in(['feature']);
	LET $edges = array::concat(array::filter(array::flatten($next->?), |$e| $e.in != NONE AND $on[record::tb($e.in)] CONTAINS record::tb($e)), array::flatten($features<-part_of_feature), array::flatten($features<-realizes));
	LET $sure = SELECT id, in, out FROM $edges WHERE <-covers = [] OR fn::internal::counts(id, $c);
	-- what belongs to a record is used with it
	LET $places = $in(['screen', 'area']);
	LET $types = $in(['domain_type']);
	LET $done = $in(['operation']);
	LET $contracts = $in(['contract']);
	LET $flows = $in(['workflow']);
	LET $below = array::flatten([
		array::flatten($places<~(ui_state FIELD parent)), array::flatten($places<~control), array::flatten($done<~outcome), array::flatten($done<~permission), array::flatten($contracts<~field),
		array::flatten($types<~property), array::flatten($types<~state), array::flatten($types<~transition), array::flatten($flows<~step)
	]);
	LET $more = array::complement(array::distinct(array::flatten([$sure.map(|$e| IF record::tb($e.id) IN ['part_of_feature', 'realizes'] { $e.in } ELSE { $e.out }), array::filter($sure.id, |$e| record::tb($e) = 'binds_to'), $below])), $known);
	IF $more.len() = 0 { $known } ELSE { fn::internal::used_from($more, array::concat($known, $more), $c) }
} COMMENT "Everything that some features use, directly or through other records.";

DEFINE FUNCTION OVERWRITE fn::internal::belongs($r: record, $inside: array, $elsewhere: array) -> bool {
	LET $t = record::tb($r);
	IF $r IN $inside { RETURN true };
	IF $t = 'claim' { RETURN (SELECT VALUE out FROM $r->covers).any(|$x| fn::internal::belongs($x, $inside, $elsewhere)) };
	IF $t = 'object' { RETURN fn::internal::belongs($r.domain_type, $inside, $elsewhere) };
	IF $r IN $elsewhere { RETURN false };
	IF $r.in = NONE { true } ELSE { [$r.in, $r.out].any(|$x| fn::internal::belongs($x, $inside, $elsewhere)) }
} COMMENT "A feature in scope uses the record, or nothing shows which feature does.";

-- all of them together

DEFINE FUNCTION OVERWRITE fn::internal::gap_question($v: object) -> object {
	LET $scope = IF $v.scope = NONE { {} } ELSE { SELECT features, roles, decisions FROM ONLY $v.scope };
	LET $all = SELECT VALUE id FROM type::table('feature') WHERE application = $v.application;
	-- a scope that names no feature or role is not limited in this respect
	LET $features = IF ($scope.features ?? []).len() = 0 { $all } ELSE { $scope.features };
	{
		application: $v.application, context: $v.context, features: $features, other_features: array::complement($all, $features),
		roles: IF ($scope.roles ?? []).len() = 0 { SELECT VALUE id FROM type::table('role') WHERE application = $v.application } ELSE { $scope.roles },
		requirements: (SELECT * FROM type::table('mapping_requirement') WHERE scope = $v.scope), decisions: $scope.decisions ?? []
	}
} COMMENT "What the search for gaps needs to know: the application, the context, and what is in scope.";

DEFINE FUNCTION OVERWRITE fn::internal::own_records($r: record, $c: object) -> array {
	LET $t = record::tb($r);
	IF $t = 'feature' { RETURN fn::internal::family($r, $c) };
	IF $t = 'operation' OR $t = 'event' {
		LET $binds = fn::internal::links($r->binds_to, $c).shown;
		LET $contracts = array::distinct(array::flatten([$binds.out->accepts_contract.out, $binds.id->accepts_contract.out, $binds.out->returns_contract.out, $binds.id->returns_contract.out]).flatten());
		RETURN array::distinct(array::flatten([[$r], $r<~outcome, $r<~permission, $binds.id, $contracts, array::flatten($contracts<~field)]))
	};
	LET $below = |$list: array| array::flatten([array::flatten($list<~(ui_state FIELD parent)), array::flatten($list<~control), array::flatten($list<~contract), array::flatten($list<~field), array::flatten($list<~property), array::flatten($list<~state), array::flatten($list<~transition), array::flatten($list<~step)]);
	IF $t = 'site' { LET $at = $r<~endpoint; RETURN array::concat([$r], $at, $below($at), array::flatten(array::flatten($at<~contract)<~field)) };
	IF $t = 'endpoint' { RETURN array::concat([$r], $r<~contract, array::flatten(($r<~contract)<~field)) };
	IF $t IN ['screen', 'area', 'contract', 'domain_type', 'workflow'] { RETURN array::distinct(array::concat([$r], $below([$r]))) };
	[$r]
} COMMENT "A record with what belongs to it, and with what a feature or an operation uses.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps($kinds: array, $own: option<array>, $g: object) -> object {
	LET $c = $g.context;
	LET $want = |$kind: string| $kinds CONTAINS $kind;
	-- the records that are examined: all of a kind, or those that belong to one record
	LET $of = |$table: string| IF $own = NONE { (SELECT VALUE id FROM type::table($table) WHERE application = $g.application) } ELSE { array::filter($own, |$x| record::tb($x) = $table) };
	LET $operations = $of('operation');
	LET $places = IF $own = NONE { array::concat($of('screen'), $of('area')) } ELSE { array::distinct(array::concat($of('screen'), $of('area'), array::map($of('control'), |$x| $x.parent))) };
	LET $links = IF $own = NONE { array::flatten($g.features->has_screen) } ELSE {
		LET $screens = array::concat($of('screen'), array::map($of('ui_state'), |$x| $x.parent));
		array::filter(array::distinct(array::concat(array::flatten($screens<-has_screen), array::flatten(array::intersect($of('feature'), $g.features)->has_screen))), |$e| $e.in IN $g.features)
	};
	-- which operation sends which field
	LET $contracts = IF !$want('unknown value source') AND !$want('untested requirement') { [] } ELSE IF $own = NONE { $of('contract') } ELSE {
		LET $binds = SELECT id, out FROM array::concat($operations, $of('event'))->binds_to;
		array::distinct(array::flatten([array::map($of('field'), |$x| $x.contract), array::flatten($binds.id->accepts_contract.out), array::flatten($binds.out->accepts_contract.out)]))
	};
	LET $usage = array::flatten($contracts.map(|$k| fn::internal::usage($k, $c)));
	LET $claims = |$standing: string| (SELECT VALUE id FROM type::table('claim') WHERE application = $g.application AND standing = $standing);
	LET $list = array::flatten([
		IF $want('unexplained address') { array::filter($of('endpoint'), |$x| !fn::internal::address_explained($x, $c)).map(|$x| fn::internal::gap('unexplained address', $x, 'an operation or a screen for this address', {}, [])) } ELSE { [] },
		IF $want('unplaced operation') { $operations.map(|$x| fn::internal::gap_placing($x, $c)) } ELSE { [] },
		IF $want('no known way in') { fn::internal::gaps_way_in($links, $g) } ELSE { [] },
		IF $want('untried controls') { $places.map(|$x| fn::internal::gap_controls($x)) } ELSE { [] },
		IF $want('unsettled state') { array::filter($of('ui_state'), |$x| fn::internal::unsettled($x, $c)).map(|$x| fn::internal::gap('unsettled state', $x, 'an observation of this state after its page was unchanged for five seconds, or of the change that follows', {}, [])) } ELSE { [] },
		IF $want('unknown result') { fn::internal::gaps_result($of('action'), $g) } ELSE { [] },
		IF $want('unknown value source') { fn::internal::gaps_source($usage) } ELSE { [] },
		IF $want('untested requirement') { fn::internal::gaps_requirement($usage) } ELSE { [] },
		IF $want('unclassified occurrence') { fn::internal::gaps_occurrence(array::concat($of('interaction_occurrence'), $of('ui_observation')), $c) } ELSE { [] },
		IF $want('unknown access') {
			LET $asked = IF $own = NONE { [] } ELSE { array::intersect($of('role'), $g.roles) };
			IF $asked.len() = 0 { array::flatten($operations.map(|$x| fn::internal::gaps_access($x, $g.roles, $g))) }
				ELSE { array::flatten((SELECT VALUE id FROM type::table('operation') WHERE application = $g.application).map(|$x| fn::internal::gaps_access($x, $asked, $g))) }
		} ELSE { [] },
		IF $want('missing role') {
			IF $own = NONE { fn::internal::gaps_role(NONE, NONE, $g) } ELSE {
				LET $objects = $of('object');
				LET $people = $of('identity');
				array::concat(IF $objects.len() > 0 { fn::internal::gaps_role($objects, NONE, $g) } ELSE { [] }, IF $people.len() > 0 { fn::internal::gaps_role(NONE, $people, $g) } ELSE { [] })
			}
		} ELSE { [] },
		IF $want('waiting for review') { array::map($claims('candidate'), |$x| fn::internal::gap_review($x)) } ELSE { [] },
		IF $want('conflict') {
			LET $roles = $of('role');
			LET $about = array::distinct(array::concat($operations, array::map($of('permission'), |$x| $x.operation)));
			array::flatten([
			fn::internal::gaps_dispute($claims('disputed')), fn::internal::gaps_doubt($c.differing),
			fn::internal::gaps_permission(IF $own = NONE { $of('permission') } ELSE { array::distinct(array::concat($about<~permission, $roles<~permission)) }),
			fn::internal::gaps_reference(IF $own = NONE { $of('object') } ELSE { array::distinct(array::flatten(array::distinct(array::map($of('object'), |$x| $x.domain_type))<~object)) })
		]) } ELSE { [] },
		IF $want('unsupported statement') { fn::internal::gaps_support($own, $g) } ELSE { [] },
		IF $want('checklist item not met') {
			LET $targets = array::distinct(array::concat($g.features, array::filter($g.requirements.target, |$x| $x != NONE AND record::tb($x) != 'feature')));
			fn::internal::gaps_checklist(IF $own = NONE { $targets } ELSE { array::intersect($targets, $own) }, $g)
		} ELSE { [] }
	]).filter(|$x| $x != NONE);
	LET $mine = IF $own = NONE { $list } ELSE { fn::internal::gaps_about($list, $own) };
	LET $inside = IF $g.other_features.len() = 0 { [] } ELSE { fn::internal::used_from($g.features, $g.features, $c) };
	LET $elsewhere = IF $g.other_features.len() = 0 { [] } ELSE { fn::internal::used_from($g.other_features, $g.other_features, $c) };
	LET $scoped = IF $g.other_features.len() = 0 { $mine } ELSE { $mine.filter(|$x| array::concat([$x.id], IF $x.gap = 'conflict' { array::filter($x.records, |$r| record::tb($r) = 'claim') } ELSE { [] }).any(|$r| fn::internal::belongs($r, $inside, $elsewhere))) };
	-- a decision closes the gap that names exactly the same records
	LET $decided = $g.decisions.map(|$d| object::extend($d, { key: <string> array::sort($d.records) }));
	LET $judged = IF $decided.len() = 0 { $scoped } ELSE { $scoped.map(|$x| {
		LET $key = <string> array::sort($x.records);
		LET $d = $decided.find(|$y| $y.gap = $x.gap AND $y.item = $x.item AND $y.key = $key);
		IF $d = NONE { $x } ELSE { object::extend($x, { closed: { reason: $d.reason, by: $d.by, at: $d.at } }) }
	}) };
	LET $sorted = SELECT *, array::find_index($gap_kinds, gap) AS n, <string> records AS r FROM $judged ORDER BY n, record, item, role, identity, feature, r;
	{ open: (SELECT * OMIT n, r FROM $sorted WHERE closed = NONE), closed: (SELECT gap, record, id, item, records, closed.reason AS reason, closed.by.name AS by, closed.at AS at FROM $sorted WHERE closed != NONE).map(|$x| fn::internal::compact($x)) }
} COMMENT "The gaps of these kinds: of the whole map, or those that concern one record with what belongs to it. closed are those for which a decision exists.";

DEFINE FUNCTION OVERWRITE fn::internal::gaps_about($list: array, $own: array) -> array {
	LET $operations = array::filter($own, |$x| record::tb($x) IN ['operation', 'event']);
	-- a screen that cannot be reached concerns each of its states
	LET $screens = array::distinct(array::filter($own, |$x| record::tb($x) = 'ui_state').map(|$x| $x.parent));
	$list.filter(|$x| {
		IF $operations.len() > 0 AND $x.gap IN ['unknown value source', 'untested requirement'] { RETURN $x.records CONTAINSANY $operations };
		$x.records CONTAINSANY $own OR ($x.gap = 'no known way in' AND $x.id IN $screens) OR array::flatten($x.records.map(|$r| IF record::tb($r) = 'permission' { [$r.role, $r.operation] } ELSE { [$r.in, $r.out] })) CONTAINSANY $own
	})
} COMMENT "Of these gaps, those that concern one of the records.";

DEFINE FUNCTION OVERWRITE fn::internal::gap_page($v: object, $own: array) -> object {
	-- describe_feature shows its checklist in a part of its own
	fn::internal::page($v, 'gaps', fn::internal::gaps(IF $v.view = 'describe_feature' { array::complement($gap_kinds, ['checklist item not met']) } ELSE { $gap_kinds }, $own, fn::internal::gap_question($v)).open)
} COMMENT "The part gaps of a view that describes one record: what is still unknown about these records.";

DEFINE FUNCTION OVERWRITE fn::list_mapping_gaps($record: option<string | record>, $kind: option<string | array<string>>, $request: option<view_request>) -> object {
	LET $v = fn::internal::open('list_mapping_gaps', $request, ['gaps', 'by_kind', 'closed_by_decision'], [[$record, []]]);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $kinds = IF $kind = NONE { $gap_kinds } ELSE { array::flatten([$kind]).map(|$x| $x.lowercase()) };
	LET $wrong = array::complement($kinds, $gap_kinds);
	IF $wrong.len() > 0 { RETURN { view: 'list_mapping_gaps', problem: 'There is no kind of gap named ' + $wrong.join(', '), alternatives: $gap_kinds } };
	LET $r = $v.records[0];
	LET $g = fn::internal::gap_question($v);
	LET $all = fn::internal::gaps($kinds, IF $r = NONE OR record::tb($r) = 'application' { NONE } ELSE { fn::internal::own_records($r, $v.context) }, $g);
	LET $want = |$part: string| $v.parts CONTAINS $part;
	fn::internal::answer($v, fn::internal::compact({
		scope: IF $v.scope = NONE { 'no mapping scope is recorded, so every feature and role counts' } ELSE { fn::internal::label($v.scope) }, concerning: fn::internal::label($r), kinds: IF $kind = NONE { NONE } ELSE { $kinds }, number: $all.open.len()
	}), {
		gaps: IF $want('gaps') { fn::internal::page($v, 'gaps', $all.open) } ELSE { NONE },
		by_kind: IF $want('by_kind') { SELECT gap, number FROM (SELECT gap, count() AS number, array::find_index($gap_kinds, gap) AS n FROM $all.open GROUP BY gap, n) ORDER BY n } ELSE { NONE },
		closed_by_decision: IF $want('closed_by_decision') { fn::internal::page($v, 'closed_by_decision', $all.closed) } ELSE { NONE }
	}, 0)
} COMMENT "What the map does not say yet: each gap with the record concerned and what would close it, for the whole scope, one record or one kind. Gaps that a decision closed are listed apart.";

-- ============================================================================
-- check_map: rules between records that no single write can break or prove
-- ============================================================================

DEFINE PARAM OVERWRITE $map_rules VALUE [
	-- the first six hold as long as programs take turns and write through the schema. Writes at the same moment, or `surreal import`, can break them
	{ rule: 'record that is gone', means: 'Every record that a field or relationship names exists.' },
	{ rule: 'derived value out of date', means: 'A key fits the records that it is made of. The context and time beside a piece of evidence, and the operation beside a result, are those of the record they come from.' },
	{ rule: 'circle', means: 'No feature is part of itself, no claim supersedes itself, and no lead or finding arises from itself, whether directly or through others.' },
	{ rule: 'name used twice', means: 'A screen and an area have different names.' },
	{ rule: 'accepted without basis', means: 'An accepted claim covers something and rests on evidence, and an analyst accepted it if its kind needs one.' },
	{ rule: 'mixed environments', means: 'What was seen in one environment belongs to it: the objects, the object of a run, and the release window of the context.' },
	{ rule: 'finding without subject', means: 'A finding is about at least one record.' },
	{ rule: 'finding without evidence', means: 'A finding rests on evidence (supported_by).' },
	{ rule: 'occurrence without artifact', means: 'Every observation and interaction says where it was captured (captured_in).' },
	{ rule: 'document not named', means: 'An accepted documented claim rests on the artifact that contains the statement.' },
	{ rule: 'observation not named', means: 'An accepted observed claim rests on an observation, an interaction or a run.' },
	{ rule: 'no place stated', means: 'An accepted claim that rests only on a judgment states where it applies.' },
	{ rule: 'dispute without other side', means: 'A disputed claim is linked to what contradicts it (contradicted_by).' },
	{ rule: 'dispute not declared', means: 'Accepted claims are disputed if they contradict each other, or an observation, in the same context.' },
	{ rule: 'replacement not finished', means: 'A superseded claim has a newer one (supersedes), and what an accepted claim supersedes is superseded.' },
	{ rule: 'merge not finished', means: 'Two records are merged once it is accepted that they are the same.' },
	{ rule: 'altered requests as ordinary evidence', means: 'If ordinary use has shown an operation, address or field, altered requests are not added to that evidence.' },
	{ rule: 'value without claim', means: 'A claim covers every recorded value that says something about the application.' },
	{ rule: 'revision without claim', means: 'Each revision has a claim, which shows where it applies.' },
	{ rule: 'place of a rule not shown', means: 'That the server or the interface applied a rule rests on the response or screen that showed it.' },
	{ rule: 'entry state outside the feature', means: 'The screen of an entry state is also one of the screens of the feature.' },
	{ rule: 'action not offered', means: 'An action that causes a change is offered by the state or area from which the change starts.' },
	{ rule: 'outcome of another operation', means: 'If an action leads somewhere under an outcome, it invokes the operation with this outcome.' },
	{ rule: 'two states of one place', means: 'An observation shows one screen, and one state of the screen and of each area.' },
	{ rule: 'page opened with another method', means: 'An address that opens a screen is requested with GET.' },
	{ rule: 'binding without selector', means: 'If an endpoint serves several operations or events, each binding has a selector, or is the default.' },
	{ rule: 'two default bindings', means: 'An endpoint has at most one default binding.' },
	{ rule: 'result without condition', means: 'If several results are recorded in one place, each has the condition by which it is recognized.' },
	{ rule: 'result without outcome', means: 'A result of an operation names the outcome.' },
	{ rule: 'source without outcome', means: 'If a field of a shape supplies a value, the relationship names the outcomes whose responses carried it.' },
	{ rule: 'source that is no output', means: 'A field that supplies a value belongs to a response or message.' },
	{ rule: 'contract of another endpoint', means: 'A contract without a name is linked with the endpoint, or event, and the operation that its key names.' },
	{ rule: 'page address without parameter', means: 'If the page address supplies a field, the parameter that holds the value is named. It can be the field itself.' },
	{ rule: 'parameter that the route lacks', means: 'A path parameter is named after the last fixed segment before it, with a number if this segment already names one.' },
	{ rule: 'two lifecycles', means: 'A transition stays in one lifecycle, and what was seen shows an object in at most one state of each.' },
	{ rule: 'end of a lifecycle', means: 'Nothing leads on from a terminal state, and a deletion ends in one.' },
	{ rule: 'wait not settled', means: 'A step that waits for several things says whether one is enough.' },
	{ rule: 'step without part', means: 'A step that is an action or operation names it (step_performs).' },
	{ rule: 'step of another workflow', means: 'A run shows only steps of its own workflow.' },
	{ rule: 'result of an operation not performed', means: 'A request results only in outcomes of operations that it performed (instance_of).' },
	{ rule: 'request does not fit its endpoint', means: 'The method of a request and the site behind its host are those of its endpoint.' },
	{ rule: 'summary differs from content', means: 'Method, address and status of a request are those of its captured content.' },
	{ rule: 'content that cannot be read', means: 'Captured content of a request, or of a message at an endpoint, has the form that captured_in.content describes.' },
	{ rule: 'wrong order in time', means: 'The page before an interaction was seen earlier, and the page after it later.' },
	{ rule: 'altered request without check', means: 'An altered request is linked to the check that made it (made_request).' },
	{ rule: 'outside its session', means: 'An occurrence falls within the period of its session.' },
	{ rule: 'object inside itself', means: 'What lies inside an object cannot contain it.' },
	{ rule: 'unlisted value of a setting', means: 'A value that a setting had is one of its known values.' },
	{ rule: 'releases that overlap', means: 'Each environment runs one release at a time.' },
	{ rule: 'no mapping scope', means: 'A mapping scope says which features and roles have to be complete.' },
	{ rule: 'decision without gap', means: 'A gap decision names exactly the records of a gap that exists.' }
] COMMENT "What check_map checks: rules of the specification that no single write can break or prove.";

DEFINE FUNCTION OVERWRITE fn::internal::check_links($a: record<application>) -> array {
	array::flatten(object::entries($link_fields).map(|$e| {
		LET $fields = $e[1];
		LET $rows = SELECT id, type::fields($fields) AS named FROM type::table($e[0]) WHERE application = $a;
		-- each record that is named is looked up once
		LET $gone = array::distinct(array::flatten(array::flatten($rows.named))).filter(|$r| type::is_record($r) AND !record::exists($r));
		IF $gone.len() = 0 { RETURN [] };
		RETURN $rows.filter(|$x| array::flatten($x.named) CONTAINSANY $gone).map(|$x| {
			LET $names = array::intersect(array::flatten($x.named), $gone);
			RETURN { rule: 'record that is gone', id: $x.id, problem: 'It names ' + array::join($names.map(|$n| <string> $n), ', ') + (IF $names.len() = 1 { ', which does not exist' } ELSE { ', which do not exist' }), with: $names }
		})
	}))
} COMMENT "The rule of check_map for links to records that do not exist.";

DEFINE FUNCTION OVERWRITE fn::internal::check_consistency($a: record<application>) -> array {
	LET $keys = array::flatten(array::filter($definitions, |$t| $t NOT IN ['application', 'host']).map(|$t| (SELECT id, key, fn::internal::key_of($t, $this) AS right FROM type::table($t) WHERE application = $a)));
	LET $circles = array::flatten(['part_of_feature', 'supersedes', 'arises_from'].map(|$t| {
		LET $rows = SELECT in, out FROM type::table($t) WHERE application = $a;
		LET $next = object::from_entries((SELECT VALUE [<string> in, outs] FROM (SELECT in, array::group(out) AS outs FROM $rows GROUP BY in)));
		RETURN array::distinct($rows.in).filter(|$x| fn::internal::comes_back($x, [$x], [], $next)).map(|$x| { rule: 'circle', id: $x, problem: 'The relationships ' + $t + ' lead from it back to it' })
	}));
	LET $areas = SELECT VALUE slug FROM type::table('area') WHERE application = $a AND slug != '?';
	LET $accepted = SELECT id, array::last(history).by.source = 'manual' AS analyst FROM type::table('claim') WHERE application = $a AND standing = 'active';
	array::flatten([
		(SELECT 'derived value out of date' AS rule, id, 'Its key is ' + key + ', but it should be ' + right + '. Any UPDATE of the record corrects it' AS problem FROM $keys WHERE key != right),
		(SELECT 'derived value out of date' AS rule, in AS id, 'The context or time beside a piece of its evidence is not that of ' + <string> out + '. Any UPDATE of ' + <string> id + ' corrects it' AS problem, [out] AS with FROM type::table('supported_by')
			WHERE application = $a AND (context != out.context OR observed_at != out.observed_at)),
		(SELECT 'derived value out of date' AS rule, in AS id, 'The operation beside its result is not that of ' + <string> out + '. Any UPDATE of ' + <string> id + ' corrects it' AS problem, [out] AS with FROM type::table('resulted_in')
			WHERE application = $a AND operation != out.operation),
		$circles,
		(SELECT 'name used twice' AS rule, id, 'An area has the same name, ' + slug AS problem FROM type::table('screen') WHERE application = $a AND slug IN $areas),
		(SELECT 'accepted without basis' AS rule, id, problem FROM (SELECT id, fn::internal::not_acceptable(id, analyst) AS problem FROM $accepted) WHERE problem != NONE),
		(SELECT 'mixed environments' AS rule, in AS id, 'It was seen in ' + in.context.environment.key + ', but names an object of ' + out.environment.key AS problem, [out] AS with FROM type::table('involves')
			WHERE application = $a AND type::is_record(in.context.environment) AND in.context.environment != out.environment),
		(SELECT 'mixed environments' AS rule, in AS id, 'It was seen in ' + in.context.environment.key + ', but has a result for an object of ' + for_object.environment.key AS problem, [for_object] AS with FROM type::table('resulted_in')
			WHERE application = $a AND for_object != NONE AND type::is_record(in.context.environment) AND in.context.environment != for_object.environment),
		(SELECT 'mixed environments' AS rule, out AS id, 'Its object belongs to ' + out.object.environment.key + ', but a part of the run was seen in ' + in.context.environment.key AS problem, [in] AS with FROM type::table('part_of_run')
			WHERE application = $a AND out.object != NONE AND type::is_record(in.context.environment) AND in.context.environment != out.object.environment),
		(SELECT 'mixed environments' AS rule, id, 'It belongs to ' + environment.key + ', but names ' + release.key + ', a release window of another environment' AS problem, [release] AS with FROM type::table('observation_context')
			WHERE application = $a AND type::is_record(environment) AND type::is_record(release) AND release.version = NONE AND release.environment != NONE AND release.environment != environment)
	])
} COMMENT "The rules of check_map that writes at the same moment can break.";

DEFINE FUNCTION OVERWRITE fn::internal::check_claims($a: record<application>) -> array {
	LET $findings = SELECT id, ->about.out AS subjects, ->supported_by.out AS pieces FROM type::table('finding') WHERE application = $a;
	LET $claims = SELECT id, basis, standing, applicability, ->supported_by.out AS evidence, ->contradicted_by.out AS against, <-contradicted_by.in AS opposing, <-supersedes.in AS newer
		FROM type::table('claim') WHERE application = $a;
	LET $active = SELECT id, basis, applicability, evidence, array::map(evidence, |$e| record::tb($e)) AS kinds, evidence.origin AS origins FROM $claims WHERE standing = 'active';
	LET $seen = ['ui_observation', 'interaction_occurrence', 'workflow_occurrence'];
	LET $against = SELECT id, in, out, record::tb(out) AS kind, out.context AS context FROM type::table('contradicted_by') WHERE application = $a AND in.standing = 'active';
	LET $undeclared = $against.filter(|$x| IF $x.kind = 'claim' { $x.out.standing = 'active' AND fn::internal::shared($x.in, $x.out) = 'yes' } ELSE IF $x.context = NONE { false } ELSE {
		LET $there = { stated: false, environment: IF type::is_record($x.context.environment) { [$x.context.environment] } ELSE { 'unknown' }, release: IF type::is_record($x.context.release) { [$x.context.release] } ELSE { 'unknown' },
			settings: IF type::is_array($x.context.settings) { $x.context.settings.map(|$s| { setting: $s.setting, values: [$s.value] }) } ELSE { 'unknown' } };
		(fn::internal::places([$x.in])).any(|$p| fn::internal::shared_place($p, $there) = 'yes')
	});
	array::flatten([
		(SELECT 'finding without subject' AS rule, id, 'It is about nothing' AS problem FROM $findings WHERE subjects = []),
		(SELECT 'finding without evidence' AS rule, id, 'Nothing supports it' AS problem FROM $findings WHERE pieces = []),
		(SELECT 'document not named' AS rule, id, 'It is documented, but its support is no artifact' AS problem FROM $active WHERE basis = 'documented' AND kinds CONTAINSNONE ['artifact', 'claim']),
		(SELECT 'observation not named' AS rule, id, 'It is observed, but its support is no observation, interaction or run' AS problem FROM $active WHERE basis = 'observed' AND kinds CONTAINSNONE $seen),
		(SELECT VALUE id FROM $active WHERE basis = 'inferred' AND applicability = NONE AND kinds CONTAINSNONE $seen AND !array::all(->covers.out, |$r| record::tb($r) IN ['same_as', 'merged'])).filter(|$q| array::len(fn::internal::places([$q])) = 0).map(|$q| {
			{ rule: 'no place stated', id: $q, problem: 'Neither the claim nor its evidence shows where it applies' }
		}),
		(SELECT 'dispute without other side' AS rule, id, 'Nothing that contradicts it is linked' AS problem FROM $claims WHERE standing = 'disputed' AND against = [] AND opposing = []),
		fn::internal::gaps_doubt((SELECT claim, record, revision, differs FROM type::table('deviation') WHERE application = $a AND claim.standing = 'active' AND claim.missing = NONE)).filter(|$x| $x.possible = NONE)
			.map(|$x| { rule: 'dispute not declared', id: $x.id, problem: 'It is accepted, although it gives another value for ' + $x.covers.join(', ') + ' than another accepted claim in the same context', with: ($x.sides.map(|$y| $y.claim)).filter(|$y| $y != $x.id) }),
		$undeclared.map(|$x| { rule: 'dispute not declared', id: $x.in, problem: 'It is accepted, although ' + fn::internal::label($x.out) + ' contradicts it in the same context', with: [$x.out] }),
		(SELECT 'replacement not finished' AS rule, id, 'It is superseded, but no newer claim is linked' AS problem FROM $claims WHERE standing = 'superseded' AND newer = []),
		(SELECT 'replacement not finished' AS rule, out AS id, 'An accepted claim supersedes it, but its standing is ' + out.standing AS problem, [in] AS with FROM type::table('supersedes')
			WHERE application = $a AND in.standing = 'active' AND out.standing NOT IN ['superseded', 'withdrawn']),
		(SELECT 'merge not finished' AS rule, id, 'It is accepted that both are the same, but both still exist' AS problem FROM type::table('same_as') WHERE application = $a AND <-covers.in.standing CONTAINS 'active'),
		(SELECT id, ->covers.out AS subjects FROM $active WHERE basis = 'observed' AND origins CONTAINS 'normal' AND origins CONTAINSANY ['altered', 'unknown'])
			.map(|$x| { rule: 'altered requests as ordinary evidence', id: $x.id, on: array::filter($x.subjects, |$r| record::tb($r) IN ['operation', 'endpoint', 'field', 'contract', 'binds_to', 'accepts_contract']) }).filter(|$x| $x.on.len() > 0)
			.map(|$x| { rule: $x.rule, id: $x.id, problem: 'Its evidence mixes ordinary and altered requests: it covers ' + fn::internal::label($x.on[0]) + (IF $x.on.len() > 1 { ' and ' + <string> ($x.on.len() - 1) + ' more' } ELSE { '' }) })
	])
} COMMENT "The rules of check_map for claims, evidence and findings.";

DEFINE FUNCTION OVERWRITE fn::internal::says_now($data: object, $k: object) -> any {
	-- what a later revision changed, and what the claim gives differently
	LET $other = array::concat(object::keys($k.differs ?? {}), IF ($data.revisions ?? []).len() < 2 { [] } ELSE { array::flatten($data.revisions.filter(|$x| $x.number > $k.revision).map(|$x| object::keys($x.values))) });
	IF $other.len() = 0 { RETURN $k.values };
	(IF $k.values = 'all' { array::concat(['existence'], $claimable_values[record::tb($data.id)] ?? []) } ELSE { $k.values }).filter(|$n| $n.split('/')[0] NOT IN $other)
} COMMENT "The values of a record that a claim states as the record has them now.";

DEFINE FUNCTION OVERWRITE fn::internal::check_values($a: record<application>) -> array {
	-- what the claims about each record name
	LET $said = SELECT out, array::group([{ values: values, revision: revision, differs: differs }]) AS says, array::group(revision) AS revisions FROM type::table('covers') WHERE application = $a AND in.standing NOT IN ['withdrawn', 'superseded'] GROUP BY out;
	LET $by = object::from_entries((SELECT VALUE [<string> out, { says: says, revisions: revisions, whole: says[WHERE values = 'all' AND differs = NONE].len() > 0 }] FROM $said));
	LET $rows = array::flatten(object::keys($claimable_values).map(|$t| (SELECT * FROM type::table($t) WHERE application = $a)));
	-- a claim that states the whole record settles it, unless there are several revisions
	LET $with = SELECT * FROM (SELECT *, $by[<string> id] AS said FROM $rows) WHERE said != NONE AND (revision > 1 OR said.whole = false);
	LET $open = $with.map(|$r| {
		LET $later = ($r.revisions ?? []).filter(|$x| $x.correction = true).map(|$x| $x.number);
		{ id: $r.id, names: fn::internal::without_claim($r, $r.said.says.map(|$k| fn::internal::says_now($r, $k))), revisions: IF $r.revision > 1 { array::range(1..=$r.revision).filter(|$n| $n NOT IN $r.said.revisions AND $n + 1 NOT IN $later) } ELSE { [] } }
	});
	-- an occurrence that showed where a rule was applied
	LET $marks = SELECT id, applied, <-covers[WHERE values = 'all' OR values CONTAINS 'applied']<-claim[WHERE standing NOT IN ['withdrawn', 'superseded']]->supported_by.out AS evidence FROM type::table('rule') WHERE application = $a AND applied IN ['server', 'interface'];
	array::flatten([
		(SELECT 'value without claim' AS rule, id, 'No claim covers ' + fn::internal::value_words(names) AS problem FROM $open WHERE names != []),
		(SELECT 'revision without claim' AS rule, id, 'No claim covers revision ' + array::join(revisions, ', ') AS problem FROM $open WHERE revisions != []),
		$marks.filter(|$x| !array::any(array::flatten($x.evidence), |$e| record::tb($e) IN ['ui_observation', 'interaction_occurrence', 'workflow_occurrence']))
			.map(|$x| { rule: 'place of a rule not shown', id: $x.id, problem: 'No response or screen is linked that shows that the ' + $x.applied + ' applied it' })
	])
} COMMENT "The rules of check_map for the values of definitions and relationships.";

DEFINE FUNCTION OVERWRITE fn::internal::offered($start: record, $action: record<action>) -> bool {
	LET $around = IF record::tb($start) = 'area' { array::flatten(($start<~(ui_state FIELD parent))->offers.out) } ELSE IF record::tb($start) = 'ui_state' { $start.parent->offers.out } ELSE { [] };
	array::concat($start->offers.out ?? [], $around ?? []) CONTAINS $action
} COMMENT "The state or area offers the action. What an area offers holds for each of its states, and what a state of it offers for the area.";

DEFINE FUNCTION OVERWRITE fn::internal::check_interface($a: record<application>) -> array {
	LET $entries = SELECT id, out.parent AS place, in->has_screen->screen AS screens, in->has_screen->screen->includes_area->area AS areas FROM type::table('entry_state') WHERE application = $a;
	LET $moves = SELECT id, in, cause, outcome, IF type::is_record(cause) { record::tb(cause) } ELSE { cause } AS kind, outcome.operation AS operation, cause->invokes.out AS invoked FROM type::table('leads_to') WHERE application = $a;
	LET $shown = SELECT in AS id, out AS state, out.parent AS place, record::tb(out.parent) AS kind FROM type::table('instance_of') WHERE application = $a AND record::tb(in) = 'ui_observation' AND record::tb(out) = 'ui_state' AND (<-covers = [] OR <-covers.in.standing CONTAINS 'active');
	LET $twice = SELECT id, place, array::group(state) AS states FROM (SELECT id, state, IF kind = 'screen' { 'screen' } ELSE { place } AS place FROM $shown) GROUP BY id, place;
	array::flatten([
		(SELECT 'entry state outside the feature' AS rule, id, fn::internal::label(place) + ' is not recorded as a screen of this feature' AS problem, [place] AS with FROM $entries WHERE place NOT IN screens AND place NOT IN areas),
		(SELECT id, in, cause FROM $moves WHERE kind = 'action').filter(|$x| !fn::internal::offered($x.in, $x.cause)).map(|$x| {
			{ rule: 'action not offered', id: $x.id, problem: fn::internal::label($x.in) + ' is not recorded as offering ' + fn::internal::label($x.cause), with: [$x.in, $x.cause] }
		}),
		(SELECT 'outcome of another operation' AS rule, id, fn::internal::label(cause) + ' is not recorded as invoking ' + fn::internal::label(operation) AS problem, [cause, operation] AS with FROM $moves WHERE kind = 'action' AND operation != NONE AND operation NOT IN invoked),
		(SELECT 'two states of one place' AS rule, id, 'It is linked to ' + array::join(array::map(states, |$s| fn::internal::label($s)), ' and ') AS problem, states AS with FROM $twice WHERE states.len() > 1),
		(SELECT 'page opened with another method' AS rule, id, 'It is requested with ' + in.method AS problem, [in] AS with FROM type::table('opens') WHERE application = $a AND in.method NOT IN [NONE, 'GET'])
	])
} COMMENT "The rules of check_map for screens, states and what follows from them.";

DEFINE FUNCTION OVERWRITE fn::internal::check_contracts($a: record<application>) -> array {
	LET $binds = SELECT id, out AS endpoint, record::tb(in) AS kind, selector ?? selector_note AS test, is_default FROM type::table('binds_to') WHERE application = $a;
	LET $several = SELECT endpoint, kind, array::group([[id, test, is_default]]) AS all FROM $binds GROUP BY endpoint, kind;
	LET $results = SELECT id, in, recognized_by ?? recognition_note AS test, outcome, record::tb(in) AS kind, IF record::tb(in) = 'binds_to' { record::tb(in.in) } ELSE { NONE } AS serves FROM type::table('returns_contract') WHERE application = $a;
	LET $places = SELECT in, count() AS n FROM $results GROUP BY in;
	LET $crowded = SELECT VALUE in FROM $places WHERE n > 1;
	LET $sources = SELECT id, in.contract.is_shape AS shape, in.contract<-returns_contract.id AS returned, outcomes FROM type::table('supplies_field') WHERE application = $a AND record::tb(in) = 'field';
	LET $fields = SELECT id, contract, place, path, value_source, address_parameter FROM type::table('field') WHERE application = $a;
	-- the routes of the endpoints that use a contract
	LET $routes = SELECT out AS contract, array::group(route) AS routes FROM (SELECT out, IF record::tb(in) = 'binds_to' { in.out.route } ELSE { in.route } AS route FROM type::table('accepts_contract') WHERE application = $a) GROUP BY contract;
	LET $parameters = object::from_entries($routes.map(|$x| [<string> $x.contract, array::distinct(array::flatten($x.routes.map(|$r| fn::internal::parameter_names($r))))]));
	LET $unnamed = SELECT id, at, for_operation, array::concat(<-accepts_contract.in, <-returns_contract.in) AS users FROM type::table('contract') WHERE application = $a AND slug = NONE;
	LET $changes = SELECT id, from_state, to_state, <-triggers_transition<-outcome[WHERE class = 'success'].operation->concerns_object[WHERE effects CONTAINS 'delete'].out AS deleted, domain_type FROM type::table('transition') WHERE application = $a;
	array::flatten([
		array::flatten($several.filter(|$x| $x.all.len() > 1).map(|$x| array::concat(
			$x.all.filter(|$b| $b[1] = NONE AND $b[2] != true).map(|$b| { rule: 'binding without selector', id: $b[0], problem: fn::internal::label($x.endpoint) + ' has ' + <string> $x.all.len() + ' bindings, and nothing tells this one from the others', with: [$x.endpoint] }),
			IF $x.all.filter(|$b| $b[2] = true).len() > 1 { [{ rule: 'two default bindings', id: $x.endpoint, problem: 'More than one of its bindings is the default', with: $x.all.filter(|$b| $b[2] = true).map(|$b| $b[0]) }] } ELSE { [] }
		))),
		(SELECT 'result without condition' AS rule, id, 'Other results are recorded in the same place, and nothing tells this one from them' AS problem, [in] AS with FROM $results WHERE test = NONE AND in IN $crowded),
		(SELECT 'result without outcome' AS rule, id, 'It belongs to a binding of an operation, but names no outcome' AS problem FROM $results WHERE serves = 'operation' AND outcome = NONE),
		(SELECT 'source without outcome' AS rule, id, 'Its source belongs to a shape, but no outcome is named' AS problem FROM $sources WHERE shape = true AND outcomes = []),
		(SELECT 'source that is no output' AS rule, id, 'No response or message carries its source' AS problem FROM $sources WHERE shape = false AND returned = []),
		array::flatten($unnamed.map(|$c| $c.users.filter(|$u| IF record::tb($u) = 'binds_to' { $u.out != $c.at OR (record::tb($u.in) = 'operation' AND $u.in != $c.for_operation) } ELSE { $u != $c.at OR $c.for_operation != NONE })
			.map(|$u| { rule: 'contract of another endpoint', id: $c.id, problem: 'Its key names ' + $c.at.key + (IF $c.for_operation != NONE { ' and ' + $c.for_operation.key } ELSE { '' }) + ', but it is linked with ' + fn::internal::label($u), with: [$u] }))),
		(SELECT 'page address without parameter' AS rule, id, 'The source is the page address, but its parameter is not named' AS problem FROM $fields WHERE value_source = 'page address' AND address_parameter = NONE),
		(SELECT 'parameter that the route lacks' AS rule, id, 'The routes that use it have these parameters: ' + (IF names = [] { 'none' } ELSE { array::join(names, ', ') }) AS problem
			FROM (SELECT id, path, $parameters[<string> contract] AS names FROM $fields WHERE place = 'path') WHERE names != NONE AND path NOT IN names),
		(SELECT 'two lifecycles' AS rule, id, 'It leads from ' + from_state.key + ' to ' + to_state.key AS problem, [from_state, to_state] AS with FROM $changes WHERE type::is_record(from_state) AND type::is_record(to_state) AND from_state.lifecycle != to_state.lifecycle),
		(SELECT 'two lifecycles' AS rule, id, 'It shows ' + fn::internal::label(out) + ' in several states of one lifecycle' AS problem, array::concat([in], states) AS with FROM type::table('involves') WHERE application = $a AND states.len() > 1 AND array::distinct(states.lifecycle).len() < states.len()),
		(SELECT 'end of a lifecycle' AS rule, id, from_state.key + ' is terminal, but this transition starts there' AS problem FROM $changes WHERE type::is_record(from_state) AND from_state.terminal = true),
		(SELECT 'end of a lifecycle' AS rule, id, 'A deletion causes it, but ' + to_state.key + ' is not marked as terminal' AS problem FROM $changes WHERE type::is_record(to_state) AND to_state.terminal != true AND domain_type IN array::flatten([deleted]).flatten())
	])
} COMMENT "The rules of check_map for bindings, contracts, fields and lifecycles.";

DEFINE FUNCTION OVERWRITE fn::internal::check_occurrences($a: record<application>) -> array {
	LET $steps = SELECT id, kind, waits_for, ->step_waits_for.out AS waits, ->step_performs.out AS performs FROM type::table('step') WHERE application = $a;
	LET $runs = SELECT id, step, step.workflow AS workflow, out->instance_of.out AS known FROM type::table('part_of_run') WHERE application = $a AND step != NONE;
	LET $all = SELECT id, kind, origin, method, url, status, observed_at, session, endpoint, endpoint.method AS wanted, endpoint.site AS site, context.environment AS environment, before.observed_at AS earlier, after.observed_at AS later,
		->captured_in.id AS captured, ->instance_of.out AS performed, <-made_request.in AS checks FROM type::table('interaction_occurrence') WHERE application = $a;
	LET $pages = SELECT id, observed_at, session, ->captured_in.id AS captured FROM type::table('ui_observation') WHERE application = $a;
	LET $results = SELECT id, in, operation, in->instance_of.out AS performed FROM type::table('resulted_in') WHERE application = $a;
	-- each site and host is compared once
	LET $hosts = SELECT site, environment, server, array::group(id) AS requests FROM (SELECT id, site, environment, string::split(string::replace(url, /[?#].*$/, ''), '/').slice(0, 3) AS server FROM $all WHERE endpoint != NONE AND url CONTAINS '://' AND type::is_record(environment)) GROUP BY site, environment, server;
	LET $strange = $hosts.filter(|$x| {
		LET $server = fn::internal::server_of(array::join($x.server, '/') + '/');
		!($x.site->served_by).any(|$e| $e.environment = $x.environment AND $e.out.hostname = $server.hostname AND $e.out.port = $server.port)
	});
	LET $copies = SELECT in AS id, content, record::tb(in) AS kind, in.direction = 'request' AS is_request, in.endpoint AS endpoint, in.method AS method, in.url AS url, in.status AS status FROM type::table('captured_in') WHERE application = $a AND content != NONE AND record::tb(in) = 'interaction_occurrence' AND in.kind = 'network';
	LET $both = array::concat($all, $pages);
	array::flatten([
		(SELECT 'wait not settled' AS rule, id, 'It waits for ' + <string> waits.len() + ' things, and does not say whether one is enough' AS problem FROM $steps WHERE waits.len() > 1 AND waits_for = NONE),
		(SELECT 'step without part' AS rule, id, 'It is an ' + kind + ', but does not say which' AS problem FROM $steps WHERE kind IN ['action', 'operation'] AND performs = []),
		(SELECT 'step of another workflow' AS rule, id, step.key + ' belongs to another workflow than the run' AS problem, [step] AS with FROM $runs WHERE known != [] AND workflow NOT IN known),
		(SELECT 'occurrence without artifact' AS rule, id, 'It does not say where it was captured' AS problem FROM $both WHERE captured = []),
		(SELECT 'result of an operation not performed' AS rule, in AS id, 'It has a result of ' + operation.key + ', but is not linked to this operation' AS problem, [operation] AS with FROM $results WHERE operation NOT IN performed),
		(SELECT 'request does not fit its endpoint' AS rule, id, 'It was sent with ' + method + ', but the method of ' + endpoint.key + ' is ' + wanted AS problem, [endpoint] AS with FROM $all WHERE endpoint != NONE AND method != NONE AND wanted != NONE AND method != wanted),
		array::flatten($strange.map(|$x| $x.requests.map(|$r| { rule: 'request does not fit its endpoint', id: $r, problem: array::join($x.server, '/') + ' is not recorded as serving ' + $x.site.key + ' in ' + $x.environment.key, with: [$x.site] }))),
		(SELECT 'summary differs from content' AS rule, id, 'The captured request or response has another method, address or status' AS problem FROM $copies WHERE (method != NONE AND content.request.method != NONE AND content.request.method != method)
			OR (url != NONE AND content.request.url != NONE AND content.request.url != url) OR (status != NONE AND content.response.status != NONE AND content.response.status != status)),
		(SELECT 'content that cannot be read' AS rule, id, IF is_request { 'Its content has no request' } ELSE { 'Its content has no message' } AS problem FROM $copies
			WHERE (is_request AND content.request = NONE) OR (!is_request AND endpoint != NONE AND content.message = NONE)),
		(SELECT 'wrong order in time' AS rule, id, IF earlier > observed_at { 'The page before it was seen later' } ELSE { 'The page after it was seen earlier' } AS problem FROM $all WHERE observed_at != NONE AND ((earlier != NONE AND earlier > observed_at) OR (later != NONE AND later < observed_at))),
		(SELECT 'altered request without check' AS rule, id, 'No probe is linked that made it' AS problem FROM $all WHERE origin = 'altered' AND checks = []),
		(SELECT 'outside its session' AS rule, id, 'Its time lies outside the period of its session' AS problem, [session] AS with FROM $both WHERE observed_at != NONE AND session != NONE AND ((session.started_at != NONE AND observed_at < session.started_at) OR (session.ended_at != NONE AND observed_at > session.ended_at)))
	])
} COMMENT "The rules of check_map for workflows, runs and what was captured.";

DEFINE FUNCTION OVERWRITE fn::internal::check_objects($a: record<application>) -> array {
	LET $inside = SELECT in, out FROM type::table('linked_to') WHERE application = $a AND association.kind = 'containment' AND (periods = [] OR array::last(periods).until = NONE);
	-- an object that is reached again from what contains it
	LET $next = object::from_entries((SELECT VALUE [<string> in, outs] FROM (SELECT in, array::group(out) AS outs FROM $inside GROUP BY in)));
	LET $circles = array::distinct($inside.in).filter(|$o| fn::internal::comes_back($o, [$o], [], $next));
	LET $settings = array::flatten((SELECT id, settings FROM type::table('observation_context') WHERE application = $a AND type::is_array(settings)).map(|$x| $x.settings.map(|$s| { id: $x.id, setting: $s.setting, value: $s.value })));
	LET $windows = SELECT id, environment, window_start AS from, window_end AS until FROM type::table('release') WHERE application = $a AND environment != NONE AND window_start != NONE;
	array::flatten([
		$circles.map(|$o| { rule: 'object inside itself', id: $o, problem: 'The containment links that hold now lead back to it' }),
		(SELECT 'unlisted value of a setting' AS rule, setting AS id, 'A context has the value ' + value + ', which is not among its known values' AS problem, [id] AS with FROM $settings WHERE setting.known_values != [] AND value NOT IN setting.known_values),
		array::flatten($windows.map(|$x| $windows.filter(|$y| <string> $y.id > <string> $x.id AND $y.environment = $x.environment AND ($x.until = NONE OR $y.from < $x.until) AND ($y.until = NONE OR $x.from < $y.until))
			.map(|$y| { rule: 'releases that overlap', id: $x.id, problem: 'Its period overlaps with that of ' + $y.id.key, with: [$y.id] })))
	])
} COMMENT "The rules of check_map for objects, contexts and releases.";

DEFINE FUNCTION OVERWRITE fn::internal::comes_back($goal: record, $from: array, $known: array, $next: object) -> bool {
	LET $more = array::distinct(array::flatten((SELECT VALUE $next[<string> id] ?? [] FROM $from.map(|$x| { id: $x }))));
	IF $more CONTAINS $goal { RETURN true };
	LET $new = array::complement($more, $known);
	IF $new.len() = 0 { false } ELSE { fn::internal::comes_back($goal, $new, array::concat($known, $new), $next) }
} COMMENT "Containment links lead back to the object.";

DEFINE FUNCTION OVERWRITE fn::internal::check_scopes($v: object) -> array {
	LET $scopes = SELECT id, decisions FROM type::table('mapping_scope') WHERE application = $v.application;
	IF $scopes.len() = 0 { RETURN [{ rule: 'no mapping scope', id: $v.application, problem: 'No mapping scope is recorded, so every feature and role counts' }] };
	array::flatten($scopes.map(|$s| {
		IF $s.decisions.len() = 0 { RETURN [] };
		LET $closed = (fn::internal::gaps(array::distinct($s.decisions.map(|$d| $d.gap)), NONE, fn::internal::gap_question(object::extend($v, { scope: $s.id })))).closed.map(|$x| <string> [$x.gap, $x.item, array::sort($x.records)]);
		$s.decisions.filter(|$d| <string> [$d.gap, $d.item, array::sort($d.records)] NOT IN $closed).map(|$d| {
			{ rule: 'decision without gap', id: $s.id, problem: 'A decision about ' + $d.gap + ' closes nothing now: ' + $d.reason, with: $d.records }
		})
	}))
} COMMENT "The rules of check_map for mapping scopes.";

DEFINE FUNCTION OVERWRITE fn::check_map($rule: option<string | array<string>>, $request: option<view_request>) -> object {
	LET $opened = fn::internal::open('check_map', $request, ['problems', 'by_rule'], []);
	IF $opened.problem != NONE { RETURN $opened.problem };
	-- the rules hold in every context
	LET $v = object::extend($opened, { context: object::extend($opened.context, { shown: NONE }) });
	LET $known = $map_rules.rule;
	LET $asked = IF $rule = NONE { $known } ELSE { array::flatten([$rule]) };
	LET $wrong = array::complement($asked, $known);
	IF $wrong.len() > 0 { RETURN { view: 'check_map', problem: 'There is no rule named ' + $wrong.join(', '), alternatives: $known } };
	LET $a = $v.application;
	LET $of = |$from: string, $to: string| array::slice($known, array::find_index($known, $from), array::find_index($known, $to) + 1).any(|$x| $x IN $asked);
	LET $found = array::flatten([
		IF $asked CONTAINS 'record that is gone' { fn::internal::check_links($a) } ELSE { [] },
		IF $of('derived value out of date', 'mixed environments') { fn::internal::check_consistency($a) } ELSE { [] },
		IF $of('finding without subject', 'altered requests as ordinary evidence') { fn::internal::check_claims($a) } ELSE { [] },
		IF $of('value without claim', 'place of a rule not shown') { fn::internal::check_values($a) } ELSE { [] },
		IF $of('entry state outside the feature', 'page opened with another method') { fn::internal::check_interface($a) } ELSE { [] },
		IF $of('binding without selector', 'end of a lifecycle') { fn::internal::check_contracts($a) } ELSE { [] },
		IF $asked CONTAINS 'occurrence without artifact' OR $of('wait not settled', 'outside its session') { fn::internal::check_occurrences($a) } ELSE { [] },
		IF $of('object inside itself', 'releases that overlap') { fn::internal::check_objects($a) } ELSE { [] },
		IF $of('no mapping scope', 'decision without gap') { fn::internal::check_scopes($v) } ELSE { [] }
	]);
	LET $list = SELECT *, array::find_index($known, rule) AS n FROM $found WHERE rule IN $asked;
	LET $sorted = SELECT rule, fn::internal::label(id) AS record, id, problem, with, n FROM $list ORDER BY n, record, problem, id;
	LET $want = |$part: string| $v.parts CONTAINS $part;
	object::remove(fn::internal::answer($v, { rules_checked: $asked.len(), number: $sorted.len() }, {
		problems: IF $want('problems') { fn::internal::page($v, 'problems', $sorted.map(|$x| fn::internal::compact({ rule: $x.rule, record: $x.record, id: $x.id, problem: $x.problem, with: $x.with }))) } ELSE { NONE },
		by_rule: IF $want('by_rule') { (SELECT rule, count() AS number, n FROM $sorted GROUP BY rule, n ORDER BY n).map(|$x| { rule: $x.rule, number: $x.number, means: $map_rules[$x.n].means }) } ELSE { NONE }
	}, 0), 'nothing_recorded')
} COMMENT "Rules of the specification that no single write can break or prove, and what writes at the same moment can leave behind. Run it after an import. problem says what is wrong with a record. An empty answer means that all rules hold, not that the map is complete: see list_mapping_gaps.";

-- ============================================================================
-- The four lists that section 5 derives from the map
-- ============================================================================

DEFINE FUNCTION OVERWRITE fn::internal::any_release($v: object) -> object {
	-- what was recorded with every release counts unless the request names one
	IF 'release' NOT IN $v.context.derived { RETURN $v };
	LET $shown = $v.context.shown;
	LET $rest = object::extend(object::remove($shown, 'release'), { left_out: array::distinct(array::append($shown.left_out ?? [], 'release')), taken_from: IF $shown.taken_from = NONE { NONE } ELSE { object::remove($shown.taken_from, 'release') } });
	object::extend($v, { context: object::extend($v.context, { release: NONE, shown: fn::internal::compact($rest) }) })
} COMMENT "A request that counts what was recorded: the last release is not filled in.";

DEFINE FUNCTION OVERWRITE fn::internal::contexts_of($who: record<identity>, $c: object) -> array {
	SELECT VALUE id FROM type::table('observation_context') WHERE identity = $who AND ($c.release = NONE OR release = $c.release)
		AND ($c.settings = NONE OR (type::is_array(settings) AND settings CONTAINSALL $c.settings))
} COMMENT "The recorded contexts of a person that fit the request.";

DEFINE FUNCTION OVERWRITE fn::list_hosts($request: option<view_request>) -> object {
	LET $v = fn::internal::open('list_hosts', $request, ['hosts'], []);
	IF $v.problem != NONE { RETURN $v.problem };
	LET $c = $v.context;
	LET $links = fn::internal::links((SELECT VALUE id FROM type::table('served_by') WHERE application = $v.application AND ($c.environment = NONE OR environment = $c.environment)), $c);
	LET $rows = SELECT out, to, from, environment.key AS environment, fn::internal::link($this, $c) AS more FROM $links.shown ORDER BY from, environment;
	LET $list = SELECT to AS host, out AS id, array::group([object::extend({ site: from, environment: environment }, more)]) AS serves FROM $rows GROUP BY host, id ORDER BY host;
	fn::internal::answer($v, { number: $list.len() }, { hosts: fn::internal::page($v, 'hosts', $list) }, $links.left_out)
} COMMENT "Hosts of an application: the hosts that serve its sites, each with the environment and the path below which the site starts.";

DEFINE FUNCTION OVERWRITE fn::list_reached_endpoints($identity: string | record<identity>, $request: option<view_request>) -> object {
	LET $first = fn::internal::open('list_reached_endpoints', $request, ['endpoints'], [[$identity, ['identity']]]);
	IF $first.problem != NONE { RETURN $first.problem };
	LET $v = fn::internal::any_release($first);
	LET $who = $v.records[0];
	LET $contexts = fn::internal::contexts_of($who, $v.context);
	LET $rows = SELECT endpoint, count() AS requests, array::group(origin) AS origins, array::group(status) AS statuses, time::max(observed_at) AS last_seen
		FROM (SELECT endpoint, origin, status, observed_at FROM type::table('interaction_occurrence') WHERE context IN $contexts AND endpoint != NONE) GROUP BY endpoint;
	LET $list = SELECT endpoint.key AS endpoint, endpoint AS id, requests, array::sort(origins) AS origins, array::sort(array::filter(statuses, |$s| $s != NONE)) AS statuses, last_seen FROM $rows ORDER BY endpoint;
	fn::internal::answer($v, { identity: fn::internal::label($who), number: $list.len() }, { endpoints: fn::internal::page($v, 'endpoints', $list.map(|$x| fn::internal::compact($x))) }, 0)
} COMMENT "Endpoints reached by an identity: the endpoints of the requests and messages that were recorded while this person was signed in.";

DEFINE FUNCTION OVERWRITE fn::list_refused_objects($identity: string | record<identity>, $request: option<view_request>) -> object {
	LET $first = fn::internal::open('list_refused_objects', $request, ['objects'], [[$identity, ['identity']]]);
	IF $first.problem != NONE { RETURN $first.problem };
	LET $v = fn::internal::any_release($first);
	LET $who = $v.records[0];
	LET $contexts = fn::internal::contexts_of($who, $v.context);
	LET $operations = array::distinct(array::flatten(SELECT VALUE ->instance_of->operation FROM type::table('interaction_occurrence') WHERE context IN $contexts));
	LET $rows = array::flatten(array::flatten($operations.map(|$o| fn::internal::results_of($o, $who, $v.application, false).filter(|$x| $x.result = 'refused' AND $x.context IN $contexts).map(|$x| $x.targets.map(|$t| {
		{ object: fn::internal::label($t), id: $t, operation: $o.key, result: fn::internal::shows(object::extend($x, { here: true }), $o, $t), outcome: fn::internal::label($x.outcome), origin: $x.origin, at: $x.at }
	})))));
	LET $list = SELECT object, id, operation, result, count() AS requests, array::group(outcome) AS outcomes, array::group(origin) AS origins, time::max(at) AS last_seen FROM $rows GROUP BY object, id, operation, result ORDER BY object, operation, result;
	fn::internal::answer($v, { identity: fn::internal::label($who), number: $list.len() }, { objects: fn::internal::page($v, 'objects', $list) }, 0)
} COMMENT "Objects refused to an identity: the objects named in the refused requests of this person, with the operation. Why, and what is expected, says check_access.";

DEFINE FUNCTION OVERWRITE fn::list_uninvoked_operations($request: option<view_request>) -> object {
	LET $v = fn::internal::any_release(fn::internal::open('list_uninvoked_operations', $request, ['operations'], []));
	IF $v.problem != NONE { RETURN $v.problem };
	LET $c = $v.context;
	LET $all = SELECT id, key, <-invokes.{ by: in, standing: <-covers.in.standing } AS callers, ->binds_to.out.key AS endpoints, <-instance_of.in.context AS seen FROM type::table('operation') WHERE application = $v.application ORDER BY key;
	LET $list = $all.filter(|$o| !($o.callers.any(|$x| $x.standing CONTAINSANY ['active', 'disputed']))).map(|$o| fn::internal::compact({
		operation: $o.key, id: $o.id, endpoints: array::sort($o.endpoints), recorded: array::intersect(array::distinct($o.seen), $c.here).len() > 0,
		proposed_callers: ($o.callers.filter(|$x| $x.standing CONTAINS 'candidate')).map(|$x| fn::internal::label($x.by))
	}));
	fn::internal::answer($v, { number: $list.len() }, { operations: fn::internal::page($v, 'operations', $list) }, 0)
} COMMENT "Operations that nothing invokes: no accepted relationship says what starts them. This shows where a link has not been recorded, not that the application has no caller.";
