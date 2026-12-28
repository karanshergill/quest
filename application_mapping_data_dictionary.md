# Application map: data dictionary

This document describes the SurrealDB schema that implements version 0.5 of the Application Mapping Specification. The specification says what the records mean. This document says how they are stored, which rules the database enforces, and what the read views return.

The schema needs **SurrealDB 4.1 or later**, because it uses named types (`DEFINE TYPE`). It was tested with 4.1.5.

## 1. Files and first steps

| File | Content |
|---|---|
| `application_mapping_schema.surql` | Tables, relationships, types, and the rules that the database enforces. Load it first. |
| `application_mapping_views.surql` | The specification's twelve read views (its section 8) and four lists (its section 5), and `check_map`. Load it second. |
| `application_mapping_example.surql` | The examples from section 10 of the specification as a small map. Load it into a database of its own. At its end there are questions to try, with the answers that they give. |

**Load the files as queries**, either with `query()` of an SDK or by sending them to the address `/sql` of the server:

```bash
curl -X POST http://localhost:8000/sql -u root:secret -H "Surreal-NS: assessment" -H "Surreal-DB: map" -H "Accept: application/json" --data-binary @application_mapping_schema.surql
```

| Way | Works for these files? |
|---|---|
| `query()` of an SDK, over WebSocket or HTTP | Yes, also for large maps |
| `/sql` | Yes. A server accepts up to 1 MiB (1,048,576 bytes) for each request. The setting `SURREAL_HTTP_MAX_SQL_BODY_SIZE` changes that. |
| `surreal import`, and `import()` of an SDK | No. They take only files that begin with `OPTION IMPORT`, which switches the rules of the schema off. They are right for a file that `surreal export` has written, so a map can be moved with them. |
| `surreal sql < file` | No. It cuts the definitions into pieces. |

The first two files can be loaded again at any time: they replace the definitions and keep the data.

**Use one database for each assessment.** A map belongs together, and it can then be exported, archived, or removed as a whole. Several applications can share a database, but each request then has to name a mapping scope or a record.

To see the schema at work:

```sql
-- after loading the three files
RETURN fn::check_access('bob', 'complete-task', 'task 1');
RETURN fn::describe_feature('view-task');
RETURN fn::list_mapping_gaps();
```

## 2. How the specification is stored

| In the specification | In the schema |
|---|---|
| A concept with a semantic key, such as Feature or UI state | One table, named like the kind in the key, with `_` for `-`: `feature`, `ui_state` |
| A concept without a key, such as Object, Claim, or Artifact | One table with the same name |
| A relationship of section 5 | One relation table with the same name and with typed ends: `feature:x->has_screen->screen:y` |
| The parent of a record, such as the site of an endpoint | A field of the record, because there is exactly one and it is part of the key |
| `granted_to` and `permits` | The fields `role` and `operation` of `permission` |
| `from_state` and `to_state` | Fields of `transition`. They can also be `'nothing'` or `'unknown'`. |
| `in_context`, `in_session`, `hit_endpoint` | The fields `context`, `session`, and `endpoint` of the occurrence, with `endpoint_match` for the matching method |
| The page before and after an interaction, and `altered_from` | The fields `before`, `after`, and `altered_from` of `interaction_occurrence` |
| Domain association | A relation table from one domain type to another. The definition and the relationship are one record. |
| Binding | The relation table `binds_to`. A contract or sign-in method that belongs to one binding starts at it: `binds_to:x->accepts_contract->contract:y`. |
| Object observation | The relation table `involves`, from the occurrence to the object |
| Condition, selector, recognition signals | A list of tests of the type `condition`, with a text field beside it for whatever does not fit |
| Applicability | An object with `environment`, `release`, `actor`, and `settings`. Each is `'all'`, `'unknown'`, or a list. |
| Views, gaps, differences, and conflicts | Functions. They are calculated for each request, and nothing derived is stored that could become outdated. |

Three derived tables exist, which SurrealDB keeps up to date by itself: `claim_evidence` (the evidence of each claim by context), `context_seen` (which release was seen in which environment, and when), and `deviation` (the claims that differ from the record that they cover). They cannot be written.

A relationship is a field rather than a relation table only where every record needs exactly one, or where it belongs to a single occurrence. Such a field needs no claim of its own: the claim on the record covers it.

## 3. How values are stored

### Unknown, absent, and empty

| Stored | Meaning |
|---|---|
| Nothing (`NONE`) | Nothing is recorded. This never means no, none, or absent. The views show it as `unknown` or list it under `nothing_recorded`. |
| `'unknown'` | A source states that the value is unknown, such as the release in the context of an old capture. |
| A value of its own, such as `'nothing'`, `'none'`, `false`, or `'no'` | It is known that there is none. |
| A claim with `missing` and `examined` | It is known that a record or thing does not exist in a context, and what was examined to find that out. |
| `NULL` | Refused, with three exceptions. In captured values and in tests of a condition it is the JSON value `null`. In a revision it says that a value no longer exists. |
| An empty list | Nothing is recorded. In a mapping scope, an empty list of features or roles means that there is no limit. |

A field that must have a value is refused without it. Everything else is optional, so a map can hold a record as soon as it is found.

### Keys and names

The database writes the semantic key from the parent and the assigned part (`slug`). Nobody has to build a key, and it cannot disagree with the record.

- To rename a record, change its `slug`. The keys of its children follow. The earlier key becomes an alias, unless it contained `?`.
- A key and an alias are never given to a second record of the same application. This includes `?`, so give a record a provisional name rather than none, and rename it later.
- The parts of a key consist of lowercase letters, digits, and hyphens. `?` stands for a part that is not known yet. Three parts are taken over as they are: the name of a site can be a host, versions keep their form, and routes and field paths are those of the application.
- Record identifiers are free. The schema does not depend on them, so an importer can choose identifiers that make an import repeatable.

### Revisions

The fields of a record hold the values of its latest revision. While there is only one revision, `revisions` is empty. After that, it lists what differed in each one.

```sql
-- the documents say date-time; since release 2.4 the field contains only a date
UPDATE field:task_due_date MERGE fn::new_revision(field:task_due_date, { types: ['date'] }, 'only a date since 2.4', 'Kim');
```

The database refuses to change a recorded value in any other way, and it refuses to edit an earlier revision. An unknown value can be filled in, and a list can grow, without a new revision. A value that no longer exists is given as `NONE`. A fifth argument, `true`, marks a revision as a correction of the map instead of a change of the application.

A permission has no revisions, because another reach or effect is another permission. Once a claim about it is accepted, these parts no longer change.

Each claim says in `covers.revision` which revision it is about. This decides which value a view shows in which context.

`fn::at_revision(record, number)` returns the record as it was meant in one of its revisions.

### Times

| Field | Meaning |
|---|---|
| `observed_at` | When something was seen or sent |
| `recorded_at` | When the record was added to the map. It says nothing about the application. |
| `periods`, and `from` and `until` of a reference | When something held. No start means that it held when it was first seen. No end means that it still held when it was last seen. |

### Objects that share a reference

If a number is unique only inside another object, the reference says inside which one: `{ value: '1', within: object:workspace_acme }`. The views then show it as `ticket 1 in workspace acme`. If a reference passes from one object to another, each object keeps it with its period.

## 4. Claims

A statement about the application counts only if an active claim covers it. This holds for every definition except the application itself, for every object, and for every relationship except these: `captured_in`, `instance_of`, `resulted_in`, `involves`, `correlated_with`, `part_of_run`, `covers`, `supported_by`, `contradicted_by`, `supersedes`, `made_request`, `about`, `arises_from`. They record what was seen, what a claim rests on, and the assessment itself.

```sql
CREATE claim:get_task SET application = application:taskapp, basis = 'observed', source = 'caido', author = 'ingestion';
RELATE claim:get_task->covers->[endpoint:get_task, field:task_title];
RELATE claim:get_task->supported_by->interaction_occurrence:view;
UPDATE claim:get_task MERGE fn::standing_change(claim:get_task, 'active', 'imported with its evidence', 'ingestion', 'ingestion');
```

A claim always starts as a candidate. `fn::standing_change` returns what has to be written: the new standing and its entry in the history. The database checks both.

| Change | Who can make it |
|---|---|
| Candidate to active | The source itself, if the basis is observed or documented, or if a mapping scope lists the inference rule as approved. An analyst otherwise. |
| To active, for an inferred permission or rule, for `same_as`, or if only altered requests support it | An analyst |
| Active to disputed | Anyone |
| Out of disputed, to superseded, or to withdrawn | An analyst. A source can withdraw its own candidate. |
| Active back to candidate, and out of withdrawn or superseded | An analyst, or the source that had decided it |

An analyst is an author with the source `manual` and a name. The database takes this from the history entry. It does not know who is connected, so an importer must not write `manual` for its own decisions.

An active claim needs at least one record that it covers, and support that reaches an observation or an artifact. A withdrawn claim supports nothing, so `check_map` lists every active claim that rested only on it. A documented claim states its applicability and gives the passage for everything that it covers. An observed claim has no applicability of its own, because it applies where its evidence was seen.

### What a claim covers

`covers.values` is `'all'` or a list of names:

| Name | Stands for |
|---|---|
| `existence` | The record itself with the parts of its key. Whether a record is known in a context depends on the claims that cover its existence. |
| `purpose`, `types`, and so on | One value of the record. The tables in chapters 6 and 7 mark these values with "by revision". |
| `types/text`, `effects/read`, `requirement_by_operation/operation:rename_task` | One entry of a list |
| `reach/unknown` | This part of the key was not known when the claim was made. |

### Values that are filled in later

`'all'` means every value that the record had when the claim said so. If a value is added afterwards, the database writes into the earlier claims what they stated until then, so no source is quoted with something that it did not say. The new value needs a claim that states it:

```sql
UPDATE field:task_id SET types += 'string';
-- a claim of its own, or, if the evidence of an existing claim shows it too:
UPDATE covers SET values = 'all' WHERE in = claim:o_view AND out = field:task_id;
```

Without that, the views show the status `known, but without an accepted claim: types/string`, `check_access` treats an unclaimed condition or reach as unknown, and `list_mapping_gaps` lists the value.

### Changing an active claim

- Records, values, or evidence can be added if the one who adds them could also accept the claim. An inferred claim is therefore only extended by an analyst.
- Its applicability, its rule, and what it states to be missing do not change. Only an unknown part of the applicability can be filled in.
- A claim can always be told to say less.
- A candidate can be changed freely.

```sql
UPDATE operation:complete_task SET purpose = 'Ends the work on a task';
-- refused, because only an analyst can accept more in this inferred claim
UPDATE covers SET values = 'all' WHERE in = claim:m_task AND out = operation:complete_task;
```

```sql
-- the analyst sets it back, adds the value, and accepts it again
UPDATE claim:m_task MERGE fn::standing_change(claim:m_task, 'candidate', 'the purpose is added', 'manual', 'Kim');
UPDATE covers SET values = 'all' WHERE in = claim:m_task AND out = operation:complete_task;
UPDATE claim:m_task MERGE fn::standing_change(claim:m_task, 'active', 'checked against the capture', 'manual', 'Kim');
```

### A claim that disagrees with the record

The record keeps its value, and the claim gives its own in `covers.differs`, in the same form as in the record. The views then show both values, each with where it holds, and `list_mapping_gaps` names what would decide between them. The example map contains such a case: the API description says `date-time`, and the responses contain only a date.

```sql
SELECT in AS claim, differs FROM field:task_due_date<-covers;
```

### Statements of absence

That something does not exist is a statement too. The claim covers the record that would have it, `missing` says what is missing, and `examined` says what was looked at.

```sql
-- in release 2.3 a task could not be completed yet
CREATE claim:no_complete SET application = application:taskapp, basis = 'documented', source = 'user guide', author = 'ingestion',
	applicability = { environment: 'all', release: [release:r23], actor: 'all', settings: 'all' },
	missing = operation:complete_task, examined = 'The chapter about tasks of the guide for 2.3';
RELATE claim:no_complete->covers->feature:edit_task SET values = ['existence'], passage = 'Tasks: Completing tasks comes with the next release.';
RELATE claim:no_complete->supported_by->artifact:guide;
UPDATE claim:no_complete MERGE fn::standing_change(claim:no_complete, 'active', 'imported with its passage', 'ingestion', 'ingestion');
```

### What is kept

The database refuses to delete a record that a claim covers, evidence on which a claim or finding rests, the last support of an active claim, and a claim that was once accepted, disputed, or withdrawn. Withdraw a wrong claim instead.

## 5. Which rules are enforced, and by whom

| Enforced by | Which rules | When |
|---|---|---|
| The database | Whatever a single write can break | At once. The statement fails, and nothing changes. |
| `fn::check_map()` | Whatever can only be judged once everything is there | When you call it, such as after an import |
| Ingestion and analysts | Whatever needs knowledge of the source, or judgment | While they write |

What is missing in the map is not an error. `fn::list_mapping_gaps()` lists it.

If several programs write at the same moment, they can break a rule between two records, because neither sees what the other one writes. See "Several programs at the same time" in chapter 10.

### Enforced by the database

**Form**

- Every value has the type given in chapters 6 to 8. Unknown fields are refused.
- The database computes keys, derived fields, and times. A value that is given for a derived field is ignored.
- A condition has the form of the type `condition`. A state, association, role, outcome, or screen is tested only with `is present` or `is absent`, and visible text only with `contains` or `is absent`. A test for presence has no value, except the end (`in` or `out`) for an association between objects of one type.

**Identity**

- No two records of an application share a key or an alias.
- A relationship exists once for the same two records and the same values in the column "Told apart by" of chapter 7. Another condition, cause, or representation makes another relationship.
- One record for each occurrence of a source (`source` and `source_id`), for each artifact (`reference`), for each identity (`environment` and `name`), and for each context with the same values. An import can therefore be repeated without duplicates.
- Two objects with the same reference are allowed, because the map has to be able to show this contradiction. `list_mapping_gaps` reports it as a conflict.

**What belongs together**

- Every record that is named exists and belongs to the same application, also inside a condition, a list, or a decision. A host is the exception, because it belongs to no application.
- Both ends of a relationship exist when it is written, and they have one of the kinds listed for it.
- States, controls, and areas belong to the same screen or area where a relationship connects them, steps to one workflow, and states of a transition to one lifecycle.
- Environments are not mixed. An occurrence or a run involves only objects of its own environment. The same holds for what an object belongs to, its owners and links, the objects on which and through which a role is held, and the release window of a context. An unknown environment can only become one that fits.
- `part_of_feature`, `supersedes`, and `arises_from` form no cycles.

These rules also hold when the other record changes later. There is one exception: the lifecycle of a single state can be corrected, although a transition connects it with another one. `check_map` reports this until the other states have followed. One statement corrects all of them:

```sql
UPDATE state SET lifecycle = 'progress' WHERE domain_type = domain_type:task AND lifecycle = 'status';
```

**What never changes**

- The parent of a record, the ends of a relationship, and the records that tell it apart, such as the cause of `leads_to`. Create another record instead. A part of a relationship that was not recorded, such as the outcome of `leads_to`, can be added later.
- What was seen: occurrences, their captured content, and artifacts. What is missing or `'unknown'` can be added later, also in a context. If an import was wrong, delete `captured_in` and write it again.
- Earlier revisions. A recorded value that a claim can state changes only with a new revision.
- An accepted permission. Another reach, effect, or limit is another permission.

**Claims**

- Who can change the standing of a claim, what an active claim needs, and what can still be added to it: see chapter 4.
- A claim names only values that the record can have, and only revisions that exist.
- If the approval of an inference rule is withdrawn, or its mapping scope deleted, the claims that only this rule had accepted return to candidate.

**Deleting**

- A record cannot be deleted while another one names it: in a field, in a condition or a list, or in an earlier revision. The message says which record names it.
- What a claim covers, and what a claim or finding rests on, cannot be deleted either.
- With a record, its relationships are deleted. If a claim covers one of them, the record stays.
- A claim that was once accepted, disputed, or withdrawn is kept.

**Merging**

- Two records are merged only as a whole, and only if an accepted claim says that they are the same. See chapter 10.

### Checked by check_map

`fn::check_map()` returns the records that break one of these 51 rules, with a sentence for each that says what is wrong. `fn::check_map('binding without selector')` checks one rule.

| Rule | What it means |
|---|---|
| record that is gone | Every record that a field or relationship names exists. |
| derived value out of date | A key fits the records that it is made of. The context and time beside a piece of evidence, and the operation beside a result, are those of the record they come from. |
| circle | No feature is part of itself, no claim supersedes itself, and no lead or finding arises from itself, whether directly or through others. |
| name used twice | A screen and an area have different names. |
| accepted without basis | An accepted claim covers something and rests on evidence, and an analyst accepted it if its kind needs one. |
| mixed environments | What was seen in one environment belongs to it: the objects, the object of a run, and the release window of the context. |
| finding without subject | A finding is about at least one record. |
| finding without evidence | A finding rests on evidence (supported_by). |
| occurrence without artifact | Every observation and interaction says where it was captured (captured_in). |
| document not named | An accepted documented claim rests on the artifact that contains the statement. |
| observation not named | An accepted observed claim rests on an observation, an interaction or a run. |
| no place stated | An accepted claim that rests only on a judgment states where it applies. |
| dispute without other side | A disputed claim is linked to what contradicts it (contradicted_by). |
| dispute not declared | Accepted claims are disputed if they contradict each other, or an observation, in the same context. |
| replacement not finished | A superseded claim has a newer one (supersedes), and what an accepted claim supersedes is superseded. |
| merge not finished | Two records are merged once it is accepted that they are the same. |
| altered requests as ordinary evidence | If ordinary use has shown an operation, address or field, altered requests are not added to that evidence. |
| value without claim | A claim covers every recorded value that says something about the application. |
| revision without claim | Each revision has a claim, which shows where it applies. |
| place of a rule not shown | That the server or the interface applied a rule rests on the response or screen that showed it. |
| entry state outside the feature | The screen of an entry state is also one of the screens of the feature. |
| action not offered | An action that causes a change is offered by the state or area from which the change starts. |
| outcome of another operation | If an action leads somewhere under an outcome, it invokes the operation with this outcome. |
| two states of one place | An observation shows one screen, and one state of the screen and of each area. |
| page opened with another method | An address that opens a screen is requested with GET. |
| binding without selector | If an endpoint serves several operations or events, each binding has a selector, or is the default. |
| two default bindings | An endpoint has at most one default binding. |
| result without condition | If several results are recorded in one place, each has the condition by which it is recognized. |
| result without outcome | A result of an operation names the outcome. |
| source without outcome | If a field of a shape supplies a value, the relationship names the outcomes whose responses carried it. |
| source that is no output | A field that supplies a value belongs to a response or message. |
| contract of another endpoint | A contract without a name is linked with the endpoint, or event, and the operation that its key names. |
| page address without parameter | If the page address supplies a field, the parameter that holds the value is named. It can be the field itself. |
| parameter that the route lacks | A path parameter is named after the last fixed segment before it, with a number if this segment already names one. |
| two lifecycles | A transition stays in one lifecycle, and what was seen shows an object in at most one state of each. |
| end of a lifecycle | Nothing leads on from a terminal state, and a deletion ends in one. |
| wait not settled | A step that waits for several things says whether one is enough. |
| step without part | A step that is an action or operation names it (step_performs). |
| step of another workflow | A run shows only steps of its own workflow. |
| result of an operation not performed | A request results only in outcomes of operations that it performed (instance_of). |
| request does not fit its endpoint | The method of a request and the site behind its host are those of its endpoint. |
| summary differs from content | Method, address and status of a request are those of its captured content. |
| content that cannot be read | Captured content of a request, or of a message at an endpoint, has the form that captured_in.content describes. |
| wrong order in time | The page before an interaction was seen earlier, and the page after it later. |
| altered request without check | An altered request is linked to the check that made it (made_request). |
| outside its session | An occurrence falls within the period of its session. |
| object inside itself | What lies inside an object cannot contain it. |
| unlisted value of a setting | A value that a setting had is one of its known values. |
| releases that overlap | Each environment runs one release at a time. |
| no mapping scope | A mapping scope says which features and roles have to be complete. |
| decision without gap | A gap decision names exactly the records of a gap that exists. |

### Left to ingestion and analysts

The database cannot know these things. An importer has to follow them, because nothing else notices when it does not:

| Rule | Section of the specification |
|---|---|
| Which claims a source may accept without review. The database checks the basis and the evidence, not the source. | 7, last column |
| The origin of an interaction, recorded at import. Without it, the database stores `'unknown'`, which counts like altered. | 7 |
| What an occurrence is an instance of, which outcome it had, and which objects it involves | 5, Matching requests to operations |
| Whether the evidence is enough for `invokes`, `supplies_field`, `leads_to`, `triggers_transition`, and fixed values | 6, Causality and outcomes |
| Whether a new observation is a new definition, a new revision, or another value in a claim | 6, Conflicts |
| When a page is at rest: `unchanged_for` and `request_open` are recorded with each observation | 3 |
| Merging records once a `same_as` is accepted, and splitting a record that turned out to be two | 4 |
| Whether static files belong in the map as endpoints. A mapping scope says so in `static_files`. | 4 |

The database stores tokens, cookies, and other captured values as they are, and the views return them. Protecting them is the task of another layer.

## 6. Tables

There are 45 tables, shown here in groups. Chapter 7 describes the 50 relationship tables. Every rule about a value is part of the definition in the schema file, so that file is the authority if the two ever differ.

### How to read the field lists

| Column | Meaning |
|---|---|
| Type | `record<x>` names a record of the table `x`. Types with a name of their own, such as `condition`, are explained in chapter 8. |
| Needed | **required**: the record is refused without it. optional: leave it out if it is not known. default: used if nothing is given. derived: written by the database. |
| Can change | See the next table. |

| Can change | Meaning |
|---|---|
| never | Another value means another record. |
| only added | A missing or `'unknown'` value can be added. A recorded one stays. |
| by revision | A missing value can be added, and a list can grow. A recorded value changes only with `fn::new_revision`. These are the values that a claim can state. |
| corrects the key | An `UPDATE` corrects a wrong or unknown part of the key. The earlier key becomes an alias. |
| until accepted | It can change while the claim, or every claim about the permission, is a candidate. |
| if unknown | Only `'unknown'` can be replaced. For a context, missing settings can be added too. |
| as the claim allows | See "Changing an active claim" in chapter 4. |
| yes | At any time |

Two rules hold for every field that names a record. The record exists and belongs to the same application, and it cannot be deleted while it is named. The database can protect only what stands in a field of its own. For records that are named inside a condition, a list, or an earlier revision, the derived field `names` does this.

### Fields that many tables share

Each table lists them after its own fields, under "Also".

| Field | Meaning |
|---|---|
| `application` | The application. For a record with a parent, the database takes it from there. |
| `slug` | The assigned part of the key, such as `view-task`. Only a contract can do without one. If the right name is not known yet, choose a provisional one. An `UPDATE` renames the record. |
| `key` | The semantic key, written by the database. |
| `aliases`, `all_keys` | Earlier keys, and all keys together. Other names under which a record is known can be added to `aliases`. |
| `name` | A short name for people. Definitions need one, except these: `host`, `release`, `transition`, `control`, `endpoint`, `contract`, `field`, `permission`. |
| `description` | More about the record, for people. It needs no claim. |
| `source`, `source_id` | The source that recorded an occurrence, and its own identifier there. Together they make an import repeatable. |
| `observed_at` | When it was seen or sent. |
| `session` | The exploration session to which an occurrence belongs. |
| `revision`, `revisions` | The number of the latest revision, and what differed in each. See chapter 3. |
| `distinct_by` | Written by the database. It holds the values that tell otherwise equal records apart. |
| `names` | Written by the database. The records that are named inside a condition, a list, or an earlier revision, all in one list. It protects them from being deleted. |
| `recorded_at` | When the record was added to the map. |

### Keys

| Table | Key | Example |
|---|---|---|
| `application` | `application:<name>` | `application:taskapp` |
| `site` | `site:<name>` | `site:admin` |
| `host` | `host:<hostname>:<port>` | `host:app.example.com:443` |
| `environment` | `environment:<name>` | `environment:staging` |
| `release` | `release:<version>` or `release:<environment>/<start of the window>` | `release:2.4` |
| `setting` | `setting:<name>` | `setting:beta-editor` |
| `component` | `component:<name>` | `component:search-service` |
| `feature` | `feature:<name>` | `feature:view-task` |
| `domain_type` | `domain-type:<name>` | `domain-type:task` |
| `property` | `property:<domain type>/<name>` | `property:task/title` |
| `association` | `association:<first type>/<name>/<second type>` | `association:task/belongs-to/project` |
| `state` | `state:<domain type>/<lifecycle>/<name>` | `state:task/status/open` |
| `transition` | `transition:<domain type>/<lifecycle>/<from>><to>` | `transition:task/status/open>completed` |
| `rule` | `rule:<name>` | `rule:completed-task-is-read-only` |
| `screen` | `screen:<name>` | `screen:task-detail` |
| `area` | `area:<name>` | `area:main-menu` |
| `ui_state` | `ui-state:<screen or area>/<name>` | `ui-state:task-detail/open-task` |
| `control` | `control:<screen or area>/<control type>/<name>` | `control:task-detail/textbox/title` |
| `action` | `action:<name>` | `action:rename-task` |
| `operation` | `operation:<name>` | `operation:update-task` |
| `outcome` | `outcome:<operation>/<name>` | `outcome:close-task/refused` |
| `event` | `event:<name>` | `event:notification-created` |
| `endpoint` | `endpoint:<site>/<protocol>/<method><route>` | `endpoint:app/http/PATCH/api/tasks/{}` |
| `contract` | `contract:<version>/<name>` or `contract:<endpoint or event>/<operation>/<part>` | `contract:v2/update-task-input` |
| `field` | `field:<contract>/<place>/<path>` | `field:update-task-input/body/title` |
| `sign_in` | `sign-in:<name>` | `sign-in:bearer-token` |
| `workflow` | `workflow:<name>` | `workflow:complete-a-task` |
| `step` | `step:<workflow>/<name>` | `step:complete-a-task/confirm` |
| `role` | `role:<name>` | `role:member` |
| `permission` | `permission:<role>/<operation>/<effect>/<reach>/<limit>` | `permission:member/close-task/allow/own` |

In an endpoint, `{}` stands for one variable segment and `{*}` for one or more. A part that is not known yet is written as `?`.

### Application and deployment

#### `application`: Application

The product or system that is described. Hostnames do not define an application. Key: `application:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `turn` | `int` | default `0` | yes | For programs that write at the same time. Each raises it at the beginning of its transaction, so that of two overlapping transactions only one is carried out. |

Also: `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `recorded_at`.

#### `site`: Site

A separately addressed part of the application, such as the public site, the admin site or an API. One site can run on different hosts in different environments. Key: `site:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `purpose` | `string` | optional | by revision | What this part is for. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `host`: Host

A network location. It belongs to no application, because one host can serve several. Key: `host:<hostname>:<port>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `hostname` | `string` | **required** | never | Hostname or IP address. Stored in lowercase. |
| `port` | `int` | **required** | never | Port. From 0 to 65535. |

Also: `key`, `aliases`, `all_keys`, `name`, `description`, `recorded_at`.

#### `environment`: Environment

A named deployment of the application, such as staging or production. Key: `environment:<name>`.

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `recorded_at`.

#### `release`: Release

A version of the application. If the version is unknown, a release window stands in for it: the period in one environment in which no change was noticed. Key: `release:<version>` or `release:<environment>/<start of the window>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `version` | `string` | optional | corrects the key | The version. Leave it out as long as it is unknown. Letters, digits, and `.` `_` `+` `-`. |
| `environment` | `record<environment>` | optional | corrects the key | The environment of a release window. |
| `window_start` | `datetime` | optional | corrects the key | When the release window began. A release has a version, or an environment and the start of its window. |
| `window_end` | `datetime` | optional | yes | When a change was noticed. Not before `window_start`. |

Also: `application`, `key`, `aliases`, `all_keys`, `name`, `description`, `recorded_at`.

#### `setting`: Setting

A named switch that changes how the application behaves, such as a feature flag or client type. A switch of one business object is a property of that object instead. Key: `setting:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `meaning` | `string` | optional | by revision | What it changes. |
| `known_values` | `array<string>` | default `[]` | by revision | The values that are known. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `component`: Component

A known frontend, service, integration or processing component. Key: `component:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `purpose` | `string` | optional | by revision | What it does. |
| `external` | `bool` | optional | by revision | true = outside the application, such as a sign-in or payment provider. |
| `hosts` | `array<string>` | default `[]` | by revision | hostname:port at which an external component is reached. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

### Features and domain

#### `feature`: Feature

A named capability with a purpose and the user goal that it serves. A large feature can contain smaller ones (`part_of_feature`). Key: `feature:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `purpose` | `string` | optional | by revision | What the feature is for. |
| `goal` | `string` | optional | by revision | The user goal that it serves. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `domain_type`: Domain type

A type of business object, such as task or project. Key: `domain-type:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `meaning` | `string` | optional | by revision | What counts as one. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `property`: Domain property

A property of a domain type. A further constraint, such as a date that must not lie in the past, is a rule. Key: `property:<domain type>/<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `domain_type` | `record<domain_type>` | **required** | never | The domain type to which it belongs. |
| `meaning` | `string` | optional | by revision | Business meaning. |
| `value_type` | `string` | optional | by revision | Type or allowed values in words, such as text, or 0 read only, 1 read and write. |
| `allowed_values` | `array<string \| number \| bool>` | optional | by revision | The allowed values, if they are a fixed list. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `association`: Domain association

A named relationship between two domain types, in -> out. For containment and ownership, in is the contained or owned type. If a role on one object also reaches the other, it is containment. It is a relation table, `domain_type` → `domain_type`. Key: `association:<first type>/<name>/<second type>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `kind` | `'containment' \| 'ownership' \| 'other'` | **required** | by revision | Containment decides how far a role on an object reaches. |
| `in_role` | `string` | optional | by revision | The role of the first type, such as content. |
| `out_role` | `string` | optional | by revision | The role of the second type, such as container. |
| `cardinality` | `'one to one' \| 'one to many' \| 'many to one' \| 'many to many'` | optional | by revision | Only if it is declared. A few observed examples do not establish it. |
| `meaning` | `string` | optional | by revision | What the association means. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `state`: Domain state

A meaningful state in one lifecycle of a domain type. An object has at most one state in each lifecycle. Key: `state:<domain type>/<lifecycle>/<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `domain_type` | `record<domain_type>` | **required** | never | The domain type to which it belongs. |
| `lifecycle` | `key_name` | **required** | corrects the key | The lifecycle, such as status or approval. |
| `meaning` | `string` | optional | by revision | What the state means. |
| `terminal` | `bool` | optional | by revision | true = nothing follows, as after deletion. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `transition`: Domain transition

A defined change between two states of one lifecycle, or the creation of an object in its first state. Holds the relationships `from_state` and `to_state`. Observed changes are occurrences, not transitions. Key: `transition:<domain type>/<lifecycle>/<from>><to>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `domain_type` | `record<domain_type>` | **required** | never | The domain type to which it belongs. |
| `lifecycle` | `key_name` | **required** | corrects the key | The lifecycle of both states. It is taken from them and has to be given only if neither is a recorded state. |
| `from_state` | `record<state> \| 'nothing' \| 'unknown'` | **required** | by revision | Where it starts. nothing = it creates the object. unknown = a source state exists but is not known. A revision that corrects it changes the key too. |
| `to_state` | `record<state> \| 'unknown'` | **required** | by revision | Where it ends. |
| `meaning` | `string` | optional | by revision | The intended effect. |
| `condition` | `condition` | optional | by revision | When it holds. Nothing here means that no condition is recorded. |
| `condition_note` | `string` | optional | by revision | A condition that does not fit the form. For readers only; it is never compared. |

Also: `application`, `key`, `aliases`, `all_keys`, `name`, `description`, `names`, `revision`, `revisions`, `recorded_at`.

#### `rule`: Business rule

A stated precondition, invariant, lifecycle rule or capability condition. A rule that binds only some roles is the limit of their permissions. Key: `rule:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `statement` | `string` | **required** | by revision | The rule in one sentence. |
| `condition` | `condition` | optional | by revision | When it holds. Nothing here means that no condition is recorded. |
| `condition_note` | `string` | optional | by revision | A condition that does not fit the form. For readers only; it is never compared. |
| `applied` | `'server' \| 'interface' \| 'not seen'` | optional | by revision | Where it was seen to be applied. server only if a response or what was stored showed it. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `names`, `revision`, `revisions`, `recorded_at`.

### Interface

#### `screen`: Screen

A logical presentation surface that can have several UI states and page addresses. Key: `screen:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `purpose` | `string` | optional | by revision | What it presents. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `area`: Area

A part of the interface that appears on several screens, such as a menu, header or shared dialog. Its states, controls and actions are recorded once, here. Key: `area:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `purpose` | `string` | optional | by revision | What it presents. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `ui_state`: UI state

A recognizable configuration of a screen or area. State equality rests on visible controls, conditions and behavior, not on the address. Key: `ui-state:<screen or area>/<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `parent` | `record<screen \| area>` | **required** | never | The screen or area to which it belongs. |
| `recognized_by` | `condition` | optional | by revision | Recognition signals. At least one test concerns the content, because an error page can appear at any address. A test of the page address or response status alone is refused. |
| `recognition_note` | `string` | optional | by revision | A signal that does not fit the form. |
| `meaning` | `string` | optional | by revision | What the state shows. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `names`, `revision`, `revisions`, `recorded_at`.

#### `control`: UI control

An element of one screen or area. Elements shown together whose labels differ are different controls. Key: `control:<screen or area>/<control type>/<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `parent` | `record<screen \| area>` | **required** | never | The screen or area to which it belongs. |
| `control_type` | `key_name` | **required** | corrects the key | button, link, textbox, checkbox, select and so on. |
| `label` | `string` | optional | by revision | The visible label. A part that varies is written as *. |
| `meaning` | `string` | optional | by revision | Visible purpose. |
| `input` | `object` | optional | by revision | Input metadata, such as its name and type. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `action`: UI action

An interaction that a screen or area offers to the user. It can change only local state, and it can have no control. Key: `action:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `meaning` | `string` | optional | by revision | What the user does with it. |
| `inputs` | `array<string>` | default `[]` | by revision | What the user has to provide. |
| `effect` | `string` | optional | by revision | A supported description of its effect. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

### Operations and data

#### `operation`: Logical operation

An application operation with a purpose. It is separate from the endpoints that reach it (`binds_to`) and from single requests. Key: `operation:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `purpose` | `string` | optional | by revision | What the operation does. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `outcome`: Outcome

A distinguishable result of an operation. Key: `outcome:<operation>/<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `operation` | `record<operation>` | **required** | never | The operation whose result it is. |
| `class` | `'success' \| 'invalid input' \| 'not signed in' \| 'refused' \| 'not found' \| 'conflict' \| 'limited' \| 'failed' \| 'other'` | optional | by revision | Only success and refused say something about access. |
| `meaning` | `string` | optional | by revision | What the result means, including anything that a refused request still changed. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `event`: Event

Something the application does or announces without being asked at that moment: a pushed message, an email, a webhook call, a scheduled job. Key: `event:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `meaning` | `string` | optional | by revision | What happened. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `endpoint`: Endpoint

An addressable location of a site: protocol, method and route template. It can accept requests, carry messages or open a screen. Observed URLs stay on the occurrences. Key: `endpoint:<site>/<protocol>/<method><route>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `site` | `record<site>` | **required** | never | The site to which it belongs. |
| `protocol` | `'http' \| 'ws'` | **required** | corrects the key | http or ws, each with or without encryption. |
| `method` | `string` | optional | corrects the key | HTTP method. Leave it out for ws. Stored in uppercase. |
| `route` | `string` | **required** | corrects the key | Route template. {} is one variable segment, {*} one or more. Without the query string. It starts with `/`. |
| `parameter_names` | `array<string>` | default `[]` | yes | Names that sources give to the variable segments. They are not part of the key. |

Also: `application`, `key`, `aliases`, `all_keys`, `name`, `description`, `recorded_at`.

#### `contract`: Contract

An input, output or message structure. A structure used inside several contracts is recorded once, as a shape. A response without content is a contract without fields. Key: `contract:<version>/<name>` or `contract:<endpoint or event>/<operation>/<part>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `version` | `string` | optional | corrects the key | The published version, if several run at once. Letters, digits, and `.` `_` `-`. |
| `at` | `record<endpoint \| event>` | optional | corrects the key | Until it has a name: its endpoint, or its event if there is no endpoint. |
| `for_operation` | `record<operation>` | optional | corrects the key | Until it has a name: the operation, if it belongs to a binding. |
| `part` | `string` | optional | corrects the key | Until it has a name: address, input, message, or the response status. A contract has a name (`slug`), or `at` and `part`. |
| `is_shape` | `bool` | default `false` | by revision | true = a structure that is used inside contracts (`uses_shape`). |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `field`: Contract field

A position in a contract. Which source fills an input field is recorded in `supplies_field`, or in `value_source` if the source is not a record. Key: `field:<contract>/<place>/<path>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `contract` | `record<contract>` | **required** | never | The contract to which it belongs. |
| `place` | `field_place` | **required** | corrects the key | Where it is found. Fields of a shape use body. |
| `path` | `string` | **required** | corrects the key | Path within the place, such as items[].id. A varying name is written as {}. The name of a header is stored in lowercase. |
| `types` | `array<string>` | default `[]` | by revision | Types that were seen or documented. Observed types add up. |
| `meaning` | `string` | optional | by revision | Meaning, if it is more than `field_represents` says. |
| `requirement` | `requirement` | optional | by revision | What the server does without a value. Nothing here means that this is not known. |
| `requirement_by_operation` | `array<{ operation: record<operation>, requirement: requirement }>` | default `[]` | by revision | Only if operations that share the contract differ. |
| `value_source` | `'page address' \| 'browser storage' \| 'generated' \| 'fixed'` | optional | by revision | Where an input value comes from, if the source is not a record. If neither this nor `supplies_field` exists, the source is unknown. `fixed` needs `fixed_value` or `fixed_by_operation`, and the other way round. |
| `address_parameter` | `record<field>` | optional | by revision | For page address: the parameter that holds the value. It can be this field itself. Only with `value_source: 'page address'`. |
| `fixed_value` | `any` | optional | by revision | For fixed: the value. A list if the request repeats the field. |
| `fixed_by_operation` | `array<{ operation: record<operation>, value: any }>` | default `[]` | by revision | Only if operations that share the contract differ. |
| `examples` | `array<any>` | default `[]` | yes | Up to ten values that were sent, while the source is unknown. They need no claim. |
| `is_copy` | `bool` | optional | by revision | true = an output field that holds a copy from an earlier time. |
| `copy_time_field` | `record<field>` | optional | by revision | The field that gives the time of the copy. Only with `is_copy: true`. |

Also: `application`, `key`, `aliases`, `all_keys`, `name`, `description`, `names`, `revision`, `revisions`, `recorded_at`.

#### `sign_in`: Sign-in method

A way for a request to show who it comes from. Access without signing in is a method of its own. Key: `sign-in:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `meaning` | `string` | optional | by revision | How it works. |
| `carried_in` | `string` | optional | by revision | Where the request carries it, such as Authorization header, or nothing is sent. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

### Processes and access

#### `workflow`: Workflow

A user or business goal with steps, branches and completion conditions. Key: `workflow:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `goal` | `string` | optional | by revision | What is to be achieved. |
| `completion` | `string` | optional | by revision | When it is complete. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `step`: Workflow step

One step of a workflow. Who performs it is recorded in `step_role`, the order in `step_transition`. Key: `step:<workflow>/<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `workflow` | `record<workflow>` | **required** | never | The workflow to which it belongs. |
| `kind` | `'action' \| 'operation' \| 'wait condition' \| 'event' \| 'completion condition'` | **required** | by revision | What kind of step it is. |
| `meaning` | `string` | optional | by revision | What happens in it. |
| `waits_for` | `'one' \| 'all'` | optional | by revision | For a wait with several `step_waits_for`: whether one is enough or all are needed. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `role`: Role

An actor category that the application recognizes. The name alone does not say what the role `permits`. Key: `role:<name>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `meaning` | `string` | optional | by revision | Who has it. |
| `held_by` | `'every visitor' \| 'every signed-in user'` | optional | by revision | A role that these people hold without a `has_role`. |

Also: `application`, `slug`, `key`, `aliases`, `all_keys`, `name`, `description`, `revision`, `revisions`, `recorded_at`.

#### `permission`: Permission

The expected rule for one role and one operation. Holds the relationships `granted_to` (role) and `permits` (operation). Observed access decisions stay occurrences. Key: `permission:<role>/<operation>/<effect>/<reach>/<limit>`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `role` | `record<role>` | **required** | never | `granted_to`: exactly one role. |
| `operation` | `record<operation>` | **required** | never | `permits`: exactly one operation of the same application. |
| `effect` | `'allow' \| 'none' \| 'block'` | **required** | until accepted | allow: the role makes it possible. none: it does not, but another role can. block: refused, whatever other roles allow. |
| `reach` | `string` | **required** | until accepted | any: every object. within: the object on which the role is held and everything in it. own, others: like within, but only objects that the identity owns, or does not own. own-creator, for example, names the kind of ownership. unknown: not known yet. |
| `limited_by` | `record<rule \| property>` | optional | until accepted | A rule that must also hold, or the property to which the permission is restricted. |

Also: `application`, `key`, `aliases`, `all_keys`, `name`, `description`, `recorded_at`.

### Occurrences

What was recorded: it happened once and is never revised.

#### `exploration_session`: Exploration session

A grouping of observations for one application, context and period. One record for each source and source id of an application.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `source` | `string` | **required** | never | The source that recorded it, such as app_explorer or caido. |
| `source_id` | `string` | optional | only added | The source's own identifier. |
| `context` | `record<observation_context>` | optional | yes | The context in which it began. Each occurrence has its own. |
| `started_at` | `datetime` | optional | yes | Start of the period. |
| `ended_at` | `datetime` | optional | yes | End of the period. Not before `started_at`. |

Also: `application`, `name`, `recorded_at`.

#### `ui_observation`: UI observation

What was rendered at one moment. The states that were recognized are linked with `instance_of`. It can stay unclassified. One record for each source and source id of an application.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `context` | `record<observation_context>` | **required** | if unknown | `in_context`: exactly one. |
| `title` | `string` | optional | only added | Page title or another short label. |
| `address_requested` | `string` | optional | only added | The address that was requested. |
| `address_shown` | `string` | optional | only added | The address that was shown. |
| `unchanged_for` | `duration` | optional | only added | For how long the page had been unchanged. |
| `request_open` | `bool` | optional | only added | Whether a request was open during the last second. Lasting message connections and repeated requests do not count. |
| `at_rest` | `bool` | derived |  | Unchanged for five seconds with no request open. Only such an observation shows that a state lasts or that a control is missing. |

Also: `application`, `source`, `source_id`, `observed_at`, `session`, `recorded_at`.

#### `interaction_occurrence`: Interaction occurrence

One interaction: a UI interaction, one request with its response, or one message. Holds the relationships `in_context`, `in_session`, `hit_endpoint`, `before`, `after` and `altered_from`. It can stay without an endpoint or operation. One record for each source and source id of an application.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `context` | `record<observation_context>` | **required** | if unknown | `in_context`: exactly one. |
| `kind` | `'ui' \| 'network'` | **required** | never | UI interaction or network interaction. |
| `origin` | `'normal' \| 'crawled' \| 'altered' \| 'unknown'` | default `'unknown'` | only added | How it came about. normal: ordinary use. crawled: sent by a crawler. altered: replayed, changed or guessed. unknown counts like altered. |
| `direction` | `'request' \| 'to application' \| 'from application'` | optional | only added | For a network interaction: a request with its response, or a message and its direction. Needed for a network interaction. |
| `summary` | `string` | optional | only added | Short label, such as what was clicked. |
| `method` | `string` | optional | only added | Method that was sent. |
| `url` | `string` | optional | only added | Observed URL with its query string. |
| `status` | `int` | optional | only added | Response status. |
| `path` | `string` | derived |  | Derived from the URL. |
| `endpoint` | `record<endpoint>` | optional | yes | `hit_endpoint`: at most one, only for a network interaction. |
| `endpoint_match` | `string` | optional | yes | The method by which the endpoint was matched. Needed with an endpoint. |
| `before` | `record<ui_observation>` | optional | yes | What was rendered immediately before. |
| `after` | `record<ui_observation>` | optional | yes | What was rendered as the recorded result. |
| `altered_from` | `record<interaction_occurrence>` | optional | yes | The request that was replayed or changed. Only with `origin: 'altered'`. |

Also: `application`, `source`, `source_id`, `observed_at`, `session`, `recorded_at`.

#### `workflow_occurrence`: Workflow occurrence

One recorded run of a workflow. Its parts are linked with `part_of_run`, and it takes its contexts from them. One record for each source and source id of an application.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `object` | `record<object>` | optional | yes | The object that the run is about. It belongs to the environment in which the run was seen. |
| `unresolved` | `string` | optional | yes | What stayed open, such as an outcome that nobody saw. |

Also: `application`, `source`, `source_id`, `name`, `recorded_at`.

#### `artifact`: Artifact

Supporting material, such as a traffic capture, a document or an analyst note. An unavailable artifact stays identified. One record for each reference of an application.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `source` | `string` | **required** | never | The source that supplied it. |
| `artifact_type` | `string` | **required** | never | traffic capture, interface recording, static file, user guide, analyst note and so on. |
| `reference` | `string` | **required** | yes | Where it is found now, such as a path or address. It can be updated if the artifact moves. |
| `version` | `string` | optional | only added | Version of a document, if it names one. |
| `created_at` | `datetime` | optional | only added | When it was created or captured, if known. |
| `availability` | `'available' \| 'unavailable' \| 'unknown'` | default `'unknown'` | yes | Whether it can be inspected now. |

Also: `application`, `name`, `recorded_at`.

### Objects and identities

Particular things and accounts in one environment.

#### `object`: Object

One particular business object, such as one task. It is found by environment, domain type and any reference that it had at that time.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `environment` | `record<environment>` | **required** | never | The environment in which it exists. |
| `domain_type` | `record<domain_type>` | **required** | never | What it is. |
| `references` | `array<object_reference>` | default `[]` | yes | References that the application uses for it. A reference can later belong to another object; both then record their periods. At least one, unless `belongs_to` says to what the object belongs. `within` names another object of the same environment. |
| `reference_values` | `array<string>` | derived |  | For looking objects up. |
| `belongs_to` | `record<object \| identity>` | optional | yes | For an object without a reference of its own, such as the settings of an account: what it belongs to. It belongs to the same environment. |

Also: `application`, `name`, `names`, `recorded_at`.

#### `identity`: Identity

A named account or persona in one environment. Requests without a sign-in belong to an unauthenticated persona. It is distinct from the roles that it holds. One record for each environment and name.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `environment` | `record<environment>` | **required** | never | The environment. |
| `name` | `string` | **required** | yes | Name of the account or persona. |
| `signed_in` | `bool` | default `true` | yes | false = the unauthenticated persona. |
| `references` | `object` | default `{}` | yes | References that the application uses for it, such as { id: "7", username: "alice" }. |

Also: `application`, `recorded_at`.

### Interpretations and scope

Who says what, on what evidence, and what the map is meant to cover.

#### `observation_context`: Observation context

The environment, release, identity and settings in which occurrences were recorded. A value that is not available is stored as unknown.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `application` | `record<application>` | **required** | never | The application. |
| `environment` | `record<environment> \| 'unknown'` | **required** | if unknown | Environment. |
| `release` | `record<release> \| 'unknown'` | **required** | if unknown | Release or release window. A release window belongs to the environment of the context. |
| `identity` | `record<identity> \| 'unknown'` | **required** | if unknown | Who was signed in. A role alone does not stand in for it. It belongs to the environment of the context. |
| `settings` | `'unknown' \| array<setting_value>` | **required** | if unknown | Relevant settings with their values. |

Also: `name`, `distinct_by`, `names`, `recorded_at`.

#### `claim`: Claim

A statement by one source that covers one or more records (`covers`), with its evidence (`supported_by`). Only what a claim covers counts as knowledge about the application.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `basis` | `claim_basis` | **required** | never | observed: applies where it was seen. documented: states its applicability. inferred: applies where its evidence was seen, unless it states otherwise. |
| `source` | `string` | **required** | never | katana, caido, js_analyst, app_explorer, manual, ingestion, or the name of a document. |
| `author` | `string` | **required** | never | Who added it. |
| `standing` | `claim_standing` | default `'candidate'` | `fn::standing_change` | Starts as candidate. Change it with UPDATE claim:x MERGE fn::standing_change(...). |
| `history` | `array<standing_change>` | default `[]` | `fn::standing_change` | Every change of standing. |
| `applicability` | `applicability` | optional | until accepted | For a documented claim, and for an inferred one if an analyst states it. An observed claim has none, because its contexts are those of its evidence. An unknown part can still be filled in after that. |
| `inference_rule` | `string` | optional | until accepted | The approved rule that drew the conclusion, by its name in a mapping scope. Only with the basis `inferred`. |
| `reasoning` | `string` | optional | yes | Why the conclusion follows, if no rule drew it. |
| `missing` | `record \| string` | optional | until accepted | For a statement of absence: what is missing. The claim then covers the record that would have it. Needs `examined`. |
| `examined` | `string` | optional | yes | For a statement of absence: what was examined. |

Also: `application`, `names`, `recorded_at`.

#### `mapping_scope`: Mapping scope

The declared parts of the application, roles, contexts and sources of the mapping effort, the approved inference rules, and the decisions that close gaps. One record for each name of an application.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `name` | `string` | **required** | yes | A short name for people. |
| `features` | `array<record<feature>>` | default `[]` | yes | The features in scope. Empty = all. |
| `roles` | `array<record<role>>` | default `[]` | yes | The roles in scope. Empty = all. |
| `contexts` | `applicability` | optional | yes | The environments, releases, actors and settings in scope. |
| `sources` | `array<string>` | default `[]` | yes | The sources that are used. |
| `included` | `array<record<component \| site>>` | default `[]` | yes | External parts that the scope includes, such as the site of a sign-in provider. |
| `static_files` | `bool` | default `false` | yes | true = scripts, styles, images and fonts are mapped as endpoints too. |
| `inference_rules` | `array<inference_rule>` | default `[]` | yes | Rules that an analyst has approved. If an approval is withdrawn, the active claims of the rule return to candidate. The same happens if the scope is deleted. |
| `decisions` | `array<gap_decision>` | default `[]` | yes | Gaps that an analyst has closed. A decision about the checklist names the `item`, and no other decision does. |

Also: `application`, `names`, `recorded_at`.

#### `mapping_requirement`: Mapping requirement

An addition or exception to the default checklist, with its reason.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `scope` | `record<mapping_scope>` | **required** | never | The scope to which it belongs. |
| `item` | `string` | **required** | yes | The checklist item, such as Workflow. |
| `change` | `'add' \| 'change' \| 'exclude'` | **required** | yes | What it does to the default checklist. |
| `target` | `record` | optional | yes | The feature or other record that is checked. Leave it out if it holds for the whole scope. |
| `needed` | `string` | **required** | yes | The information that is needed. |
| `contexts` | `applicability` | optional | yes | Where it applies. |
| `applicability` | `'applicable' \| 'not applicable' \| 'undetermined'` | default `'applicable'` | yes | Whether the item applies. |
| `reason` | `string` | optional | yes | Needed if the item is excluded or not applicable. |
| `sufficient` | `sufficiency` | optional | yes | When it is met. Needed if the item applies. |

Also: `application`, `names`, `recorded_at`.

#### `merged`: Merged records

Merges one record into another: CREATE merged:[operation:finish, operation:complete_task] merges the first into the second, in one step or not at all. The row stays as the record of the merge, and the claim that both are the same then covers it.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `application` | `record<application>` | derived |  | The application. |
| `into` | `record` | derived |  | The record that was kept. |
| `former` | `array<string>` | derived |  | The keys and aliases that the other record had. For an object or identity, its name or references. |
| `reason` | `string` | optional | yes | Why, if no claim says it, such as a segment of the address that turned out to vary. |
| `part_of` | `record<merged>` | optional | by the merge | Used only while a merge is carried out. |
| `copy` | `bool` | default `false` | by the merge | Used only while a merge is carried out. |
| `done` | `bool` | default `false` | by the merge | true = carried out. Only the merge itself sets it. |

Also: `recorded_at`.

### Assessment

The records of the assessment itself. They stay apart from the description of the application.

#### `probe`: Probe

A record of one check made against the application. It does not schedule or execute anything. Its requests are linked with `made_request`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `question` | `string` | **required** | yes | The question that was asked. |
| `result` | `string` | optional | yes | The result. |
| `made_at` | `datetime` | optional | yes | When the check was made. |
| `made_by` | `string` | optional | yes | Who made it. |

Also: `application`, `name`, `recorded_at`.

#### `lead`: Lead

An unconfirmed suspicion worth following up.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `name` | `string` | **required** | yes | A short name for people. |
| `rationale` | `string` | **required** | yes | Why it is worth following up. |
| `status` | `'open' \| 'confirmed' \| 'dismissed'` | default `'open'` | yes | Its status. |

Also: `application`, `recorded_at`.

#### `finding`: Finding

A confirmed issue. It has at least one `about` and at least one `supported_by`.

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `name` | `string` | **required** | yes | A short name for people. |
| `description` | `string` | optional | yes | What the issue is. |
| `impact` | `string` | **required** | yes | Its impact. |

Also: `application`, `recorded_at`.


## 7. Relationship tables

A relationship runs from `in` to `out`:

```sql
RELATE feature:publish_pages->has_screen->screen:task_detail SET role = 'supporting';
```

Every relationship has these fields: `in` and `out`, which never change; `application`, which the database takes from its two ends; and `recorded_at`. If it names further records in a condition, a list, or an earlier revision, they stand in `names` too. The column "Told apart by" names the values that allow a second relationship between the same two records. For example, one state can lead to another through two different actions.

### Application and domain

| Relationship | From → to | Meaning | Told apart by |
|---|---|---|---|
| `served_by` | `site` → `host` | A site runs on this host in one environment. | `environment` |
| `part_of_feature` | `feature` → `feature` | Places a smaller feature inside a larger one. At most one, without cycles. | at most one for each start |
| `has_screen` | `feature` → `screen` | Every screen that the feature uses, including those that are not entry points. |  |
| `has_action` | `feature` → `action` | Says which feature an action belongs to when several features share a screen. |  |
| `concerns_domain` | `feature` → `domain_type` | The business concepts that a feature concerns. |  |

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `served_by.environment` | `record<environment>` | **required** | never | The environment in which it runs there. |
| `served_by.path` | `string` | optional | by revision | The path below which the site starts on this host, if there is one. |
| `has_screen.role` | `'primary' \| 'supporting' \| 'shared'` | optional | by revision | primary: the feature takes place there. supporting: the screen only leads there or back. shared: many features use it. |

With `revision` and `revisions`: `served_by`, `has_screen`.

### Interface

| Relationship | From → to | Meaning | Told apart by |
|---|---|---|---|
| `opens` | `endpoint` → `screen` or `ui_state` | The address shows this screen when it is opened in a browser. | `condition` |
| `includes_area` | `screen` → `area` | The area appears on this screen. Whatever is recorded for the area holds here too. |  |
| `entry_state` | `feature` → `ui_state` | A state in which the feature can be entered. Its screen is also one of the screens of the feature. |  |
| `control_in_state` | `control` → `ui_state` | How a control appears in a state of the same screen or area. Rests on observations at rest. |  |
| `offers` | `ui_state` or `area` → `action` | The state or area offers this action, under any availability condition. What an area offers is offered on every screen that includes it. | `condition` |
| `uses_control` | `action` → `control` | The control that triggers the action or takes its input. |  |
| `leads_to` | `ui_state`, `area` or `component` → `ui_state` or `component` | One state follows another for one cause. The authoritative record of navigation. The result can be the starting state. | `cause`, `outcome`, `condition` |
| `represents_property` | `control` → `property` | The control shows or takes this property. | `condition` |
| `presents` | `screen` or `ui_state` → `domain_type` or `state` | What the screen or state is understood to represent. |  |
| `invokes` | `action`, `ui_state`, `area` or `event` → `operation` | Performs the operation. A state or area does so when it is loaded or refreshed without a user action. Closeness in time is not enough evidence. | `condition` |

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `opens.new_address` | `record<endpoint>` | optional | by revision | The address to which it changes on the way. |
| `includes_area.usable` | `bool` | optional | by revision | false = it is only visible there, for example behind an open dialog. |
| `includes_area.opening` | `array<{ screen_state: record<ui_state>, area_states: array<record<ui_state>> }>` | default `[]` | by revision | Which states of the area appear with each state of the screen when it opens. A dialog that something has to open first has none. The states belong to this screen and this area. |
| `control_in_state.visible` | `sometimes` | optional | by revision | Whether it is shown. |
| `control_in_state.enabled` | `sometimes` | optional | by revision | Whether it can be used. A read-only input is not enabled. |
| `control_in_state.required` | `sometimes` | optional | by revision | Whether the interface marks it as required. |
| `uses_control.role` | `'trigger' \| 'input' \| 'trigger and input'` | optional | by revision | What the control does for the action. |
| `leads_to.cause` | `record<action \| event> \| 'loading' \| 'elapsed time' \| 'return from component'` | **required** | never | What causes the change. loading: by itself, before the page is at rest. An action must be offered by the start. |
| `leads_to.outcome` | `record<outcome>` | optional | only added | The outcome under which this result applies. |
| `invokes.repeated_every` | `duration` | optional | by revision | The interval, if the page repeats the request regularly. |

With a `condition` and `condition_note`: `opens`, `offers`, `leads_to`, `represents_property`, `invokes`.

With `revision` and `revisions`: `opens`, `includes_area`, `control_in_state`, `offers`, `uses_control`, `leads_to`, `represents_property`, `invokes`.

### Operations and contracts

| Relationship | From → to | Meaning | Told apart by |
|---|---|---|---|
| `exposes_operation` | `feature` → `operation` | The feature uses this operation. |  |
| `binds_to` | `operation` or `event` → `endpoint` | A binding: one way to reach the operation or receive the event. Contracts and sign-in methods can belong to a binding. | `selector` |
| `accepts_contract` | `endpoint` or `binds_to` → `contract` | What the client sends. On an endpoint it holds for every operation there, on a binding only for that one. | `representation` |
| `returns_contract` | `endpoint`, `binds_to` or `event` → `contract` | What the application sends in a response or message. | `recognized_by`, `outcome` |
| `uses_shape` | `field` → `contract` | The value of the field has the structure recorded in this shape. At most one. | at most one for each start |
| `accepts_sign_in` | `endpoint` or `binds_to` → `sign_in` | Any one of these methods is enough. Those of a binding hold instead of those of the endpoint. None recorded means unknown. |  |
| `supplies_field` | `control`, `field`, `sign_in` or `component` → `field` or `sign_in` | Where an input value comes from. A field at the start belongs to an earlier response or message; if it supplies a sign-in method, the credential was issued there. |  |
| `field_represents` | `field` → `property`, `domain_type`, `association`, `state` or `role` | The business meaning of a field. A field that identifies an object represents its domain type. | `condition` |
| `concerns_object` | `operation` → `domain_type` | What the operation does with objects of this type. Lifecycle changes are recorded in `triggers_transition`. |  |
| `triggers_transition` | `outcome` or `event` → `transition` | The outcome or event causes this change. A confirmation in the interface alone does not show it. | `condition` |
| `raises` | `outcome` or `transition` → `event` | Causes the event, such as an accepted submission that sends an email. | `condition` |
| `governed_by` | `feature`, `operation`, `workflow`, `step`, `domain_type`, `property` or `transition` → `rule` | The rule binds everyone here. A rule for some roles only is the limit of their permissions. |  |
| `provided_by` | `operation`, `event` or `site` → `component` | The component provides it. |  |

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `exposes_operation.role` | `'entry' \| 'supporting' \| 'unknown'` | default `'unknown'` | by revision | entry: the operation is an entry surface of the feature. |
| `binds_to.selector` | `condition` | optional | by revision | The condition that identifies this operation if the endpoint serves several. |
| `binds_to.selector_note` | `string` | optional | by revision | A selector that does not fit the form. |
| `binds_to.is_default` | `bool` | default `false` | by revision | true = applies only if no other binding of the endpoint matches. |
| `accepts_contract.representation` | `string` | optional | by revision | Such as application/json. One relationship for each. |
| `returns_contract.recognized_by` | `condition` | optional | by revision | How this result is recognized, such as the response status. |
| `returns_contract.recognition_note` | `string` | optional | by revision | A sign that does not fit the form. |
| `returns_contract.outcome` | `record<outcome>` | optional | only added | On a binding: the outcome of its operation. |
| `supplies_field.transformation` | `string` | optional | by revision | How the value is changed on the way. |
| `supplies_field.outcomes` | `array<record<outcome>>` | default `[]` | by revision | The outcomes whose responses carried it, if the supplying field belongs to a shape. |
| `field_represents.end` | `'in' \| 'out'` | optional | by revision | For an association: the end that the field identifies. Needed for an association, and refused for anything else. |
| `field_represents.within` | `record<field>` | optional | by revision | If the value is unique only inside another object: the field that identifies that object. |
| `concerns_object.effects` | `array<'read' \| 'create' \| 'update' \| 'delete' \| 'link' \| 'unknown'>` | **required** | by revision | One or more. An effect that was not seen is unknown, not absent. At least one. |

With a `condition` and `condition_note`: `field_represents`, `triggers_transition`, `raises`.

With `revision` and `revisions`: `exposes_operation`, `binds_to`, `accepts_contract`, `returns_contract`, `supplies_field`, `field_represents`, `concerns_object`, `triggers_transition`, `raises`.

### Workflows

| Relationship | From → to | Meaning | Told apart by |
|---|---|---|---|
| `realizes` | `workflow` → `feature` | The workflow contributes to this feature. |  |
| `step_performs` | `step` → `action` or `operation` | What the step performs. Wait, event and completion steps can have none. |  |
| `step_role` | `step` → `role` | Who performs the step. |  |
| `step_waits_for` | `step` → `event` or `transition` | What ends the wait. |  |
| `step_transition` | `step` → `step` | The next step, within one workflow. | `condition`, `choice` |

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `step_transition.choice` | `string` | optional | by revision | If a person chooses the branch: the choice in words. |

With a `condition` and `condition_note`: `step_transition`.

With `revision` and `revisions`: `step_transition`.

### People and objects

| Relationship | From → to | Meaning | Told apart by |
|---|---|---|---|
| `has_role` | `identity` → `role` | The identity holds this role. Needs a claim. | `held_on`, `through` |
| `owned_by` | `object` → `identity` | The identity owns the object. An owner that is not an account is an object and is linked with `linked_to`. Needs a claim. | `kind` |
| `linked_to` | `object` → `object` | An example of a domain association, in the same direction. Containment links decide how far a role reaches. Needs a claim. | `association` |

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `has_role.held_on` | `record<object> \| 'application'` | **required** | never | The object on which the role is held, or the whole application. The object belongs to the environment of the identity. |
| `has_role.through` | `record<object>` | optional | only added | The group object through which it comes. It belongs to the environment of the identity. |
| `has_role.periods` | `array<period>` | default `[]` | by revision | When it held, if this has changed. Empty = no change is known. |
| `owned_by.kind` | `string` | **required** | never | The kind of ownership, such as creator, assignee, recipient, or account for the object that stands for the account itself. |
| `owned_by.periods` | `array<period>` | default `[]` | by revision | When it held, if this has changed. Empty = no change is known. |
| `linked_to.association` | `record<association>` | **required** | never | The association of which it is an example. Its two types are those of the two objects. |
| `linked_to.periods` | `array<period>` | default `[]` | by revision | When it held, if this has changed. Empty = no change is known. |

With `revision` and `revisions`: `has_role`, `owned_by`, `linked_to`.

### Evidence

| Relationship | From → to | Meaning | Told apart by |
|---|---|---|---|
| `captured_in` | `ui_observation` or `interaction_occurrence` → `artifact` | The place in the artifact where the occurrence was captured. | `position`, `part` |
| `instance_of` | `ui_observation`, `interaction_occurrence` or `workflow_occurrence` → `ui_state`, `component`, `action`, `operation`, `event` or `workflow` | Classifies an occurrence. An uncertain match has a candidate claim. |  |
| `resulted_in` | `interaction_occurrence` → `outcome` | The outcome of one operation that the request performed. | `for_object` |
| `involves` | `ui_observation` or `interaction_occurrence` → `object` | The object as it was seen, changed or only named. This is the object observation. | `how`, `copy_of` |
| `correlated_with` | `interaction_occurrence` → `interaction_occurrence` | Two interactions that belong together in some way. It has no direction, so each pair is stored once. It is no cause. | no direction |
| `part_of_run` | `ui_observation` or `interaction_occurrence` → `workflow_occurrence` | The occurrence is part of this run of a workflow. | `step` |
| `covers` | `claim` → any definition (not the application), `object`, `merged`, `instance_of` or a relationship that needs a claim | What the claim is about: a definition, a relationship, an object, or a merge. | `revision` |
| `supported_by` | `claim` or `finding` → `ui_observation`, `interaction_occurrence`, `workflow_occurrence`, `artifact` or `claim` | Evidence. An active claim needs support that reaches an observation or artifact; claims that only support one another do not count. |  |
| `contradicted_by` | `claim` → `ui_observation`, `interaction_occurrence`, `workflow_occurrence`, `artifact` or `claim` | Evidence or another claim that contradicts it. It does not remove support. |  |
| `supersedes` | `claim` → `claim` | From the newer claim to the older one, without cycles. |  |
| `same_as` | any definition (not the application), `object` or `identity` → the same kind | Two records of one kind that may be the same. It stays a candidate until an analyst decides; accepted ones are merged. | no direction |

| Field | Type | Needed | Can change | What it holds |
|---|---|---|---|---|
| `captured_in.position` | `int \| string` | **required** | never | Entry number, line or time inside the artifact. |
| `captured_in.part` | `string` | optional | only added | Which call of a batch. |
| `captured_in.content` | `string \| object` | optional | only added | A copy of the captured material at this position, unmasked, so that it can be read without the artifact. Its form is described below. |
| `instance_of.matched_by` | `string` | optional | yes | The matching method. |
| `resulted_in.for_object` | `record<object>` | optional | only added | If the operation had different results for several objects in one request. |
| `resulted_in.matched_by` | `string` | optional | yes | The matching method. |
| `resulted_in.operation` | `record<operation>` | derived |  | The operation whose result it is. One result for each operation of a request, or for each `for_object`. |
| `involves.how` | `'requested' \| 'returned' \| 'created' \| 'changed' \| 'deleted' \| 'shown'` | **required** | never | One relationship for each way. |
| `involves.copy_of` | `datetime \| 'unknown'` | optional | never | For a copy from an earlier time: when it was made. The state and values count for that time. |
| `involves.states` | `array<record<state>>` | default `[]` | yes | States that were seen. At most one in each lifecycle. |
| `involves.excluded_states` | `array<record<state>>` | default `[]` | yes | States that what was seen rules out. |
| `involves.values` | `object` | optional | yes | Values that were seen, by the name of the property. |
| `involves.no_container` | `array<record<association>>` | default `[]` | yes | Containment associations for which what was seen shows that the object has no container. |
| `correlated_with.how` | `'closeness in time' \| 'shared identifier' \| 'cause reported by the browser'` | **required** | yes | Why they are linked. |
| `part_of_run.step` | `record<step>` | optional | yes | The step that it shows. |
| `covers.values` | `'all' \| array<string>` | default `'all'` | as the claim allows | All values of the record, or the names of those covered. A value for one operation is named like requirement_by_operation/operation:x. Names that this kind of record does not have are refused. |
| `covers.revision` | `int` | default `1` | as the claim allows | The revision of the record to which it refers. It has to exist. |
| `covers.passage` | `string` | optional | as the claim allows | The passage of the document that states them. Needed for a documented claim. |
| `covers.differs` | `object` | optional | as the claim allows | Only if the claim disagrees with the record: the values that it gives, by name and in the same form as in the record. null = it says that there is no such value. |
| `supported_by.added_by` | `string` | optional | never | Who added it. |
| `supported_by.context` | `record<observation_context>` | derived |  | The context of the evidence. |
| `supported_by.observed_at` | `datetime` | derived |  | The time of the evidence. |
| `contradicted_by.added_by` | `string` | optional | never | Who added it. |
| `contradicted_by.note` | `string` | optional | yes | What the contradiction is. |

### Assessment

| Relationship | From → to | Meaning | Told apart by |
|---|---|---|---|
| `made_request` | `probe` → `interaction_occurrence` | The requests that made up the check. |  |
| `about` | `probe`, `lead` or `finding` → any definition (not the application), `object` or `lead` | What the probe, lead or finding is about. |  |
| `arises_from` | `lead` or `finding` → `probe`, `lead`, `ui_observation`, `interaction_occurrence`, `workflow_occurrence` or `claim` | What raised the lead or finding. Separate from the evidence that supports a finding. Without cycles. |  |


### The form of captured content

The views read the values of a request from `captured_in.content`, so its form matters:

| What was captured | Form |
|---|---|
| A request with its response | `{ request: { method, url, headers, body }, response: { status, headers, body } }` |
| A message of a connection that stays open | `{ message: 'sent' or 'received', body }` |
| A page | `{ title, headings, alerts, text, controls }`, as far as it was recorded |
| Anything else, such as an email | Free |

A body can be an object or a text. The views read JSON, form data, and forms in several parts. For any other content, such as XML or a binary message, `values` can hold what was sent, by the place and path of the field in the contract: `{ 'query/page': ['2'], 'body/done': [true] }`. The views then use `values` instead of the query string and body. This also makes them faster for very large bodies.

## 8. Named types

| Type | Form | Meaning |
|---|---|---|
| `key_name` | `string` | The assigned part of a semantic key: lowercase letters, digits and hyphens, or ? if it is not known yet. |
| `claim_basis` | `'observed' \| 'documented' \| 'inferred'` | What a claim rests on. |
| `claim_standing` | `'candidate' \| 'active' \| 'disputed' \| 'superseded' \| 'withdrawn'` | Candidate: proposed, not accepted. Active: accepted. Disputed: contradicted. Superseded: replaced by a newer claim. Withdrawn: wrong or recorded in error. |
| `comparison` | `'is' \| 'is not' \| 'contains' \| 'is present' \| 'is absent' \| 'is less than' \| 'is more than'` | How a test of a condition compares. |
| `condition_subject` | `record<field \| outcome \| state \| property \| association \| role \| setting \| screen \| control> \| 'response status' \| 'page address' \| 'visible text'` | What a test of a condition looks at. |
| `condition_value` | `string \| number \| bool \| null \| record<endpoint \| field \| outcome \| state \| property \| association \| role \| setting \| screen \| control>` | A fixed value or another record. A property stands for the value that it had before the request. |
| `condition_test` | `{ subject: condition_subject, comparison: comparison, value: option<condition_value \| array<condition_value>> }` | One test. A test for presence or absence has no value. |
| `condition` | `array<condition_test>` | A list of tests that must all hold. What does not fit this form is kept in the note beside it. |
| `setting_value` | `{ setting: record<setting>, value: string }` | One setting with the value that it had. |
| `setting_values` | `{ setting: record<setting>, values: 'unknown' \| array<string> }` | One setting with the values for which a statement holds. |
| `applicability` | `{ environment: 'all' \| 'unknown' \| array<record<environment>>, release: 'all' \| 'unknown' \| array<record<release>>, actor: 'all' \| 'unknown' \| array<record<role \| identity>>, settings: 'all' \| 'unknown' \| array<setting_values> }` | Where a statement holds, in four dimensions. Each is all, unknown, or a list. |
| `period` | `{ from: option<datetime>, until: option<datetime> }` | When something held. No start: it held when it was first seen. No end: it still held when it was last seen. |
| `revision_entry` | `{ number: int, values: object, why: option<string>, by: option<string>, at: option<datetime>, correction: bool }` | One revision: the values that differed in it. A value that is null no longer exists in it. correction = the map was wrong, not the application changed. |
| `author` | `{ source: string, name: string }` | Who did something. An analyst is a named person with the source manual. |
| `standing_change` | `{ from: claim_standing, to: claim_standing, reason: string, by: author, at: datetime }` | One change of the standing of a claim. |
| `sometimes` | `'yes' \| 'no' \| 'sometimes'` | sometimes = it varied within one release, for example between two people. |
| `requirement` | `'required' \| 'accepted when left out' \| 'accepted when empty' \| 'accepted when left out or empty'` | What the server does with an input field without a value. Only a refusal for this reason shows that it is required. |
| `field_place` | `'host' \| 'path' \| 'query' \| 'header' \| 'cookie' \| 'body' \| 'message'` | Where a contract field is found. |
| `object_reference` | `{ value: string, within: option<record<object>>, from: option<datetime>, until: option<datetime> }` | A reference that the application uses for an object, the object inside which it is unique if it needs one, and when it was theirs. |
| `gap_kind` | `'unexplained address' \| 'unplaced operation' \| 'no known way in' \| 'untried controls' \| 'unsettled state' \| 'unknown result' \| 'unknown value source' \| 'untested requirement' \| 'unclassified occurrence' \| 'unknown access' \| 'missing role' \| 'waiting for review' \| 'conflict' \| 'unsupported statement' \| 'checklist item not met'` | The kinds of gap of section 9. All but the last two are found from the map alone. |
| `gap_decision` | `{ gap: gap_kind, records: array<record>, item: option<string>, reason: string, by: author, at: datetime }` | The decision of an analyst that closes one gap. It names every record that the gap names, as list_mapping_gaps returns them, and the item if the gap is an item of the checklist. |
| `checked_records` | `'target' \| 'screen' \| 'action' \| 'operation' \| 'operation that concerns a domain type' \| 'operation that changes data' \| 'outcome' \| 'endpoint' \| 'input field'` | What a mapping requirement looks at: the target itself, or the records of this kind that belong to it. |
| `sufficiency` | `{ for_each: checked_records, relationship: string, basis: array<claim_basis>, roles: option<array<record<role>>>, exceptions: option<array<record>> }` | When a requirement is met: for each of these records, an active claim with one of these bases covers this relationship. relationship is the name of a relationship table, or permission. With roles, each record needs it for each of these roles. |
| `inference_rule` | `{ name: string, concludes: string, approved_by: string, approved_at: datetime, withdrawn_at: option<datetime> }` | What a rule concludes and from what evidence, with its approval by an analyst. |

A condition is written like this. The operation `complete-task` of the example map is recognized by the value of one field:

```sql
SELECT VALUE selector FROM ONLY binds_to:e3;
-- [{ subject: field:input_done, comparison: 'is', value: true }]
```

A limited applicability is written like this. The statement holds in one release and for one role, whatever the environment and settings are:

```sql
RETURN { environment: 'all', release: [release:r24], actor: [role:project_admin], settings: 'all' };
```

## 9. Read views

A view answers one kind of question about the map. It only reads: it never visits the application and changes nothing.

| Question | View |
|---|---|
| What is recorded under this name, or of this kind? | [`search_map`](#search_map) |
| What belongs to a feature, and what is missing? | [`describe_feature`](#describe_feature) |
| What does a page show, and what can be done there? | [`describe_state`](#describe_state) |
| How is an operation sent, and what does it do? | [`describe_operation`](#describe_operation) |
| What is known about a business concept, or about one object? | [`describe_domain_type`](#describe_domain_type) |
| How does a process run, and how did its recorded runs end? | [`describe_workflow`](#describe_workflow) |
| May this person do this to this object, and what was observed? | [`check_access`](#check_access) |
| What does this address or request do? | [`trace_endpoint`](#trace_endpoint) |
| How does one get to this page? | [`find_route`](#find_route) |
| Who says so, on what evidence, and where does it hold? | [`explain_claim`](#explain_claim) |
| What exactly was captured? | [`show_evidence`](#show_evidence) |
| What does the map not know yet? | [`list_mapping_gaps`](#list_mapping_gaps) |
| Which hosts, reached endpoints, refused objects, and operations without a caller are there? | [The four lists](#the-four-lists) |
| Does anything in the map break a rule? | [`check_map`](#check_map) |

### How to ask

```sql
RETURN fn::check_access('bob', 'complete-task', 'task 1', { context: { release: '2.4' }, parts: ['decided_by', 'observed'] });
```

**Naming a record.** A view accepts a record identifier, a semantic key, an alias, the assigned part of a key, or the name that a view shows, such as `task 1 "Pay invoice" (staging)`. An object is named by its domain type and reference: `task 1`. If a name fits several records, the view lists them and does not choose.

**The request** is always the last argument, and all of it is optional:

| Field | Meaning |
|---|---|
| `scope` | The mapping scope, by record or name. Needed only if the database holds several applications, or if an application has several scopes. |
| `context` | `{ environment, release, actor, settings }`. Name only what matters for the question. `actor` is an identity or a role. `settings` is written like `{ 'beta-editor': 'on' }`. |
| `parts` | The parts of the answer that are needed. Without it, the view returns all of them. |
| `records` | The most entries in each list: 25 if not given, 100 at most |
| `continue` | What an earlier answer gave under `more`, to get the rest of its lists. Such an answer holds only these lists. |

`find_route` and `show_evidence` accept a few more fields. An unknown field, part, or kind is refused, never ignored.

**What the view fills in.** An object, identity, host, or captured request belongs to one environment, so the view uses that environment. If the environment is known but no release is named, it uses the release that was seen there last, or for a captured request the one that ran at that time. The answer says so under `context.taken_from`.

**The examples** below are real answers about the example map. SurrealDB returns the fields of an object in alphabetical order. Here the most important ones come first.

**From a program**, use `run('fn::check_access', ['bob', 'complete-task', 'task 1'])` of the SDK, or write the values into the text of the query. If the values are sent as variables, SurrealDB compiles the view again for every new value, which can take up to 0.3 seconds.

### What every answer contains

| Field | Meaning |
|---|---|
| `view` | The name of the view |
| `problem`, `alternatives` | The question could not be answered as asked, and what it could mean instead |
| `context` | The context that was used. `taken_from` says what the view filled in, and `left_out` what the question left open. |
| `record`, `id`, `name` | The record that the answer is about: its key or shown name, its record identifier, and its name. Its recorded values follow, such as `purpose`. |
| `nothing_recorded` | The values and parts for which the map holds nothing |
| `not_accepted` | Entries that are only proposed. They have the same form as in the list to which they belong, but are kept apart from knowledge. |
| `for_other_contexts` | How many records were left out because they hold only elsewhere |
| `more` | For each list that was cut: `from`, `total`, and `list`, which marks the state of the list. Pass all of `more` back as `continue`. |
| `changed_since` | The map changed since the first request, so entries can be missing or repeated in the named lists. |
| `limited` | A limit that the view applied, such as the maximum for `records` |

Parts without content are left out and named in `nothing_recorded`.

### How a statement is shown

Every entry that says something about the application carries the fields of the next table. An entry that stands for a record also has its `record`, `id`, and `name`, and the values that are recorded for it, under the names of chapters 6 and 7, such as `purpose`, `meaning`, `label`, or `statement`. The sections below name only what comes on top of that.

| Field | Meaning |
|---|---|
| `status` | See the next table |
| `basis` | `observed`, `documented`, or `inferred`: the strongest accepted basis |
| `claims`, `more_claims` | Up to three claims that support it, and how many others there are |
| `note` | What else matters for the status, such as an unknown release |
| `seen_only_with` | The question named no release, and this was seen only with these ones. |
| `both_sides` | For a disputed statement: each claim with `claim`, `basis`, `says`, and `against` |
| `values_elsewhere` | Values of the same record that hold only in other contexts, by name: `{ value, where }` |
| `elsewhere` | The same relationship under another condition that was seen only elsewhere: `{ condition, where }` |

| Status | Meaning |
|---|---|
| `known` | An active claim covers it, and it holds in the requested context. |
| `possibly applicable` | It is accepted, but it is not certain that it holds in this context. `note` or `where` says why. |
| `disputed` | Accepted claims contradict each other. |
| `candidate, not accepted` | It is only proposed. |
| `absent in this context` | A claim states that it does not exist here. |
| `other context` | It is accepted, but only for other contexts. Only the record that was asked about can have this status, because others are left out. |
| `no claim supports it` | It is recorded, but nothing says why. |
| `known, but disputed: types` | It is known except for these values. |
| `known, but without an accepted claim: purpose` | Nobody has accepted a claim that states these values. |

In a list of plain names, a status other than `known` follows in brackets.

If a value depends on something that the question left open, it is shown as `{ either: [{ value, where }] }`. The value `unknown` means that nothing is recorded. It never means no, none, or absent.

Several views have these two parts:

| Part | Each entry |
|---|---|
| `gaps` | A gap in the form that [`list_mapping_gaps`](#list_mapping_gaps) returns |
| `notes` | What an assessment or a claim says about it: `kind` (probe, lead, finding, or stated absence), `id`, `name`, `about`, `text`, and `status`. A stated absence also has `examined`, `basis`, and `applies`. |

### search_map

Finds records by a text, by kind, or by what they are linked to. Start here when no key is known.

`fn::search_map(text, kinds, related, request)`: at least a text or a kind is needed. `kinds` is one table name or a list. `related` limits the results to what is linked directly to this record.

It compares the text with keys, aliases, names, references, labels, and values, and then its words with purposes and meanings. It does not look into captured content. `show_evidence` does that.

| Part | What it holds |
|---|---|
| `searched_for`, `kinds`, `related_to` | The question, as it was understood |
| `note` | Shown if nothing was found |
| `results` | The records, best matches first |

| Field of a result | Meaning |
|---|---|
| `record`, `id`, `kind`, `name` | What was found. `kind` is the table. |
| `matched` | Why it was found. The whole text was its `record id`, `key`, `alias`, `reference`, or `name`; or it was found in its `name or key`, `alias`, `host`, `statement`, `a value of this field`, `a value in another revision`, or `purpose or meaning`. |
| `parent`, `environment` | To what it belongs |
| `purpose`, `goal`, `meaning`, `text` | What it is about |
| `hosts`, `effects` | For a site: its hosts. For an operation: what it does to each domain type. |
| `result`, `requests`, `checked_by` | For a probe: its result and the number of its requests. For a lead: the probes about it, with `probe`, `question`, and `result`. |
| `perhaps_the_same_as` | Records that are proposed to be the same |
| `linked_to`, `notes` | Only for a kind that no other view describes, such as a role or a control, if it matched exactly: the names of the linked records by relationship or kind |

Records of such a kind are also shown with their recorded values.

**Example.** Which operations have something to do with approval?

```sql
RETURN fn::search_map('approve', 'operation');
```

```js
{
  view: 'search_map', searched_for: 'approve', kinds: ['operation'],
  results: [
    {
      record: 'operation:approve-page', id: 'operation:approve_page', kind: 'operation', name: 'Approve page',
      matched: 'name or key', effects: { "domain-type:page": ['update'] }, status: 'known', basis: 'inferred',
      claims: ['claim:m_page']
    }
  ],
  context: { left_out: ['environment', 'release', 'actor', 'settings'] }
}
```

### describe_feature

`fn::describe_feature(feature, request)`

| Part | What it holds |
|---|---|
| `part_of`, `contains` | The larger feature, and the smaller ones |
| `domain` | Domain types, with the names of their `properties` and `associations` |
| `entry_states`, `entry_operations` | Where the feature can be entered |
| `screens` | `screen`, `name`, `purpose`, `role`, `addresses`, `states`, and `areas` |
| `actions` | See the next table |
| `operations` | The operation with its `role` in the feature, `endpoints`, `outcomes`, and `effects` (`on`, `effects`) |
| `changes_without_action` | Changes from one state to another that no user action causes: `from`, `to`, `cause`, `cause_kind`, `outcome`, `condition` |
| `rules` | Rules of the feature and of its operations, with what each one `governs` |
| `permissions` | `operation`, `role`, `effect`, `reach`, `limited_by` with its text in `limit`, and `inferred_only_from`: the other operations from whose requests it was inferred |
| `workflows` | The processes that contribute to the feature |
| `completion` | When the goal is reached |
| `checklist` | `item`, `state`, `why`, for a stored requirement `needed`, and if an analyst closed the gap, the reason in `decision`. The states are `unknown`, `partial`, `sufficient`, `conflicting`, `not applicable`, `excluded`, and `undetermined`. |
| `gaps`, `notes` | See above. They cover everything that belongs to the feature. |

| Field of an action | Meaning |
|---|---|
| `inputs`, `effect` | What the person enters, and what the action does if it calls no operation |
| `offered_in` | The states and areas that offer it, in `at` |
| `controls` | `control`, `label`, and `role` |
| `results` | Where it leads: `from`, `to`, `outcome`, and `condition`. `unknown` if nothing is recorded. |
| `operations` | The operations that it starts |

**Example.** What is needed to understand a feature, and what is still missing?

```sql
RETURN fn::describe_feature('view-task', { parts: ['screens', 'operations', 'checklist'] });
```

```js
{
  view: 'describe_feature', record: 'feature:view-task', id: 'feature:view_task', name: 'View task details',
  checklist: [
    { item: 'Purpose', state: 'sufficient' },
    { item: 'Domain meaning', state: 'sufficient' },
    { item: 'Entry surface', state: 'sufficient' },
    { item: 'Operations', state: 'sufficient' },
    {
      item: 'Contracts', state: 'partial',
      why: '1 of 1 input fields have no known source: field:app/http/GET/api/tasks/{}/address/path/tasks'
    },
    { item: 'Outcomes', state: 'not applicable', why: 'no operation that changes data is recorded' },
    {
      item: 'Access', state: 'unknown',
      why: '4 of 4 pairs of role and operation have no permission: operation:view-task for role:editor, operation:view-task for role:moderator, operation:view-task for role:project-admin, operation:view-task for role:project-reader'
    },
    { item: 'Rules', state: 'unknown', why: 'no rule is recorded, and no decision says that none are known' },
    { item: 'Workflow', state: 'not applicable', why: 'no workflow is recorded for it' }
  ],
  operations: [
    {
      record: 'operation:view-task', role: 'entry', id: 'operation:view_task', name: 'View task',
      effects: [{ on: 'domain-type:task', effects: ['read'], status: 'known' }],
      endpoints: ['endpoint:app/http/GET/api/tasks/{}'], outcomes: ['outcome:view-task/success (success)'],
      status: 'known', basis: 'inferred', claims: ['claim:m_task']
    }
  ],
  purpose: 'Read one task.',
  screens: [
    {
      screen: 'screen:task-detail', role: 'primary', name: 'Task', addresses: ['endpoint:app/http/GET/tasks/{}'],
      areas: ['area:main-menu'], states: ['ui-state:task-detail/completed-task', 'ui-state:task-detail/open-task'],
      status: 'known', basis: 'inferred', claims: ['claim:m_task']
    }
  ],
  status: 'known', basis: 'inferred', claims: ['claim:m_task'], nothing_recorded: ['goal'],
  context: { left_out: ['environment', 'release', 'actor', 'settings'] }
}
```

### describe_state

`fn::describe_state(state, request)`. For a state of an area, the answer includes what is recorded for the area as a whole.

| Part | What it holds |
|---|---|
| `recognized_by` | How to recognize the state, in words |
| `belongs_to`, `presents` | Its screen or area, and what it represents |
| `addresses` | The addresses that open it: `endpoint`, `condition`, and `new_address` if the address changes on the way |
| `observations` | How often it was `recorded` in this context, `recorded_in_other_contexts`, `last_seen`, `seen_at_rest`, `longest_unchanged`, and `examples` |
| `controls` | `control`, `label`, `type`, `visible`, `enabled`, and `required`. For a control that was only sometimes visible, `shown_in` says in how many observations. |
| `actions` | As for `describe_feature` |
| `next_states` | Changes that start here, in the form of `changes_without_action`. `controls_that_appear` and `controls_that_disappear` name the controls that one state always has and the other never. |
| `loads` | Operations that start when the state is loaded, with `repeated_every` if the page repeats the request |
| `areas` | The areas of the screen: `area`, `appears_as` (its states when this state opens), `usable`, and its own `actions`, `loads`, and `next_states` |
| `gaps`, `notes` | See above |

**Example.** What can be done on this page, and what happens then?

```sql
RETURN fn::describe_state('open-task', { parts: ['addresses', 'controls', 'next_states'] });
```

```js
{
  view: 'describe_state', record: 'ui-state:task-detail/open-task', id: 'ui_state:open_task', name: 'Open task',
  addresses: [
    { endpoint: 'endpoint:app/http/GET/tasks/{}', status: 'known', basis: 'observed', claims: ['claim:o_page'] }
  ],
  controls: [
    {
      control: 'control:task-detail/button/complete', label: 'Complete task', type: 'button', enabled: 'yes',
      visible: 'yes', status: 'known', basis: 'observed', claims: ['claim:o_open']
    },
    {
      control: 'control:task-detail/textbox/title', label: 'Title', type: 'textbox', enabled: 'yes', visible: 'yes',
      status: 'known', basis: 'observed', claims: ['claim:o_open']
    }
  ],
  next_states: [
    {
      outcome: 'outcome:complete-task/success', from: 'ui-state:task-detail/open-task',
      to: 'ui-state:task-detail/completed-task', cause: 'action:complete-task', id: 'leads_to:e1',
      cause_kind: 'action',
      controls_that_disappear: ['control:task-detail/button/complete', 'control:task-detail/textbox/title'],
      status: 'known', basis: 'inferred', claims: ['claim:r_complete']
    }
  ],
  recognized_by: 'visible text contains "Complete task"', status: 'known', basis: 'observed',
  claims: ['claim:o_open'], nothing_recorded: ['meaning'],
  context: { left_out: ['environment', 'release', 'actor', 'settings'] }
}
```

### describe_operation

`fn::describe_operation(operation or event, request)`

| Part | What it holds |
|---|---|
| `effects` | What it does (`effects`) and `on` which domain type |
| `bindings` | See the next table |
| `input_fields` | See the next table. Fields that a selector or a result tests come first. |
| `never_sent_by_this_operation` | Fields of a shared contract that no recorded request of this operation sent |
| `input_note` | Shown if no ordinary request of the operation is recorded |
| `response_fields` | Response fields with a recorded meaning or use |
| `other_response_fields` | The number of the other response fields, by contract |
| `outcomes` | Each outcome with its `class`, what it `triggers` (`transition`) and `raises` (`event`), and the states in which it is `shown_as` |
| `started_by` | What starts it: `by`, `kind`, `outcome`, `condition`, and `repeated_every`. A change that causes it without a user action is included. |
| `features`, `permissions`, `rules` | As for `describe_feature` |
| `occurrences` | How often it was `recorded` in this context, `recorded_in_other_contexts`, `last_seen`, `examples`, and `by` whom: `actor`, `origin`, `outcome`, and `times` |
| `gaps`, `notes` | See above |

| Field of a binding | Meaning |
|---|---|
| `endpoint`, `site`, `hosts`, `sign_in` | The address, where it is served, and the accepted sign-in methods |
| `selector`, `is_default` | How a request of this operation is recognized |
| `accepts` | The contracts of the request: `contract`, `representation`, and `shared_by_every_operation_here` |
| `results` | The contracts of the response: `contract`, `recognized_by`, and `outcome` |

| Field of an input or response field | Meaning |
|---|---|
| `field`, `id`, `at`, `types` | The field, its place and path, and its types |
| `types_seen`, `types_elsewhere` | Each `type` with `where` it was seen, if this differs between contexts |
| `represents` | What it means: `record`, and if needed `end`, `role`, `within`, and `condition` |
| `requirement` | What the server does without a value |
| `tested_by_selector` | The map recognizes the operation by this field. Its presence says nothing about whether the server requires it. |
| `value_source`, `address_parameter`, `supplied_by` | Where the value comes from. `supplied_by` gives `from`, `outcomes`, and `transformation`. |
| `fixed_value`, `examples` | The fixed value, or if the source is unknown, some of the values that were seen |
| `requirement_by_operation`, `fixed_by_operation` | Only in `trace_endpoint`, where no single operation is asked about |
| `sent_in` | In how many of the recorded requests it was sent, if not in all of them |
| `value_used_in`, `shape` | For a response field: what takes its value, and the structure of its value |
| `is_copy`, `copy_time_field` | It holds a copy from an earlier time, and where that time stands. |

For an event, the answer has `bindings` (with the contract that it `carries`), `response_fields`, `other_response_fields`, `raised_by`, `interface_changes` (`from`, `to`, `cause`), `workflow_steps`, `occurrences`, `gaps`, and `notes`.

**Example.** How is an operation sent, and who may use it?

```sql
RETURN fn::describe_operation('complete-task', { parts: ['bindings', 'input_fields', 'permissions'] });
```

```js
{
  view: 'describe_operation', record: 'operation:complete-task', id: 'operation:complete_task', name: 'Complete task',
  bindings: [
    {
      hosts: ['host:app.example.com:443 in environment:staging'], endpoint: 'endpoint:app/http/PATCH/api/tasks/{}',
      site: 'site:app',
      accepts: [
        { contract: 'contract:app/http/PATCH/api/tasks/{}/address', shared_by_every_operation_here: true },
        {
          contract: 'contract:update-task-input', representation: 'application/json',
          shared_by_every_operation_here: true
        }
      ],
      results: [{ contract: 'contract:task', recognized_by: 'response status is 200' }],
      selector: 'field:update-task-input/body/done is true', sign_in: [], status: 'known', basis: 'inferred',
      claims: ['claim:m_task']
    }
  ],
  input_fields: [
    {
      field: 'field:update-task-input/body/done', at: 'body/done', id: 'field:input_done',
      requirement: 'accepted when left out', tested_by_selector: true, types: ['boolean'], value_source: 'unknown',
      status: 'known', basis: 'observed'
    },
    {
      field: 'field:update-task-input/body/title', at: 'body/title', id: 'field:input_title',
      represents: [{ record: 'property:task/title' }], requirement: 'accepted when left out',
      sent_in: '0 of 1 recorded requests',
      supplied_by: [
        { from: 'control:task-detail/textbox/title', status: 'known', basis: 'inferred', claims: ['claim:r_title'] }
      ],
      types: ['string'], value_source: 'another field or control', status: 'known', basis: 'observed'
    },
    {
      field: 'field:app/http/PATCH/api/tasks/{}/address/path/tasks', at: 'path/tasks', id: 'field:update_task_id',
      represents: [{ record: 'domain-type:task' }], requirement: 'required', types: ['integer'],
      value_source: 'unknown', status: 'known', basis: 'observed'
    }
  ],
  permissions: [
    {
      record: 'permission:project-admin/complete-task/allow/within', role: 'role:project-admin', effect: 'allow',
      reach: 'within', status: 'known', basis: 'documented', claims: ['claim:d_guide']
    },
    {
      record: 'permission:project-reader/complete-task/none/within', role: 'role:project-reader', effect: 'none',
      reach: 'within', status: 'known', basis: 'documented', claims: ['claim:d_guide']
    }
  ],
  status: 'known', basis: 'inferred', claims: ['claim:m_task'], nothing_recorded: ['purpose'],
  context: { left_out: ['environment', 'release', 'actor', 'settings'] }
}
```

### describe_domain_type

`fn::describe_domain_type(domain type or object, request)`

For a domain type:

| Part | What it holds |
|---|---|
| `identified_by` | Fields that identify an object of this type |
| `properties` | Each property with the `controls` and `fields` that represent it, and its `rules` |
| `associations` | `in`, `out`, `kind`, `cardinality`, `in_role`, `out_role`, and the `fields` that name one end (`field`, `names`) |
| `lifecycles` | For each `lifecycle` its `states` and its `transitions`: `from_state`, `to_state`, `triggered_by` (`trigger`), `raises`, and `rules` |
| `operations`, `rules`, `shown_in` | What works on it, what governs it, and where it is shown |
| `objects`, `objects_in_other_environments` | The recorded objects, and how many others there are elsewhere |
| `gaps`, `notes` | See above |

For an object, the answer begins with its `type`, `environment`, `references`, `belongs_to`, and `deleted_at`. Then follow:

| Part | What it holds |
|---|---|
| `states` | By lifecycle, the last known `state`, and either `seen_at` or, if it follows from a request, `since` and `changed_by` |
| `states_over_time` | All changes in order, in the same form. A `note` marks a change that no recorded request explains. |
| `states_ruled_out` | States that a later observation excludes |
| `values` | By property, the last seen `value` and `seen_at` |
| `owners` | Each `identity` with the `kind` of ownership |
| `links` | `from`, `to`, and `association` |
| `roles_held_on_it` | `identity`, `role`, and the group `through` which the role comes |
| `same_reference` | Other objects that had the same `reference`: `object`, `from`, `until` |
| `occurrences` | What involved it, latest first: `occurrence`, `how`, `what`, `by`, `at`, and `copy_made_at` |
| `gaps`, `notes` | See above |

Owners, links, and roles have their periods in `held`, each with `from`, `until`, and, if it ended because something was deleted, `ended_by`. `from_a_copy` marks a state or value that is known only from a copy made earlier.

**Example.** What is known about one object?

```sql
RETURN fn::describe_domain_type('page 4');
```

```js
{
  view: 'describe_domain_type', record: 'page 4 "Opening hours" (staging)', id: 'object:page4', name: 'Opening hours',
  type: 'domain-type:page', environment: 'environment:staging',
  occurrences: [
    {
      at: '2026-12-24T10:20:00.000Z',
      what: 'normal POST https://app.example.com/admin/pages/4/edit, status 302, 2026-12-24 10:20:00 UTC',
      by: 'mona (staging)', how: 'changed', occurrence: 'interaction_occurrence:approve'
    },
    {
      at: '2026-12-24T10:00:00.000Z',
      what: 'normal POST https://app.example.com/admin/pages/4/edit, status 302, 2026-12-24 10:00:00 UTC',
      by: 'erin (staging)', how: 'changed', occurrence: 'interaction_occurrence:submit'
    }
  ],
  references: [{ value: '4' }],
  states: {
    approval: {
      state: 'state:page/approval/approved', occurrence: 'interaction_occurrence:approve',
      seen_at: '2026-12-24T10:20:00.000Z'
    },
    publication: {
      state: 'state:page/publication/live', occurrence: 'interaction_occurrence:approve',
      seen_at: '2026-12-24T10:20:00.000Z'
    }
  },
  states_over_time: [
    {
      lifecycle: 'approval', state: 'state:page/approval/in-progress', changed_by: ['operation:submit-page'],
      occurrence: 'interaction_occurrence:submit', seen_at: '2026-12-24T10:00:00.000Z'
    },
    {
      lifecycle: 'approval', state: 'state:page/approval/approved', changed_by: ['operation:approve-page'],
      occurrence: 'interaction_occurrence:approve', seen_at: '2026-12-24T10:20:00.000Z'
    },
    {
      lifecycle: 'publication', state: 'state:page/publication/live', changed_by: ['operation:approve-page'],
      occurrence: 'interaction_occurrence:approve', seen_at: '2026-12-24T10:20:00.000Z'
    }
  ],
  nothing_recorded: [
    'states_ruled_out', 'values', 'owners', 'links', 'roles_held_on_it', 'same_reference', 'gaps', 'notes'
  ],
  context: {
    environment: 'environment:staging', left_out: ['actor', 'settings'], release: 'release:2.4',
    taken_from: { environment: 'the object', release: 'the last one seen in this environment' }
  }
}
```

### describe_workflow

`fn::describe_workflow(workflow, request)`

| Part | What it holds |
|---|---|
| `features`, `objects`, `rules` | To which features it contributes, which domain types it works on, and what governs it |
| `steps` | In the order in which they can follow each other: `kind`, `performed_by`, `performs`, `waits_for_what` with `waits_for` (`one` or `all`), and `then` (`step`, `condition`, `choice`) |
| `runs` | See the next table |
| `steps_never_seen` | Steps that no recorded run shows, except waits and the completion |
| `gaps`, `notes` | See above |

| Field of a run | Meaning |
|---|---|
| `run`, `id`, `object`, `other_objects` | Which run it is, and what it was about |
| `steps` | `step`, `what`, `by`, `at`, and `occurrence` |
| `ended` | `state` is `complete`, `not complete`, `waiting`, `open`, or `unknown`. `why`, `next`, and `occurrence` explain it. |
| `object_now` | The last known state of the object, by lifecycle. It can have changed after the run. |
| `unresolved` | What the record of the run leaves open |

**Example.** How far did each run of a process get?

```sql
RETURN fn::describe_workflow('publish-page', { parts: ['runs'] });
```

```js
{
  view: 'describe_workflow', record: 'workflow:publish-page', id: 'workflow:publish_page', name: 'Publish a page',
  goal: 'A page is live after a second person approved it.',
  runs: [
    {
      run: 'page 4 "Opening hours" (staging), run 1', object: 'page 4 "Opening hours" (staging)',
      id: 'workflow_occurrence:run1',
      ended: {
        state: 'complete', occurrence: 'interaction_occurrence:approve',
        why: 'state:page/publication/live, seen at 2026-12-24 10:20:00 UTC'
      },
      object_now: {
        approval: 'state:page/approval/approved, seen at 2026-12-24 10:20:00 UTC',
        publication: 'state:page/publication/live, seen at 2026-12-24 10:20:00 UTC'
      },
      steps: [
        {
          step: 'step:publish-page/submit', at: '2026-12-24T10:00:00.000Z',
          what: 'normal POST https://app.example.com/admin/pages/4/edit, status 302, 2026-12-24 10:00:00 UTC',
          by: 'erin (staging)', occurrence: 'interaction_occurrence:submit'
        },
        {
          step: 'step:publish-page/approve', at: '2026-12-24T10:20:00.000Z',
          what: 'normal POST https://app.example.com/admin/pages/4/edit, status 302, 2026-12-24 10:20:00 UTC',
          by: 'mona (staging)', occurrence: 'interaction_occurrence:approve'
        }
      ]
    }
  ],
  status: 'known', basis: 'documented', claims: ['claim:d_guide'], nothing_recorded: ['completion'],
  context: { left_out: ['environment', 'release', 'actor', 'settings'] }
}
```

### check_access

`fn::check_access(identity or role, operation, object, request)`

| Part | What it holds |
|---|---|
| `expected` | `allowed`, `refused`, `unknown`, `disputed`, `no longer there`, `depends on unknown facts`, or `absent: …` |
| `certainty` | Shown if a part of the reasoning is only possible in this context |
| `because` | What is missing, if the result is not known |
| `comparison` | How what was observed fits. It begins with `DIFFERENT` if a request was accepted although a refusal is expected, or the reverse. |
| `decided_by` | The permissions or rules that decide the result, in the form of the next tables |
| `also_considered` | Permissions of the same person that did not decide it |
| `rules` | The rules that govern the operation |
| `related_rules` | Rules that did not take part but may matter, with what they are `attached_to` |
| `for_single_properties` | Permissions that concern only one `property`: `permission`, `effect`, `reach`. They do not take part in the result. |
| `permissions` | Without an object, or for a role: each permission with its `reach`, `limited_by`, `limit`, and `inferred_only_from` |
| `roles_held` | `role`, the object `on` which it is held, and the group `through` which it comes. `held` lists its periods (`from`, `until`, `ended_by`). `not_certain` says why a role may not count. |
| `contained_in` | The objects that contain this one, nearest first. A role held on one of them reaches it. |
| `observed` | What happened when this person tried it: `result`, `outcome`, `origin`, `occurrence`, `at`, other `objects` of the same request, and `expected_then`, which is judged by what held just before that request |
| `other_results` | Results of others with the same roles, and of the same person on other objects, in the same form |
| `not_judged` | How many earlier results were not compared |
| `notes` | See above. They cover the operation, the object, and the permissions or rules that decide the result, so a lead that is already recorded is shown. |

| Field of a permission | Meaning |
|---|---|
| `permission`, `role`, `held_on`, `effect` | The permission, and the objects on which the role is held |
| `limit`, `limit_applies_when`, `limit_holds`, `why` | Its limit, and whether it holds for this object |
| `reach_not_known` | Why it is not known whether the permission reaches this object |

| Field of a rule | Meaning |
|---|---|
| `rule`, `statement`, `applied` | The rule, and where it was seen to apply |
| `holds`, `why` | `yes`, `no`, `not known`, or `cannot be checked`, with the reason |

`made_by_check` in a result names the probe that sent the request: `question` and `result`.

Without an object, or for a role, the answer lists the `permissions` with their reach and gives no single result. An operation that concerns no domain type is judged for the whole application.

**Example.** May Bob complete task 1, and what happened when he tried?

```sql
RETURN fn::check_access('bob', 'complete-task', 'task 1');
```

```js
{
  view: 'check_access', operation: 'operation:complete-task', object: 'task 1 "Pay invoice" (staging)',
  identity: 'bob (staging)', expected: 'refused', comparison: 'DIFFERENT: expected refused, observed allowed',
  contained_in: ['project 1 "Alpha" (staging)'],
  decided_by: [
    {
      permission: 'permission:project-reader/complete-task/none/within', role: 'role:project-reader',
      id: 'permission:reader_complete', effect: 'none', held_on: ['project 1 "Alpha" (staging)'], status: 'known',
      basis: 'documented', claims: ['claim:d_guide']
    }
  ],
  notes: [
    {
      id: 'lead:l1', kind: 'lead', name: 'A reader completes a task',
      text: 'The guide allows it only to an admin of the project, but the application accepted the request.',
      about: 'operation:complete-task', status: 'open'
    },
    {
      id: 'probe:p1', kind: 'probe', name: 'Can a reader of a project complete a task there?',
      text: 'The request was accepted, and the task was completed.',
      about: 'permission:project-reader/complete-task/none/within'
    }
  ],
  observed: [
    {
      outcome: 'outcome:complete-task/success', at: '2026-12-24T11:00:00.000Z', identity: 'bob (staging)',
      result: 'allowed', expected_then: 'refused',
      made_by_check: [
        {
          result: 'The request was accepted, and the task was completed.',
          question: 'Can a reader of a project complete a task there?'
        }
      ],
      objects: ['task 1 "Pay invoice" (staging)'], occurrence: 'interaction_occurrence:replayed', origin: 'altered'
    }
  ],
  roles_held: [
    { role: 'role:project-reader', on: 'project 1 "Alpha" (staging)' },
    { role: 'role:project-admin', on: 'project 2 "Beta" (staging)' }
  ],
  context: {
    environment: 'environment:staging', left_out: ['actor', 'settings'], release: 'release:2.4',
    taken_from: { environment: 'the object', release: 'the last one seen in this environment' }
  }
}
```

### trace_endpoint

Leads from an address or request back to the operation and feature.

`fn::trace_endpoint(what, request)`, where `what` is one of these:

| What | Example |
|---|---|
| An address, with or without a method | `'PATCH https://app.example.com/api/tasks/9'` |
| A request | `{ method, url, headers, body, values }`. A message of an open connection also has `message: 'sent'` or `'received'`. |
| An endpoint | `'endpoint:app/http/PATCH/api/tasks/{}'` |
| A captured request | `interaction_occurrence:complete` |

The answer repeats the `request` or `interaction`, says on which `host` it was looked up, and holds `endpoints`. This is one entry for each endpoint that fits:

| Part | What it holds |
|---|---|
| `site`, `hosts`, `sign_in`, `match` | Where the endpoint is. `match` is shown if the host is not recorded. |
| `opens` | The screens that the address opens: `screen`, `condition`, `new_address` |
| `screen_seen_by`, `page_note` | Who was signed in when the page was seen, and how often |
| `address_parameters` | The variable parts of the address, in the form of input fields |
| `which_operations` | Whether `operations` lists what the request performed, what fits it, or everything at this address |
| `operations` | See the next table |
| `if_the_earlier_value_was_different` | Operations that the request would perform only if it changed something: `operation` and `last_known_values` |
| `features` | `feature`, and through which links it was `found_by` |
| `objects_named` | The objects that the request names. See below. |
| `differences` | How the request differs from the recorded form, such as a field that no recorded request sent |
| `recorded_requests` | Recorded requests with the same address: `with_this_address` is their number, and `latest` lists five (`occurrence`, `by`, `at`, `origin`, `outcome`). |
| `recorded_interactions` | What was recorded at this endpoint: `recorded`, `last_seen`, `examples`, and `by` whom (`identity`, `origin`, `times`) |
| `missing_links` | Which relationships are not recorded, so that the chain to a feature is incomplete |
| `notes` | See above |

| Field of an operation | Meaning |
|---|---|
| `operation`, `purpose`, `meaning`, `selector` | The operation or event, and how it is recognized |
| `certainty` | Shown if it is only possible that the request performs it. The reason follows. |
| `earlier_value` | The last known value with which the selector was compared |
| `started_by`, `offered_in` | What starts it, and where an action is offered |
| `outcomes`, `contracts`, `permissions`, `sign_in`, `workflow_steps` | What belongs to it |

| Field of a named object | Meaning |
|---|---|
| `object`, `id`, `field` | The object, and the field that names it. For a captured request, `how` says how the object was involved instead. |
| `last_known_states`, `deleted_at` | By lifecycle, its last known states, and when it was deleted |
| `has_this_reference_since`, `had_this_reference_until` | The period of its reference, if it did not always have it |
| `same_reference` | Other objects that had this reference: `object`, `from`, `until` |
| `recorded`, `nearest` | For an object that is not recorded. `nearest` names the longest recorded beginning of a path, and to which object it belongs. |

If no endpoint fits, `problem` says so, and `requests_with_the_same_method_and_path` lists what was captured there (`occurrence`, `what`), with their number in `total`. A captured request without an endpoint has `what_it_was` and `objects` instead.

**Example.** What does this request do?

```sql
RETURN fn::trace_endpoint({ method: 'PATCH', url: 'https://app.example.com/api/tasks/9', body: { done: true } }, { parts: ['operations', 'objects_named'] });
```

```js
{
  view: 'trace_endpoint', request: 'PATCH https://app.example.com/api/tasks/9', host: 'app.example.com:443',
  endpoints: [
    {
      hosts: ['host:app.example.com:443 in environment:staging'], record: 'endpoint:app/http/PATCH/api/tasks/{}',
      site: 'site:app', id: 'endpoint:update_task',
      objects_named: [
        {
          field: 'field:app/http/PATCH/api/tasks/{}/address/path/tasks', object: 'task 9 "Write report" (staging)',
          id: 'object:task9',
          last_known_states: { status: 'state:task/status/completed, seen at 2026-12-24 09:05:09 UTC' }
        }
      ],
      operations: [
        {
          operation: 'operation:complete-task',
          contracts: ['contract:app/http/PATCH/api/tasks/{}/address', 'contract:update-task-input', 'contract:task'],
          outcomes: ['outcome:complete-task/success (success)'],
          permissions: [
            {
              record: 'permission:project-admin/complete-task/allow/within', role: 'role:project-admin',
              effect: 'allow', reach: 'within', status: 'known', basis: 'documented', claims: ['claim:d_guide']
            },
            {
              record: 'permission:project-reader/complete-task/none/within', role: 'role:project-reader',
              effect: 'none', reach: 'within', status: 'known', basis: 'documented', claims: ['claim:d_guide']
            }
          ],
          selector: 'field:update-task-input/body/done is true',
          started_by: [
            {
              kind: 'action', by: 'action:complete-task', offered_in: ['ui-state:task-detail/open-task'],
              status: 'known', basis: 'inferred', claims: ['claim:r_complete']
            }
          ],
          status: 'known', basis: 'inferred', claims: ['claim:m_task']
        }
      ],
      sign_in: 'unknown', which_operations: 'operations whose selector matches the request', status: 'known',
      basis: 'observed', claims: ['claim:o_update']
    }
  ],
  context: {
    environment: 'environment:staging', left_out: ['actor', 'settings'], release: 'release:2.4',
    taken_from: { environment: 'the host', release: 'the last one seen in this environment' }
  }
}
```

### find_route

`fn::find_route(destination, start, request)`. Both are a state, screen, or feature. Without a start, the view begins where recorded sessions began. The request can also have `steps`, the length of the longest route (10, at most 20), and `routes`, the number of routes of each kind (3, at most 10).

| Part | What it holds |
|---|---|
| `destination`, `starts`, `started_from` | The question, as it was understood |
| `note` | What applies to the whole answer, such as that the start is already the destination |
| `direct_addresses` | Addresses that open the destination: `address`, `method`, `route`, `hosts`, `opens`, `values_to_fill_in` (`at`, `requirement`, `means`), `sign_in`, `condition`, `new_address`, and `otherwise`, which says what opens instead |
| `routes`, `further_routes` | The routes, known ones first, and how many more there are |
| `unconfirmed_routes`, `further_unconfirmed_routes` | Routes with a step that is only proposed or disputed |
| `search` | Shown if the search was cut short, because very many states are linked with each other |

If no route is recorded, these parts show where the map stops:

| Part | What it holds |
|---|---|
| `reachable_states`, `states_that_lead_there` | What can be reached from the start, and from where the destination can be reached |
| `actions_with_unknown_result` | `action` and `in`. Those with the most `words_in_common_with_the_destination` come first. |
| `untried_controls` | `control`, `label`, and `in`, in the same order |
| `gaps` | Screens without a known way in |

| Field of a route | Meaning |
|---|---|
| `class` | `known`: every step holds in the requested context, or all were seen in one. `possible`: not certain for every step. `unconfirmed`: a step is only proposed or disputed. |
| `changes_data_with` | Operations on the way that change data |
| `signs_in_at_step` | The step at which the person signs in |
| `also_from`, `and_from_others` | Other starts from which the same route works |
| `there_on_arrival` | For a destination that is a state of an area: `state`, `appears_when_this_opens`, and `or_instead` |
| `seen_in_one_context` | A context in which every step was seen. Without one, the route is only `possible`. |
| `steps` | See the next table |

| Field of a step | Meaning |
|---|---|
| `at`, `in` | The state in which it starts, and the area if the step belongs to one |
| `cause`, `action` | What causes it, and for a user action its name |
| `automatic` | It happens without a user action. |
| `use`, `fill_in`, `offered_if` | The control to use, the inputs to fill in, and when the action is offered |
| `expected_permissions` | Who may perform the operations of this step, by operation |
| `outcome`, `condition`, `leads_to` | Where it leads, and when |
| `can_also_lead_to` | Where the same cause can lead instead: `state`, `outcome`, `condition`, `status` |
| `recorded`, `recorded_in_other_contexts`, `last_seen`, `evidence` | How often it was seen |

Conditions are returned, not evaluated.

**Example.** How does one get from an open task to a completed one?

```sql
RETURN fn::find_route('completed-task', 'open-task');
```

```js
{
  view: 'find_route', destination: 'ui-state:task-detail/completed-task', starts: ['ui-state:task-detail/open-task'],
  direct_addresses: [
    {
      hosts: ['host:app.example.com:443 in environment:staging'], address: 'endpoint:app/http/GET/tasks/{}',
      method: 'GET', opens: 'screen:task-detail', route: '/tasks/{}', status: 'known', basis: 'observed',
      claims: ['claim:o_page']
    }
  ],
  routes: [
    {
      changes_data_with: ['operation:complete-task'], class: 'known',
      seen_in_one_context: 'environment:staging, release:2.4, bob (staging)',
      steps: [
        {
          action: 'Complete task', outcome: 'outcome:complete-task/success', at: 'ui-state:task-detail/open-task',
          cause: 'action:complete-task',
          expected_permissions: {
            "operation:complete-task": ['role:project-admin: allow, within', 'role:project-reader: none, within']
          },
          leads_to: 'ui-state:task-detail/completed-task', recorded: 2,
          use: ['button "Complete task" (control:task-detail/button/complete)'],
          evidence: ['interaction_occurrence:complete', 'interaction_occurrence:click_complete'],
          last_seen: '2026-12-24T09:05:01.000Z', status: 'known', basis: 'inferred', claims: ['claim:r_complete']
        }
      ]
    }
  ],
  context: { left_out: ['environment', 'release', 'actor', 'settings'] }
}
```

### explain_claim

`fn::explain_claim(claim, record, request)`. With a claim, everything that it says. With a record, every claim about it in short form: `fn::explain_claim(NONE, 'operation:complete-task')`. With both, what the claim says about this record.

| Part | What it holds |
|---|---|
| `claim`, `basis`, `standing`, `source`, `author` | The claim itself |
| `seen_in`, or `applies` | Where it was seen, or the applicability that it states |
| `in_this_context` | Whether it applies in the requested context |
| `missing`, `examined` | For a statement of absence |
| `inference_rule`, `reasoning` | What an inference rests on. The rule is shown with what it `concludes`, and with `approved_by`, `approved_at`, and `withdrawn_at`. |
| `covers` | See the next table |
| `supported_by`, `contradicted_by` | Evidence: `id` and `what` |
| `contradicts`, `supersedes`, `superseded_by` | Other claims |
| `history` | Each change of standing: `from`, `to`, `reason`, `by`, `at` |
| `also_covers`, `pieces_of_evidence` | How many other records and pieces of evidence there are |
| `claims` | For a record: its claims, each with the fields above |

| Field of `covers` | Meaning |
|---|---|
| `record`, `id` | What is covered |
| `values` | `all`, or the names of the values that the claim states |
| `says` | These values in words |
| `the_record_says` | Shown if the claim disagrees with the record: the values of the record |
| `passage` | The passage of the document |
| `revision`, `revisions` | The revision to which the claim refers, and all revisions of the record: `number`, `values`, `why`, `by`, `at`, `correction` |

**Example.** Who says so, and on what evidence?

```sql
RETURN fn::explain_claim('claim:o_due_date');
```

```js
{
  view: 'explain_claim', claim: 'claim:o_due_date', standing: 'active', source: 'caido', author: 'ingestion',
  covers: [
    {
      record: 'field:task/body/dueDate', id: 'field:task_due_date', says: { types: ['date'] },
      the_record_says: { types: ['date-time'] }, values: ['existence', 'types']
    }
  ],
  history: [
    {
      at: '(time)', from: 'candidate', to: 'active', by: { name: 'ingestion', source: 'ingestion' },
      reason: 'imported with its evidence'
    }
  ],
  seen_in: ['bob in staging'],
  supported_by: [
    {
      id: 'interaction_occurrence:view',
      what: 'normal GET https://app.example.com/api/tasks/9, status 200, 2026-12-24 09:00:01 UTC'
    },
    {
      id: 'interaction_occurrence:rename',
      what: 'normal PATCH https://app.example.com/api/tasks/9, status 200, 2026-12-24 09:03:01 UTC'
    }
  ],
  basis: 'observed', context: { left_out: ['environment', 'release', 'actor', 'settings'] }
}
```

### show_evidence

`fn::show_evidence(record, request)` returns what was captured behind any record: a definition, relationship, claim, occurrence, artifact, probe, lead, or finding. The request can also have these fields:

| Field | Meaning |
|---|---|
| `records` | The number of pieces of evidence: 5 if not given, 25 at most |
| `bytes` | The captured content of each piece: 20,000 if not given, 200,000 at most |
| `words` | One text or several. Long content is cut around them. Without it, the view uses what the record tests or names. |

The answer begins with `of`, `total`, and what the record itself says: `question` and `result` of a probe, `rationale` and `status` of a lead, `impact` of a finding, `workflow` and `object` of a run. `checks` lists the probes about it (`check`, `result`). Then follows `evidence`:

| Field | Meaning |
|---|---|
| `id`, `kind`, `what` | What it is |
| `context`, `origin`, `direction`, `session` | Where and how it was recorded |
| `artifact`, `position`, `part`, `availability` | Where it is in the captured files. `part` is one call of a batch. |
| `content` | The captured content |
| `address_requested`, `page_unchanged_for`, `at_rest` | For a page |
| `before`, `after` | For an interaction: the pages around it |
| `correlated_with`, `more_correlated` | Interactions that belong together (`id`, `what`, and `how` this is known), and how many others there are |
| `based_on`, `what_was_changed` | For an altered request: the request that was changed, and every difference between the two |
| `reference`, `version`, `passages`, `note` | For a document |
| `name`, `text`, `result`, `status`, `evidence` | For a claim, probe, or lead that serves as evidence, with what lies behind it |

**Example.** What was changed in this altered request?

```sql
RETURN fn::show_evidence(interaction_occurrence:replayed);
```

```js
{
  view: 'show_evidence', id: 'interaction_occurrence:replayed',
  of: 'altered PATCH https://app.example.com/api/tasks/1, status 200, 2026-12-24 11:00:00 UTC', total: 1,
  evidence: [
    {
      id: 'interaction_occurrence:replayed', kind: 'network interaction',
      what: 'altered PATCH https://app.example.com/api/tasks/1, status 200, 2026-12-24 11:00:00 UTC',
      artifact: '/captures/day-1.jsonl', availability: 'available',
      based_on: {
        id: 'interaction_occurrence:complete', kind: 'network interaction',
        what: 'normal PATCH https://app.example.com/api/tasks/9, status 200, 2026-12-24 09:05:01 UTC',
        artifact: '/captures/day-1.jsonl', availability: 'available',
        content: {
          request: {
            body: { done: true },
            headers: { authorization: 'Bearer eyJ1IjoiYm9iIn0', "content-type": 'application/json' }, method: 'PATCH',
            url: 'https://app.example.com/api/tasks/9'
          },
          response: {
            body: { id: 9, done: true, dueDate: '2026-12-30', project: 2, title: 'Write the report' },
            headers: { "content-type": 'application/json' }, status: 200
          }
        },
        direction: 'request', origin: 'normal', position: 4, context: 'bob in staging with release:2.4'
      },
      content: {
        request: {
          body: { done: true },
          headers: { authorization: 'Bearer eyJ1IjoiYm9iIn0', "content-type": 'application/json' }, method: 'PATCH',
          url: 'https://app.example.com/api/tasks/1'
        },
        response: {
          body: { id: 1, done: true, dueDate: '2027-01-10', project: 1, title: 'Pay invoice' },
          headers: { "content-type": 'application/json' }, status: 200
        }
      },
      direction: 'request', origin: 'altered', position: 5,
      what_was_changed: ['address /api/tasks/1 instead of /api/tasks/9'], context: 'bob in staging with release:2.4'
    }
  ],
  context: {
    environment: 'environment:staging', left_out: ['actor', 'settings'], release: 'release:2.4',
    taken_from: { environment: 'the captured request', release: 'it ran when the request was captured' }
  }
}
```

### list_mapping_gaps

`fn::list_mapping_gaps(record, kind, request)`. Both are optional: without them, the view lists all gaps of the mapping scope.

| Part | What it holds |
|---|---|
| `scope`, `concerning`, `kinds`, `number` | The question, and the number of gaps |
| `gaps` | See the next table |
| `by_kind` | How many there are of each kind |
| `closed_by_decision` | Gaps that a decision closed: `gap`, `record`, `id`, `item`, and `records`, with its `reason`, `by`, and `at` |

Each gap has `gap` (the kind), `record`, `id`, `would_close_it`, and `records`: the records that a decision has to name in order to close it. Some kinds add more:

| Kind | Additional fields |
|---|---|
| `no known way in` | `feature` |
| `untried controls` | `number`, `controls` |
| `unknown result` | `from`, `results`, if it is not known what decides between several results |
| `unknown value source` | `needed_by`: `record` and `why` |
| `untested requirement` | `fields` |
| `unknown access` | `role` |
| `missing role` | `identity` |
| `waiting for review` | `basis`, `covers` |
| `conflict` | `sides`: `claim`, `basis`, `standing`, and `says`: the values that it states, or under `differs` those in which it deviates from the record. `possible` marks a conflict that exists only if both hold in one context. |
| `unsupported statement` | `values`, if only some values have no claim |
| `checklist item not met` | `item`, `state`, `why` |

**Example.** What is not settled about a field?

```sql
RETURN fn::list_mapping_gaps(field:task_due_date);
```

```js
{
  view: 'list_mapping_gaps', scope: 'First round', concerning: 'field:task/body/dueDate', number: 1,
  by_kind: [{ number: 1, gap: 'conflict' }],
  gaps: [
    {
      gap: 'conflict', record: 'claim:o_due_date', id: 'claim:o_due_date', covers: ['field:task/body/dueDate'],
      possible: true, records: ['claim:o_due_date', 'field:task_due_date'],
      sides: [
        { claim: 'claim:o_due_date', says: { types: ['date'] }, basis: 'observed' },
        { claim: 'claim:d_due_date', says: { types: ['date-time'] }, basis: 'documented' }
      ],
      would_close_it: 'the release that each of these statements describes'
    }
  ],
  nothing_recorded: ['closed_by_decision'], context: { left_out: ['environment', 'release', 'actor', 'settings'] }
}
```

### The four lists

| List | What it holds |
|---|---|
| `fn::list_hosts(request)` | `hosts`: `host`, `id`, and what it `serves` (`site`, `environment`, `path`) |
| `fn::list_reached_endpoints(identity, request)` | `endpoints`: `endpoint`, `id`, `requests`, `origins`, `statuses`, `last_seen` |
| `fn::list_refused_objects(identity, request)` | `objects`: `object`, `id`, `operation`, `result`, `requests`, `outcomes`, `origins`, `last_seen` |
| `fn::list_uninvoked_operations(request)` | `operations`: `operation`, `id`, `endpoints`, `recorded` (whether a request of it was seen), and `proposed_callers` |

Each also gives the `number` of its entries. The last three count what was recorded with every release, unless the request names one.

**Example.** Which host serves which site?

```sql
RETURN fn::list_hosts();
```

```js
{
  view: 'list_hosts', number: 1,
  hosts: [
    {
      host: 'host:app.example.com:443', id: 'host:h1',
      serves: [
        {
          site: 'site:admin', environment: 'environment:staging', path: '/admin', status: 'known', basis: 'observed',
          claims: ['claim:o_edit_page']
        },
        {
          site: 'site:app', environment: 'environment:staging', status: 'known', basis: 'observed',
          claims: ['claim:o_page']
        }
      ]
    }
  ],
  context: { left_out: ['environment', 'release', 'actor', 'settings'] }
}
```

**Example.** Which addresses did Bob reach?

```sql
RETURN fn::list_reached_endpoints('bob');
```

```js
{
  view: 'list_reached_endpoints', number: 3, identity: 'bob (staging)',
  endpoints: [
    {
      endpoint: 'endpoint:app/http/GET/api/tasks/{}', id: 'endpoint:get_task', origins: ['normal'], requests: 1,
      statuses: [200], last_seen: '2026-12-24T09:00:01.000Z'
    },
    {
      endpoint: 'endpoint:app/http/GET/tasks/{}', id: 'endpoint:task_page', origins: ['normal'], requests: 1,
      statuses: [200], last_seen: '2026-12-24T09:00:00.000Z'
    },
    {
      endpoint: 'endpoint:app/http/PATCH/api/tasks/{}', id: 'endpoint:update_task', origins: ['altered', 'normal'],
      requests: 3, statuses: [200], last_seen: '2026-12-24T11:00:00.000Z'
    }
  ],
  context: {
    environment: 'environment:staging', left_out: ['actor', 'settings', 'release'],
    taken_from: { environment: 'the identity' }
  }
}
```

**Example.** Which operations are not started from any recorded control?

```sql
RETURN fn::list_uninvoked_operations();
```

```js
{
  view: 'list_uninvoked_operations', number: 2,
  operations: [
    {
      operation: 'operation:approve-page', id: 'operation:approve_page',
      endpoints: ['endpoint:admin/http/POST/pages/{}/edit'], recorded: true
    },
    {
      operation: 'operation:submit-page', id: 'operation:submit_page',
      endpoints: ['endpoint:admin/http/POST/pages/{}/edit'], recorded: true
    }
  ],
  context: { left_out: ['environment', 'release', 'actor', 'settings'] }
}
```

### check_map

`fn::check_map(rule, request)` checks the rules of chapter 5 that only make sense for a whole map. Without a rule, it checks all of them.

| Part | What it holds |
|---|---|
| `rules_checked`, `number` | How many rules were checked, and how many problems were found |
| `problems` | `rule`, `record`, `id`, `problem` in words, and the other records concerned in `with` |
| `by_rule` | `rule`, `means`, and `number` |

**Example.** Does anything in the map contradict a rule?

```sql
RETURN fn::check_map();
```

```js
{ view: 'check_map', number: 0, rules_checked: 51 }
```

## 10. Writing a map

### Order

Each record needs the ones that it names, so this order works:

1. The application, its environments, releases, sites, and hosts
2. Artifacts, identities, contexts, and occurrences, with `captured_in` for the captured content
3. Definitions and the relationships between them
4. What each occurrence shows: `instance_of`, `resulted_in`, and `involves`
5. Claims: `covers`, then `supported_by`, then `fn::standing_change`
6. A mapping scope
7. `fn::check_map()`, to find what contradicts a rule, and `fn::list_mapping_gaps()`, to find what is missing

Write what belongs together in one transaction (`BEGIN` … `COMMIT`). If a statement is refused, nothing of it remains.

### Imports that can be repeated

Build record identifiers from those of the source. A second import then names the same records, and `INSERT IGNORE` skips what exists:

```sql
INSERT IGNORE INTO interaction_occurrence { id: interaction_occurrence:caido_8, context: observation_context:bob, source: 'caido', source_id: '8',
	observed_at: d'2026-12-24T11:05:00Z', kind: 'network', origin: 'normal', direction: 'request',
	method: 'GET', url: 'https://app.example.com/api/tasks/1', status: 200, endpoint: endpoint:get_task, endpoint_match: 'method and route' };
INSERT RELATION IGNORE INTO captured_in { in: interaction_occurrence:caido_8, out: artifact:capture, position: 8, content: {
	request: { method: 'GET', url: 'https://app.example.com/api/tasks/1', headers: { authorization: 'Bearer eyJ1IjoiYm9iIn0' } },
	response: { status: 200, headers: { "content-type": 'application/json' }, body: { id: 1, title: 'Pay invoice', done: true, project: 1 } } } };
INSERT RELATION IGNORE INTO instance_of { in: interaction_occurrence:caido_8, out: operation:view_task };
INSERT RELATION IGNORE INTO resulted_in { in: interaction_occurrence:caido_8, out: outcome:viewed };
INSERT RELATION IGNORE INTO involves { in: interaction_occurrence:caido_8, out: object:task1, how: 'returned', states: [state:task_completed] };
```

If a statement is seen again, add the evidence to the claim that exists. Do not write a second claim of the same source:

```sql
INSERT RELATION IGNORE INTO supported_by { in: claim:o_view, out: interaction_occurrence:caido_8 };
```

Accept a claim only while it is a candidate. A second import then leaves alone what has been decided since:

```sql
UPDATE claim:o_view MERGE fn::standing_change(claim:o_view, 'active', 'imported with its evidence', 'ingestion', 'ingestion') WHERE standing = 'candidate';
```

To reject a claim, withdraw or dispute it. If it is only set back to candidate, the next import can accept it again.

### Facts that become known later

| What became known | What to write |
|---|---|
| The name of a record | `UPDATE operation:x SET slug = 'export-tasks'` |
| A missing value | `UPDATE operation:x SET purpose = '…'`, and a claim that states it |
| The release, person, or settings of a context | `UPDATE observation_context:x SET release = release:r23` |
| Something that is missing in an occurrence | `UPDATE interaction_occurrence:x SET summary = '…'` |
| What an unclassified occurrence shows | Its `endpoint`, `instance_of`, `resulted_in`, and `involves` |
| A part of a relationship, such as the outcome of `leads_to` | `UPDATE leads_to:x SET outcome = outcome:y`, and a claim that states it |
| Another value in another release or environment | A revision with `fn::new_revision`, and a claim with this `revision` |
| Another value in the same context | A claim with `differs`. An analyst settles it. |

### Several programs at the same time

Each transaction works on the map as it was when the transaction began. If two of them change the same record, the one that ends later is refused, and its message ends with `This transaction can be retried`. A single statement is repeated by the server. A transaction has to be repeated by the program.

This does not protect the rules between two records. If one program deletes a session while another adds an observation to it, both succeed, and the observation names a session that is gone. So let the programs take turns. Each begins its transaction by raising the same counter:

```sql
BEGIN;
UPDATE ONLY application:taskapp SET turn += 1 RETURN NONE;
CREATE feature:export SET application = application:taskapp, slug = 'export-tasks', name = 'Export tasks';
COMMIT;
```

Of two transactions that overlap, only one is then carried out. The other one is repeated and sees what the first one wrote. In a program that uses the JavaScript SDK, this function does it:

```js
async function write(statements) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.query(`BEGIN; UPDATE ONLY application:taskapp SET turn += 1 RETURN NONE; ${statements}; COMMIT;`);
    } catch (error) {
      if (attempt === 50 || !error.message.includes('can be retried')) throw error;
      await new Promise(done => setTimeout(done, Math.random() * 20 * attempt));
    }
  }
}
```

Keep these transactions short, because a long one is repeated often. If programs have written without taking turns, call `fn::check_map()`. Its first six rules find what this can leave behind.

If several programs fill in values of one record, name the `values` in `covers`. With `'all'`, a claim also states what another program has added in the meantime.

### Repairing a map

Most of what `check_map` finds is corrected with ordinary statements. A derived value is calculated again by any update of the record, such as `UPDATE ui_state:x SET name = name`.

Two repairs need the rules to be switched off: removing a relationship between a claim and a record that is gone, and correcting a recorded value that names such a record. `OPTION IMPORT;` at the beginning of a query does this for the whole query. Change only what `check_map` names, and then update the record once more without the option, so that the rules check the result:

```sql
OPTION IMPORT; DELETE covers:x;
```

```sql
OPTION IMPORT; UPDATE rule:x SET condition = [{ subject: setting:beta, comparison: 'is', value: 'on' }];
```

```sql
UPDATE rule:x SET name = name;
```

### Merging two records

An importer that cannot tell whether two records are the same keeps both and proposes a `same_as`. After an analyst has accepted it, one statement merges the first record into the second:

```sql
CREATE operation:finish SET application = application:taskapp, slug = 'finish-task', name = 'Finish task';
RELATE operation:finish->same_as:finish->operation:complete_task;
CREATE claim:same SET application = application:taskapp, basis = 'inferred', source = 'manual', author = 'Kim', reasoning = 'The script sends the same request.';
RELATE claim:same->covers->same_as:finish;
RELATE claim:same->supported_by->interaction_occurrence:complete;
UPDATE claim:same MERGE fn::standing_change(claim:same, 'active', 'compared the requests', 'manual', 'Kim');

CREATE merged:[operation:finish, operation:complete_task];
RETURN operation:complete_task.aliases; -- ['operation:finish-task']
```

The merge happens in one step or not at all:

- Everything that named the first record now names the second: relationships, children, conditions, claims, decisions, and occurrences.
- Children and relationships that become equal are merged too. Parts with different names are merged if a `same_as` between them is accepted as well.
- The second record keeps its values and gets the ones that it did not know. A value that differs stays in the claim that stated it, in `differs`.
- The former key and aliases become aliases.
- The row in `merged` stays. The claim that both are the same then covers it.

The merge is refused if the two records contradict each other in a part that cannot be decided, such as their parents. The message names the part, and what to merge first.

An endpoint can be merged into another one without a claim if its route fits the other's route, such as `/tasks/9` and `/tasks/{}`. This is needed when a segment of an address turns out to vary. Give the `reason` in the statement.

Before an importer writes to a record by its identifier, it can ask whether the record was merged into another one:

```sql
SELECT VALUE into FROM merged:[operation:finish, NONE]..=[operation:finish, ..];
```

### Splitting a record

If one record turns out to be two concepts, create the new definitions, classify the occurrences again, and write claims for the new records. Then withdraw the claims of the original. It stays in the map as a record that no claim supports, so earlier decisions can still be understood.

### Scope, requirements, and decisions

The gaps depend on the mapping scope: its features, roles, and contexts. Two kinds of records adjust what counts as complete.

A **mapping requirement** adds an item to the checklist, changes it, or excludes it. This one asks for the sign-in methods of every endpoint:

```sql
CREATE mapping_requirement:sign_in SET scope = mapping_scope:round1, item = 'Sign-in', change = 'add', needed = 'The sign-in methods of every endpoint',
	sufficient = { for_each: 'endpoint', relationship: 'accepts_sign_in', basis: ['observed', 'documented'] };
```

A **decision** closes one gap. It names the kind and all `records` of the gap, as `list_mapping_gaps` returns them:

```sql
UPDATE mapping_scope:round1 SET decisions += { gap: 'no known way in', records: [screen:task_detail, feature:view_task],
	reason: 'The page is only opened from emails.', by: { source: 'manual', name: 'Kim' }, at: time::now() };
```

### Read-only access

A program that only asks questions should not be able to write:

```sql
DEFINE USER map_reader ON DATABASE PASSWORD 'choose-a-password' ROLES VIEWER;
```

A server refuses every write by this user. In the engine that runs inside an SDK, a user with this role could still write through a function that writes. No function of this schema does.

### Moving, archiving, and removing a map

```bash
surreal export --endpoint http://localhost:8000 --username root --password secret --namespace assessment --database map map-backup.surql
```

```bash
surreal import --endpoint http://localhost:8000 --username root --password secret --namespace assessment --database copy map-backup.surql
```

`REMOVE DATABASE map` removes a map with everything in it.

## 11. What the schema decides beyond the specification

The specification leaves some questions open that a database has to answer. This is how the schema answers them. If you would rather have another answer, change it in the place named in the last column.

### Storage

| Question | Answer | Where |
|---|---|---|
| How is a merge carried out? | With the table `merged`, which the specification does not have. The row stays as the record of the merge. | Schema, `merged` and the event `carry_out` |
| Can the context of an occurrence change? | The specification calls it immutable. Here, an unknown part can become known, and a known part never changes. | Schema, event `what_was_seen_stays` |
| Can a part of a relationship be added later? | Yes, if it was not recorded, such as the outcome of `leads_to`. The claims so far then say that this part was unknown to them. | Schema, events `parts_are_fixed` and `values_are_kept` |
| What does a claim state that covers `'all'`? | Every value that the record had when the claim was written. A value that is added later needs a claim that states it. Otherwise the map would attribute it to somebody who never said it. | Schema, event `values_are_kept` |
| What does `'existence'` stand for in `covers.values`? | The record with the parts of its key, except those that were unknown then | Chapter 4 |
| Can an accepted permission get another reach, effect, or limit? | No. Record another permission. | Schema, event `values_are_kept` |
| What happens to a claim that rests on a withdrawn claim? | It stays active until an analyst decides. `check_map` lists it, unless something else supports it. | Schema, function `fn::internal::reaches_evidence` |
| What happens if the approval of an inference rule is withdrawn? | The claims that only this rule had accepted return to candidate. Claims that an analyst accepted stay active. | Schema, event `rule_withdrawn` |
| What can a condition test? | Visible text only with `contains` and `is absent`. A test for presence or absence has no value, except the end (`in` or `out`) for an association between objects of one type. | Schema, function `fn::internal::valid_condition` |
| Where do requests keep their content? | In `captured_in.content`, in the form described in chapter 7, so that views can read it without opening files | Schema, table `captured_in` |

### Views

| Question | Answer |
|---|---|
| Is a record known in a context if a claim gives a different value for it there? | Yes, if the claim covers its existence. The value itself is then shown as disputed, or with where it holds. |
| When is the expected access `disputed`? | Only if settling the dispute could change the result. Otherwise the dispute is only named under `because`. |
| What if a permission has a reach, limit, or period that no accepted claim states? | `check_access` treats it as unknown. |
| What if the question names no mapping scope, but there are several? | `list_mapping_gaps` asks which one is meant. The other views answer without `checklist` and `gaps`, and say so in `limited`. |
| What if a name in the question is not recorded? | The answer has a `problem` and the possible `alternatives`. The call does not fail. |
| When does an item of the checklist count as met by a decision? | Only `Rules`, if the decision says that none are known. For any other item, a decision closes the gap, but the item keeps its state and gives the reason in `decision`. |
| Which gaps does a mapping scope include? | A permission belongs to the features that use its operation, a relationship to those that use one of its ends, and a conflict to those that one of its claims concerns. A record that no feature uses is always included. |
| Which records need a claim? | Every definition, every relationship between definitions or objects, and also environments, releases, and objects. A single value without a claim is listed too. |
| What does a stored requirement say if there is nothing to check? | `unknown` as long as no record of that kind is recorded. `not applicable` if operations are recorded but none of them is of the kind that it names. |
| What did an altered request change? | `show_evidence` lists every difference except headers that a browser or tool adds by itself: `accept` and its variants, `cache-control`, `connection`, `content-length`, `dnt`, `pragma`, `priority`, `upgrade-insecure-requests`, `user-agent`, and `sec-*`. Cookies are compared one by one. |
| What if the start of a route already is the destination? | The answer says so in `note`, and gives the routes from the other starts. |
| What if very many states are linked with each other? | `find_route` stops searching after a limit and says so in `search`. |

## 12. Limits, and changing the views

### Limits

| Limit | Meaning for you |
|---|---|
| The schema does not work before SurrealDB 4.1. | Older versions have no `DEFINE TYPE`. |
| A user of the database sees the whole map. | There are no permissions for single applications or records. Use one database for each assessment. |
| `search_map` does not search captured content. | `show_evidence` with `words` finds a text in the evidence of one record. |
| `find_route` does not evaluate conditions. | It returns them with each step. |
| `find_route` can stop early in a map in which very many states are linked with each other. | It says so in `search`. A nearer start or a smaller `steps` helps. |
| A merge of two records with thousands of links takes seconds. | Usually it takes less than a second. The longest one in the tests moved 213 recorded requests and took 13 seconds. |
| Programs that write at the same moment can break a rule between two records. | Let them take turns, as chapter 10 shows. `check_map` finds what is left behind otherwise. |
| Every write is checked. | Large imports are slower than in a schema without rules. A map with 78,136 rows took 33 seconds to load into a server. |
| If a question names no context, statements about different releases meet in one answer. | An operation that is disputed, and that a claim calls absent in one release, is then shown as `absent in this context`. Name the release to get a clear answer. |

### Changing the schema

A definition can be changed while the database holds data. `DEFINE FIELD OVERWRITE` with a narrower type fails if there are rows, and the message says what to do (`MIGRATE EXISTING ROWS`). Changing a view needs no such step.

A new version of the schema file can be loaded over a filled map. If it has a derived field that the rows do not have yet, this statement calculates it:

```sql
FOR $table IN object::keys($link_fields) { UPDATE type::table($table) SET recorded_at = recorded_at RETURN NONE };
```

### Changing the views

These points cost the most time while the views were written, because most of them give no error message. Each was tried again on SurrealDB 4.1.5.

**Wrong without an error**

- **An optional argument that is left out gets the value of a stored parameter with the same name.** No argument or variable may have the name of a `DEFINE PARAM`. The names in use are `$definitions`, `$claimable_values`, `$statements`, `$link_fields`, `$merge_order`, `$part_of_identity`, `$searchable`, `$gap_kinds`, and `$map_rules`.
- **`DEFINE FUNCTION OVERWRITE` replaces a function of the same name in the other file.** Search both files before you choose a name.
- **What follows a call of a closure is ignored or refused**, such as `.len()` in `$names($list).len()`. Put the call into brackets: `($names($list)).len()`.
- **In a closure that calls an `fn::` function or uses `$this`, a lookup such as `$list[field]` inside a `SELECT` gives `NONE`.** Do the lookup in a statement of the function itself.
- **`<~` finds a record in whatever field it names this one.** `$screen<~ui_state` also gives a state of another screen that names this screen in `recognized_by`. Name the field: `$screen<~(ui_state FIELD parent)`.
- **A field whose name is in a variable cannot be read through a link.** `$record[$name]` gives `NONE`. Read the record first with `SELECT * FROM ONLY $record`.
- **`LET` inside a `FOR` does not reach the next round.** Use `.fold()`.
- **An `UPDATE` of `in` or `out` of a relationship does nothing.** Create another relationship.
- **`ASSERT` of an optional field is skipped while the field has no value.** A rule that demands a value stands on another field or in an event.
- **A `UNIQUE` index over several fields ignores rows in which one of them has no value.** That is why `distinct_by` writes missing values out as text.

**Slow without an error**

- **A function that names a table directly, as in `FROM role`, is compiled again for each request.** Doing this once made `list_mapping_gaps` take 346 instead of 103 milliseconds. Write `FROM type::table('role')`, or follow links. Events and derived tables may name tables.
- **An index is used only if the value is a plain argument or variable**, as in `WHERE slug = $slug`. It is not used for a field of an object (`$request.slug`), for a list (`IN $slugs`), or if the name of the table is an argument.
- **A list that a closure reads is copied each time.** A thousand lookups in a list of 5,000 entries took 66 milliseconds in a closure and 2 in a `SELECT`. For long lists, use `SELECT`, `GROUP BY`, and `SPLIT`.

**Refused only when it runs**

- `$this` in a statement with `GROUP BY`. Put it into a subquery.

## 13. How this was tested

Everything was tried on SurrealDB 4.1.5: in the engine that the JavaScript SDK embeds, and, where the table says so, on the official server as well.

The six maps in these tests describe real behaviour. They were made from recorded traffic and pages of four applications: Vikunja (a task manager, in two releases), Wagtail (a site editor with an approval process), and two small programs written for this purpose, a help desk with a GraphQL interface and a file store with sign-in through another site. The largest has 38,615 rows. A seventh one, with 78,136 rows, was used to test loading, speed, and `check_map`.

| What | How | Result | Server |
|---|---|---|---|
| Rules of the database | 407 statements, right and wrong ones, each with the result or message that it must give | All as expected | yes |
| Named records | 53 kinds of fields: naming a record that does not exist or belongs to another application, and deleting one that is named | All refused | yes |
| Later changes | 31 cases in which a record changes after another one came to depend on it | All refused, or found by `check_map` | yes |
| `check_map` | 87 planted errors, at least one for each rule | All found, and none reported after the repair | yes |
| This dictionary | 83 of its statements, all of its examples, the types of all fields, and whether their values can change | All as described, after corrections | yes |
| Answers of the views | They were written twice, first in Python for the trial of the specification, where people's questions were checked against the running applications, and then in SurrealQL. 122,093 details of the answers were compared. | 98% are the same. The others differ on purpose, for example because more is found. | no |
| Server and embedded engine | 3,169 questions to all twelve views about the six maps, asked in both | The same answers | yes |
| Unusual situations | 120 made-up worlds of roles, limits, and owners with 2,025 questions to `check_access`, and 73 cases written by hand | All as the specification demands | partly |
| Merging | Records split at random and merged again, and random pairs merged. The result was compared with one that was calculated separately. | All the same | yes |
| Writing at the same moment | 18 pairs of transactions that could together break a rule | With turns, nothing wrong remained. Without them, 13 pairs left an error, and `check_map` found each one. | yes |
| Moving a map | Export and import into another database, and the same questions again | Same records, same answers | yes |

**Not tested:** other versions than 4.1.5, a server with distributed storage, programs in other languages than JavaScript, maps with more than 80,000 rows, and importers for your own sources. The maps above were written by programs made for these tests.

## Coverage inventory extension

application_mapping_coverage.surql defines coverage_case, fn::coverage_report, and fn::review_mapping. The case key is scope + source_id + context. A case holds application, area, label, status, human-readable context/evidence paths, typed observed_context/evidence_refs/map_records, reason, reviewer, and checked_at. artifact.sha256 holds the expected digest of its local file. The database function checks basic record presence and open cases; the read-only application_mapping_audit.py checks an independent inventory, same-context active claims and coverage/capture relations, artifact bytes, and a fresh blind-review receipt. Neither a zero check_map count nor a zero stored-gap count alone proves discovery. See application_mapping_coverage.md for status and acceptance semantics.
