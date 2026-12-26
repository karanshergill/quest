-- Application map: example
-- The four cases from section 10 of the specification, written for this schema. The application is made up.
-- Load it into a database of its own, after application_mapping_schema.surql and application_mapping_views.surql.
-- At the end of this file there are questions to try, with the answers that they give.

-- ============================================================================
-- Application, deployment and scope
-- ============================================================================

CREATE application:taskapp SET slug = 'taskapp', name = 'Task app', description = 'Tasks of a team, and pages that a second person approves.';
CREATE environment:staging SET application = application:taskapp, slug = 'staging', name = 'Staging';
CREATE release:r23 SET application = application:taskapp, version = '2.3';
CREATE release:r24 SET application = application:taskapp, version = '2.4';
CREATE site:app   SET application = application:taskapp, slug = 'app',   name = 'App';
CREATE site:admin SET application = application:taskapp, slug = 'admin', name = 'Admin';
CREATE host:h1 SET hostname = 'app.example.com', port = 443;
RELATE site:app->served_by:app->host:h1     SET environment = environment:staging;
RELATE site:admin->served_by:admin->host:h1 SET environment = environment:staging, path = '/admin';

CREATE feature:view_task     SET application = application:taskapp, slug = 'view-task',     name = 'View task details', purpose = 'Read one task.';
CREATE feature:edit_task     SET application = application:taskapp, slug = 'edit-task',     name = 'Edit a task',       purpose = 'Rename and complete a task.';
CREATE feature:publish_pages SET application = application:taskapp, slug = 'publish-pages', name = 'Publish pages',     purpose = 'Publish a page after a second person approved it.';

-- ============================================================================
-- Domain: what the application is about
-- ============================================================================

CREATE domain_type:task    SET application = application:taskapp, slug = 'task',    name = 'Task';
CREATE domain_type:project SET application = application:taskapp, slug = 'project', name = 'Project';
CREATE domain_type:page    SET application = application:taskapp, slug = 'page',    name = 'Page';
CREATE property:title    SET domain_type = domain_type:task, slug = 'title',    name = 'Title';
CREATE property:due_date SET domain_type = domain_type:task, slug = 'due-date', name = 'Due date';
RELATE domain_type:task->association:task_project->domain_type:project SET slug = 'belongs-to', name = 'belongs to', kind = 'containment';

CREATE state:task_open      SET domain_type = domain_type:task, lifecycle = 'status', slug = 'open',      name = 'Open';
CREATE state:task_completed SET domain_type = domain_type:task, lifecycle = 'status', slug = 'completed', name = 'Completed';
CREATE transition:task_completed SET domain_type = domain_type:task, lifecycle = 'status', from_state = state:task_open, to_state = state:task_completed;

-- a page has two separate lifecycles
CREATE state:page_draft       SET domain_type = domain_type:page, lifecycle = 'approval',    slug = 'draft',       name = 'Draft';
CREATE state:page_in_progress SET domain_type = domain_type:page, lifecycle = 'approval',    slug = 'in-progress', name = 'Waiting for approval';
CREATE state:page_approved    SET domain_type = domain_type:page, lifecycle = 'approval',    slug = 'approved',    name = 'Approved';
CREATE state:page_hidden      SET domain_type = domain_type:page, lifecycle = 'publication', slug = 'hidden',      name = 'Hidden';
CREATE state:page_live        SET domain_type = domain_type:page, lifecycle = 'publication', slug = 'live',        name = 'Live';
CREATE transition:page_submitted SET domain_type = domain_type:page, lifecycle = 'approval',    from_state = state:page_draft,       to_state = state:page_in_progress;
CREATE transition:page_approved  SET domain_type = domain_type:page, lifecycle = 'approval',    from_state = state:page_in_progress, to_state = state:page_approved;
CREATE transition:page_live      SET domain_type = domain_type:page, lifecycle = 'publication', from_state = state:page_hidden,      to_state = state:page_live;
CREATE event:approval_requested SET application = application:taskapp, slug = 'approval-requested', name = 'Approval requested', meaning = 'The moderators get an email.';

-- ============================================================================
-- Interface: the screen with one task
-- ============================================================================

CREATE screen:task_detail SET application = application:taskapp, slug = 'task-detail', name = 'Task';
CREATE area:main_menu     SET application = application:taskapp, slug = 'main-menu',   name = 'Main menu';
CREATE ui_state:open_task      SET parent = screen:task_detail, slug = 'open-task',      name = 'Open task',
	recognized_by = [{ subject: 'visible text', comparison: 'contains', value: 'Complete task' }];
CREATE ui_state:completed_task SET parent = screen:task_detail, slug = 'completed-task', name = 'Completed task',
	recognized_by = [{ subject: 'visible text', comparison: 'contains', value: 'This task is completed' }];
CREATE control:title    SET parent = screen:task_detail, control_type = 'textbox', slug = 'title',    label = 'Title';
CREATE control:complete SET parent = screen:task_detail, control_type = 'button',  slug = 'complete', label = 'Complete task';
CREATE action:rename_task   SET application = application:taskapp, slug = 'rename-task',   name = 'Rename task';
CREATE action:complete_task SET application = application:taskapp, slug = 'complete-task', name = 'Complete task';

-- ============================================================================
-- Operations, addresses and contracts
-- ============================================================================

CREATE operation:view_task     SET application = application:taskapp, slug = 'view-task',     name = 'View task';
CREATE operation:rename_task   SET application = application:taskapp, slug = 'rename-task',   name = 'Rename task';
CREATE operation:complete_task SET application = application:taskapp, slug = 'complete-task', name = 'Complete task';
CREATE operation:submit_page   SET application = application:taskapp, slug = 'submit-page',   name = 'Submit page for approval';
CREATE operation:approve_page  SET application = application:taskapp, slug = 'approve-page',  name = 'Approve page';
CREATE outcome:viewed    SET operation = operation:view_task,     slug = 'success', name = 'Task shown',     class = 'success';
CREATE outcome:renamed   SET operation = operation:rename_task,   slug = 'success', name = 'Task renamed',   class = 'success';
CREATE outcome:completed SET operation = operation:complete_task, slug = 'success', name = 'Task completed', class = 'success';
CREATE outcome:submitted SET operation = operation:submit_page,   slug = 'success', name = 'Page submitted', class = 'success';
CREATE outcome:approved  SET operation = operation:approve_page,  slug = 'success', name = 'Page approved',  class = 'success';

CREATE endpoint:task_page   SET site = site:app,   protocol = 'http', method = 'GET',   route = '/tasks/{}';
CREATE endpoint:get_task    SET site = site:app,   protocol = 'http', method = 'GET',   route = '/api/tasks/{}';
CREATE endpoint:update_task SET site = site:app,   protocol = 'http', method = 'PATCH', route = '/api/tasks/{}';
CREATE endpoint:edit_page   SET site = site:admin, protocol = 'http', method = 'POST',  route = '/pages/{}/edit';

-- the parameters of an address belong to a contract too. It has no name of its own, so its key comes from the endpoint
CREATE contract:update_task_address SET application = application:taskapp, at = endpoint:update_task, part = 'address';
CREATE field:update_task_id SET contract = contract:update_task_address, place = 'path', path = 'tasks', types = ['integer'], requirement = 'required';
CREATE contract:get_task_address SET application = application:taskapp, at = endpoint:get_task, part = 'address';
CREATE field:get_task_id SET contract = contract:get_task_address, place = 'path', path = 'tasks', types = ['integer'], requirement = 'required';
CREATE contract:edit_page_address SET application = application:taskapp, at = endpoint:edit_page, part = 'address';
CREATE field:edit_page_id SET contract = contract:edit_page_address, place = 'path', path = 'pages', types = ['integer'], requirement = 'required';

CREATE contract:update_task_input SET application = application:taskapp, slug = 'update-task-input';
CREATE field:input_title SET contract = contract:update_task_input, place = 'body', path = 'title', types = ['string'],  requirement = 'accepted when left out';
CREATE field:input_done  SET contract = contract:update_task_input, place = 'body', path = 'done',  types = ['boolean'], requirement = 'accepted when left out';
CREATE contract:task SET application = application:taskapp, slug = 'task';
CREATE field:task_id       SET contract = contract:task, place = 'body', path = 'id',      types = ['integer'];
CREATE field:task_title    SET contract = contract:task, place = 'body', path = 'title',   types = ['string'];
CREATE field:task_done     SET contract = contract:task, place = 'body', path = 'done',    types = ['boolean'];
CREATE field:task_due_date SET contract = contract:task, place = 'body', path = 'dueDate', types = ['date-time'];
CREATE field:task_project  SET contract = contract:task, place = 'body', path = 'project', types = ['integer'];
CREATE contract:edit_page_input SET application = application:taskapp, slug = 'edit-page-input';
CREATE field:page_action SET contract = contract:edit_page_input, place = 'body', path = 'action', types = ['string'], requirement = 'required';

-- ============================================================================
-- Relationships. An ID after the name of the relationship makes it easy to name in a claim
-- ============================================================================

-- the task on the screen, from the interface to the business effect
RELATE endpoint:task_page->opens:e1->screen:task_detail;
RELATE screen:task_detail->includes_area:e1->area:main_menu SET usable = true;
RELATE feature:view_task->has_screen:e1->screen:task_detail SET role = 'primary';
RELATE feature:edit_task->has_screen:e2->screen:task_detail SET role = 'supporting';
RELATE feature:edit_task->has_action:e1->action:rename_task;
RELATE feature:edit_task->has_action:e2->action:complete_task;
RELATE feature:view_task->concerns_domain:e1->domain_type:task;
RELATE screen:task_detail->presents:e1->domain_type:task;
RELATE control:title->control_in_state:e1->ui_state:open_task    SET visible = 'yes', enabled = 'yes';
RELATE control:complete->control_in_state:e2->ui_state:open_task SET visible = 'yes', enabled = 'yes';
RELATE ui_state:open_task->offers:e1->action:rename_task;
RELATE ui_state:open_task->offers:e2->action:complete_task;
RELATE action:rename_task->uses_control:e1->control:title      SET role = 'trigger and input';
RELATE action:complete_task->uses_control:e2->control:complete SET role = 'trigger';
RELATE control:title->supplies_field:e1->field:input_title;
RELATE ui_state:open_task->invokes:e1->operation:view_task;
RELATE action:rename_task->invokes:e2->operation:rename_task;
RELATE action:complete_task->invokes:e3->operation:complete_task;
RELATE feature:view_task->exposes_operation:e1->operation:view_task     SET role = 'entry';
RELATE feature:edit_task->exposes_operation:e2->operation:rename_task   SET role = 'entry';
RELATE feature:edit_task->exposes_operation:e3->operation:complete_task SET role = 'entry';

-- two operations share one endpoint. The selectors tell them apart
RELATE operation:view_task->binds_to:e1->endpoint:get_task;
RELATE operation:rename_task->binds_to:e2->endpoint:update_task   SET selector = [{ subject: field:input_title, comparison: 'is present' }];
RELATE operation:complete_task->binds_to:e3->endpoint:update_task SET selector = [{ subject: field:input_done, comparison: 'is', value: true }];
RELATE endpoint:get_task->accepts_contract:e1->contract:get_task_address;
RELATE endpoint:update_task->accepts_contract:e2->contract:update_task_address;
RELATE endpoint:update_task->accepts_contract:e3->contract:update_task_input SET representation = 'application/json';
RELATE endpoint:get_task->returns_contract:e1->contract:task    SET recognized_by = [{ subject: 'response status', comparison: 'is', value: 200 }];
RELATE endpoint:update_task->returns_contract:e2->contract:task SET recognized_by = [{ subject: 'response status', comparison: 'is', value: 200 }];

-- what the fields mean. A field that identifies an object represents its type
RELATE field:get_task_id->field_represents:e1->domain_type:task;
RELATE field:update_task_id->field_represents:e2->domain_type:task;
RELATE field:task_id->field_represents:e3->domain_type:task;
RELATE field:task_title->field_represents:e4->property:title;
RELATE field:input_title->field_represents:e5->property:title;
RELATE field:task_due_date->field_represents:e6->property:due_date;
RELATE field:task_project->field_represents:e7->association:task_project SET end = 'out';

RELATE operation:view_task->concerns_object:e1->domain_type:task     SET effects = ['read'];
RELATE operation:rename_task->concerns_object:e2->domain_type:task   SET effects = ['update'];
RELATE operation:complete_task->concerns_object:e3->domain_type:task SET effects = ['update'];
RELATE ui_state:open_task->leads_to:e1->ui_state:completed_task SET cause = action:complete_task, outcome = outcome:completed;
RELATE outcome:completed->triggers_transition:e1->transition:task_completed;

-- the approval of a page
RELATE feature:publish_pages->concerns_domain:e2->domain_type:page;
RELATE feature:publish_pages->exposes_operation:e4->operation:submit_page  SET role = 'entry';
RELATE feature:publish_pages->exposes_operation:e5->operation:approve_page SET role = 'entry';
RELATE operation:submit_page->binds_to:e4->endpoint:edit_page  SET selector = [{ subject: field:page_action, comparison: 'is', value: 'submit' }];
RELATE operation:approve_page->binds_to:e5->endpoint:edit_page SET selector = [{ subject: field:page_action, comparison: 'is', value: 'approve' }];
RELATE endpoint:edit_page->accepts_contract:e4->contract:edit_page_address;
RELATE endpoint:edit_page->accepts_contract:e5->contract:edit_page_input SET representation = 'application/x-www-form-urlencoded';
RELATE field:edit_page_id->field_represents:e8->domain_type:page;
RELATE operation:submit_page->concerns_object:e4->domain_type:page  SET effects = ['update'];
RELATE operation:approve_page->concerns_object:e5->domain_type:page SET effects = ['update'];
RELATE outcome:submitted->triggers_transition:e2->transition:page_submitted;
RELATE outcome:submitted->raises:e1->event:approval_requested;
-- one operation, two transitions, because approval and publication are separate lifecycles
RELATE outcome:approved->triggers_transition:e3->transition:page_approved;
RELATE outcome:approved->triggers_transition:e4->transition:page_live;

-- ============================================================================
-- Workflow
-- ============================================================================

CREATE workflow:publish_page SET application = application:taskapp, slug = 'publish-page', name = 'Publish a page', goal = 'A page is live after a second person approved it.';
CREATE step:submit    SET workflow = workflow:publish_page, slug = 'submit',            name = 'Submit',            kind = 'operation';
CREATE step:wait      SET workflow = workflow:publish_page, slug = 'wait-for-decision', name = 'Wait for decision', kind = 'wait condition';
CREATE step:approve   SET workflow = workflow:publish_page, slug = 'approve',           name = 'Approve',           kind = 'operation';
CREATE step:published SET workflow = workflow:publish_page, slug = 'published',         name = 'Published',         kind = 'completion condition';
RELATE workflow:publish_page->realizes:e1->feature:publish_pages;
RELATE step:submit->step_transition:e1->step:wait;
RELATE step:wait->step_transition:e2->step:approve;
RELATE step:approve->step_transition:e3->step:published SET condition = [{ subject: state:page_live, comparison: 'is present' }];
RELATE step:submit->step_performs:e1->operation:submit_page;
RELATE step:approve->step_performs:e2->operation:approve_page;
RELATE step:wait->step_waits_for:e1->transition:page_approved;

-- ============================================================================
-- Access
-- ============================================================================

CREATE role:project_reader SET application = application:taskapp, slug = 'project-reader', name = 'Reader of a project';
CREATE role:project_admin  SET application = application:taskapp, slug = 'project-admin',  name = 'Admin of a project';
CREATE role:editor         SET application = application:taskapp, slug = 'editor',         name = 'Editor';
CREATE role:moderator      SET application = application:taskapp, slug = 'moderator',      name = 'Moderator';
CREATE permission:reader_complete    SET role = role:project_reader, operation = operation:complete_task, effect = 'none',  reach = 'within';
CREATE permission:admin_complete     SET role = role:project_admin,  operation = operation:complete_task, effect = 'allow', reach = 'within';
CREATE permission:editor_submit      SET role = role:editor,         operation = operation:submit_page,   effect = 'allow', reach = 'any';
CREATE permission:moderator_approve  SET role = role:moderator,      operation = operation:approve_page,  effect = 'allow', reach = 'any';
RELATE step:submit->step_role:e1->role:editor;
RELATE step:approve->step_role:e2->role:moderator;

-- ============================================================================
-- What exists in the environment: people and objects
-- ============================================================================

CREATE identity:bob  SET environment = environment:staging, name = 'bob',  references = { id: '7' };
CREATE identity:erin SET environment = environment:staging, name = 'erin', references = { id: '8' };
CREATE identity:mona SET environment = environment:staging, name = 'mona', references = { id: '9' };
CREATE object:alpha SET environment = environment:staging, domain_type = domain_type:project, name = 'Alpha',        references = [{ value: '1' }];
CREATE object:beta  SET environment = environment:staging, domain_type = domain_type:project, name = 'Beta',         references = [{ value: '2' }];
CREATE object:task1 SET environment = environment:staging, domain_type = domain_type:task,    name = 'Pay invoice',  references = [{ value: '1' }];
CREATE object:task9 SET environment = environment:staging, domain_type = domain_type:task,    name = 'Write report', references = [{ value: '9' }];
CREATE object:page4 SET environment = environment:staging, domain_type = domain_type:page,    name = 'Opening hours', references = [{ value: '4' }];
RELATE identity:bob->has_role:e1->role:project_reader SET held_on = object:alpha;
RELATE identity:bob->has_role:e2->role:project_admin  SET held_on = object:beta;
RELATE identity:erin->has_role:e3->role:editor    SET held_on = 'application';
RELATE identity:mona->has_role:e4->role:moderator SET held_on = 'application';
RELATE object:task1->linked_to:e1->object:alpha SET association = association:task_project;
RELATE object:task9->linked_to:e2->object:beta  SET association = association:task_project;

-- ============================================================================
-- Evidence: what was seen
-- ============================================================================

CREATE artifact:capture SET application = application:taskapp, source = 'caido',  artifact_type = 'traffic capture', name = 'Capture of day 1',  reference = '/captures/day-1.jsonl', availability = 'available';
CREATE artifact:pages   SET application = application:taskapp, source = 'app_explorer', artifact_type = 'page snapshots', name = 'Pages of day 1', reference = '/captures/pages-1.jsonl', availability = 'available';
CREATE artifact:api_doc SET application = application:taskapp, source = 'manual', artifact_type = 'specification',   name = 'API description',   reference = '/documents/api.md',     availability = 'available';
CREATE artifact:guide   SET application = application:taskapp, source = 'manual', artifact_type = 'user guide',      name = 'User guide',        reference = '/documents/guide.md',   availability = 'available';

CREATE observation_context:bob  SET application = application:taskapp, environment = environment:staging, release = release:r24, identity = identity:bob,  settings = [];
CREATE observation_context:erin SET application = application:taskapp, environment = environment:staging, release = release:r24, identity = identity:erin, settings = [];
CREATE observation_context:mona SET application = application:taskapp, environment = environment:staging, release = release:r24, identity = identity:mona, settings = [];

CREATE ui_observation:open SET context = observation_context:bob, source = 'app_explorer', source_id = 'page-1', observed_at = d'2026-12-24T09:00:08Z', title = 'Write report',
	address_requested = 'https://app.example.com/tasks/9', address_shown = 'https://app.example.com/tasks/9', unchanged_for = 6s, request_open = false;
CREATE ui_observation:done SET context = observation_context:bob, source = 'app_explorer', source_id = 'page-2', observed_at = d'2026-12-24T09:05:09Z', title = 'Write the report',
	address_shown = 'https://app.example.com/tasks/9', unchanged_for = 6s, request_open = false;

CREATE interaction_occurrence:page SET context = observation_context:bob, source = 'caido', source_id = '1', observed_at = d'2026-12-24T09:00:00Z', kind = 'network', origin = 'normal', direction = 'request',
	method = 'GET', url = 'https://app.example.com/tasks/9', status = 200, endpoint = endpoint:task_page, endpoint_match = 'method and route';
CREATE interaction_occurrence:view SET context = observation_context:bob, source = 'caido', source_id = '2', observed_at = d'2026-12-24T09:00:01Z', kind = 'network', origin = 'normal', direction = 'request',
	method = 'GET', url = 'https://app.example.com/api/tasks/9', status = 200, endpoint = endpoint:get_task, endpoint_match = 'method and route';
CREATE interaction_occurrence:click_rename SET context = observation_context:bob, source = 'app_explorer', source_id = 'click-1', observed_at = d'2026-12-24T09:03:00Z', kind = 'ui', origin = 'normal',
	summary = 'Types a new title and leaves the field', before = ui_observation:open;
CREATE interaction_occurrence:rename SET context = observation_context:bob, source = 'caido', source_id = '3', observed_at = d'2026-12-24T09:03:01Z', kind = 'network', origin = 'normal', direction = 'request',
	method = 'PATCH', url = 'https://app.example.com/api/tasks/9', status = 200, endpoint = endpoint:update_task, endpoint_match = 'method and route';
CREATE interaction_occurrence:click_complete SET context = observation_context:bob, source = 'app_explorer', source_id = 'click-2', observed_at = d'2026-12-24T09:05:00Z', kind = 'ui', origin = 'normal',
	summary = 'Clicks Complete task', before = ui_observation:open, after = ui_observation:done;
CREATE interaction_occurrence:complete SET context = observation_context:bob, source = 'caido', source_id = '4', observed_at = d'2026-12-24T09:05:01Z', kind = 'network', origin = 'normal', direction = 'request',
	method = 'PATCH', url = 'https://app.example.com/api/tasks/9', status = 200, endpoint = endpoint:update_task, endpoint_match = 'method and route';
-- the same request, sent again by hand for the task of the other project
CREATE interaction_occurrence:replayed SET context = observation_context:bob, source = 'caido', source_id = '5', observed_at = d'2026-12-24T11:00:00Z', kind = 'network', origin = 'altered', altered_from = interaction_occurrence:complete, direction = 'request',
	method = 'PATCH', url = 'https://app.example.com/api/tasks/1', status = 200, endpoint = endpoint:update_task, endpoint_match = 'method and route';
CREATE interaction_occurrence:submit SET context = observation_context:erin, source = 'caido', source_id = '6', observed_at = d'2026-12-24T10:00:00Z', kind = 'network', origin = 'normal', direction = 'request',
	method = 'POST', url = 'https://app.example.com/admin/pages/4/edit', status = 302, endpoint = endpoint:edit_page, endpoint_match = 'method and route';
CREATE interaction_occurrence:approve SET context = observation_context:mona, source = 'caido', source_id = '7', observed_at = d'2026-12-24T10:20:00Z', kind = 'network', origin = 'normal', direction = 'request',
	method = 'POST', url = 'https://app.example.com/admin/pages/4/edit', status = 302, endpoint = endpoint:edit_page, endpoint_match = 'method and route';

-- where each one is in the captured files, and what it contained
RELATE ui_observation:open->captured_in->artifact:pages SET position = 1, content = { title: 'Write report', controls: ['Title', 'Complete task'], text: 'Write report. Open. Project Beta' };
RELATE interaction_occurrence:click_rename->captured_in->artifact:pages SET position = 2;
RELATE interaction_occurrence:click_complete->captured_in->artifact:pages SET position = 3;
RELATE ui_observation:done->captured_in->artifact:pages SET position = 4, content = { title: 'Write the report', controls: [], text: 'Write the report. This task is completed. Project Beta' };
RELATE interaction_occurrence:page->captured_in->artifact:capture SET position = 1, content = {
	request:  { method: 'GET', url: 'https://app.example.com/tasks/9', headers: { accept: 'text/html' } },
	response: { status: 200, headers: { "content-type": 'text/html' }, body: '<!doctype html><title>Task app</title><script src="/app.js"></script>' } };
RELATE interaction_occurrence:view->captured_in->artifact:capture SET position = 2, content = {
	request:  { method: 'GET', url: 'https://app.example.com/api/tasks/9', headers: { authorization: 'Bearer eyJ1IjoiYm9iIn0' } },
	response: { status: 200, headers: { "content-type": 'application/json' }, body: { id: 9, title: 'Write report', done: false, dueDate: '2026-12-30', project: 2 } } };
RELATE interaction_occurrence:rename->captured_in->artifact:capture SET position = 3, content = {
	request:  { method: 'PATCH', url: 'https://app.example.com/api/tasks/9', headers: { authorization: 'Bearer eyJ1IjoiYm9iIn0', "content-type": 'application/json' }, body: { title: 'Write the report' } },
	response: { status: 200, headers: { "content-type": 'application/json' }, body: { id: 9, title: 'Write the report', done: false, dueDate: '2026-12-30', project: 2 } } };
RELATE interaction_occurrence:complete->captured_in->artifact:capture SET position = 4, content = {
	request:  { method: 'PATCH', url: 'https://app.example.com/api/tasks/9', headers: { authorization: 'Bearer eyJ1IjoiYm9iIn0', "content-type": 'application/json' }, body: { done: true } },
	response: { status: 200, headers: { "content-type": 'application/json' }, body: { id: 9, title: 'Write the report', done: true, dueDate: '2026-12-30', project: 2 } } };
RELATE interaction_occurrence:replayed->captured_in->artifact:capture SET position = 5, content = {
	request:  { method: 'PATCH', url: 'https://app.example.com/api/tasks/1', headers: { authorization: 'Bearer eyJ1IjoiYm9iIn0', "content-type": 'application/json' }, body: { done: true } },
	response: { status: 200, headers: { "content-type": 'application/json' }, body: { id: 1, title: 'Pay invoice', done: true, dueDate: '2027-01-10', project: 1 } } };
RELATE interaction_occurrence:submit->captured_in->artifact:capture SET position = 6, content = {
	request:  { method: 'POST', url: 'https://app.example.com/admin/pages/4/edit', headers: { cookie: 'session=e8f1' }, body: { action: 'submit' } },
	response: { status: 302, headers: { location: '/admin/pages/4' } } };
RELATE interaction_occurrence:approve->captured_in->artifact:capture SET position = 7, content = {
	request:  { method: 'POST', url: 'https://app.example.com/admin/pages/4/edit', headers: { cookie: 'session=77ab' }, body: { action: 'approve' } },
	response: { status: 302, headers: { location: '/admin/pages/4' } } };

-- what each one shows: the definition, the result, and the objects
RELATE ui_observation:open->instance_of->ui_state:open_task;
RELATE ui_observation:done->instance_of->ui_state:completed_task;
RELATE interaction_occurrence:click_rename->instance_of->action:rename_task;
RELATE interaction_occurrence:click_complete->instance_of->action:complete_task;
RELATE interaction_occurrence:view->instance_of->operation:view_task;
RELATE interaction_occurrence:rename->instance_of->operation:rename_task;
RELATE interaction_occurrence:complete->instance_of->operation:complete_task;
RELATE interaction_occurrence:replayed->instance_of->operation:complete_task;
RELATE interaction_occurrence:submit->instance_of->operation:submit_page;
RELATE interaction_occurrence:approve->instance_of->operation:approve_page;
RELATE interaction_occurrence:view->resulted_in->outcome:viewed;
RELATE interaction_occurrence:rename->resulted_in->outcome:renamed;
RELATE interaction_occurrence:complete->resulted_in->outcome:completed;
RELATE interaction_occurrence:replayed->resulted_in->outcome:completed;
RELATE interaction_occurrence:submit->resulted_in->outcome:submitted;
RELATE interaction_occurrence:approve->resulted_in->outcome:approved;
RELATE ui_observation:open->involves->object:task9 SET how = 'shown', states = [state:task_open];
RELATE ui_observation:done->involves->object:task9 SET how = 'shown', states = [state:task_completed];
RELATE interaction_occurrence:view->involves->object:task9 SET how = 'requested';
RELATE interaction_occurrence:view->involves->object:task9 SET how = 'returned', states = [state:task_open], values = { title: 'Write report' };
RELATE interaction_occurrence:rename->involves->object:task9 SET how = 'changed', states = [state:task_open], values = { title: 'Write the report' };
RELATE interaction_occurrence:complete->involves->object:task9 SET how = 'changed', states = [state:task_completed];
RELATE interaction_occurrence:replayed->involves->object:task1 SET how = 'changed', states = [state:task_completed];
RELATE interaction_occurrence:submit->involves->object:page4 SET how = 'changed', states = [state:page_in_progress];
RELATE interaction_occurrence:approve->involves->object:page4 SET how = 'changed', states = [state:page_approved, state:page_live];
RELATE interaction_occurrence:click_rename->correlated_with->interaction_occurrence:rename SET how = 'closeness in time';
RELATE interaction_occurrence:click_complete->correlated_with->interaction_occurrence:complete SET how = 'closeness in time';

-- one run of the workflow. Each request keeps the context of the person who sent it
CREATE workflow_occurrence:run1 SET application = application:taskapp, source = 'manual', name = 'Opening hours', object = object:page4;
RELATE workflow_occurrence:run1->instance_of->workflow:publish_page;
RELATE interaction_occurrence:submit->part_of_run->workflow_occurrence:run1 SET step = step:submit;
RELATE interaction_occurrence:approve->part_of_run->workflow_occurrence:run1 SET step = step:approve;

-- ============================================================================
-- Scope of the mapping, with the inference rules that an analyst has approved
-- ============================================================================

CREATE mapping_scope:round1 SET application = application:taskapp, name = 'First round', features = [feature:view_task, feature:edit_task, feature:publish_pages],
	roles = [role:project_reader, role:project_admin, role:editor, role:moderator], contexts = { environment: [environment:staging], release: [release:r24], actor: 'all', settings: [] },
	sources = ['caido', 'app_explorer', 'manual'],
	inference_rules = [
		{ name: 'same-request-every-time', concludes: 'An action or state invokes an operation if the same request follows it every time.', approved_by: 'Kim', approved_at: d'2026-12-25T09:00:00Z' },
		{ name: 'matching-value', concludes: 'A control supplies a field if a distinctive value that was typed into the control appears in the field.', approved_by: 'Kim', approved_at: d'2026-12-25T09:00:00Z' }
	];

-- ============================================================================
-- Claims: why the statements above count
-- ============================================================================
-- Statements with different evidence have different claims. A claim starts as a candidate. After it covers something and
-- has evidence, fn::standing_change gives what to write to accept it.

-- 1. Observed: what the traffic and the pages show by themselves. The importer may accept these claims
INSERT INTO claim (id, application, basis, source, author) VALUES
	(claim:o_page,      application:taskapp, 'observed', 'caido',        'ingestion'),
	(claim:o_view,      application:taskapp, 'observed', 'caido',        'ingestion'),
	(claim:o_update,    application:taskapp, 'observed', 'caido',        'ingestion'),
	(claim:o_title,     application:taskapp, 'observed', 'caido',        'ingestion'),
	(claim:o_done,      application:taskapp, 'observed', 'caido',        'ingestion'),
	(claim:o_edit_page, application:taskapp, 'observed', 'caido',        'ingestion'),
	(claim:o_open,      application:taskapp, 'observed', 'app_explorer', 'ingestion'),
	(claim:o_completed, application:taskapp, 'observed', 'app_explorer', 'ingestion'),
	(claim:o_objects,   application:taskapp, 'observed', 'caido',        'ingestion');
RELATE claim:o_page->covers->[endpoint:task_page, opens:e1, host:h1, site:app, served_by:app];
RELATE claim:o_page->supported_by->interaction_occurrence:page;
RELATE claim:o_view->covers->[endpoint:get_task, contract:get_task_address, field:get_task_id, accepts_contract:e1, contract:task, field:task_id, field:task_title, field:task_done, field:task_project, returns_contract:e1];
RELATE claim:o_view->supported_by->interaction_occurrence:view;
RELATE claim:o_update->covers->[endpoint:update_task, contract:update_task_address, field:update_task_id, contract:update_task_input, accepts_contract:e2, accepts_contract:e3, returns_contract:e2];
RELATE claim:o_update->supported_by->[interaction_occurrence:rename, interaction_occurrence:complete];
RELATE claim:o_title->covers->field:input_title;
RELATE claim:o_title->supported_by->interaction_occurrence:rename;
RELATE claim:o_done->covers->field:input_done;
RELATE claim:o_done->supported_by->interaction_occurrence:complete;
RELATE claim:o_edit_page->covers->[endpoint:edit_page, contract:edit_page_address, field:edit_page_id, contract:edit_page_input, field:page_action, accepts_contract:e4, accepts_contract:e5, site:admin, served_by:admin];
RELATE claim:o_edit_page->supported_by->[interaction_occurrence:submit, interaction_occurrence:approve];
RELATE claim:o_open->covers->[screen:task_detail, area:main_menu, includes_area:e1, ui_state:open_task, control:title, control:complete, control_in_state:e1, control_in_state:e2, offers:e1, offers:e2, presents:e1];
RELATE claim:o_open->supported_by->ui_observation:open;
RELATE claim:o_completed->covers->ui_state:completed_task;
RELATE claim:o_completed->supported_by->ui_observation:done;
RELATE claim:o_objects->covers->[object:task1, object:task9, object:page4];
RELATE claim:o_objects->supported_by->[interaction_occurrence:view, interaction_occurrence:replayed, interaction_occurrence:submit];

-- 2. Inferred by an approved rule: also accepted by the importer. The claim names the rule
INSERT INTO claim (id, application, basis, source, author, inference_rule) VALUES
	(claim:r_view,     application:taskapp, 'inferred', 'ingestion', 'ingestion', 'same-request-every-time'),
	(claim:r_rename,   application:taskapp, 'inferred', 'ingestion', 'ingestion', 'same-request-every-time'),
	(claim:r_complete, application:taskapp, 'inferred', 'ingestion', 'ingestion', 'same-request-every-time'),
	(claim:r_title,    application:taskapp, 'inferred', 'ingestion', 'ingestion', 'matching-value');
RELATE claim:r_view->covers->invokes:e1;
RELATE claim:r_view->supported_by->[ui_observation:open, interaction_occurrence:view];
RELATE claim:r_rename->covers->[invokes:e2, uses_control:e1];
RELATE claim:r_rename->supported_by->[interaction_occurrence:click_rename, interaction_occurrence:rename];
RELATE claim:r_complete->covers->[invokes:e3, uses_control:e2, leads_to:e1];
RELATE claim:r_complete->supported_by->[interaction_occurrence:click_complete, interaction_occurrence:complete];
RELATE claim:r_title->covers->supplies_field:e1;
RELATE claim:r_title->supported_by->[interaction_occurrence:click_rename, interaction_occurrence:rename];

-- 3. Inferred by an analyst: the meaning of what was seen. Only the analyst can accept it
INSERT INTO claim (id, application, basis, source, author, reasoning) VALUES
	(claim:m_task, application:taskapp, 'inferred', 'manual', 'Kim', 'The page and both responses describe the same thing, and the two updates change it.'),
	(claim:m_page, application:taskapp, 'inferred', 'manual', 'Kim', 'The field action has a different value in each request, and the page changes its status after each.'),
	(claim:m_project, application:taskapp, 'inferred', 'manual', 'Kim', 'The number in the field project is the number of the project in the list.');
RELATE claim:m_task->covers->[feature:view_task, feature:edit_task, has_screen:e1, has_screen:e2, has_action:e1, has_action:e2, concerns_domain:e1, exposes_operation:e1, exposes_operation:e2, exposes_operation:e3,
	domain_type:task, property:title, property:due_date, state:task_open, state:task_completed, transition:task_completed, action:rename_task, action:complete_task,
	operation:view_task, operation:rename_task, operation:complete_task, outcome:viewed, outcome:renamed, outcome:completed, binds_to:e1, binds_to:e2, binds_to:e3,
	field_represents:e1, field_represents:e2, field_represents:e3, field_represents:e4, field_represents:e5, field_represents:e6,
	concerns_object:e1, concerns_object:e2, concerns_object:e3, triggers_transition:e1];
RELATE claim:m_task->supported_by->[ui_observation:open, ui_observation:done, interaction_occurrence:view, interaction_occurrence:rename, interaction_occurrence:complete];
RELATE claim:m_page->covers->[domain_type:page, state:page_draft, state:page_in_progress, state:page_approved, state:page_hidden, state:page_live,
	operation:submit_page, operation:approve_page, outcome:submitted, outcome:approved, binds_to:e4, binds_to:e5, field_represents:e8, concerns_object:e4, concerns_object:e5];
RELATE claim:m_page->supported_by->[interaction_occurrence:submit, interaction_occurrence:approve];
RELATE claim:m_project->covers->[domain_type:project, object:alpha, object:beta, association:task_project, field_represents:e7, linked_to:e1, linked_to:e2];
RELATE claim:m_project->supported_by->[interaction_occurrence:view, interaction_occurrence:replayed];

-- 4. Documented: what the user guide states. Each statement names its passage. The release is unknown, because the guide names none
CREATE claim:d_guide SET application = application:taskapp, basis = 'documented', source = 'user guide', author = 'ingestion',
	applicability = { environment: 'all', release: 'unknown', actor: 'all', settings: 'all' };
RELATE claim:d_guide->covers->[role:project_reader, role:project_admin, permission:reader_complete, permission:admin_complete] SET passage = 'Projects: A reader can only look at tasks. An admin of a project can also complete them.';
RELATE claim:d_guide->covers->[role:editor, role:moderator, permission:editor_submit, permission:moderator_approve, step_role:e1, step_role:e2] SET passage = 'Pages: An editor submits a page. A moderator approves it.';
RELATE claim:d_guide->covers->[feature:publish_pages, concerns_domain:e2, exposes_operation:e4, exposes_operation:e5, realizes:e1, workflow:publish_page, step:submit, step:wait, step:approve, step:published,
	step_transition:e1, step_transition:e2, step_transition:e3, step_performs:e1, step_performs:e2, step_waits_for:e1, transition:page_submitted, transition:page_approved, transition:page_live,
	triggers_transition:e2, triggers_transition:e3, triggers_transition:e4] SET passage = 'Pages: A submitted page waits until it is approved. Approving publishes it.';
RELATE claim:d_guide->covers->[event:approval_requested, raises:e1] SET passage = 'Pages: The moderators get an email about each submitted page.';
RELATE claim:d_guide->covers->[has_role:e1, has_role:e2, has_role:e3, has_role:e4] SET passage = 'Appendix: Test accounts';
RELATE claim:d_guide->supported_by->artifact:guide;
-- the appendix lists the test installation and the releases. This holds everywhere
CREATE claim:d_installation SET application = application:taskapp, basis = 'documented', source = 'user guide', author = 'ingestion',
	applicability = { environment: 'all', release: 'all', actor: 'all', settings: 'all' };
RELATE claim:d_installation->covers->[environment:staging, release:r23, release:r24] SET passage = 'Appendix: Test installation and releases';
RELATE claim:d_installation->supported_by->artifact:guide;

-- 5. Two sources that disagree: the description says date-time, the response contains only a date.
--    The record holds the documented value. The other claim says how it differs. Because the description names no release, nothing is decided yet
CREATE claim:d_due_date SET application = application:taskapp, basis = 'documented', source = 'API description', author = 'ingestion',
	applicability = { environment: 'all', release: 'unknown', actor: 'all', settings: 'all' };
RELATE claim:d_due_date->covers->field:task_due_date SET passage = 'Task: dueDate (date-time)';
RELATE claim:d_due_date->supported_by->artifact:api_doc;
CREATE claim:o_due_date SET application = application:taskapp, basis = 'observed', source = 'caido', author = 'ingestion';
RELATE claim:o_due_date->covers->field:task_due_date SET values = ['existence', 'types'], differs = { types: ['date'] };
RELATE claim:o_due_date->supported_by->[interaction_occurrence:view, interaction_occurrence:rename];

-- accept them: the importer its own, the analyst the rest
FOR $c IN [claim:o_page, claim:o_view, claim:o_update, claim:o_title, claim:o_done, claim:o_edit_page, claim:o_open, claim:o_completed, claim:o_objects, claim:o_due_date, claim:r_view, claim:r_rename, claim:r_complete, claim:r_title, claim:d_guide, claim:d_installation, claim:d_due_date] {
	UPDATE $c MERGE fn::standing_change($c, 'active', 'imported with its evidence', 'ingestion', 'ingestion');
};
FOR $c IN [claim:m_task, claim:m_page, claim:m_project] {
	UPDATE $c MERGE fn::standing_change($c, 'active', 'checked against the capture', 'manual', 'Kim');
};

-- ============================================================================
-- Assessment: the difference between what is expected and what was seen
-- ============================================================================

CREATE probe:p1 SET application = application:taskapp, question = 'Can a reader of a project complete a task there?', result = 'The request was accepted, and the task was completed.', made_at = d'2026-12-24T11:00:00Z', made_by = 'Kim';
RELATE probe:p1->made_request->interaction_occurrence:replayed;
RELATE probe:p1->about->permission:reader_complete;
CREATE lead:l1 SET application = application:taskapp, name = 'A reader completes a task', rationale = 'The guide allows it only to an admin of the project, but the application accepted the request.';
RELATE lead:l1->about->operation:complete_task;
RELATE lead:l1->arises_from->interaction_occurrence:replayed;

-- ============================================================================
-- Questions to try. Copy a RETURN statement without the two hyphens
-- ============================================================================

-- Each question picks some parts out of an answer. The lines with => show what it returns. To see a whole answer, leave out what
-- follows the closing bracket of the function. Chapter 9 of the data dictionary explains all parts.

-- A task-detail screen
-- --------------------

-- What can a user do on the page of an open task, and what follows from it?
-- RETURN fn::describe_state('open-task', { parts: ['actions'] }).actions.{ record, operations: operations.operation, results: results.to };
--   => [{ record: 'action:complete-task', operations: ['operation:complete-task'], results: ['ui-state:task-detail/completed-task'] },
--   =>  { record: 'action:rename-task', operations: ['operation:rename-task'] }]

-- Two operations share one address. Which one does this request perform?
-- RETURN fn::trace_endpoint({ method: 'PATCH', url: 'https://app.example.com/api/tasks/9', body: { done: true } }).endpoints[0].operations.operation;
--   => ['operation:complete-task']

-- Where does the new title in a request come from?
-- RETURN fn::describe_operation('rename-task', { parts: ['input_fields'] }).input_fields[0].{ field, supplied_by: supplied_by.from };
--   => { field: 'field:update-task-input/body/title', supplied_by: ['control:task-detail/textbox/title'] }

-- How does one get from an open task to a completed one?
-- RETURN fn::find_route('completed-task', 'open-task').routes[0].steps.{ use, leads_to };
--   => [{ use: ['button "Complete task" (control:task-detail/button/complete)'], leads_to: 'ui-state:task-detail/completed-task' }]

-- What is not known yet about the feature?
-- RETURN fn::describe_feature('view-task', { parts: ['checklist'] }).checklist.filter(|$x| $x.state IN ['partial', 'unknown']).{ item, state };
--   => [{ item: 'Contracts', state: 'partial' }, { item: 'Access', state: 'unknown' }, { item: 'Rules', state: 'unknown' }]

-- Access to one object
-- --------------------

-- May Bob complete task 1? He only reads the project. The application accepted the request all the same.
-- RETURN fn::check_access('bob', 'complete-task', 'task 1').{ expected, comparison };
--   => { expected: 'refused', comparison: 'DIFFERENT: expected refused, observed allowed' }

-- What decides that, and what is already noted about it?
-- RETURN fn::check_access('bob', 'complete-task', 'task 1').{ decided_by: decided_by.{ permission, held_on }, notes: notes.{ id, name } };
--   => { decided_by: [{ permission: 'permission:project-reader/complete-task/none/within', held_on: ['project 1 "Alpha" (staging)'] }],
--   =>   notes: [{ id: 'lead:l1', name: 'A reader completes a task' }, { id: 'probe:p1', name: 'Can a reader of a project complete a task there?' }] }

-- What was changed in the request that showed it?
-- RETURN fn::show_evidence(interaction_occurrence:replayed).evidence[0].what_was_changed;
--   => ['address /api/tasks/1 instead of /api/tasks/9']

-- And task 9, which is in the project that he administers?
-- RETURN fn::check_access('bob', 'complete-task', 'task 9').{ expected, comparison };
--   => { expected: 'allowed', comparison: 'both agree' }

-- Two sources that disagree
-- -------------------------

-- What does the captured response say about the due date, and what does the record hold?
-- RETURN fn::explain_claim('claim:o_due_date').covers[0].{ says, the_record_says };
--   => { says: { types: ['date'] }, the_record_says: { types: ['date-time'] } }

-- Is that a contradiction, and what would settle it?
-- RETURN fn::list_mapping_gaps(field:task_due_date).gaps[0].{ gap, possible, would_close_it };
--   => { gap: 'conflict', possible: true, would_close_it: 'the release that each of these statements describes' }

-- A process with two people
-- -------------------------

-- Who does what, and what does the process wait for?
-- RETURN fn::describe_workflow('publish-page', { parts: ['steps'] }).steps.{ record, performed_by, waits_for_what };
--   => [{ record: 'step:publish-page/submit', performed_by: ['role:editor'] },
--   =>  { record: 'step:publish-page/wait-for-decision', waits_for_what: ['transition:page/approval/in-progress>approved'] },
--   =>  { record: 'step:publish-page/approve', performed_by: ['role:moderator'] },
--   =>  { record: 'step:publish-page/published' }]

-- How far did each run get, and who took part?
-- RETURN fn::describe_workflow('publish-page', { parts: ['runs'] }).runs.{ object, ended: ended.state, by: steps.by };
--   => [{ object: 'page 4 "Opening hours" (staging)', ended: 'complete', by: ['erin (staging)', 'mona (staging)'] }]

-- What does the approval change?
-- RETURN fn::describe_operation('approve-page', { parts: ['outcomes'] }).outcomes[0].triggers.transition;
--   => ['transition:page/approval/in-progress>approved', 'transition:page/publication/hidden>live']

-- The whole map
-- -------------

-- Does anything in it contradict a rule?
-- RETURN fn::check_map().{ rules_checked, number };
--   => { rules_checked: 51, number: 0 }
