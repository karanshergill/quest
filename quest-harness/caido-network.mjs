import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { normalizeDomain, resolveDomainScope } from './mapper-bootstrap.mjs';

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const METHOD = /^[A-Z]{2,16}$/;
const SHA = /^[a-f0-9]{64}$/;

const hash = (value) => createHash('sha256').update(value).digest('hex');
const q = (value) => JSON.stringify(value);

function ref(table, id) {
  if (!ID.test(id)) throw new Error(`Invalid ${table} ID`);
  return `${table}:${id}`;
}

function idText(value) {
  if (typeof value === 'string') return value;
  if (value?.tb && value?.id !== undefined) return `${value.tb}:${value.id}`;
  return String(value?.id ?? value);
}

function iso(value) {
  const date = new Date(typeof value === 'number' ? value : String(value));
  if (!Number.isFinite(date.getTime()) || date.getTime() > Date.now() + 300_000) return null;
  return date.toISOString();
}

/**
 * This projection deliberately excludes raw bytes, headers, bodies, query values,
 * and path segment values. A Caido request ID permits a separately authorized
 * reviewer to retrieve the original pair from the original project.
 */
export function projectCaidoPair(pair, domain, projectKey, instanceKey) {
  const target = normalizeDomain(domain);
  const req = pair?.request;
  if (!req || String(req.host ?? '').toLowerCase() !== target.hostname) return { skip: 'other_host' };
  if ((req.isTls ?? req.tls ?? req.is_tls) !== true || Number(req.port ?? 443) !== 443) {
    return { skip: 'origin_unverified' };
  }
  const requestId = String(req.id ?? '');
  const method = String(req.method ?? '').toUpperCase();
  const stamp = iso(req.createdAt ?? req.created_at);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(requestId) || !METHOD.test(method) || !stamp) {
    return { skip: 'invalid_metadata' };
  }
  const rawPath = String(req.path ?? '');
  if (!rawPath.startsWith('/') || rawPath.length > 4096 || /[\r\n]/.test(rawPath)) {
    return { skip: 'invalid_path' };
  }
  const pathname = rawPath.split('?')[0];
  const pathShape = pathname.split('/').map((segment, index) => index === 0 ? '' : segment ? ':segment' : '').join('/') || '/';
  const query = new URLSearchParams(String(req.query ?? rawPath.split('?')[1] ?? ''));
  const queryKeys = [...new Set([...query.keys()]
    .filter((key) => /^[a-zA-Z][a-zA-Z0-9_.-]{0,39}$/.test(key))
    .map((key) => key.toLowerCase()))].sort().slice(0, 40);
  const response = pair.response;
  const status = response == null ? null : Number(response.statusCode ?? response.status_code);
  if (status !== null && (!Number.isInteger(status) || status < 100 || status > 599)) {
    return { skip: 'invalid_response' };
  }
  const provenance = hash(`${instanceKey}\0${projectKey}\0${target.origin}`);
  const sourceId = `caido/${provenance.slice(0, 16)}/${requestId}`;
  const metadata = {
    format: 'quest-caido-metadata-v1', origin: target.origin,
    caidoProjectKeyHash: hash(projectKey), caidoInstanceKeyHash: hash(instanceKey),
    caidoRequestId: requestId,
    caidoResponseId: response?.id == null ? null : String(response.id),
    observedAt: stamp, method, status, pathShape, queryKeys,
    source: /^[a-z_-]{1,40}$/.test(req.source ?? '') ? req.source : 'unknown',
    alteration: /^[a-z_-]{1,40}$/.test(req.alteration ?? '') ? req.alteration : 'unknown',
    rawOmitted: true, browserIdentity: 'unknown',
  };
  const bytes = Buffer.from(`${JSON.stringify(metadata)}\n`);
  const contentSha256 = hash(bytes);
  const short = hash(`${sourceId}\0${contentSha256}`).slice(0, 24);
  return { sourceId, metadata, bytes, contentSha256, short };
}

/** Official Caido Client SDK read-only API. The limit and truncation are explicit. */
export async function collectCaidoMetadata(client, { domain, projectKey, instanceKey, limit = 200 }) {
  const target = normalizeDomain(domain);
  if (!projectKey || !instanceKey) throw new Error('Caido project and instance keys are required in private operator settings');
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('limit must be 1..500');
  const rows = [], skipped = {};
  const query = client.request.list()
    .filter(`req.host.eq:${q(target.hostname)}`)
    .includeRaw(false)
    .descending('req', 'created_at');
  let page = await query.first(Math.min(limit + 1, 50));
  let scanned = 0, pages = 0;
  while (page && scanned <= limit && pages++ < 20) {
    const before = scanned;
    for (const edge of page.edges ?? []) {
      scanned++;
      if (scanned > limit) break;
      const projection = projectCaidoPair(edge.node, domain, projectKey, instanceKey);
      if (projection.skip) skipped[projection.skip] = (skipped[projection.skip] ?? 0) + 1;
      else rows.push(projection);
    }
    if (scanned > limit || page.pageInfo?.hasNextPage === false || scanned === before) break;
    page = await page.next();
  }
  return { rows, scanned: Math.min(scanned, limit), skipped,
    truncated: scanned > limit || Boolean(page?.pageInfo?.hasNextPage) };
}

async function sql(config, statement) {
  const endpoint = new URL('sql', config.url.endsWith('/') ? config.url : `${config.url}/`);
  const response = await (config.fetchImpl ?? fetch)(endpoint, {
    method: 'POST', headers: {
      Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`,
      'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
      Accept: 'application/json', 'Content-Type': 'text/plain',
    }, body: statement,
  });
  if (!response.ok) throw new Error(`SurrealDB HTTP ${response.status}`);
  const result = await response.json();
  if (!Array.isArray(result) || result.some((row) => row.status !== 'OK')) {
    throw new Error('SurrealDB rejected Caido metadata import');
  }
  return result.map((row) => row.result);
}

async function writeExclusive(file, bytes) {
  try {
    const handle = await fs.open(file, 'wx', 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const old = await fs.readFile(file);
    if (hash(old) !== hash(bytes)) throw new Error('Existing Caido metadata artifact differs');
  }
}

/**
 * Imports unclassified, unattributed transport occurrences only. It does not
 * link them to a browser job, endpoint, operation, permission, outcome, or claim.
 */
export async function importCaidoMetadata({ client, domain, projectKey, instanceKey,
  surreal, evidenceRoot, limit = 200, apply = false }) {
  const target = normalizeDomain(domain);
  const found = await resolveDomainScope({ ...surreal, allowedOrigins: [target.origin] }, domain);
  if (!found.found.application || !found.found.scope) throw new Error('Map scope must exist before Caido import');
  const batch = await collectCaidoMetadata(client, { domain, projectKey, instanceKey, limit });
  const summary = { domain: target.hostname, scanned: batch.scanned,
    eligible: batch.rows.length, skipped: batch.skipped, truncated: batch.truncated,
    verifiedRows: 0, mode: apply ? 'apply' : 'dry_run', browserCorrelation: 'not established' };
  if (!apply || !batch.rows.length) return summary;
  const app = ref('application', found.applicationId);
  const scope = ref('mapping_scope', found.scopeId);
  const root = path.resolve(evidenceRoot);
  if (!path.isAbsolute(evidenceRoot)) throw new Error('evidenceRoot must be absolute');
  const dir = path.join(root, `caido-${hash(`${instanceKey}\0${projectKey}\0${target.hostname}`).slice(0, 16)}`);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const realRoot = await fs.realpath(root), realDir = await fs.realpath(dir);
  if (path.dirname(realDir) !== realRoot) throw new Error('Caido evidence directory escapes configured root');
  let [contexts] = await sql(surreal, `SELECT id FROM observation_context WHERE application = ${app} AND environment = 'unknown' AND release = 'unknown' AND identity = 'unknown' AND settings = 'unknown' LIMIT 2;`);
  if (contexts.length > 1) throw new Error('Ambiguous unknown proxy observation context');
  if (!contexts.length) {
    const planned = ref('observation_context', `caido_${hash(app).slice(0, 20)}`);
    await sql(surreal, `INSERT IGNORE INTO observation_context { id: ${planned}, application: ${app}, environment: 'unknown', release: 'unknown', identity: 'unknown', settings: 'unknown', name: 'Unattributed Caido proxy history' };`);
    [contexts] = await sql(surreal, `SELECT id FROM observation_context WHERE application = ${app} AND environment = 'unknown' AND release = 'unknown' AND identity = 'unknown' AND settings = 'unknown' LIMIT 2;`);
  }
  if (contexts.length !== 1) throw new Error('Could not establish unknown proxy context');
  const context = idText(contexts[0].id);
  const session = ref('exploration_session', `caido_${hash(`${app}\0${instanceKey}\0${projectKey}`).slice(0, 24)}`);
  await sql(surreal, `INSERT IGNORE INTO exploration_session { id: ${session}, application: ${app}, source: 'caido', source_id: ${q(`${hash(instanceKey)}:${hash(projectKey)}`)}, context: ${context}, name: 'Unattributed proxy metadata' }; UPDATE ${scope} SET sources = array::union(sources, ['caido']);`);
  for (const row of batch.rows) {
    if (!SHA.test(row.contentSha256)) throw new Error('Invalid metadata digest');
    const file = path.join(dir, `${row.short}.json`);
    await writeExclusive(file, row.bytes);
    const artifact = ref('artifact', `caido_${row.short}`);
    const occurrence = ref('interaction_occurrence', `caido_${hash(row.sourceId).slice(0, 24)}`);
    const captured = ref('captured_in', `caido_${row.short}`);
    const status = row.metadata.status == null ? '' : `, status: ${row.metadata.status}`;
    const statement = `INSERT IGNORE INTO artifact { id: ${artifact}, application: ${app}, source: 'caido', artifact_type: 'traffic metadata', name: 'Redacted Caido request/response metadata', reference: ${q(file)}, sha256: ${q(row.contentSha256)}, availability: 'available' };\n` +
      `INSERT IGNORE INTO interaction_occurrence { id: ${occurrence}, context: ${context}, session: ${session}, source: 'caido', source_id: ${q(row.sourceId)}, kind: 'network', origin: 'unknown', direction: 'request', summary: 'Unattributed Caido proxy request/response metadata', method: ${q(row.metadata.method)}, observed_at: d'${row.metadata.observedAt}'${status} };\n` +
      `INSERT RELATION IGNORE INTO captured_in { id: ${captured}, in: ${occurrence}, out: ${artifact}, position: 'redacted metadata' };` +
      (row.metadata.status == null ? '' : `\nUPDATE ${occurrence} SET status = ${row.metadata.status} WHERE status = NONE;`) +
      `\nSELECT source_id, context, method, status FROM ${occurrence}; SELECT sha256, reference FROM ${artifact}; SELECT in, out FROM ${captured};`;
    const result = await sql(surreal, statement);
    const existing = result.slice(-3).map((rows) => rows?.[0]);
    if (existing.length !== 3 || !existing.every(Boolean) ||
        existing[0].source_id !== row.sourceId || idText(existing[0].context) !== context ||
        existing[0].method !== row.metadata.method ||
        (row.metadata.status != null && Number(existing[0].status) !== row.metadata.status) ||
        existing[1].sha256 !== row.contentSha256 || existing[1].reference !== file ||
        idText(existing[2].in) !== occurrence || idText(existing[2].out) !== artifact) {
      throw new Error('Caido metadata import replay conflicts with existing records');
    }
    summary.verifiedRows++;
  }
  return summary;
}
