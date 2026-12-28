# Application Mapping Specification

**Version:** 0.5 — working draft  
**Date:** 2026-12-25  
**Purpose:** Define the information model for application understanding, ordinary functional navigation, and evidence review before translating it into SurrealQL.

## 1. Decision and deliverable boundary

The immediate deliverable is a mapping specification. It fixes the meanings of records, their relationships, their identity, and their evidence requirements. A subsequent deliverable can translate these decisions into tables, fields, relation definitions, and indexes.

This document specifies a model for mapping applications. It does not claim that a particular application has been mapped, or that application coverage has been established.

The design starts from scratch. It does not assume an existing database, schema, or data.

Probe, lead, and finding records are assessment annotations. Application knowledge receives its own definitions and observations so that feature meaning is not dependent on assessment notes.

The LLM interface described here retrieves information. It does not define an interaction executor, request replay mechanism, or security-test scheduler. The map records requests that were replayed or changed elsewhere, but it does not send them.

Protection of sensitive captured values is handled by a separate layer and is outside this specification. Captured values remain available to the assessment.

### Source assumptions

The conceptual input categories are katana, caido, js_analyst, app_explorer, and manual. Their actual integrations and output formats have not been supplied.

Backend source code, API specifications, business documentation, internal traces, and deployment metadata are optional, unconfirmed sources. The model must operate with explicit unknowns when those sources are unavailable.

### App-specific information to supply when populating a map

| Item | Current position |
|---|---|
| Application identity and boundary | Not supplied; hostnames alone must not define an application implicitly. |
| Environment and release | Not supplied; an unknown release is recorded as a release window. |
| Included features and actor contexts | Not supplied; declare them in a mapping scope. |
| Available evidence artifacts | No application artifacts have been supplied in this conversation. |
| SurrealDB version | Not supplied; resolve before selecting version-specific storage syntax. |

These are population and physical-design inputs. They do not prevent defining the conceptual vocabulary now.

## 2. Questions the map must support

For a selected feature and context, the read interface must be able to return:

1. The feature's purpose and the user goal it serves.
2. Its entry surfaces, relevant screens, visible actions, and known outcomes, including the state each action leads to and changes that happen without an action.
3. The domain objects, attributes, and relationships it concerns.
4. Its logical operations, known input/output contracts, and where each input value comes from.
5. The business meaning of relevant UI and contract fields.
6. Documented prerequisites, constraints, and lifecycle rules.
7. Observed UI changes and separately supported business-state changes, with what triggers them.
8. Relevant workflow branches, who performs each step, pending work, and completion conditions.
9. The context, period, and evidence supporting each substantive statement, down to the captured material.
10. Explicit unknowns, partial mappings, conflicts, and superseded information.
11. Which roles are expected to perform each operation, on whose objects, and what a particular identity can do to a particular object.
12. The probes, leads, and findings recorded about it, with the requests behind them.

Without a selected feature, the read interface must also be able to:

13. Find records by name, key, or meaning, and list what has been mapped.
14. Return recorded routes from one screen or state to another, including opening an address directly.
15. Identify the operations, actions, screens, and features behind an endpoint, URL, or captured request.

A response may be partial. It must preserve the missing information instead of constructing an unsupported explanation.

## 3. Record categories

A map does not need every concept below. Record a concept when the application has it and someone needs to know about it. Section 9 lists what is expected for each feature.

### Definitions

Definitions represent concepts that can recur across observations. Each has an application identifier, stable record identifier, kind, semantic key, display text, and revision. The display text is a name and a description. Host is the one exception: it has no application identifier, because one host can serve several applications. A changed definition is not a new observation.

**Application and deployment**

| Concept | Meaning and required semantics |
|---|---|
| Application | The product or system being described; hosts are associated assets. |
| Site | A separately addressed part of the application, such as the public site, the admin site, or an API. One site can run on different hosts in different environments. |
| Host | A network location, identified by hostname and port. |
| Environment | A named deployment of the application, such as staging or production. |
| Release | A version of the application. If the version is unknown, a release window stands in for it, as described in section 6. |
| Setting | A named switch that changes how the application behaves, such as a feature flag or client type, with its known values. A switch that belongs to a business object, such as the subscription plan of one workspace, is a property of that object instead. |
| Component | A known frontend, service, integration, or processing component, when evidence supports its identity. A component outside the application is marked as external, with the hosts at which it is reached, if known. |

**Features and domain**

| Concept | Meaning and required semantics |
|---|---|
| Feature | A named capability with a stated purpose, the user goal that it serves, relevant domain concepts, and possible entry surfaces. A large feature can contain smaller ones. |
| Domain type | A type of business object, such as task or project, with a description of what counts as one. |
| Domain property | A property of a domain type, including its business meaning and its type or allowed values where known. Any further constraint, such as a date that must not lie in the past, is a business rule. |
| Domain association | A named relationship definition between domain types, with roles at both ends, declared cardinalities where known, applicability, and source. It is marked as containment, ownership, or other. For the first two, the first type is the contained or owned one. If a role on one object also reaches the other, as a role on a project reaches its tasks and shares, the association is containment. A few observed instances do not establish a universal cardinality. |
| Domain state | A meaningful state in one lifecycle of a domain type. A type can have several lifecycles that run side by side, such as publication and approval. An object has at most one state in each. |
| Domain transition | A defined change between two states of the same lifecycle, or the creation of an object in its first state, with its conditions and intended effect. Observed changes remain separate occurrences. |
| Business rule | A stated precondition, invariant, lifecycle rule, or capability condition; its source and intended applicability are mandatory. What must hold is a condition in the form given in section 5 where possible. It also records where it was seen to be applied: `server`, `interface`, or `not seen`. |

**Interface**

| Concept | Meaning and required semantics |
|---|---|
| Screen | A logical presentation surface that can have several UI states and page addresses. |
| Area | A part of the interface that appears on several screens, such as a menu, header, or shared dialog. It has its own states, controls, and actions, which are recorded once. |
| UI state | A recognizable configuration of a screen or area, defined by behaviorally relevant differences. Its recognition signals are a condition in the form given in section 5. At least one test concerns the content, because an error page can appear at any address. A dialog that the browser itself shows, such as a request for confirmation, is a state like any other dialog. |
| UI control | An element definition that belongs to one screen or area, with semantic identification, visible purpose, relevant input metadata, and state associations. A part of its label that varies, such as a task name, is written as `*`. Elements shown together whose labels still differ are different controls. If several labels fit an element, the one with the longest fixed part applies. Specific locators and rendered properties retain their observation context. |
| UI action | A user-visible interaction offered in one or more states or areas; its meaning, associated controls, inputs, and supported effect descriptions are recorded. |

**Operations and data**

| Concept | Meaning and required semantics |
|---|---|
| Logical operation | An application operation with a purpose and any known bindings to endpoints; distinct from a particular request. |
| Outcome | A distinguishable result of a logical operation. Its class is success, invalid input, not signed in, refused, not found, conflict, limited, failed, or other. A refused request can still have changed something, such as a draft that was stored. The text of the outcome then says so. |
| Event | Something the application does or announces without being asked at that moment, such as a pushed message, an email, a webhook call, or a scheduled job. |
| Endpoint | An addressable interface location of a site, identified by protocol, method where relevant, and route template. It can accept requests, carry messages, or open a screen. Observed URLs remain observation data. Several sources can contribute observations of the same endpoint. |
| Contract | A versioned input, output, or message structure, with source and applicability. A structure used inside several contracts is recorded once, as a shape, when documentation, code, or an analyst names it. |
| Contract field | A position in a contract, with its location, path, type, and its meaning where known. An input field also records whether the server requires it, or accepted a request in which it was left out or empty. It can record its value source: page address, with the parameter that holds the value (this field itself, if the page uses the same contract); browser storage; generated; or fixed, with the fixed value. If operations that share the contract differ in what they require or in a fixed value, this is recorded for each of them. If the source is itself a record, such as a control or an earlier response, `supplies_field` names it instead. If nothing is recorded, the source is unknown, and up to ten values that were sent are recorded as examples. An output field also records whether it holds a copy from an earlier time, and which field gives that time. |
| Sign-in method | A way for a request to show who it comes from, such as a session cookie, bearer token, or API key, and where the request carries it. Access without signing in is recorded as its own method. |

**Processes and access**

| Concept | Meaning and required semantics |
|---|---|
| Workflow | A user or business goal with relevant steps, branches, conditions, and completion conditions. |
| Workflow step | A workflow-scoped definition of an action, operation, wait condition, event, or completion condition, with its meaning and applicability. |
| Role | A named actor category that the application recognizes, including any visitor and any signed-in user where relevant. A role name alone does not establish what the role permits. A role that everyone, or every signed-in user, holds is marked as such and needs no `has_role`. |
| Permission | The expected rule for whether a role can perform a logical operation, with an effect, a reach, an optional limit, and a mandatory source. Section 5 defines these parts. Observed access decisions remain occurrences. |

A background job can be a domain type with an appropriate lifecycle. These specializations do not require separate tables solely because their names differ.

An HTML form does not need a separate concept. It is represented by its UI controls, the UI action that submits it, and the input Contract. A form discovered without a rendered observation is kept as source evidence until those parts can be identified. If a form was shown but nobody submitted it, the page that contains it is the evidence for its binding.

### Occurrences

Occurrences represent particular encounters with an application. They have their own immutable identity and observation context. They do not overwrite the corresponding definition.

| Concept | Meaning and required semantics |
|---|---|
| Exploration session | A grouping of observations for a stated application, context, and period. |
| UI observation | What was rendered at a particular moment, including the address requested, the address shown, for how long the page had been unchanged, whether a request was open, recognized states if known, observation time, and evidence references. |
| Interaction occurrence | A particular interaction of a stated kind, UI or network, with its origin, available before/after observations, and recorded outcome. A network interaction is one request with its response, or one message with its direction, such as a pushed message or an email. A message and the one that answers it form one interaction, like a request and its response. If one request carries several separate calls, such as a GraphQL batch, each call is an interaction of its own. |
| Object observation | One business object as it was seen, changed, or only named in one occurrence, with the state and values seen. The `involves` relationship holds it. |
| Workflow occurrence | One recorded run of a workflow, retaining observed steps, branches, and unresolved outcomes. It names the object that it is about, such as one page, and can include several identities and sessions. |
| Artifact | Supporting material with source, artifact type, creation or capture time where known, a reference, and an availability status. An unavailable artifact can remain identified without being presented as currently inspectable evidence. |

A UI observation may remain unclassified until sufficient information exists to associate it with a UI-state definition. A network interaction may remain unassociated with a feature or UI action. Unknown links must not prevent preserving the original evidence.

A page can still change after it appears. For example, an application can show an empty page for a task that the user may not see, repeat the request a second later, and only then show an error page at another address. A page is **at rest** when its address and content have been unchanged for five seconds and no request was open during the last second. Three things do not count: connections that stay open to receive messages, requests that the page repeats at regular intervals, and content that keeps changing by itself, such as a clock. A page is **loading** from the moment when an address is opened, or when an action or event changes the page, until it is at rest. Only an observation at rest shows that a state lasts, or that a control is missing. If the page passes through other recognized states while it is loading, each is recorded, and `leads_to` with loading as its cause connects them. If the earlier state was also seen at rest, loading is the cause only if the outcome of a request that was answered in between explains the change.

### Objects and identities

| Concept | Meaning and required semantics |
|---|---|
| Object | A particular business object, such as one task or one project, identified by environment, domain type, and a reference that the application uses. It can have several references, such as a number in one address and a name in another. A reference can later belong to another object, for example when a file is deleted and a new one gets the same path. Both objects then record from when to when it was theirs, which begins at the earliest with their creation. A reference that is unique only inside another object, such as an issue number in a repository, is recorded together with that object. An object without a reference of its own, such as the settings of an account, is identified by the object or identity to which it belongs. An object is recorded even if it was only named in a request that was refused, but not if the application reported that it does not exist and nothing else shows that it does. A refusal alone does not show it. If something shows later that it exists, earlier requests that named it are linked to it, unless it was created only after them. |
| Identity | A named account or persona used to access an application in a stated environment, with the references the application uses for it, such as a user ID and username. Requests without a sign-in belong to an unauthenticated persona, even in a session that signs in later. An identity is distinct from the roles it holds. |

An application can return an object as it was at an earlier time, such as the task in a notification. The field that holds such a copy is marked. The state, values, and links in the copy count for the time at which it was made. If this time is not known, they are used only if nothing else shows them. A field holds a copy if it returns an old value while requests for the object itself, before and after, return a newer one.

### Interpretations and scope

| Concept | Meaning and required semantics |
|---|---|
| Claim | A statement by one source that covers one or more records, with basis, evidence, applicability, and standing. |
| Observation context | The environment, release, identity, and relevant settings in which an occurrence was recorded. |
| Mapping scope | The declared parts of the application, roles, contexts, sources, and information requirements included in the mapping effort. It also lists the inference rules that an analyst has approved. |
| Mapping requirement | An addition or exception to the default checklist in section 9, with its reason. |

An observation context refers to an Identity record. A role description alone must not stand in for the full observation context.

### Assessment records

Assessment records annotate application knowledge. They do not define features, and they do not establish whether ordinary navigation is available.

| Concept | Meaning and required semantics |
|---|---|
| Probe | A record of one check made against the application: the question asked, the requests made, and the result. It records what was checked and does not schedule or execute it. |
| Lead | An unconfirmed suspicion worth following up, with its rationale and a status of open, confirmed, or dismissed. |
| Finding | A confirmed issue, with its impact, the definitions or objects it affects, and supporting evidence. |

## 4. Identity and equivalence rules

1. Record identifiers are stable and opaque. Human-readable names and URLs can change without silently changing record identity.
2. Definitions other than hosts are scoped to an application and concept kind. Their semantic key and revision identify the intended definition; observed labels remain separate metadata.
3. A host is neither an application nor a site.
4. An operation is separate from its bindings to endpoints and from captured requests. Route templates and actual observed URLs have distinct places in the model.
5. URL equality does not establish UI-state equality. State distinctions are based on relevant visible controls, conditions, and behavior.
6. Incidental values such as timestamps or ordinary personalized text remain observation data unless they change the state classification's meaning.
7. A domain type is distinct from an object. Objects are scoped to an environment and domain type; similar identifier strings do not establish equivalence.
8. When equivalence is uncertain, preserve distinct records and a candidate equivalence claim. Merging requires a supported decision and retained aliases/provenance.
9. Definition revisions preserve historical meaning. An application release is applicability information, not automatically a new definition for every unchanged concept.
10. Unknown values use an explicit semantic representation. Database-specific absence encoding is a later storage decision and must not determine business meaning accidentally.

A claim that refers to a definition records which revision it refers to. An occurrence refers to the revision that applies in its context, so this is not stored again. Unclassified observations can remain without a definition reference. If a view cannot tell which revision applies in the requested context, it returns the alternatives rather than silently choosing the latest one.

Controls and states are identified within their screen or area, and steps within their workflow. Matching visible labels alone do not establish identity. Roles with the same name in different applications are distinct.

### Semantic keys

A semantic key lets different sources recognize the same definition. The record identifier remains the identity of the record; the key is how the record is found. A key has the form `kind:key` and is unique within its application. Host keys are unique across the whole map.

1. Key parts are separated by `/` and use lowercase letters, digits, and hyphens. Hostnames, routes, field paths, and HTTP methods keep their own characters. Header names are lowercase.
2. A key that includes a parent uses the parent's key, not a revision of the parent.
3. A key does not contain applicability, a locator, or a record identifier. A visible label can suggest a name, but it does not decide the key.
4. An assigned name must be unique for its kind. If a name is already taken, the newer record receives a more specific one. A screen and an area cannot share a name.
5. A key is never reused for a different concept. After a rename or merge, the earlier key remains as an alias of the surviving record.
6. An unknown key part is written as `?`. When the value becomes known, the key is updated. The earlier key does not become an alias, because the next record with an unknown part can be a different one.

| Kind | Key parts | Type | Example |
|---|---|---|---|
| Application | short name | Assigned | `application:taskapp` |
| Site | name; until one is given, the host | Assigned | `site:admin` |
| Host | hostname and port | Computed | `host:app.example.com:443` |
| Environment | name | Assigned | `environment:staging` |
| Release | version; until it is known, the environment and the start time of the release window | Computed | `release:2.4`; `release:staging/2026-12-24-0915` for a window that began at 09:15 UTC |
| Setting | name | Assigned | `setting:beta-editor` |
| Component | component name | Assigned | `component:search-service` |
| Feature | capability | Assigned | `feature:view-task` |
| Domain type | singular noun | Assigned | `domain-type:task` |
| Domain property | domain type, property | Assigned | `property:task/title` |
| Domain association | domain type, association name, domain type | Assigned | `association:task/belongs-to/project` |
| Domain state | domain type, lifecycle, state | Assigned | `state:task/status/open` |
| Domain transition | domain type, lifecycle, source and destination state | Computed | `transition:task/status/open>completed` |
| Business rule | the condition in short form | Assigned | `rule:completed-task-is-read-only` |
| Screen | presentation purpose | Assigned | `screen:task-detail` |
| Area | presentation purpose | Assigned | `area:main-menu` |
| UI state | screen or area, state | Assigned | `ui-state:task-detail/open-task` |
| UI control | screen or area, control type, purpose | Assigned | `control:task-detail/textbox/title` |
| UI action | verb and object | Assigned | `action:rename-task` |
| Logical operation | verb and object | Assigned | `operation:update-task` |
| Outcome | operation, result | Assigned | `outcome:close-task/refused` |
| Event | what happened | Assigned | `event:notification-created` |
| Endpoint | site, protocol, method where relevant, route template | Computed | `endpoint:app/http/PATCH/api/tasks/{}` |
| Contract | name, preceded by the published version when several versions run at once; until one is given, see below | Assigned | `contract:v2/update-task-input` |
| Contract field | contract, location, path within that location | Computed | `field:update-task-input/body/items[].id` |
| Sign-in method | mechanism | Assigned | `sign-in:bearer-token` |
| Workflow | goal | Assigned | `workflow:complete-a-task` |
| Workflow step | workflow, step purpose | Assigned | `step:complete-a-task/confirm` |
| Role | role name | Assigned | `role:member` |
| Permission | role, operation, effect, reach, and limit if there is one | Computed | `permission:member/close-task/allow/own` |

A transition that creates an object has nothing before the `>`, as in `transition:task/status/>open`.

**Computed keys** follow directly from the evidence or from the keys of other records, so every source must produce the same key. **Assigned keys** contain a name that someone chose, so two sources can choose differently. Before creating a definition with an assigned key, a source looks for a match among existing keys and aliases. If it finds only a possible match, it creates a separate definition and a candidate `same_as` relationship.

Until a contract has a name, its key consists of the key of its endpoint, or of its event if there is no endpoint, the operation if it belongs to a binding, and its part. The part is `address` for the parameters in the hostname and path, `input` for everything else that the client sends, `message` for a message from the application, or the response status. This way, different sources fill the same fields.

Other records have no semantic key:

- **Relationship:** found by its kind, its two ends, and whatever separates several of them between the same ends: a condition, cause, outcome, selector, choice, or representation; the environment of `served_by`; the object of `has_role`, and the group through which the role comes; the kind or association of a link between objects; and the way in which an occurrence involves an object, with the time of a copy. Its other values are revised like those of a definition.
- **Occurrence:** recognized by its source and the source's own record identifier, or, if there is none, by the artifact and the position in it. Calls in one batch are told apart by their position. Importing an occurrence twice therefore adds nothing.
- **Object:** found by its environment, domain type, and any reference that it had at that time, together with the surrounding object if the reference needs one. Two references belong to the same object when one request or response gives both for it. A value that stands for nothing, such as 0 or an empty text, identifies nothing.
- **Identity:** found by its application, environment, and name.
- **Claim or assessment record:** found by its record identifier.

A field named `id` does not say what it identifies. For example, the answer to a new share can carry the number of the share next to the name of a user. If one name then appears with two numbers, or one number with two names at the same time, nothing is merged. The contradiction is a gap until the meaning of the field is settled.

#### Endpoint keys

**Site.** Every host starts as its own site, named after the host. Two hosts become one site only when documentation or an analyst says that they serve the same interface, for example in staging and production. Until then, equal routes on different hosts are different endpoints. If a site starts below a path on one of its hosts, `served_by` records this path, and the site's routes begin after it. A host outside the application, such as that of a sign-in or payment provider, is left out unless the mapping scope includes it. Its traffic then stays in the artifact, and a page that the user sees there belongs to an external Component. If the scope includes the host, its site is `provided_by` that Component.

**Variable segments.** A route segment is written as `{}` when any of these is true:

- Documentation, frontend code, or an analyst says that it varies.
- It is a number, a UUID, a date, or a long random string.
- Two or more values seen in that position also appear as data elsewhere, such as usernames in a response or a page address that someone typed in. Only those values are replaced.

Other segments stay literal. If numbers were seen in a position, a word there also stays literal unless the third test applies to it. It is usually an address of its own, such as `/tasks/bulk` next to `/tasks/5`. A leading sign such as `@` and a file extension also stay literal when the rest of the segment varies, as in `@{}` and `{}.json`. Similar responses are not enough to make a segment variable, because different lists often share one response structure. A final part that can span several segments, such as the path of a file, is written as `{*}`. Traffic alone does not show this, so documentation, frontend code, or an analyst must say it. Parameter names are kept as data, because sources name them differently.

**The rest of the address.** The protocol is `http` or `ws`, with or without encryption. The root of a site is `/`. The query string is left out. A fragment is left out too, unless a single-page application uses it to select a page. It is then part of the route, as in `/#/files/{*}`. Path case is kept. A trailing slash is removed unless the two forms are known to behave differently.

**Static files.** Scripts, styles, images, and fonts are recorded as artifacts, not as endpoints, unless the mapping scope includes them. The preflight requests that a browser sends by itself are not endpoints either.

These rules can be wrong about a particular route. When one of them turns a literal segment into `{}`, or when two sites become one, ingestion merges the endpoints that become equal, and the contracts and fields whose keys contain theirs. When documentation or an analyst corrects a route, endpoints are merged or split. Earlier keys remain as aliases in both cases. Every other merge needs an analyst's decision.

#### Field locations

The location of a field is `host`, `path`, `query`, `header`, `cookie`, `body`, or `message`. Two fields with the same name in different locations are different fields. `host` is used only if a part of the hostname varies, such as a customer's subdomain. A host parameter has the number of its position in the hostname, as in `host/1`. A path parameter is named after the last fixed segment before it, as in `field:task-address/path/tasks` for `/api/tasks/{}`. If this segment already names one, or if there is none, a number is added: `path/tasks.2` or `path/1`. The fields of a shape use `body`. In an HTML page, the hidden inputs of a form count as body fields and are named after the input. So do JSON embedded in the page and an element from which a script reads a value, such as a `meta` element with a token. They are named after the element.

A name inside a body that varies, such as a user number used as a key, is written as `{}` if one of the first two tests for variable segments is met. The third test is not used here, because field names often appear as data.

Some lists carry named values: each item names a field and gives its value, as in a JSON Patch document or a list of name and value pairs. Each such item is a field of its own, with the name in its path, as in `[path=/title].value`. A varying part of the name is written as `{}` here too. Otherwise, all values in the list would share one field, although their meanings, types, and sources differ. The content type identifies a JSON Patch document. For any other list, documentation or an analyst must say that it works this way.

A request header is an input field unless the browser adds it by itself, such as the user agent, or it only carries a sign-in method. A cookie is recorded in the response that sets it. It is an input field only if a script sets it or an operation uses it as a parameter, because the browser returns every other cookie by itself.

### Definition revisions

A definition or relationship normally has one revision, and its values are stored there once. Another revision is created only when the values really differ.

| Change | Result |
|---|---|
| The application behaves differently in another release, environment, or setting, or for another actor | New revision that states where it applies. The earlier revision keeps its own applicability. |
| The map was wrong | New revision marked as a correction. |
| Wording, evidence, a relationship, or a child was added or changed | No new revision. |
| An unknown value became known, or a further possible type or value was seen | No new revision. It is added with a claim of its own, which shows where it was seen. |
| The parent was revised | No new revision of its children. |
| The application changed a computed key part, such as an endpoint's route | New definition, because the key part is its identity. If only the map was wrong or incomplete, the record is kept and its key is corrected. |
| An assigned name changed for the same concept or for its parent | Same definition, with the earlier key as an alias. |
| Two definitions proved to be one concept | Merge, with aliases and provenance kept. |
| One definition proved to be several concepts | New definitions, and the evidence is classified again. The original is closed, unless its computed key still fits one of the concepts. |

A recorded value is never changed within its revision, so old evidence can still be read as it was meant. Only the display text can be edited. Each revision lists the values that changed, why, who recorded it, and when. Claims about unchanged values continue to apply to the new revision. Claims about a changed value stay with the earlier one.

## 5. Canonical relationship catalog

Typed semantic relationships are authoritative for cross-layer facts. Any convenient field or summary repeating such a relationship must be explicitly derived.

Ownership uses authoritative typed parent references:

| Record | Parent |
|---|---|
| Site, Environment, Release, Setting, Component, Feature, Domain type, Domain association, Business rule, Screen, Area, UI action, Logical operation, Event, Contract, Sign-in method, Workflow, Role | Application |
| Endpoint | Site |
| Domain property, Domain state, Domain transition | Domain type |
| UI state, UI control | Screen or Area |
| Outcome | Logical operation |
| Contract field | Contract |
| Workflow step | Workflow |

A Permission takes its application from its role and operation, which must match. Graph edges or inverse lists that repeat these parent references are derived views. The catalog below includes some of them without requiring duplicate independently writable facts.

Related records belong to the same application. Anything outside it is an external Component. Matching names do not establish cross-application identity.

Every relationship is a record with its own identity, so evidence and claims can refer to it. Cardinality describes definitions, unless a relationship starts from an occurrence, object, identity, claim, or assessment record. In those cases it describes the individual record.

### Application and domain

| Relationship | Direction | Cardinality and interpretation |
|---|---|---|
| served_by | Site to Host | Many-to-many, recorded per environment, with the path below which the site starts there, if there is one. |
| contains_feature | Application to Feature | One application has zero or more known features; each feature has one owning application. Zero known features does not establish absence. |
| part_of_feature | Feature to Feature | Zero or one, without cycles; places a smaller feature inside a larger one. |
| has_screen | Feature to Screen | Many-to-many, with a role: primary if the feature takes place there, supporting if the screen only leads there or back, or shared if many features use it. Covers every screen the feature uses, including screens that are not entry points. |
| has_action | Feature to UI action | Many-to-many; says which feature an action belongs to when several features share a screen. |
| concerns_domain | Feature to Domain type | Many-to-many; establishes relevant business concepts with provenance. |
| domain_association | Domain type to Domain type | A named association with its own identity, end roles, known cardinalities, applicability, and evidence. Links between particular objects are recorded through linked_to and owned_by. |
| from_state | Domain transition to Domain state | Zero or one. No source state means that the transition creates the object; a source that is not known is recorded as unknown. A change possible from several states is one transition per source state. |
| to_state | Domain transition to Domain state | Exactly one, which can be recorded as unknown. Deletion ends in a terminal state. Both states belong to the same lifecycle. |

### Interface

| Relationship | Direction | Cardinality and interpretation |
|---|---|---|
| opens | Endpoint to Screen or UI state | Zero-to-many, with any condition. The address shows this screen when it is opened in a browser. If the page passes through several screens before it is at rest, the address opens each of them. If the address changes on the way, the relationship names the new one. If the server redirected there, the new address opens the screen too. If a script changed the address, this is not known. Addresses that only the browser handles, as in single-page applications, are recorded in the same way. |
| includes_area | Screen to Area | Many-to-many. Whatever is recorded for the area holds on each of these screens. The relationship records which states of the area appear with each state of the screen when it opens. A dialog that something has to open first has none. It also records whether the area can be used there: an area that is only visible behind an open dialog cannot. |
| state_of | UI state to Screen or Area | Each classified UI state belongs to exactly one screen or area. |
| entry_state | Feature to UI state | Zero-to-many; absence may mean API-only behavior, unknown entry state, or an explicit scope exclusion. The state's screen is also one of the feature's screens. |
| control_in_state | UI control to UI state | Many-to-many; records whether the control is visible, enabled, and marked as required in that state: yes, no, or sometimes. An observation at rest lists every control that was shown, so one that is not listed was not visible. An input that is shown but cannot be changed, such as a read-only text box, is not enabled. *Sometimes* means that this varied within one release, for example between two people. If it is known which role or setting decides, this is the availability condition of `offers`. If releases differ, each has a revision. Control and state belong to the same screen or area. |
| offers | UI state or Area to UI action | Many-to-many, with any availability condition. An action offered by an area is offered on every screen that includes it. |
| uses_control | UI action to UI control | Many-to-many, with a trigger role, an input role, or both. An action can have no control, such as a keyboard shortcut. |
| leads_to | UI state, Area, or Component to UI state or Component | Zero-to-many. Records the cause of the change, and any outcome or condition under which this result applies. If a cause has several results from the same start, this is what decides between them. If an action performed several operations, the outcome is that of the one it performs every time, or of the first of these, unless an analyst names another one that decides. The result can be the starting state. If one cause changes the screen and an area together, each change is a relationship of its own. If an action in an area only changes the state of the current screen, that screen is part of the condition, because the same action has other results on other screens. Components at either end are external, such as a sign-in provider. |
| represents_property | UI control to Domain property | Zero-to-many, with any condition. A control represents the property of the field that it supplies. |
| presents | Screen or UI state to Domain type or Domain state | Many-to-many; specifies what the presentation is understood to represent and its evidentiary basis. |
| invokes | UI action, UI state, Area, or Event to Logical operation | Many-to-many, with any condition, such as the screen if the same action performs another operation elsewhere. A state or area invokes an operation when it is loaded or refreshed without a user action. If the page repeats the request at regular intervals, the interval is recorded. If a change without a user action, such as a return from an external Component, has an outcome in `leads_to`, this already shows what started the operation. Requires evidence stronger than temporal co-occurrence; see section 6. |

Each `leads_to` relationship names one cause:

| Cause | Example |
|---|---|
| A UI action, which the start must offer | The user selects Save. |
| Loading | A page redirects by itself, or an empty page gives way to an error page, before it is at rest. |
| An Event | A pushed message arrives, or a request that the page repeats finds that an export is finished. |
| Elapsed time | The session expires while the page is at rest. |
| Return from an external Component | The user comes back from a sign-in provider. |

### Operations and contracts

| Relationship | Direction | Cardinality and interpretation |
|---|---|---|
| exposes_operation | Feature to Logical operation | Many-to-many with an entry, supporting, or unknown interface role. A feature can have an operation as an entry surface without a UI state or invented workflow. |
| binds_to | Logical operation or Event to Endpoint | Zero-to-many. Each of these relationships is a **binding**: one way to reach the operation or receive the event. If the endpoint serves several, the binding records a selector, which is the condition that identifies this one. A request performs every operation whose binding matches it. A binding marked as the default applies only if no other matches. If no recorded request used a binding, its evidence is the page or the code that contains it. An operation with no known binding has a mapping gap. |
| accepts_contract | Endpoint or Binding to Contract | What the client sends. Zero-to-many, one for each representation, such as JSON or form data, which it names. A contract on the endpoint holds for every operation there. It is used for path parameters, and for every parameter of a page address or an unexplained endpoint. A contract on a binding holds only for that operation. Use one for each binding if they send different fields, fill the same field from different sources, or give it different meanings. Missing input knowledge does not mean that there is no input. |
| returns_contract | Endpoint, Binding, or Event to Contract | What the application sends, in a response or a message. Zero-to-many. Each has the condition by which this result is recognized, such as status 403. A result that can be recognized in several ways has one for each way. On a binding, it also names the Outcome. A response without content uses a contract with no fields. An event that reaches no endpoint, such as an email, has its contract directly. |
| uses_shape | Contract field to Contract | Zero or one; the field's value has the structure recorded in that shape. A field inside the shape is repeated in an individual contract only when it differs there. |
| accepts_sign_in | Endpoint or Binding to Sign-in method | Zero-to-many; any one of them is enough. If the operations at one endpoint differ, each binding has its own, which hold instead of those of the endpoint. None recorded means unknown. |
| supplies_field | UI control, Contract field, Sign-in method, or Component to Contract field or Sign-in method | Many-to-many; records where an input value comes from and any transformation. A field can have several sources, such as a token from signing in or from a later refresh. If the supplying field belongs to a shape, the relationship names the outcomes whose responses carried it. If two sources match equally well, both stay candidates until a value tells them apart. A Contract field that supplies a value belongs to an earlier response or message. If it supplies a Sign-in method, it is where the credential was issued. An external Component supplies the values with which it sends the browser back, such as a sign-in code. |
| field_represents | Contract field to Domain property, Domain type, Domain association, Domain state, or Role | Zero-to-many, with any condition; records business meaning, with source and uncertainty. A field that identifies an object represents the domain type of that object. If its value is unique only inside another object, the relationship names the field that identifies that other object. If it identifies an object linked to the one that the operation concerns, such as the parent of a new page, it also represents that association, with the end that it identifies. A field that shows a state represents that state under a condition on its value, such as `done` is true. A field that shows what the signed-in identity may do represents a role in the same way. |
| concerns_object | Logical operation to Domain type | Many-to-many, with one or more effects from a fixed list: read, create, update, delete, link, or unknown. Lifecycle changes are recorded through triggers_transition. An effect that was not seen is unknown, not absent. An operation on the application itself, such as clearing its cache, has a domain type for that part. |
| triggers_transition | Outcome or Event to Domain transition | Many-to-many. A transition can have no known trigger. A UI confirmation alone does not establish this link. |
| raises | Outcome or Domain transition to Event | Many-to-many; for example, an accepted submission that sends an email. |
| governed_by | Feature, Logical operation, Workflow, Workflow step, Domain type, Domain property, or Domain transition to Business rule | Many-to-many with applicability. An operation is governed only by rules that bind everyone. A rule that binds only some roles is the limit of their permissions instead. Expected rules remain distinguishable from observed decisions. |
| provided_by | Logical operation, Event, or Site to Component | Zero-to-many, where documentation or observations establish the relationship. Unknown backend structure remains unknown. |

### Workflows

| Relationship | Direction | Cardinality and interpretation |
|---|---|---|
| realizes | Workflow to Feature | Many-to-many; workflows may contribute to several related capabilities. |
| has_step | Workflow to Workflow step | Derived from the authoritative parent reference. Each step belongs to one workflow and can describe an action, operation, wait condition, event, or completion. |
| step_performs | Workflow step to UI action or Logical operation | Zero-to-many. Wait, event, and completion steps can have none. An action or operation step with none has a mapping gap. |
| step_role | Workflow step to Role | Zero-to-many; who performs the step. |
| step_waits_for | Workflow step to Event or Domain transition | Zero-to-many; what ends the wait. If there are several, the step records whether one is enough or all are needed. |
| step_transition | Workflow step to Workflow step | Zero-to-many within a workflow. If the branch depends on facts, it has a condition. If a person chooses it, the choice is recorded in words. Workflow order is not inferred from discovery order. |

### Access

| Relationship | Direction | Cardinality and interpretation |
|---|---|---|
| has_role | Identity to Role | Many-to-many. Each records the Object on which the role is held, or the whole application. If the role comes through a group, the group object is recorded too. An identity with no known role is not assumed to be unprivileged. |
| granted_to | Permission to Role | Exactly one role per permission; a role can have many permissions. |
| permits | Permission to Logical operation | Exactly one operation per permission. |
| owned_by | Object to Identity | Zero-to-many; names the kind of ownership, such as creator, assignee, or recipient. If a domain association describes it, this is the role at the owner's end. An owner that is not an account, such as a team, is an Object and is recorded through linked_to. The object that stands for the identity's own account, such as its profile, is owned by it with the kind `account`. |
| linked_to | Object to Object | Many-to-many; names the domain association of which it is an example. Containment links decide how far a role on a project or workspace reaches. A reference that is a path, such as that of a file, shows every container on the way. |

These links between particular people and objects record the periods in which they held, if this has changed. If an answer lists every linked object, the links that are missing from it have ended. A link ends at the latest when an object that it names is deleted.

A permission has three parts besides its role and operation:

| Part | Values |
|---|---|
| Effect | `allow`: the role makes this possible. `none`: the role does not make it possible, but another role can. `block`: refused, whatever other roles allow. |
| Reach | `any`: every object. `within`: the object on which the role is held, and everything contained in it, through any number of levels. `own` and `others`: like `within`, but only objects that the identity owns, or only objects that it does not own. The kind of ownership can be named, as in `own-creator`. `unknown`. |
| Limit | Optional. A Business rule that must also hold, or a Domain property to which the permission is restricted. |

**Expected access** for an identity, operation, and object is worked out as follows. For an operation that creates something, the object is the container in which it is created. For one that concerns no particular object, such as viewing an audit log, it is the whole application, which contains everything. If an operation needs rights on two objects, such as moving a task into another project, it is recorded as two operations that one request performs, one for the task and one for the project. The request is expected to succeed only if both are allowed.

1. Take every role that the identity holds on the object or on something that contains it, including the roles that everyone or every signed-in user holds. A role held elsewhere counts only for its permissions with the reach `any`.
2. For each of these roles, keep the permissions for this operation whose reach includes the object. If two of them contradict each other and only one certainly applies in this context, keep that one.
3. If any of them blocks, the expected result is refused. Otherwise, if any allows, it is allowed.
4. Otherwise it is refused if each of these roles has a `none`. A `none` also covers the wider roles that everyone with its own role holds, such as that of any signed-in user. If a role is not covered, or if no role applies, the result is unknown.

**Missing roles.** The result covers only recorded roles. An identity can hold others, for example through a group, so a refusal that rests on `none` lists the roles that were considered. If the identity opened the object, or something that contains it, in ordinary use, although none of its roles allowed any operation on this at the time, a role may be missing, and the result is unknown instead of refused. Opened means that a request or page address that names the object returned, showed, or changed it. An entry in a list or a copy from an earlier time is not enough, because both can show objects that the identity cannot open. A permission to list or search allows nothing on a particular object either. If only an altered request returned it, the result stays refused, so that the difference is visible.

**Limits.** A limit is checked against the object's last known state, values, and links. A test on another domain type, such as the state of the project to which a task belongs, concerns every object of that type that contains the object. `is not` and `is absent` then hold only if all of these objects meet the test, any other comparison if one of them does. If none is recorded, this is unknown. A setting has the value that the request names, or else the one last recorded for this identity in this environment. An `allow` whose limit is known not to hold counts as `none`. A `none` or `block` whose limit is known not to hold is left out. A permission restricted to a domain property does not take part in the steps and is returned beside the result.

**Rules.** If a rule that governs the operation is known not to hold for the object, the expected result is refused, whatever the roles are. A rule without a condition that can be checked against the object is returned beside the result.

**Deleted objects.** If the object was deleted and nothing showed it later, the result is *no longer there*, whatever the roles are. If only something that contains it was deleted, it is unknown whether the object still exists.

**Unknown facts.** It can be unknown whether a limit, rule, or reach holds, whether a permission or rule applies in this context, or which of two contradicting permissions does. A role, owner, link, or limit that is only a candidate, or that is disputed, is unknown too. The steps are then worked out for both cases, and for every combination if several facts are unknown. If all of them give the same result, that is the expected result. Otherwise the result is stated as depending on the unknown facts. There is one exception: if the only alternative is that nothing is recorded, because a permission or rule might not apply here, the result is returned as possibly applicable. The container or owner of an object counts as unknown if none is recorded, although the map shows that objects of its type have one. The same holds for any other link that a limit tests. If a type can contain itself, as with folders, an object is at the top only if this is the last thing that was seen about its container, for example as an empty parent field. A list that shows it there for one person is not enough, because its container may be hidden from that person. What lies inside an object cannot contain it.

**Time.** An observed result is judged by the roles, owners, links, states, values, settings, and release that held just before the request. Later changes do not count.

**Standing.** Candidate permissions and rules are not used. If the result depends on a disputed permission or governing rule, it is returned as disputed.

**What an observed result shows.** A success or refusal concerns one identity, object, and context. It can support a claim about a permission, but it does not establish the rule for the whole role.

- Only outcomes of class success and refused say anything about access. For somebody who is not signed in, `not signed in` counts as refused. An answer that the object was not found counts as refused if something else had already shown that it exists.
- An inferred permission has the narrowest reach that explains its evidence. A success on an object that the identity owns supports `own`, not `within`. A refusal on an object that it does not own supports `others`.
- A refusal supports `none` for every role that the identity holds there. A success shows only that one of them allows it, so it supports `allow` for a role that everyone holds only if the identity holds no other there.
- A refusal of a request that named several objects, or performed several operations, does not show which of them was refused.
- A success that changed another object than the one that the request named shows nothing about the one named.
- A result concerns only the operation that was performed. An analyst can conclude that another operation on the same object is allowed or refused as well, for example that somebody who cannot read an object cannot change it either. Views then name the operation that was tried.
- If an observed decision differs from the expected one, both are kept, and the difference is recorded as a lead or finding. The observed decision does not become a permission of its own.

### Evidence

| Relationship | Direction | Cardinality and interpretation |
|---|---|---|
| in_context | UI observation or Interaction occurrence to Observation context | Exactly one. Unavailable values in the context are recorded as unknown. A workflow occurrence takes its contexts from its parts. |
| in_session | UI observation or Interaction occurrence to Exploration session | Zero or one. The occurrence belongs to the same application as its session and falls within the session's period. |
| captured_in | UI observation or Interaction occurrence to Artifact | One or more; records the position inside the artifact, such as an entry number, line, or time, and the position of a call in a batch. An analyst's written note counts as an artifact. |
| instance_of | UI observation, Interaction occurrence, or Workflow occurrence to Definition | Zero or more, using the pairs listed below. An uncertain match is recorded as a link with a candidate claim. |
| hit_endpoint | Interaction occurrence to Endpoint | Zero or one, for a network interaction; can be recorded while the logical operation is still unknown. |
| resulted_in | Interaction occurrence to Outcome | Zero or one for each operation that the request performed. If the operation had different results for several objects in one request, one for each object, which it then names. |
| involves | UI observation or Interaction occurrence to Object | Zero-to-many. Records how: requested, returned, created, changed, deleted, or shown, with the state and values seen. If the answer shows that the request changed another object than the one it named, the object shown counts as changed, and the one named only as requested. A state is recorded only if what was seen rules out the other states of that lifecycle. If it rules out only some of them, those are recorded as excluded. If what was seen shows that the object has no container, this is recorded too. For a copy, the time at which it was made is recorded, or that this time is not known. A request that names an object records it even if the request was refused. A page whose address names an object records it as requested, and as shown only if the page really shows it. |
| before | Interaction occurrence to UI observation | Zero or one; what was rendered immediately before the interaction. |
| after | Interaction occurrence to UI observation | Zero or one; what was rendered as the recorded result. |
| correlated_with | Interaction occurrence to Interaction occurrence | Many-to-many and symmetric, so each pair is stored once. Records how: closeness in time, a shared identifier, or a cause reported by the browser. |
| part_of_run | UI observation or Interaction occurrence to Workflow occurrence | Zero-to-many, because one request can approve several pages; names the workflow step that it shows. |
| altered_from | Interaction occurrence to Interaction occurrence | Zero or one; the request that was replayed or changed. What was changed is calculated by comparing the two. |
| covers | Claim to Definition, Relationship, or Object | One or more; names the values covered, or all of them. If the claim rests on a document, it also gives the passage that states them. |
| supported_by | Claim or Finding to UI observation, Interaction occurrence, Workflow occurrence, Artifact, or Claim | One or more for active claims and for findings; inferred claims also identify their inference basis. |
| contradicted_by | Claim to UI observation, Interaction occurrence, Workflow occurrence, Artifact, or Claim | Zero-to-many. Adding a contradiction does not remove support. Section 6 states when it makes the claim disputed. |
| supersedes | Claim to Claim | Zero-to-many, from the newer claim to the older one, without cycles. The older claim is kept with superseded standing. |
| same_as | Definition, Object, or Identity to Definition, Object, or Identity | Many-to-many and symmetric, between records of the same kind. It stays a candidate until an analyst decides. If it is accepted, the two are merged. If not, its claim is withdrawn, and they stay apart. |

The permitted instance_of pairs are:

| Occurrence | Definition |
|---|---|
| UI observation | UI state: one for the screen and one for each area shown; or an external Component, for a page that belongs to it |
| Interaction occurrence, UI kind | UI action |
| Interaction occurrence, network kind | Logical operation, or several if one call performs several; Event for a message or email that the application sent on its own |
| Workflow occurrence | Workflow |

### Assessment

| Relationship | Direction | Cardinality and interpretation |
|---|---|---|
| made_request | Probe to Interaction occurrence | Zero-to-many; the requests that made up the check. |
| about | Probe, Lead, or Finding to Definition, Object, or Lead | Many-to-many. A finding has at least one; a probe or lead can have none while its subject is unidentified. A probe can be about the lead that it checks. |
| arises_from | Lead or Finding to Probe, Lead, UI observation, Interaction occurrence, Workflow occurrence, or Claim | Zero-to-many, without cycles; records what raised the lead or finding. It is separate from the evidence that supports a finding. |

### Conditions

Selectors, recognition signals, availability conditions, branch conditions, limits, and the other conditions in this model share one form, so that they can be compared. A condition is a list of tests, all of which must hold. Each test has three parts:

| Part | Values |
|---|---|
| Subject | A Contract field, Outcome, Domain state, Domain property, Domain association, Role, Setting, Screen, or UI control; or the response status, page address, or visible text |
| Comparison | is, is not, contains, is present, is absent, is less than, or is more than |
| Value | A fixed value or another record. A Domain property stands for the value that it had before the request, as described below. |

For example, a selector can require that `field:edit-page-input/body/workflow-action-name` is `approve`. Status alone is often not enough to recognize an outcome: one application can answer a refused request with status 200 and a message, or with a redirect. If several outcomes or states match, the one with the most tests is used. If several match equally, the match is uncertain. A page address is compared with the endpoint that fits it best, as described under trace_endpoint in section 8.

`is not` also holds when the subject is absent. A condition that needs the subject therefore also tests that it is present. A test on a field inside a list holds if any item meets it. Tests of one condition that concern the same list must be met by the same item. If all of them are `is not` or `is absent`, every item must meet them. A comparison that cannot be made, such as `is less than` for a text, leaves the condition undecided.

A Domain state, Domain association, Role, Outcome, or Screen is tested only with `is present` or `is absent`. A Domain association is present if the object has such a link. If both ends have the same type, the value names the end at which the object stands.

Two conditions are the same when they contain the same tests. A condition that does not fit this form is kept as a note. Readers see the note, but it is never used to decide that two statements are the same or conflict.

### Matching requests to operations

A request is compared with the selectors of all bindings at its endpoint. Four cases need particular care:

- **The request carries the whole object.** Some applications send every value with each change, so the presence of a field does not show what was changed. The selector then compares the field with its earlier value: it is present, and it `is not` `property:task/title`. The property stands for the last value that was seen before the request, for the object that the request names. A copy from an earlier time counts only for that time. An object in the address comes before one in the content. A difference in format, such as a number sent as text, does not count. If no earlier value was seen, or the request names several such objects, the match is only possible.
- **One operation is sent in several forms.** For example, one release sends only the changed value, and another sends the whole object. Each form is a binding of its own, with its own selector and input contract.
- **One request performs several operations.** For example, one request can create a page and submit it for approval. If it is refused, it does not show which operation was the reason. As evidence for a permission or a required value, the refusal then counts only for an operation whose requests at this endpoint always performed the others as well.
- **A form was not seen in this context.** Bindings known in the context of the request come first. If none of them matches, the others are compared, but not for an operation whose known form the request has. That is so if the request contains every field that this form always had, and only the earlier value excludes it, because nothing was changed. A recorded request that matches one of the others shows that it holds here too. If a request is only looked up, both this binding and the default are returned as possible.

### UI transitions

`leads_to` is the authoritative record of how one state follows another. Its claims can be supported by observed interactions, documentation, or frontend code, so a documented route can be recorded before anyone has observed it. Different actions remain distinguishable even when they connect the same two states.

The order in which locations were discovered, or the page on which a link was found, does not establish `leads_to` or `step_transition`.

### Derived views

The following are calculated from the catalog and are not independently writable:

- **Hosts of an application:** the hosts that serve its sites.
- **Endpoints reached by an identity:** the endpoints hit by interactions whose context names that identity.
- **Objects refused to an identity:** the objects named in that identity's refused requests.
- **Operations that nothing invokes:** operations with no `invokes` relationship. This shows where a link has not been recorded, not that the application has no caller.

### Conditional relationships

- A UI action can change local state without a network operation.
- A UI action can have no associated control.
- A feature can have no browser presentation.
- A visible action can have an unknown outcome.
- A screen can change without a user action.
- A documented operation can have no captured occurrence yet.
- An input field can have an unknown value source.
- A domain transition can have no known trigger.
- A business effect can remain unknown after a UI confirmation.
- A workflow can remain pending after its initial interface response.

The model must represent these cases explicitly. It must not invent an endpoint, UI state, or business effect to satisfy an unconditional relationship requirement.

## 6. Claim, context, and time semantics

### One value, one place

Each value is stored once, on the definition or relationship that it describes. A claim says who supports the value and on what evidence. A claim holds a value of its own only when it disagrees with the record. That value stays on the claim until the disagreement is settled. The source, evidence, and applicability of a record are those of its claims.

### What a claim covers

A claim covers one or more records, and for each record either all of its values or a named list. One claim is enough for everything that shares the same source, basis, evidence, and applicability:

- **Documented:** one claim for everything taken from one imported document.
- **Observed:** one claim for each record, or for records that are always seen together, such as a contract and its fields. It collects evidence each time they are seen again, in any context.
- **Inferred:** one claim for each conclusion, or for each group of conclusions that one rule draws from the same evidence.

Statements with different evidence never share a claim. It would say that each of them was seen wherever one of them was. If part of a claim is later seen without the rest, disputed, corrected, or restricted to other contexts, that part is split into its own claim.

A claim can cover the existence of a record as well as its values. The parts of a computed key are covered by the existence of the record.

### Statements that need a claim

A statement is **substantive** when it says something about the application that evidence could contradict. Every definition, every relationship between definitions, and every role, ownership, or link between objects is substantive, so at least one claim must cover it. A statement that something is absent is also substantive. Its claim covers the record that would have the thing, names what is missing, as a record if it exists elsewhere, and records what was examined.

| Does not need a claim | Reason |
|---|---|
| Identifiers, keys, aliases, display text, record times, and authorship | They describe the map, not the application. |
| Captured content and artifacts | They are the evidence. |
| Links from an occurrence, such as `hit_endpoint`, `involves`, and a certain `instance_of` | They follow from a stated matching method, which is recorded with the link. |
| Links between claims and evidence | Each records who added it and when. |
| Mapping scopes, requirements, and gap decisions | They are decisions about the mapping effort. |
| Probes, leads, findings, and their links | They have their own status and evidence. |
| Derived views | They are calculated from other records. |

A substantive statement without a claim is not returned as application knowledge. It is reported as a mapping gap.

### Claim basis

A claim's basis is one of:

- **Observed:** supported by specified observations, with the claim limited to what those observations establish.
- **Documented:** asserted by a versioned specification, business document, or other identified authoritative source, including the application's own code.
- **Inferred:** an interpretation based on identified observations or other claims; the inference basis is retained. It is no wider than its evidence, except for permissions that an analyst extends to another operation, as described in section 5. If all recorded requests shared a condition, such as leaving out an optional input, the statement names that condition. A statement that rests only on an analyst's judgment, such as the purpose of a feature, is inferred too.

A support chain must reach an identified observation or source artifact. A closed cycle of claims supporting one another supplies no independent evidence and cannot be the sole support for an active claim. Artifact availability and evidence adequacy remain separate from the fact that a reference exists.

A business rule is marked `server` only if a response, or what was stored, showed that the server applies it. It is marked `interface` if only the interface showed or applied it, and `not seen` if only a document states it. The claim for this mark names the response or screen that showed it. For example, a form that offers only future dates shows an `interface` rule until the server has refused another date. That an input is required is not a rule of its own unless it depends on more than the operation: `control_in_state` records what the interface marks, and the Contract field what the server requires. Only a refusal for this reason shows that the server requires a value. That every recorded request sent it is not enough.

### Claim standing

Claim standing is separate from basis. An **analyst** is a named person who acts through the manual source.

| Standing | Meaning | Who can set it |
|---|---|---|
| Candidate | Proposed, but not accepted as knowledge | Any source |
| Active | Accepted, with support that meets the claim basis | Ingestion, where section 7 allows it and nothing conflicts. An analyst, for any claim. |
| Disputed | Contradicted by evidence or by another claim | Any source, including ingestion |
| Superseded | Replaced by a newer claim | An analyst |
| Withdrawn | Found to be wrong, or recorded in error | An analyst. A source can withdraw its own candidate. |

Sources can raise doubt automatically, but only an analyst can settle it. Each change of standing records the earlier and later standing, the reason, the author, and the time. Supporting and contradicting evidence can coexist. A conflicting observation must not silently overwrite the earlier evidence.

**Accepting inferred claims.** An inferred claim stays a candidate until an analyst accepts it. An analyst can accept claims one by one or in groups, or can approve an **inference rule** once. An inference rule states what it concludes and from what evidence. An example is "a control supplies a field when a distinctive value typed into the control appears in that field". A value is distinctive if it is unlikely to appear in two places by chance, such as a long random string or a whole sentence. Claims made by an approved rule become active and name the rule. If the approval is withdrawn, they return to candidate.

Three kinds of claims always need an analyst's own decision: inferred permissions and business rules, merges, and claims supported only by altered requests.

### Where a statement applies

An **observed** claim applies in the contexts in which it was seen. So does an **inferred** claim, in the contexts of its evidence, unless an analyst states its applicability. These contexts belong to the supporting observations, so they are not stored again. If a claim rests only on an analyst's judgment, the analyst has to state its applicability.

A **documented** claim states its applicability for four dimensions: environment, release, actor, and settings. The actor is a role or an identity, and each setting counts as a dimension of its own. Each dimension is all, a list, or unknown. The release is unknown unless the document names it. For the application's own code, it is the release from which the code was taken. The other three are all unless the document limits them.

A read request can name a value for each dimension. A setting is named together with its value. Only the dimensions that the request names are compared:

| Claim | Requested context | Result |
|---|---|---|
| Applies where it was seen | Same as a context in which it was seen | Match |
| Applies where it was seen | Any other context | Possible |
| States its applicability | Every named dimension is all, or lists the requested value | Match |
| States its applicability | A dimension lists only other values | No match |
| States its applicability | A dimension is unknown, and no dimension excludes the request | Possible |

A statement about a role matches an identity known to hold that role. A statement seen with one identity is only possible for others with the same role. If several claims cover a record, the best result is used. A claim that covers only some values of a record counts for those values, not for the whole record.

Some records belong to one environment, such as an object, an identity, a host, or a captured request. A request that names such a record also names its environment. If the environment is known but no release is named, the release last seen there is used, or for a captured request the one that ran at that time. A statement seen there only under another release is then possible, and one that is stated only for other releases does not match. A document that names no release still matches, because the request did not name one either. The response says which release was used.

#### Unknown releases

Each environment runs one release at a time. If its version is unknown, a **release window** stands in for it: a Release record that covers the period in which no change was noticed. All observations within one window count as the same release, even if they come from different sessions. A new window starts when evidence shows that the application changed, such as a different version number, changed frontend files, or changed behavior that an analyst confirms. If two versions run side by side for a time, for example while a new one is introduced step by step, no new window starts whenever they alternate. The version that a person received is then recorded as a Setting.

### Conflicts

Two claims conflict when they give different values for the same part of the same record, that part can have only one value, and both can apply in the same context. Records are compared as definitions, not as particular revisions. Two permissions of one role for the same operation also conflict if one is `allow` and the other `none`, their limits are the same, and an object can lie in the reach of both.

| Contexts | Result |
|---|---|
| They share a context | Both claims become disputed and are linked through `contradicted_by`. |
| At least one dimension is unknown, so they might share one | Both keep their standing. A mapping gap names the unknown dimension. |
| They share none | No conflict. The record receives a second revision, and each revision states where it applies. |

A setting that neither claim names or records does not count as an unknown dimension. An observation that contradicts a claim is treated in the same way, even if no opposing claim has been written. A candidate does not put an accepted claim in dispute. It is shown with the claim that it contradicts and waits for review.

An observation shows that a type or value occurs, not that no other one does, so observed types add up. A document that states the type of a field names all of its types, so an observed type that is missing there contradicts it.

Statements that contradict each other all stand unless they certainly share a context. They can be two revisions, two permissions, or a record that is present in one release and absent in another. A view uses the one that matches the requested context instead of one that is only possible there. If this does not decide it, the view returns all of them, each with where it applies.

An expected rule and an observed decision are different statements, so they do not conflict in this sense. Both stand, as described in section 5.

An analyst settles a dispute in this order:

1. **Check the context.** If the values hold in different contexts, create a second revision and limit each claim to its own.
2. **Check the subject.** If the claims describe two concepts recorded as one, split the definition.
3. **Compare the evidence** for the question being asked, using the table below. The better-supported claim becomes active, and the other is withdrawn. If the record held the wrong value, it receives a corrected revision.
4. **Leave it disputed** if the evidence does not decide it. Disputed is a valid final standing, and views return both sides.

| Question | Strongest evidence |
|---|---|
| What does the interface show or offer? | Rendered observations from app_explorer |
| What was sent and returned? | Captures from caido |
| What can the frontend do, including paths not yet observed? | Frontend code from js_analyst |
| What is intended, such as purpose, rules, and permissions? | Specifications and business documents |
| What does the server do? | Backend source or traces, then observed results. UI feedback alone is weaker. |

This table guides the analyst. No source outranks the others for every question, and a ranking never settles a dispute automatically. Newer evidence does not win only because it is newer.

### Time

Preserve separately:

- When an observation occurred, if known.
- When it was recorded in the map.
- When a definition or claim is said to apply, if known.
- When a current summary was last modified.

Editing a description must not make old evidence appear newly observed. A timestamp alone does not determine whether a claim remains applicable; release and context changes also matter.

### State after a change

An object is in the state in which it was last seen, unless a later request changed it. The new state then follows from the transitions that the outcomes of this request trigger:

- A transition that starts at the last known state applies. For an object that the request created, one without an earlier state applies. If the request had several outcomes, each counts once, in whichever order they fit together.
- If no transition starts at this state, the object stays in it if all of them lead to it.
- Otherwise the state is not known from then on. The same holds if the only links that fit are candidates, disputed, conditional, or possibly applicable, or if the request changed several objects of this type.
- If the earlier state is not known, the new one is known only if every possible earlier state leads to the same one.

If the answer to the request shows the state, that counts instead. Views say whether a state was seen, or which operation it follows from.

A run of a workflow is judged by the first state that was seen after its last step, and before another change or run. If none was seen, it is judged by the state that follows from the last step.

### Causality and outcomes

Closeness in time supports only `correlated_with` between the interactions involved. Stronger relationships need stronger evidence:

| Relationship | Enough evidence, beyond documentation or code |
|---|---|
| `invokes` | A cause reported by the browser. Otherwise, the same request follows the same action, before any other action, in at least two separate tries, and does not appear when nothing is done. A request that is also sent every time the resulting state is opened by its address, before the page is at rest, belongs to that state. If the state was never opened that way, the request must be sent in every other way in which the state was reached, and in at least two. If it is sent every time an area appears that was not shown before, on at least three screens, it belongs to that area instead. Entering an address that is already open does not count as opening it if the browser loads nothing. A request that the page repeats at regular intervals belongs to no action, but to the area that was shown every time, or else to each state in which it was repeated. At least three in a row show this, without a user action or a page load in between, or the page itself states the interval. |
| `supplies_field` | The value matches and is distinctive, or it matches for at least two different values, and the source never held another value when the request was sent. Matching names alone are not enough. If several fields of a response hold the value, only the one with the same name can be the source. If a request names an object and repeats at least three of its values under the same names, these values come from the last response about that object in the same session. When the browser submits an HTML form, the form itself is enough: a visible input supplies the field that has its name, and so does a hidden input whose value did not change on the page. If the address of the open page and an earlier response both hold the value every time, the page address is the source, because the response usually depends on it as well. The page address needs the same evidence, unless the request goes to the address of the open page itself. |
| `leads_to` | The states or external Components before and after were both recognized, and the cause was recorded. |
| `triggers_transition` | The object was seen in both states, or the response reports the new state, and no other operation changed it in between. |

A value counts as fixed if the operation's selector requires it, or if at least two ordinary requests with this contract had it and none had another. If a request repeats a field, all of its values together count as one value. If each operation or release that uses the contract always sent its own value, this applies to each of them separately. A known source takes precedence.

UI feedback and business state have separate observations. An acknowledgment, progress indicator, and later visible result may concern the same workflow while establishing different stages of it.

## 7. Source recording contracts

Every submitted observation needs a source identifier, the source's own record identifier where one exists, observation kind, origin, capture/recording time distinction, available context, and an artifact or source reference. Missing context remains explicit. Original evidence must remain distinguishable from normalized interpretations.

The last column lists the claims that ingestion can make active without review. Everything else that a source contributes is a candidate. A claim in this list includes the records that it needs, such as the states at both ends of a `leads_to`.

| Source | Permitted contribution | Required distinction | Active without review |
|---|---|---|---|
| katana | Discovered locations, including candidate hosts and endpoints; markup references; link/form discovery context | A reference was discovered; behavior and complete visit history are separate knowledge. | Hosts, and endpoints whose answer differs from the site's answer to an address that does not exist |
| caido | Captured network interactions, request/response representations, available timing and correlation | Transport observations do not automatically establish feature purpose, expected permission, or persistent business effects. | Endpoints, fields and types seen, fields without which an operation succeeded, response statuses, and sign-in methods used. The class of an outcome is an interpretation: some applications answer a wrong password with status 403. |
| js_analyst | Frontend definitions, route/handler references, client-side contract candidates, source locations | Frontend implementation evidence does not establish unknown server-side behavior. | Routes and page addresses declared in the code |
| app_explorer | Rendered observations, visible controls, interaction occurrences, feedback, observed navigation | Control presence, enabled state, use, and resulting outcome remain distinct facts. | `opens`, `includes_area`, `control_in_state`, `offers`, `uses_control`, and `leads_to` between recognized states or external Components |
| manual | Analyst classifications, domain interpretations, roles and permissions, documentation references, corrections, assessment records | The author identifies whether the contribution is documented, directly observed, or inferred. | Whatever the author accepts |
| optional specifications/source/traces | Additional contracts, intended rules, source bindings, implementation relationships | Availability, authority, version, and applicability must be recorded; these sources are not assumed present. | Everything the document states |

Normalization can identify candidate entities and links. It must preserve uncertainty and source lineage instead of promoting every candidate into an established fact.

### Origin of an interaction

Every interaction records how it came about. This cannot be worked out reliably later, so it is recorded at import.

| Origin | Meaning | What it can support |
|---|---|---|
| Normal | Sent by the application's own interface, or by another client as documented, during ordinary use | Any observed claim |
| Crawled | Sent by a crawler that follows discovered references | Claims about addresses, links, and responses, but not about ordinary use |
| Altered | Replayed, changed, or guessed by a person or tool | Claims about outcomes and access, and about addresses, fields, or values that ordinary use did not show, once an analyst accepts them |
| Unknown | The origin was not recorded | The same as altered |

What only altered requests have shown is marked as such, so it never becomes part of the description of ordinary use. If ordinary use has shown an operation, address, or field, altered requests are not added to its evidence. Otherwise it would count as seen in their contexts too, even where such a request failed. An altered request is linked to the request it was based on through `altered_from`, and to the check that made it through `made_request`.

## 8. Read-only LLM view contracts

### Common rules

- **Context:** every view accepts a mapping scope and a requested context. The response repeats the context used and names any dimension that the request left out.
- **Identifiers:** where a view accepts a record, it accepts a record identifier, a semantic key, an alias, or a name as a view shows it, such as `task 1 "Write report" (trial)`. If the identifier fits more than one record, the view returns the alternatives and does not choose one. A reference stands for the object that has it now. If no object has it now, the view takes the one that had it last, and says until when. Other objects that had the same reference are named with their periods. For a path that is not recorded, the view names the longest recorded beginning and the object to which that belongs or belonged. If a domain type is not recorded, it lists those that are.
- **Requests:** a request can name the parts of the response that it needs. A view refuses an input that it does not know instead of ignoring it. If a limit is above the maximum, the view uses the maximum and says so.
- **Contents:** each view returns resolved identifiers, a bounded set of related records, the basis of each statement next to its status, evidence references, and relevant unknown/conflict/applicability information.
- **Size:** larger results use continuation rather than an unbounded graph dump. Results have a fixed order, so continuing a request neither repeats nor skips records. In a list of related records, those that a condition or selector tests come first. A continuation names the state of the map to which it belongs, so if the map changed in between, the response says so.
- **Counts and hosts:** the number of observations and requests belongs to the requested context. The number in other contexts is given separately. Hosts are limited to the requested environment or, if only a release is named, to those where it was seen. Lists of objects are limited to the requested environment.
- **Completeness:** every definition, relationship, and attribute can be reached through at least one view.
- **Reading only:** a view returns recorded information. It does not visit the application, send a request, or perform a step.

### Views

| View | Input | Required contents |
|---|---|---|
| search_map | Text, a kind, or both; an optional related record | Matching records, why each one matched, and enough detail to choose one for another view. |
| describe_feature | Feature | Purpose and user goal, the larger feature and the smaller ones, relevant domain concepts, known UI-state and/or operation entry surfaces, screens and actions, workflows, operations, the rules that govern the feature and its operations, expected permissions, completion conditions, the probes, leads, and findings about any part of it, and gaps, except those of the smaller features. |
| describe_state | UI state | Recognition signals, screen or area, page addresses, applicable observations, whether one of them shows the state at rest, controls and their condition in this state, for one that varied also in how many of these observations it was shown, visible actions and their recorded availability, the states that follow, what causes each change, the controls that were shown every time there and never here, or the reverse, the operations invoked when it loads, and uncertainty. For a state of an area, this includes what is recorded for the area as a whole. |
| find_route | Destination; an optional start | The address that opens the destination, recorded routes between UI states with the cause, conditions, and evidence for each step, or the places where the map stops. |
| describe_operation | Logical operation or Event | Purpose, bindings with their endpoints, selectors, and sign-in methods, input fields, whether the server requires them, their fixed values, and where other values come from or, if this is unknown, some of the values seen, response fields with a recorded meaning or use and the number of the others, domain meaning, outcomes, triggered transitions and events, expected permissions, documented effects/rules, recorded occurrences, and gaps. For an event: where it arrives, what it carries, what raises it, and what follows. |
| trace_endpoint | Endpoint, a method and URL, or a network interaction | The address parameters and what they stand for, the screens the address opens, and the operations, UI actions, workflows, and features it serves, with the relationship behind each link and any missing link. |
| check_access | Identity or role, and logical operation; an optional object | The expected result, the roles, permissions, and rules that decide it, related rules, what was observed, and any difference. |
| describe_domain_type | Domain type or Object | Properties and domain associations with the controls and fields that represent them, the rules that govern them, lifecycles, and the outcomes or events that trigger each transition. For an object, also its known states, owners, links, and roles held on it, with their periods, and the occurrences that involve it. |
| describe_workflow | Workflow | Goal, known steps and branches, what each step performs and who performs it, relevant objects, rules, waits and what ends them, completion conditions, recorded runs with their object and how each one ended, and unresolved parts. |
| explain_claim | Claim, a record, or both | The records and values it covers, the revision of each record to which it refers, all revisions of the record with what changed and why, a value that differs from the record's, basis, applicability, supporting and contradicting evidence, history, and standing. For a record alone, every claim about it in short form. For both, only what the claim says about this record. |
| show_evidence | Any record or relationship; optional words | The captured material at its recorded position, with its context and origin. |
| list_mapping_gaps | Mapping scope; an optional record or kind of gap | The gaps defined in section 9, with the record concerned and what would close each one, and the gaps closed by a decision, with its reason; this is a data-coverage view. |

If operations share a contract, describe_operation only names the fields that this operation never sent, unless something is known about whether the server requires them.

These limits are starting values that can be adjusted after use:

| Limit | Default | Maximum |
|---|---|---|
| Records per page in search_map and list_mapping_gaps | 25 | 100 |
| Records in each related group in any other view | 25 | 100 |
| Steps in a route | 10 | 20 |
| Routes returned by find_route | 3 | 10 |
| Items returned by show_evidence | 5 | 25 |
| Captured content of one item in show_evidence | 20 KB | 200 KB |

### How statements are presented

| Statement | Presentation |
|---|---|
| Active, and the context matches | Returned as known. |
| Active, and the context is possible | Returned as possibly applicable, saying where it was seen or which dimension is unknown. |
| Candidate | Returned separately and marked as not accepted. |
| Disputed | Returned with both sides and their evidence. |
| The context does not match | Left out, even if it is disputed. The view states that statements exist for other contexts. |
| Stated to be absent, and the context matches | The record is left out of lists. If the request names it, or a search finds it, it is returned as absent, with this statement. |
| Superseded or withdrawn | Returned only by explain_claim. |

A further type or value that was seen only in other contexts is listed separately, with where it was seen. The same holds for a relationship that is known in the requested context under one condition, and was seen elsewhere under another condition or without one. If the request names no release, whatever was seen only with some releases names them. An observation of a page that was not at rest is marked.

explain_claim returns the requested claim whatever its standing or context.

Probes, leads, and findings linked through `about` are returned as separate annotations on the record they concern. For a feature, this includes every record that belongs to its screens, actions, and operations, such as an endpoint, field, outcome, or permission, and every probe whose requests performed one of these operations.

A response must distinguish historical observations from the current live interface. A recorded path does not establish that every transition remains available now.

### search_map

This view is the starting point when no identifier is known. It searches definitions, objects, identities, probes, leads, findings, and mapping scopes.

| Input | Meaning |
|---|---|
| Text | Compared with keys, aliases, display text, observed labels, object references, hostnames, values seen in fields, and recorded purpose or meaning. |
| Kind | One or more record kinds. A kind without text lists every record of that kind, such as all features. |
| Related record | Limits the results to records linked directly to this one, such as the findings about one operation. |

A request needs text or a kind. Each result contains the record identifier, semantic key, kind, display text, purpose or meaning, parent, standing, context result, and the part that matched. For a kind that has no view of its own, such as a role, host, or contract field, it also contains the record's attributes. If such a record matched exactly, the records linked directly to it are listed too. An operation is listed with its effects, a probe with its question and result, and a record that may be the same as another one with that other record.

Results are ordered by how they matched: exact key, alias, or reference, then display text, observed label, hostname, or value, then purpose or meaning. Records that match equally are ordered by kind and key. Records without a key are ordered by recording time, newest first.

- Captured content is not searched. The response says so when it has no results.
- An empty result means that nothing matching is recorded. It does not mean that the application lacks it.
- A source can use this view to look for an existing key or alias before it creates a definition.

### find_route

This view answers "how do I get from A to B?" using recorded navigation.

| Input | Meaning |
|---|---|
| Destination | A UI state, a screen, or a feature. A screen means any of its states. A feature means any of its entry states. |
| Start | The same kinds of record. If it is left out, routes begin at the states in which recorded exploration sessions began. |
| Limits | The maximum number of steps and routes. |

**Direct address.** If an endpoint `opens` the destination or its screen, that address comes first, with the values to fill in and whether each is required, the sign-in methods it accepts, its conditions, and what it opens when they do not hold. For a state of an area, only screens on which that state has been observed are used.

**A step** follows one `leads_to` relationship. The relationship starts at the current state, at an area that is present on the current screen, or at the current state of such an area. An area is present when the screen opens only if that is recorded, or after a step has opened it. A state of an area is also reached by opening a screen with which it is recorded to appear. The route then names any other state in which the area can appear there. A step can change the state of an area, such as opening a menu, without leaving the screen. A step that needs no user action is marked as automatic. A step that returns from an external Component says that what the user does there is not recorded. If a change is known in the requested context under one condition, only that condition counts, not one that was seen only elsewhere. Links found during discovery and workflow order do not create a step. A route does not return to the same screen state with the same states of its areas, and a route that only adds steps to a shorter one is left out. If the route signs in, the steps up to that point are compared with a visitor who is not signed in, not with the requested identity.

**Each route is classified by its weakest step:**

| Route | Condition |
|---|---|
| Known | Every step is active and matches the requested context. If the request names no context, there is one combination of environment, release, and identity or role in which every step is known. |
| Possible | Every step is active, but at least one is only possibly applicable, or no single context covers them all. |
| Unconfirmed | At least one step relies on a candidate or disputed claim. These routes are returned separately. |
| Left out | A step does not match the requested context. |

Known routes come first, then possible routes. Within each group, routes that change no data come first, then shorter ones, and equal ones are ordered by their keys. A route that changes data names the operations that do so. The response says how many further routes it leaves out.

**Each step returns** the starting state, the cause, the action and its controls, the inputs to fill in, the availability and outcome conditions, the resulting state, any other state to which the same cause can lead from there, the evidence, and when it was last observed. Expected permissions are included for operations that the action invokes. An input that lies outside the area of the control to use is listed at the route's first step on that screen, because filling it in can close a menu or dialog that the route has opened.

**When no route is recorded**, the response shows where the map stops:

- The states that can be reached from the start.
- The states from which the destination can be reached.
- Actions in the reachable states whose result is unknown, and controls there that nobody has tried. Those that share words with the destination come first, because they are the likeliest places for the missing step.
- The gap that this leaves, as defined in section 9.

Conditions are returned, not evaluated, except a test on the current screen, which decides whether a step can be used there. A route connects kinds of state, so it does not establish that a particular object, such as one specific task, is available to a particular identity. Use check_access for that question, and describe_workflow for the steps of a business goal.

### trace_endpoint

This view starts from an address or request and works back to the feature.

**Finding the endpoint.** A URL is compared with recorded endpoints as follows:

1. The hostname and port identify the Host, and `served_by` gives its sites in the requested environment.
2. The protocol and method must be the same.
3. The path is compared segment by segment, using the endpoint key rules in section 4. `{}` matches exactly one segment, or the varying part of one, and `{*}` matches one or more segments. If the site selects pages by a fragment, the fragment is part of the path.
4. The match with the fewest variable segments is preferred, where `{*}` counts as the number of segments that it covers. Then comes the one with the most fixed text, then one without `{*}`. A literal route therefore wins over a template. If several endpoints match equally, all are returned.

If the host is not recorded, the path is compared with every endpoint in the mapping scope, and matches are marked as possible. If the endpoint is not recorded, the response says so and returns any network interactions with the same method and path. A network interaction uses its `hit_endpoint` link when it has one.

**Following the links.** From the endpoint, the view follows these paths and labels the result:

| Link to feature | Path | Meaning |
|---|---|---|
| Page | Endpoint, screen (`opens`), feature (`has_screen`) | The address shows a screen that the feature uses. |
| Direct | Endpoint, operation (`binds_to`), feature (`exposes_operation`) | The feature is recorded as using this operation. |
| Through an action | Endpoint, operation (`binds_to`), action (`invokes`), feature (`has_action`) | The feature has an action that uses this operation. |
| Through a shared screen | Endpoint, operation (`binds_to`), action (`invokes`), state (`offers`), screen (`state_of`), feature (`has_screen`). The path can also start from a state or area that invokes the operation itself, or that an event at this endpoint changes (`leads_to`). | The operation can be reached from a screen that the feature uses. This does not establish that it belongs to the feature, because several features can share a screen. |

If the request content is available, the selectors of the bindings and the conditions of `opens` are compared with it, and only the operations and screens that match are followed. A match that is only possible is marked, and an earlier value that a selector used is shown. An operation that does not match only because of an earlier value is listed too, with that value. The response also names the objects in the request with their last known states, and says how the request differs from all recorded ones of the same operation. For a message, the direction is compared too: a message to the application is never an event. Otherwise every bound operation is returned with its selector.

**Required contents.** The response includes the endpoint, its site and hosts, the screens it opens, each operation with its contracts, outcomes, and expected permissions, the actions, states, areas, and events that lead to it, the workflow steps that perform it, the features found by each path, and a summary of the network interactions recorded in the requested context, by identity, origin, and time. Annotations on any of these records are included. For a method and URL, the latest recorded requests with the same path are listed too, with their person, time, and outcome. If the URL has a query string, theirs must be the same. For an interaction without an endpoint, such as an email, the response says what it was and which objects it names.

If no path reaches a feature, the missing link is named as a gap.

### check_access

This view answers "can this identity do this, to this object?"

It works out the expected result with the steps in section 5 and returns each role and permission that decided it, separately from those that were considered but did not. Rules that do not take part in these steps, but concern the feature, the type of the object, or another role's permission, are listed as related, with what they belong to and whether they hold now. It then lists the observed results separately: first for the same identity and object, then other results that the same roles decided. Holding the same role on an unrelated object is not enough. Each observed result shows whether the request was normal or altered, and which check made it.

| Expected | Observed | Response |
|---|---|---|
| Allowed or refused | Same | Both agree. If the permission was inferred from this same result, the response says so, because the agreement then confirms nothing. |
| Allowed or refused | Different | Both are returned, and the difference is marked. |
| Allowed or refused | Nothing recorded | Expected only; it has not been tried. |
| Unknown | Any | The observed results, with the missing permission named as a gap. |
| Disputed, or dependent on an unknown fact | Any | The observed results, with the dispute or fact that has to be settled first. |
| Absent: the operation is stated not to exist in this context | Any | The statement and the observed results. An accepted request is marked as a difference. |

If no object is named although the operation concerns one, the view returns the permissions with their reach instead of a single result.

### show_evidence

This view returns what was actually captured: the request and response, message, rendered observation, or document passage, at the position recorded by `captured_in`. For a claim, probe, lead, or finding, it returns each piece of evidence behind it, and for a lead also the checks about it. For a run of a workflow, it returns the occurrences in it, with the workflow and the object. For any other record, it returns the evidence of its claims. Long content is cut around the part that supports the statement, or around the words that the request names. For an interaction, it also returns the screens before and after it and the interactions linked to it. For an altered request, it also returns the request it was based on and what was changed, or says that it was not based on a recorded request. If the artifact is not available, the response says so and returns only what the map holds.

## 9. Completeness and unknowns

Completeness is evaluated within a declared Mapping scope. It is not inferred from endpoint count, graph size, or absence of new observations. A record belongs to the scope if a feature in scope uses it, or if nothing shows which feature does.

### Default checklist

Each feature in scope is checked against the same list. Nothing has to be written for this to happen. If nothing is recorded for an item about a feature that contains smaller ones, it is met if each of those to which it applies meets it.

| Item | Met when active claims cover |
|---|---|
| Purpose | The feature's purpose |
| Domain meaning | At least one domain type, and the properties that its input fields change |
| Entry surface | An entry state or an operation used as an entry |
| Operations | Each operation, with a binding to an endpoint |
| Contracts | The input fields of each binding, with their value sources |
| Outcomes | Success and at least one other outcome for each operation that changes data |
| Access | A permission for each role in scope, for each operation that concerns a domain type, with the exception under *Unknown access* below |
| Rules | The rules that govern the feature, or a decision that none are known |
| Workflow | The steps and who performs them, if more than one role or a wait is involved |

A **Mapping requirement** is stored only to add an item, change what satisfies it, or exclude it. It has:

- A target feature or record, and a statement of the information needed.
- Applicable contexts.
- Applicability: applicable, not applicable, or undetermined. A not-applicable or excluded item requires a reason.
- An explicit sufficiency condition: the required facts or relationships, the acceptable evidence basis, and any permitted exceptions.

The knowledge status of each item is calculated: unknown, partial if only some of the facts are covered, sufficient, or conflicting. Candidate claims do not satisfy an item, and an item that depends on a disputed claim is conflicting. Exclusions and non-applicable items are reported separately from established knowledge; they do not count as observed coverage.

Unknown is different from a supported statement of absence. A record may be structurally well formed while its application knowledge remains partial.

### Gaps

Gaps are calculated from the map, not stored, and in the same way for every view that lists them:

| Gap | Found when |
|---|---|
| Unexplained address | An endpoint has no operation and opens no screen. |
| Unplaced operation | An operation has no binding, or no feature exposes it or has an action that invokes it. |
| No known way in | A screen of a feature was opened only by its address. No recorded step leads to it from another screen. |
| Untried controls | No recorded action uses a control of a screen or area, and it supplies no field. |
| Unsettled state | No observation shows the state at rest, and no recorded change without a user action leads on from it. |
| Unknown result | An offered action has no `leads_to` relationship, or it has several from the same start, and neither an outcome nor a condition decides between them. |
| Unknown value source | An input field has no known source, although an operation requires it or sent it in every recorded request with this contract. The gap names these operations. |
| Untested requirement | It is not known whether the server requires a field that ordinary requests of an operation sent, and the operation's selector does not test it. There is one gap for each operation, with all of these fields. |
| Unclassified occurrence | A UI observation has no certain link to a state of a screen or to an external Component, or a normal request has no certain `instance_of` link. A request is left out if its endpoint opens a screen or is already listed as unexplained. |
| Unknown access | An operation that concerns a domain type has no permission for a role in scope. This is no gap if everyone who holds the role is allowed anyway, on every object and without a limit, by a role that everyone or every signed-in user holds. |
| Missing role | An identity opened an object in ordinary use, although none of its recorded roles allowed any operation on it. |
| Waiting for review | A claim is a candidate. |
| Conflict | Two claims contradict each other or might do so, or one reference is given for two objects of the same type in one environment at the same time. Each conflict is listed once, with both sides. |
| Unsupported statement | A substantive statement has no claim. |
| Checklist item not met | An item for a feature in scope, or a stored requirement for another record, is unknown, partial, or conflicting, or it is undetermined whether it applies. |

An analyst can close a gap with a decision and a reason, such as "out of scope". Only that decision is stored, in the Mapping scope. It names the kind of gap and every record that the gap names, so that it does not close another one.

## 10. Illustrative mapping slice

These examples explain record placement. They are not claims about an actual target application and are not a test procedure.

### A task-detail screen

- A Feature definition describes viewing task details, and a Domain type describes Task.
- A Screen and its UI states describe the task-detail presentation. A menu that appears on every screen is one Area.
- A UI observation records the rendered details under a particular context.
- A separate network interaction records the response that contains the task. It is linked to the Object for that task.
- Contract fields are linked to domain properties through supported claims.
- Documented permission rules and internal persistence details remain unknown unless a source establishes them.

If the screen also lets a user rename or complete a task, the relationships connect the interface to the business effect:

| From | Relationship | To |
|---|---|---|
| `endpoint:app/http/GET/tasks/{}` | opens | `screen:task-detail` |
| `screen:task-detail` | includes_area | `area:main-menu` |
| `ui-state:task-detail/open-task` | offers | `action:rename-task` and `action:complete-task` |
| `action:rename-task` | uses_control, input | `control:task-detail/textbox/title` |
| `control:task-detail/textbox/title` | supplies_field | `field:update-task-input/body/title` |
| `action:rename-task` | invokes | `operation:rename-task` |
| `action:complete-task` | invokes | `operation:complete-task` |
| both operations | binds_to, each with a selector | `endpoint:app/http/PATCH/api/tasks/{}` |
| `ui-state:task-detail/open-task` | leads_to, caused by `action:complete-task` with `outcome:complete-task/success` | `ui-state:task-detail/completed-task` |
| `outcome:complete-task/success` | triggers_transition | `transition:task/status/open>completed` |

The two operations share an endpoint. The selector for renaming is that `field:update-task-input/body/title` is present. The selector for completing is that `field:update-task-input/body/done` is `true`. If the application sent the whole task with every change, both fields would always be present. The selector for renaming would then also require that the title `is not` `property:task/title`, which stands for the title that the task had before.

### Access to one object

Bob is a reader on project Alpha and an admin on project Beta. Task 1 belongs to Alpha, and task 9 belongs to Beta.

| Record | Contents |
|---|---|
| has_role | Bob, `role:project-reader`, on Alpha |
| has_role | Bob, `role:project-admin`, on Beta |
| linked_to | Task 1 to Alpha, and task 9 to Beta, by `association:task/belongs-to/project` |
| Permission | `permission:project-reader/complete-task/none/within` |
| Permission | `permission:project-admin/complete-task/allow/within` |

`check_access` for Bob, `operation:complete-task`, and task 1 returns refused, because only the reader role reaches Alpha. For task 9 it returns allowed. If Bob then completes task 1 with a replayed request, the map keeps the expected refusal and the observed success, and marks the difference.

### Two sources that disagree

A specification says that `field:task/body/dueDate` is a date-time. A captured response from staging, release 2.4, contains only a date. The record holds date-time, and the observed claim holds the value date.

1. The specification does not say which release it describes. The claims might conflict, so both stay active, and a mapping gap names the release.
2. If the specification describes release 2.4, the claims share a context. Both become disputed until an analyst compares the evidence.
3. If the specification describes release 2.3, there is no conflict. The field receives a second revision with the type date, which applies to release 2.4.

### A process with two people

Erin submits a page for approval, and Mona approves it.

- `step:publish-page/submit` has `step_role` `role:editor`, and `step:publish-page/approve` has `role:moderator`.
- `step:publish-page/wait-for-decision` waits for `transition:page/approval/in-progress>approved`.
- One Workflow occurrence holds the run. Erin's and Mona's requests are linked to it through `part_of_run`, each with its own context.
- Both requests go to `endpoint:admin/http/POST/pages/{}/edit`. Their selectors tell submitting from approving.
- Approving triggers two transitions, because publication and approval are separate lifecycles.
- Submitting raises `event:approval-requested`, which reaches Mona by email.

The point is that presentation, interface, domain meaning, and evidence share explicit links without being collapsed into one endpoint record.

## 11. Definition-review criteria

The conceptual specification is ready for physical translation when:

1. The mapping boundary and source assumptions are explicit.
2. Each canonical concept has a meaning, identity rule, and definition/occurrence classification.
3. Each relationship has endpoints, direction, cardinality, applicability, and integrity conditions.
4. Each substantive claim has a route to provenance and context.
5. Each source has an agreed recording contract.
6. Each LLM view has bounded inputs and required response contents.
7. Completeness is defined through scoped information requirements and explicit gaps.
8. Translating the model to SurrealQL requires storage choices rather than inventing new meanings for the core records.
9. The model has been tried on at least two running applications of different kinds, and the resulting maps answer every question in section 2 correctly.

Criteria 1 to 8 are a design review, for which a running database is not a prerequisite. Criterion 9 needs running applications, because a specification can be consistent with itself and still be unable to describe a real one.

## 12. Next implementation deliverable

After resolving the conceptual review items, translate the model into a version-specific SurrealQL schema and a data dictionary:

- Map conceptual records to tables, typed embedded values, and relation tables.
- Make identity, relation cardinality, required context, and provenance constraints explicit where enforceable.
- Specify which cross-record invariants are enforced by the database and which by ingestion logic.
- Resolve optional-value and uniqueness behavior for the selected database version.
- Define the read-view shapes and any derived summaries.

Actual application coverage can only be reported after application evidence has populated the model. This draft makes no coverage or exhaustiveness claim about an application.

## Basis

This document is a proposed design for a new database. Entity names, relationship names, and read-view names are design proposals, not claims about existing application integrations.

## Independent coverage inventory

Use the independent coverage_case inventory before treating a mapping run as complete. It records discovered surfaces and contexts even when the map has no corresponding feature. Query fn::review_mapping(application, scope) for coverage, Quest checklist gaps, and integrity counts separately. Its database readiness is preliminary. Run application_mapping_audit.py against an independently maintained inventory and local artifact bytes, then require a fresh reviewer to reconstruct the application from only the stored map and evidence. A route-level reconciliation cannot close deeper states, workflows, actors, or data contexts. Keep unknown and blocked cases explicit; see application_mapping_coverage.md.
