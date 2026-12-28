import { Buffer } from 'node:buffer';
import { obj } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const EVIDENCE_ID = /^(?:ui_observation|interaction_occurrence):[a-z][a-z0-9_]{0,79}$/;
const CLAIM_ID = /^claim:[a-z][a-z0-9_]{0,79}$/;
const first = (value) => Array.isArray(value) ? value[0] : value;
const idText = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? `${value.tb}:${value.id}` :
  value?.id !== undefined ? idText(value.id) : String(value);

function record(table, id) {
  if (!ID.test(id ?? '')) throw new Error(`Invalid ${table} ID`);
  return `${table}:${id}`;
}
function label(value, max = 180) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[phone]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]')
    .slice(0, max);
}
function configFor(config) {
  const url = new URL(config.url ?? config.surrealUrl ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SurrealDB URL must use HTTP(S)');
  for (const key of ['applicationId', 'contextId', 'scopeId']) record(key, config[key]);
  for (const key of ['namespace', 'database', 'username', 'password']) {
    if (typeof config[key] !== 'string' || !config[key]) throw new Error(`${key} is required`);
  }
  return { ...config, url, fetchImpl: config.fetchImpl ?? fetch };
}
async function sql(config, statement) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : `${config.url.href}/`);
  const response = await config.fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`,
      'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
      Accept: 'application/json', 'Content-Type': 'text/plain',
    },
    body: statement,
  });
  if (!response.ok) throw new Error(`SurrealDB HTTP ${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error('SurrealDB returned a non-statement response');
  const failed = rows.filter((row) => row.status !== 'OK');
  if (failed.length) throw new Error('SurrealDB rejected inventory read: ' +
    failed.map((row) => row.detail ?? row.status).join('; '));
  return rows.map((row) => row.result);
}

/** The coordinator reads the declared inventory and integrity, without browser or write tools. */
export async function readScopeInventory(rawConfig) {
  const config = configFor(rawConfig);
  const application = record('application', config.applicationId);
  const scope = record('mapping_scope', config.scopeId);
  const context = record('observation_context', config.contextId);
  const [appRows, scopeRows, contextRows] = await sql(config, [
    `SELECT id FROM ${application}`,
    `SELECT id, application FROM ${scope}`,
    `SELECT id, application FROM ${context}`,
  ].join(';\n') + ';');
  const appExists = Boolean(first(appRows));
  const scopeExists = idText(first(scopeRows)?.application) === application;
  const contextExists = idText(first(contextRows)?.application) === application;
  if (!appExists || !scopeExists || !contextExists) {
    return { application, scope, context, bootstrapNeeded: true,
      bootstrapReason: !appExists ? 'application_missing' : !scopeExists ? 'scope_missing' : 'context_missing',
      total: 0, counts: { reconciled: 0, observed_unmapped: 0, unvisited: 0, blocked: 0, excluded: 0 },
      cases: [], coverage: { ready: false, total: 0 }, gaps: { number: null, sample: [], more: false },
      checkMap: { number: null, rulesChecked: null },
      claimStanding: { basis: 'claims supporting inventoried case evidence', active: 0,
        candidate: 0, disputed: 0, withdrawn: 0, other: 0, linkedEvidenceCount: 0 } };
  }
  const [caseRows, coverage, gaps, check] = await sql(config, [
    `SELECT id, source_id, area, label, context, status, observed_context, evidence_refs FROM coverage_case WHERE application = ${application} AND scope = ${scope} ORDER BY source_id LIMIT 1001`,
    `RETURN fn::coverage_report(${application}, ${scope})`,
    `RETURN fn::list_mapping_gaps(${application}, NONE, { scope: ${scope}, parts: ["gaps"], records: 20 })`,
    `RETURN fn::check_map(NONE, { scope: ${scope} })`,
  ].join(';\n') + ';');
  if (!Array.isArray(caseRows) || caseRows.length > 1000) {
    throw new Error('Scoped coverage inventory is missing or exceeds 1000 cases');
  }
  const cases = caseRows.map((item) => ({
    id: idText(item.id), sourceId: label(item.source_id, 160), area: label(item.area, 100),
    label: label(item.label), context: label(item.context, 100),
    status: label(item.status, 40), observedContext: item.observed_context ? idText(item.observed_context) : null,
    evidenceCount: Array.isArray(item.evidence_refs) ? item.evidence_refs.length : 0,
  }));
  const counts = Object.fromEntries(['reconciled', 'observed_unmapped', 'unvisited', 'blocked', 'excluded']
    .map((status) => [status, cases.filter((item) => item.status === status).length]));
  const evidenceIds = [...new Set(caseRows.flatMap((item) => item.evidence_refs ?? []).map(idText))];
  if (evidenceIds.length > 1000 || evidenceIds.some((id) => !EVIDENCE_ID.test(id))) {
    throw new Error('Scoped case evidence is malformed or exceeds 1000 references');
  }
  let claimRows = [];
  if (evidenceIds.length) {
    const [supportRows] = await sql(config,
      `SELECT in, out FROM supported_by WHERE out IN [${evidenceIds.join(',')}] LIMIT 1001;`);
    if (supportRows.length > 1000) throw new Error('Scoped case support exceeds 1000 relationships');
    const claimIds = [...new Set(supportRows.map((item) => idText(item.in)))];
    if (claimIds.some((id) => !CLAIM_ID.test(id))) throw new Error('Scoped support has malformed claim IDs');
    if (claimIds.length) {
      [claimRows] = await sql(config,
        `SELECT id, standing FROM claim WHERE application = ${application} AND id IN [${claimIds.join(',')}] LIMIT 1001;`);
    }
  }
  const claimStanding = { basis: 'claims supporting inventoried case evidence',
    active: 0, candidate: 0, disputed: 0, withdrawn: 0, other: 0,
    linkedEvidenceCount: evidenceIds.length };
  for (const claim of claimRows) {
    const standing = claim.standing;
    claimStanding[['active', 'candidate', 'disputed', 'withdrawn'].includes(standing) ? standing : 'other']++;
  }
  const coverageReport = first(coverage);
  const gapReport = first(gaps);
  const checkReport = first(check);
  return {
    application, scope, context, bootstrapNeeded: cases.length === 0,
    bootstrapReason: cases.length === 0 ? 'inventory_empty' : null,
    total: cases.length, counts, cases,
    coverage: {
      ready: Boolean(coverageReport?.db_ready ?? coverageReport?.coverage_ready ?? coverageReport?.ready),
      total: typeof coverageReport?.total === 'number' ? coverageReport.total : cases.length,
    },
    gaps: { number: typeof gapReport?.number === 'number' ? gapReport.number : null,
      sample: Array.isArray(gapReport?.gaps) ? gapReport.gaps.slice(0, 20).map((gap) => ({
        kind: label(gap.gap, 80), id: label(idText(gap.id), 120),
        wouldCloseIt: label(gap.would_close_it),
      })) : [], more: Boolean(gapReport?.more?.gaps) },
    checkMap: { number: typeof checkReport?.number === 'number' ? checkReport.number : null,
      rulesChecked: typeof checkReport?.rules_checked === 'number' ? checkReport.rules_checked : null },
    claimStanding,
  };
}

export function createScopeInventoryExtension(config, { reader = readScopeInventory } = {}) {
  const validated = configFor(config);
  return defineExtension({ name: 'quest-scope-inventory', tools: [defineTool({
    name: 'inspect_mapping_scope',
    description: 'Read the declared case inventory, statuses, evidence counts, mapping gaps and integrity for this account scope. Read-only; call before and after each mapper delegation.',
    parameters: obj({}), replay: 'safe',
    execute: async () => ({ output: [{ type: 'text', text: JSON.stringify(await reader(validated)) }] }),
  })] });
}

/** The root sees every exact domain's inventory, even when one needs bootstrap. */
export function createGoalInventoryExtension(domains, readDomainInventory) {
  if (!Array.isArray(domains) || !domains.length || typeof readDomainInventory !== 'function') {
    throw new Error('Domains and a read-only inventory reader are required');
  }
  return defineExtension({ name: 'quest-goal-inventory', tools: [defineTool({
    name: 'inspect_mapping_scope',
    description: 'Read all declared domains, their independent case inventories, evidence counts, gaps and integrity. Read-only; inspect after each mapper delegation.',
    parameters: obj({}), replay: 'safe',
    execute: async () => ({ output: [{ type: 'text', text: JSON.stringify({
      domains: await Promise.all(domains.map(async (domain) => ({
        domain, inventory: await readDomainInventory(domain),
      }))),
    }) }] }),
  })] });
}
