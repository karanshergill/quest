import { createHash, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const KEY_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CASE_SOURCE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const CAPTURE_SOURCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const q = JSON.stringify;
const hash = (text, length = 20) => createHash('sha256').update(text).digest('hex').slice(0, length);
const first = (rows) => Array.isArray(rows) ? rows[0] : rows;
const idText = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? idText(value.id) : String(value);

function ref(table, id) {
  if (!ID.test(id ?? '')) throw new Error('Invalid ' + table + ' ID');
  return table + ':' + id;
}
function required(value, label, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(label + ' must be nonempty text of at most ' + max + ' characters');
  }
  return value.trim();
}
function safeLabel(value, max = 200) {
  return required(value, 'label', max)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[phone]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]');
}

/** Exact origins only. A bare host means HTTPS; a domain never implies its subdomains. */
export function normalizeDomain(value) {
  const raw = required(value, 'domain', 253);
  if (/[*\s?#]/.test(raw)) throw new Error('Supply one exact domain or subdomain, not a wildcard or URL query');
  const url = new URL(raw.includes('://') ? raw : 'https://' + raw);
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password ||
      (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new Error('Domain must be an exact HTTP(S) origin without path, credentials, query or fragment');
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9.-]+$/.test(hostname) || hostname.includes('..')) throw new Error('Invalid domain hostname');
  if (hostname !== url.hostname) throw new Error('Use a hostname without a trailing dot');
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  return { origin: url.origin, hostname, port };
}

function configFor(config) {
  const url = new URL(config.url ?? config.surrealUrl ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SurrealDB URL must use HTTP(S)');
  for (const key of ['namespace', 'database', 'username', 'password']) {
    required(config[key], key, key === 'password' ? 1024 : 80);
  }
  const origins = config.allowedOrigins instanceof Set ? [...config.allowedOrigins] : config.allowedOrigins;
  if (!Array.isArray(origins) || !origins.length) {
    throw new Error('allowedOrigins must contain exact origins');
  }
  const allowedOrigins = new Set(origins.map((item) => normalizeDomain(item).origin));
  return { ...config, url, allowedOrigins, fetchImpl: config.fetchImpl ?? fetch };
}

async function sql(config, statement) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : config.url.href + '/');
  const response = await config.fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
      'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
      Accept: 'application/json', 'Content-Type': 'text/plain',
    },
    body: statement,
  });
  if (!response.ok) throw new Error('SurrealDB HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.some((row) => row.status !== 'OK')) {
    throw new Error('SurrealDB rejected bootstrap SQL: ' + rows?.filter?.((row) => row.status !== 'OK')
      .map((row) => row.detail ?? row.status).join('; '));
  }
  return rows.map((row) => row.result);
}

function plannedIds(origin, hostname, port) {
  const short = hash(origin, 16);
  return {
    applicationId: 'disc_' + short,
    environmentId: 'disc_' + short,
    siteId: 'disc_' + short,
    hostId: 'disc_' + hash(hostname + ':' + port, 16),
    contextId: 'disc_' + short,
    scopeId: 'disc_' + short,
    servedById: 'disc_' + short,
  };
}

/** Read-only resolution. Existing host/site ties are reused only when unambiguous. */
export async function resolveDomainScope(rawConfig, domain) {
  const config = configFor(rawConfig);
  const parsed = normalizeDomain(domain);
  if (!config.allowedOrigins.has(parsed.origin)) throw new Error('Domain is outside the configured scope');
  const planned = plannedIds(parsed.origin, parsed.hostname, parsed.port);
  const [hostRows] = await sql(config,
    'SELECT id, hostname, port FROM host WHERE hostname = ' + q(parsed.hostname) +
    ' AND port = ' + parsed.port + ' LIMIT 3;');
  if (hostRows.length > 1) throw new Error('Ambiguous host identity; resolve it before mapping');
  const hostId = first(hostRows) ? idText(first(hostRows).id) : ref('host', planned.hostId);
  const [ties] = first(hostRows) ? await sql(config,
    'SELECT id, in, out, environment FROM served_by WHERE out = ' + hostId + ' LIMIT 3;') : [[]];
  if (ties.length > 1) throw new Error('Ambiguous host: multiple site or environment bindings; classify this domain before mapping');
  const tie = ties.length === 1 ? ties[0] : null;
  const [tiedSites] = tie ? await sql(config,
    'SELECT id, application FROM ' + idText(tie.in) + ';') : [[]];
  if (tie && !first(tiedSites)) throw new Error('Existing host tie points to a missing site');
  const applicationId = tie ? idText(first(tiedSites).application) : ref('application', planned.applicationId);
  let siteId = tie ? idText(tie.in) : ref('site', planned.siteId);
  let environmentId = tie ? idText(tie.environment) : ref('environment', planned.environmentId);
  // Do not infer one application when a host serves multiple sites or products.
  if (tie && !/^application:[a-z][a-z0-9_]{0,79}$/.test(applicationId)) {
    throw new Error('Existing host tie has an unsupported application ID');
  }
  const key = hash(applicationId + '/' + parsed.origin, 16);
  // The autonomous inventory is its own scope. Existing manually seeded cases
  // may inform later comparison, but must not become the discovery task queue.
  const scopeId = ref('mapping_scope', 'disc_' + key);
  const plannedRelation = ref('served_by', 'disc_' + hash(siteId + '/' + hostId + '/' + environmentId, 16));
  const [contextRows, scopeRows, appRows, envRows, siteRows, relationRows] = await sql(config, [
    'SELECT id, application, environment, identity, release, settings FROM observation_context WHERE application = ' + applicationId +
      ' AND environment = ' + environmentId + " AND identity = 'unknown' AND release = 'unknown' AND settings = 'unknown' LIMIT 3",
    'SELECT id, application, name FROM ' + scopeId,
    'SELECT id, slug FROM ' + applicationId,
    'SELECT id, application FROM ' + environmentId,
    'SELECT id, application FROM ' + siteId,
    'SELECT id, in, out, environment FROM ' + (tie ? idText(tie.id) : plannedRelation),
  ].join(';\n') + ';');
  if (contextRows.length > 1) throw new Error('Ambiguous unknown-identity context');
  const contextId = first(contextRows) ? idText(first(contextRows).id) : ref('observation_context', 'disc_' + key);
  const found = {
    application: Boolean(first(appRows)), host: Boolean(first(hostRows)), site: Boolean(first(siteRows)),
    environment: Boolean(first(envRows)), context: Boolean(first(contextRows)), scope: Boolean(first(scopeRows)),
    servedBy: Boolean(tie),
  };
  if (first(appRows) && !KEY_NAME.test(first(appRows).slug)) throw new Error('Existing application has an invalid slug');
  if (first(envRows) && idText(first(envRows).application) !== applicationId) throw new Error('Foreign environment');
  if (first(siteRows) && idText(first(siteRows).application) !== applicationId) throw new Error('Foreign site');
  if (first(scopeRows) && idText(first(scopeRows).application) !== applicationId) throw new Error('Foreign scope');
  if (first(contextRows) && idText(first(contextRows).application) !== applicationId) throw new Error('Foreign context');
  const relationRow = first(relationRows);
  if (relationRow && (idText(relationRow.in) !== siteId || idText(relationRow.out) !== hostId ||
      idText(relationRow.environment) !== environmentId)) throw new Error('Foreign served_by relation');
  found.servedBy = Boolean(relationRow);
  return {
    ...parsed,
    applicationId: applicationId.split(':')[1], environmentId: environmentId.split(':')[1],
    siteId: siteId.split(':')[1], hostId: hostId.split(':')[1],
    contextId: contextId.split(':')[1], scopeId: scopeId.split(':')[1],
    servedById: relationRow ? idText(relationRow.id).split(':')[1] : plannedRelation.split(':')[1],
    provisional: !tie || first(appRows)?.slug?.startsWith('unclassified-') === true,
    found, bootstrapNeeded: Object.values(found).some((item) => !item),
  };
}

/** Materialize only provisional topology. No observed application boundary or account is asserted. */
export async function bootstrapDomainScope(rawConfig, domain, captureSourceId) {
  const config = configFor(rawConfig);
  const plan = await resolveDomainScope(config, domain);
  const capture = await verifiedCapture(config, plan, captureSourceId);
  if (!plan.bootstrapNeeded) return {
    ...plan, captureSourceId, captureUrl: capture.url,
    entryCase: await registerEntryCase(config, plan, capture),
  };
  const app = ref('application', plan.applicationId);
  const env = ref('environment', plan.environmentId);
  const site = ref('site', plan.siteId);
  const host = ref('host', plan.hostId);
  const ctx = ref('observation_context', plan.contextId);
  const scope = ref('mapping_scope', plan.scopeId);
  const relation = ref('served_by', plan.servedById);
  const short = hash(app + '/' + plan.origin, 8);
  const statements = [
    'BEGIN',
    'INSERT IGNORE INTO application { id: ' + app + ', slug: ' + q('unclassified-' + short) +
      ', name: ' + q('Unclassified product observed at ' + plan.hostname) +
      ', description: "Provisional grouping; product boundary remains unverified" }',
    'UPDATE ONLY ' + app + ' SET turn += 1 RETURN NONE',
    'INSERT IGNORE INTO environment { id: ' + env + ', application: ' + app + ', slug: ' +
      q('observed-' + short) + ', name: "Observed deployment (classification unknown)" }',
    'INSERT IGNORE INTO site { id: ' + site + ', application: ' + app + ', slug: ' +
      q(plan.hostname) + ', name: ' + q('Observed site at ' + plan.hostname) + ' }',
    'INSERT IGNORE INTO host { id: ' + host + ', hostname: ' + q(plan.hostname) + ', port: ' + plan.port + ' }',
    'INSERT RELATION IGNORE INTO served_by { id: ' + relation + ', in: ' + site + ', out: ' + host +
      ', environment: ' + env + ' }',
    'INSERT IGNORE INTO observation_context { id: ' + ctx + ', application: ' + app + ', environment: ' + env +
      ", release: 'unknown', identity: 'unknown', settings: 'unknown', name: " +
      q('Browser identity unknown at ' + plan.origin) + ' }',
    'INSERT IGNORE INTO mapping_scope { id: ' + scope + ', application: ' + app + ', name: ' +
      q('Black-box discovery at ' + plan.origin) + ", sources: ['app_explorer'] }",
    'COMMIT',
  ];
  await sql(config, statements.join(';\n') + ';');
  const verified = await resolveDomainScope(config, domain);
  if (verified.bootstrapNeeded || verified.applicationId !== plan.applicationId ||
      verified.contextId !== plan.contextId || verified.scopeId !== plan.scopeId) {
    throw new Error('Bootstrap records did not match the resolved domain plan');
  }
  return {
    ...verified, captureSourceId, captureUrl: capture.url,
    entryCase: await registerEntryCase(config, verified, capture),
  };
}

function registerEntryCase(config, plan, capture) {
  return registerDiscoveredCase(config, {
    domain: plan.origin,
    captureSourceId: capture.sourceId,
    caseSourceId: 'entry.' + hash(plan.origin, 12),
    area: 'entry',
    label: 'Observed entry view at ' + plan.hostname,
    screenSlug: 'entry-' + hash(plan.origin, 12),
    screenName: 'Observed entry view at ' + plan.hostname,
  });
}

async function verifiedCapture(config, plan, sourceId) {
  if (!CAPTURE_SOURCE.test(sourceId ?? '')) throw new Error('Invalid capture source ID');
  if (!CAPTURE_SOURCE.test(config.jobId ?? '')) throw new Error('A stable mapper jobId is required');
  if (!path.isAbsolute(config.evidenceRoot ?? '')) throw new Error('Evidence root must be absolute');
  const root = path.resolve(config.evidenceRoot, 'job-' + hash(config.jobId, 16));
  const actualRoot = await fs.realpath(root);
  const manifestPath = await fs.realpath(path.join(actualRoot, sourceId + '.json'));
  if (path.dirname(manifestPath) !== actualRoot) throw new Error('Capture manifest escaped its job directory');
  const manifestBytes = await fs.readFile(manifestPath);
  const capture = JSON.parse(manifestBytes.toString('utf8'));
  const capturedUrl = new URL(capture.url);
  if (capturedUrl.username || capturedUrl.password || capture.sourceId !== sourceId ||
      normalizeDomain(capturedUrl.origin).origin !== plan.origin) {
    throw new Error('Capture source or origin does not match this domain');
  }
  for (const [fileKey, hashKey] of [['screenshotPath', 'screenshotSha256'], ['snapshotPath', 'snapshotSha256']]) {
    const file = await fs.realpath(capture[fileKey]);
    if (path.dirname(file) !== actualRoot || !path.basename(file).startsWith(sourceId + '.') ||
        !SHA256.test(capture[hashKey] ?? '')) {
      throw new Error('Capture artifact escaped its job directory or has no digest');
    }
    const actual = createHash('sha256').update(await fs.readFile(file)).digest();
    if (!timingSafeEqual(actual, Buffer.from(capture[hashKey], 'hex'))) throw new Error('Capture hash mismatch');
  }
  const capturedAt = new Date(capture.capturedAt);
  if (!Number.isFinite(capturedAt.getTime()) || capturedAt.getTime() > Date.now() + 300_000) {
    throw new Error('Capture timestamp is invalid');
  }
  return { ...capture, manifestSha256: createHash('sha256').update(manifestBytes).digest('hex') };
}

/** Add an independently discovered case only after an in-scope browser capture. */
export async function registerDiscoveredCase(rawConfig, input) {
  const config = configFor(rawConfig);
  const plan = await resolveDomainScope(config, input.domain);
  if (plan.bootstrapNeeded) throw new Error('Bootstrap this domain before registering inventory');
  if (!CASE_SOURCE.test(input.caseSourceId ?? '')) throw new Error('Invalid case source ID');
  if (!KEY_NAME.test(input.screenSlug ?? '')) throw new Error('Invalid screen slug');
  const area = safeLabel(input.area, 120);
  const label = safeLabel(input.label, 200);
  const screenName = safeLabel(input.screenName, 200);
  const capture = await verifiedCapture(config, plan, input.captureSourceId);
  const app = ref('application', plan.applicationId);
  const scope = ref('mapping_scope', plan.scopeId);
  const plannedScreenId = ref('screen', 'disc_' + hash(app + '/' + input.screenSlug, 20));
  const plannedCaseId = ref('coverage_case', 'disc_' + hash(scope + '/' + input.caseSourceId + '/identity-unknown', 20));
  const contextLabel = 'Browser identity unknown';
  const [screens, cases] = await sql(config, [
    'SELECT id, application, slug FROM screen WHERE application = ' + app + ' AND slug = ' + q(input.screenSlug) + ' LIMIT 3',
    'SELECT id, application, scope, source_id, context, label, status, discovered_job_id, ' +
      'discovered_capture_source_id, discovered_capture_sha256 FROM coverage_case WHERE scope = ' + scope +
      ' AND source_id = ' + q(input.caseSourceId) + ' AND context = ' + q(contextLabel) + ' LIMIT 3',
  ].join(';\n') + ';');
  if (screens.length > 1) throw new Error('Ambiguous screen slug in this application');
  if (cases.length > 1) throw new Error('Ambiguous source and context in this mapping scope');
  const screenId = first(screens) ? idText(first(screens).id) : plannedScreenId;
  const caseId = first(cases) ? idText(first(cases).id) : plannedCaseId;
  if (first(screens) && (idText(first(screens).application) !== app || first(screens).slug !== input.screenSlug)) {
    throw new Error('Screen ID already identifies a different definition');
  }
  if (first(cases) && (idText(first(cases).application) !== app || idText(first(cases).scope) !== scope ||
      first(cases).source_id !== input.caseSourceId || first(cases).context !== contextLabel)) {
    throw new Error('Case ID already identifies different inventory');
  }
  if (first(cases) && first(cases).label !== label) throw new Error('Case label changed; retain the stable source ID');
  if (first(cases) && (first(cases).discovered_job_id !== config.jobId ||
      first(cases).discovered_capture_source_id !== input.captureSourceId ||
      first(cases).discovered_capture_sha256 !== capture.manifestSha256)) {
    throw new Error('Case provenance differs from this verified job capture');
  }
  await sql(config, [
    'BEGIN',
    'UPDATE ONLY ' + app + ' SET turn += 1 RETURN NONE',
    'INSERT IGNORE INTO screen { id: ' + screenId + ', application: ' + app + ', slug: ' +
      q(input.screenSlug) + ', name: ' + q(screenName) + ' }',
    'INSERT IGNORE INTO coverage_case { id: ' + caseId + ', application: ' + app + ', scope: ' + scope +
      ', source_id: ' + q(input.caseSourceId) + ', area: ' + q(area) + ', label: ' + q(label) +
      ', context: ' + q(contextLabel) + ", status: 'unvisited'" +
      ', discovered_job_id: ' + q(config.jobId) +
      ', discovered_capture_source_id: ' + q(input.captureSourceId) +
      ', discovered_capture_sha256: ' + q(capture.manifestSha256) + ' }',
    'COMMIT',
  ].join(';\n') + ';');
  return {
    applicationId: app, contextId: ref('observation_context', plan.contextId), scopeId: scope,
    screenId, caseId, caseSourceId: input.caseSourceId, status: first(cases)?.status ?? 'unvisited',
    captureSourceId: input.captureSourceId, captureManifestSha256: capture.manifestSha256,
    captureUrl: capture.url,
    next: 'Record this captured presence, then link its typed evidence to the inventory case.',
  };
}

export function createBootstrapExtension(config) {
  const validated = configFor(config);
  const bootstrap = defineTool({
    name: 'bootstrap_domain_scope',
    description: 'After an in-scope same-job browser capture, resolve or create provisional Quest topology and an autonomous discovery scope. Identity and application boundary remain unknown; no UI claim is accepted.',
    replay: 'safe', parameters: obj({ domain: str(), captureSourceId: str() }),
    execute: async ({ domain, captureSourceId }) => ({ output: [{ type: 'text', text: JSON.stringify(await bootstrapDomainScope(validated, domain, captureSourceId)) }] }),
  });
  const register = defineTool({
    name: 'register_discovered_case',
    description: 'Register an independently discovered screen and unvisited inventory case from a verified same-job browser capture. Record the presence and case progress separately.',
    replay: 'safe', parameters: obj({
      domain: str(), caseSourceId: str(), area: str(), label: str(),
      screenSlug: str(), screenName: str(), captureSourceId: str(),
    }),
    execute: async (input) => ({ output: [{ type: 'text', text: JSON.stringify(await registerDiscoveredCase(validated, input)) }] }),
  });
  return defineExtension({ name: 'quest-domain-bootstrap', tools: [bootstrap, register] });
}
