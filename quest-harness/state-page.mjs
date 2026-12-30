import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { readPagedScopedEvidence } from './control-frontier-cli.mjs';
import { routeState } from './scope-inventory.mjs';
import { resolveDomainScope } from './mapper-bootstrap.mjs';

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ID = /^[a-z][a-z0-9_]{0,79}$/;
const OBS = /^ui_observation:[a-z][a-z0-9_]{0,79}$/;
const SHA = /^[a-f0-9]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PAGE_SIZE = 25;
const id = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? id(value.id) : String(value);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const validCutoff = (value) => typeof value === 'string' && ISO.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function configFor(config, domain) {
  if (!DOMAIN.test(domain ?? '') || !ID.test(config.applicationId ?? '') ||
      !ID.test(config.scopeId ?? '') || !ID.test(config.contextId ?? '') ||
      config.allowedOrigin !== 'https://' + domain ||
      !['namespace', 'database', 'username', 'password'].every((key) =>
        typeof config[key] === 'string' && config[key])) {
    throw new Error('Exact scoped domain and private SurrealDB configuration are required');
  }
  return config;
}
function parseToken(value, domain, config) {
  if (value === 'start') return { afterKey: '', fingerprint: null, snapshotCutoff: null };
  if (typeof value !== 'string' || value.length > 900 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Invalid state page token');
  }
  let token;
  try { token = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); }
  catch { throw new Error('Invalid state page token'); }
  if (token?.v !== 1 || token.domain !== domain ||
      token.scopeId !== 'mapping_scope:' + config.scopeId ||
      token.contextId !== 'observation_context:' + config.contextId ||
      !validCutoff(token.snapshotCutoff) || !SHA.test(token.fingerprint ?? '') ||
      typeof token.afterKey !== 'string' || token.afterKey.length > 200 ||
      (token.afterKey && (!token.afterKey.startsWith('/') || token.afterKey.startsWith('//')))) {
    throw new Error('State page token belongs to another scoped context');
  }
  return token;
}
function pageToken(domain, config, afterKey, fingerprint, snapshotCutoff) {
  return Buffer.from(JSON.stringify({ v: 1, domain,
    scopeId: 'mapping_scope:' + config.scopeId,
    contextId: 'observation_context:' + config.contextId,
    afterKey, fingerprint, snapshotCutoff })).toString('base64url');
}
async function sql(config, statement) {
  const base = String(config.url ?? 'http://127.0.0.1:8000');
  const endpoint = new URL('sql', base.endsWith('/') ? base : base + '/');
  const response = await (config.fetchImpl ?? fetch)(endpoint, {
    method: 'POST', headers: {
      Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
      'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
      Accept: 'application/json', 'Content-Type': 'text/plain',
    }, body: statement,
  });
  if (!response.ok) throw new Error('SurrealDB state page HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0].status !== 'OK' ||
      !Array.isArray(rows[0].result) || rows[0].result.length > 1000) {
    throw new Error('Scoped case links are malformed or exceed 1000 records');
  }
  return rows[0].result;
}
async function readCases(config) {
  return sql(config, 'SELECT source_id, status, evidence_refs FROM coverage_case WHERE application = application:' +
    config.applicationId + ' AND scope = mapping_scope:' + config.scopeId +
    ' ORDER BY source_id LIMIT 1001;');
}

/** Group only observations recorded in this exact context and exact origin. */
export function deriveRecordedStates(config, observationRows, caseRows) {
  const linked = new Map();
  for (const item of caseRows) {
    if (item.status === 'superseded') continue;
    if (typeof item.source_id !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(item.source_id) ||
        !Array.isArray(item.evidence_refs)) throw new Error('Malformed scoped case linkage');
    for (const ref of item.evidence_refs) {
      const key = id(ref);
      if (!OBS.test(key)) continue;
      if (!linked.has(key)) linked.set(key, new Set());
      linked.get(key).add(item.source_id);
    }
  }
  const groups = new Map();
  const fingerprintRows = [];
  for (const row of observationRows) {
    const evidenceId = id(row.id);
    if (!OBS.test(evidenceId) ||
        id(row.context) !== 'observation_context:' + config.contextId) {
      throw new Error('Observation escaped scoped state read');
    }
    const state = routeState(row.address_shown, config.allowedOrigin);
    if (!state) continue;
    if (!groups.has(state.key)) groups.set(state.key, {
      ...state, observations: 0, linkedObservations: 0, caseSourceIds: new Set(),
    });
    const group = groups.get(state.key);
    group.observations++;
    const cases = linked.get(evidenceId) ?? new Set();
    if (cases.size) group.linkedObservations++;
    for (const caseSourceId of cases) group.caseSourceIds.add(caseSourceId);
    fingerprintRows.push([evidenceId, state.key, [...cases].sort()]);
  }
  const states = [...groups.values()].map((group) => ({
    ...group, caseSourceIds: [...group.caseSourceIds].sort().slice(0, 8),
  })).sort((a, b) => a.key.localeCompare(b.key));
  return { states, fingerprint: hash(JSON.stringify(fingerprintRows.sort((a, b) =>
    a[0].localeCompare(b[0])))) };
}
async function snapshot(config, domain, cutoff, {
  readEvidence = readPagedScopedEvidence, readCaseRows = readCases,
} = {}) {
  const context = 'observation_context:' + config.contextId;
  const [source, cases] = await Promise.all([
    readEvidence(config, context, { snapshotCutoff: cutoff }),
    readCaseRows(config),
  ]);
  if (!Array.isArray(source.observations) || !Array.isArray(cases)) {
    throw new Error('Malformed scoped state evidence');
  }
  if (source.sourceTruncated) return { status: 'source_incomplete',
    domain, snapshotCutoff: cutoff, states: [], sourceWindow: source.sourceWindow ?? null,
    sourceCursor: source.sourceCursor ?? null,
    newerEvidenceDeferred: Boolean(source.newerEvidenceDeferred),
    note: 'The bounded evidence read has more rows; no complete state page is issued.' };
  const derived = deriveRecordedStates(config, source.observations, cases);
  return { status: 'recorded_states', domain,
    scopeId: 'mapping_scope:' + config.scopeId,
    contextId: context, snapshotCutoff: cutoff,
    sourceWindow: source.sourceWindow ?? null,
    newerEvidenceDeferred: Boolean(source.newerEvidenceDeferred),
    ...derived };
}

/** Pages a frozen source set; a changed in-window record forces a restart. */
export async function readRecordedStatePage(rawConfig, domain, requested = 'start', options = {}) {
  const config = configFor(rawConfig, domain);
  const cursor = parseToken(requested, domain, config);
  const cutoff = cursor.snapshotCutoff ?? (options.now?.() ?? new Date(Date.now() - 1).toISOString());
  if (!validCutoff(cutoff)) throw new Error('Invalid frozen state cutoff');
  const view = await snapshot(config, domain, cutoff, options);
  if (view.status !== 'recorded_states') return { ...view, restartCursor: 'start' };
  if (cursor.fingerprint && (cursor.fingerprint !== view.fingerprint ||
      (cursor.afterKey && !view.states.some((state) => state.key === cursor.afterKey)))) {
    return { status: 'frontier_changed', domain, restartCursor: 'start',
      states: [], snapshotCutoff: cutoff,
      note: 'Recorded states changed inside the frozen source; restart this page.' };
  }
  const remaining = cursor.afterKey ?
    view.states.filter((state) => state.key.localeCompare(cursor.afterKey) > 0) :
    view.states;
  const states = remaining.slice(0, PAGE_SIZE);
  const nextCursor = remaining.length > PAGE_SIZE && states.length ?
    pageToken(domain, config, states.at(-1).key, view.fingerprint, cutoff) : null;
  return {
    status: 'recorded_states', domain, scopeId: view.scopeId,
    contextId: view.contextId, snapshotCutoff: cutoff,
    pageToken: pageToken(domain, config, cursor.afterKey, view.fingerprint, cutoff),
    nextCursor, stateCount: view.states.length, returned: states.length, states,
    sourceWindow: view.sourceWindow, newerEvidenceDeferred: view.newerEvidenceDeferred,
    note: 'Route and tab keys are scoped recorded leads; mapper children must revisit and capture live UI.',
  };
}

/** Delegation rechecks an exact key against current scoped source rows. */
export async function readRecordedState(rawConfig, domain, key, options = {}) {
  const config = configFor(rawConfig, domain);
  if (typeof key !== 'string' || key.length > 200 || !key.startsWith('/') || key.startsWith('//')) {
    throw new Error('Invalid observed state key');
  }
  const cutoff = options.now?.() ?? new Date(Date.now() - 1).toISOString();
  const view = await snapshot(config, domain, cutoff, options);
  if (view.status !== 'recorded_states') {
    throw new Error('Scoped state evidence exceeds bounded scan; cannot delegate a route');
  }
  return view.states.find((state) => state.key === key) ?? null;
}

export function createGoalStatePageExtension(domains, readPage) {
  if (!Array.isArray(domains) || !domains.length || typeof readPage !== 'function') {
    throw new Error('State page extension needs exact domains and a reader');
  }
  return defineExtension({ name: 'quest-goal-state-page', tools: [defineTool({
    name: 'inspect_state_page', replay: 'safe',
    description: 'Read a bounded page of observed route and tab state keys for one exact domain. Start at pageToken=start, then follow nextCursor. This is read-only evidence.',
    parameters: obj({ domain: str({ minLength: 1 }), pageToken: str({ minLength: 1 }) }),
    execute: async ({ domain, pageToken: cursor }) => {
      if (!domains.includes(domain)) throw new Error('Domain is outside goal');
      return { output: [{ type: 'text', text: JSON.stringify(await readPage(domain, cursor)) }] };
    },
  })] });
}

async function main() {
  if (process.argv[2] !== '--domain' || !process.argv[3] ||
      process.argv.length !== 4 && process.argv.length !== 6 ||
      process.argv.length === 6 && process.argv[4] !== '--page') {
    throw new Error('Usage: node state-page.mjs --domain host.example [--page start|CURSOR]');
  }
  const domain = process.argv[3];
  const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
  const operator = JSON.parse(await readFile(operatorPath, 'utf8'));
  operator.surreal.password = operator.surreal.password ??
    (operator.surreal.passwordFile ?
      (await readFile(operator.surreal.passwordFile, 'utf8')).trim() :
      process.env.QUEST_SURREAL_PASSWORD);
  const origin = 'https://' + domain;
  const plan = await resolveDomainScope({ ...operator.surreal,
    allowedOrigins: [origin] }, domain);
  const config = { ...operator.surreal, applicationId: plan.applicationId,
    scopeId: plan.scopeId, contextId: plan.contextId, allowedOrigin: origin };
  const page = await readRecordedStatePage(config, domain, process.argv[5] ?? 'start');
  process.stdout.write(JSON.stringify(page) + '\n');
  if (page.status !== 'recorded_states') process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write('Quest state page: ' + error.message + '\n');
    process.exitCode = 1;
  });
}
