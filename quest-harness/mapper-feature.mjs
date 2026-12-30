import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { inspectObservedClaim } from './mapper-review.mjs';

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const OBSERVATION = /^ui_observation:map_[a-f0-9]{24}$/;
const PRESENCE = /^claim:map_presence_[a-f0-9]{24}$/;
const q = JSON.stringify;
const first = (rows) => Array.isArray(rows) ? rows[0] : rows;
const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 24);
const id = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? `${value.tb}:${value.id}` :
  value?.id !== undefined ? id(value.id) : String(value);

function configFor(raw) {
  for (const key of ['applicationId', 'contextId', 'scopeId']) {
    if (!ID.test(raw?.[key] ?? '')) throw new Error(`Invalid ${key}`);
  }
  if (!JOB_ID.test(raw?.jobId ?? '')) throw new Error('Invalid jobId');
  for (const key of ['namespace', 'database', 'username', 'password']) {
    if (typeof raw[key] !== 'string' || !raw[key]) throw new Error(`${key} is required`);
  }
  const url = new URL(raw.url ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SurrealDB URL must use HTTP(S)');
  const origin = new URL(raw.allowedOrigin);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== raw.allowedOrigin ||
      origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
    throw new Error('An exact allowedOrigin is required');
  }
  if (typeof raw.evidenceRoot !== 'string' || !raw.evidenceRoot.startsWith('/')) {
    throw new Error('An absolute evidenceRoot is required');
  }
  return { ...raw, url, fetchImpl: raw.fetchImpl ?? fetch };
}

async function sql(config, statement) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : `${config.url.href}/`);
  const response = await config.fetchImpl(endpoint, { method: 'POST', headers: {
    Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`,
    'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
    Accept: 'application/json', 'Content-Type': 'text/plain',
  }, body: statement });
  if (!response.ok) throw new Error(`SurrealDB HTTP ${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.some((row) => row.status !== 'OK')) {
    throw new Error('SurrealDB rejected feature proposal');
  }
  return rows.map((row) => row.result);
}

function safeText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max ||
      /[\r\n<>]|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b(?:\+?\d[\d ().-]{8,}\d)\b|\b[A-Za-z0-9_-]{40,}\b/i.test(value)) {
    throw new Error(`${label} must be short generic UI text without personal or secret values`);
  }
  return value.trim();
}

/** Bounded, same-context active presence leads for one observed screen. */
export async function readFeatureOpportunities(rawConfig, screenKey) {
  const config = configFor(rawConfig);
  if (!ID.test(screenKey ?? '')) throw new Error('Exact screenId is required');
  const app = `application:${config.applicationId}`;
  const screenId = `screen:${screenKey}`;
  const [screens, states, edges] = await sql(config, [
    `SELECT id, application FROM ${screenId}`,
    `SELECT id FROM ui_state WHERE parent = ${screenId} ORDER BY key LIMIT 101`,
    `SELECT id, in FROM has_screen WHERE out = ${screenId} LIMIT 101`,
  ].join(';\n') + ';');
  if (id(first(screens)?.application) !== app || states.length > 100 || edges.length > 100) {
    throw new Error('Screen is foreign or feature/state inventory is truncated');
  }
  const stateIds = states.map((row) => id(row.id));
  if (stateIds.some((value) => !/^ui_state:[a-z][a-z0-9_]{0,79}$/.test(value))) {
    throw new Error('Screen has a state ID requiring explicit reconciliation');
  }
  if (!stateIds.length) return { screenId, activePresence: [], proposedFeatures: edges.map((row) => id(row.in)) };
  const [covers] = await sql(config,
    `SELECT in, out FROM covers WHERE out IN [${stateIds.join(',')}] AND in.standing = 'active' LIMIT 501;`);
  if (covers.length > 500) throw new Error('Active presence inventory is truncated');
  const claimIds = [...new Set(covers.map((row) => id(row.in)).filter((value) => PRESENCE.test(value)))];
  if (!claimIds.length) return { screenId, activePresence: [], proposedFeatures: edges.map((row) => id(row.in)) };
  const [supports] = await sql(config,
    `SELECT in, out FROM supported_by WHERE in IN [${claimIds.join(',')}] LIMIT 501;`);
  if (supports.length > 500) throw new Error('Presence support inventory is truncated');
  const observationIds = [...new Set(supports.map((row) => id(row.out)).filter((value) => OBSERVATION.test(value)))];
  const [observations] = observationIds.length ? await sql(config,
    `SELECT id, context FROM ui_observation WHERE id IN [${observationIds.join(',')}] LIMIT 501;`) : [[]];
  if (observations.length > 500) throw new Error('Presence observation inventory is truncated');
  const sameContext = new Set(observations.filter((row) =>
    id(row.context) === `observation_context:${config.contextId}`).map((row) => id(row.id)));
  const activePresence = covers.flatMap((cover) => supports
    .filter((support) => id(support.in) === id(cover.in) && sameContext.has(id(support.out)))
    .map((support) => ({ stateId: id(cover.out), observationId: id(support.out),
      presenceClaimId: id(cover.in) })));
  return { screenId, activePresence: activePresence.slice(0, 100),
    moreActivePresence: activePresence.length > 100,
    proposedFeatures: edges.map((row) => id(row.in)) };
}

/** A candidate feature-to-screen statement, anchored to an accepted presence observation. */
export async function proposeFeatureScreen(rawConfig, args) {
  const config = configFor(rawConfig);
  if (!SLUG.test(args.featureSlug ?? '') || args.featureSlug.length > 80 ||
      !ID.test(args.screenId ?? '') || !OBSERVATION.test(args.observationId ?? '') ||
      !PRESENCE.test(args.presenceClaimId ?? '')) {
    throw new Error('Feature, screen, observation and presence IDs must be exact scoped IDs');
  }
  const name = safeText(args.name, 'Feature name', 80);
  const purpose = safeText(args.purpose, 'Feature purpose', 180);
  const quote = safeText(args.visibleQuote, 'Visible quote', 80);
  if (name.toLowerCase() !== quote.toLowerCase()) {
    throw new Error('Feature name must match the visible UI anchor');
  }
  const presence = await inspectObservedClaim(config, args.presenceClaimId);
  if (presence.kind !== 'presence' || presence.standing !== 'active' ||
      presence.evidenceIds.length !== 1 || presence.evidenceIds[0] !== args.observationId ||
      presence.previews.length !== 1 || !presence.previews[0].snapshot.toLowerCase().includes(quote.toLowerCase())) {
    throw new Error('An independently accepted same-context presence and visible anchor are required');
  }
  const stateId = presence.coveredIds.find((record) => record.startsWith('ui_state:'));
  const app = `application:${config.applicationId}`;
  const screenId = `screen:${args.screenId}`;
  const [screens, states, features] = await sql(config, [
    `SELECT id, application FROM ${screenId}`,
    `SELECT id, application, parent FROM ${stateId}`,
    `SELECT id, application, slug, name, purpose FROM feature WHERE application = ${app} AND slug = ${q(args.featureSlug)} LIMIT 2`,
  ].join(';\n') + ';');
  if (id(first(screens)?.application) !== app || id(first(states)?.application) !== app ||
      id(first(states)?.parent) !== screenId || features.length > 1) {
    throw new Error('Presence state is not on the specified application screen');
  }
  const existing = first(features);
  if (existing && (id(existing.application) !== app || existing.slug !== args.featureSlug ||
      existing.name !== name || existing.purpose !== purpose)) {
    throw new Error('Existing feature definition disagrees with this proposal');
  }
  const featureId = existing ? id(existing.id) : `feature:map_${hash(`${app}/${args.featureSlug}`)}`;
  if (!/^feature:[a-z][a-z0-9_]{0,79}$/.test(featureId)) {
    throw new Error('Existing feature ID requires explicit reconciliation');
  }
  const short = hash(`${config.scopeId}/${config.contextId}/${featureId}/${screenId}/${args.observationId}`);
  const edgeId = `has_screen:map_${hash(`${featureId}/${screenId}`)}`;
  const claimId = `claim:map_feature_${short}`;
  const author = `quest-mapper/${config.jobId}`;
  await sql(config, [
    'BEGIN',
    `UPDATE ONLY ${app} SET turn += 1 RETURN NONE`,
    `INSERT IGNORE INTO feature { id: ${featureId}, application: ${app}, slug: ${q(args.featureSlug)}, name: ${q(name)}, purpose: ${q(purpose)} }`,
    `INSERT RELATION IGNORE INTO has_screen { id: ${edgeId}, in: ${featureId}, out: ${screenId} }`,
    `INSERT IGNORE INTO claim { id: ${claimId}, application: ${app}, basis: 'observed', source: 'app_explorer', author: ${q(author)} }`,
    `INSERT RELATION IGNORE INTO covers { id: covers:map_${short}_feature, in: ${claimId}, out: ${featureId}, values: ['existence', 'name', 'purpose'] }`,
    `INSERT RELATION IGNORE INTO covers { id: covers:map_${short}_screen, in: ${claimId}, out: ${edgeId}, values: ['existence'] }`,
    `INSERT RELATION IGNORE INTO supported_by { id: supported_by:map_${short}, in: ${claimId}, out: ${args.observationId}, added_by: ${q(author)} }`,
    'COMMIT',
  ].join(';\n') + ';');
  const [claims, featuresAfter, edges, covers, supports] = await sql(config, [
    `SELECT id, application, basis, source, standing FROM ${claimId}`,
    `SELECT id, application, slug, name, purpose FROM ${featureId}`,
    `SELECT id, in, out FROM ${edgeId}`,
    `SELECT out, values FROM covers WHERE in = ${claimId}`,
    `SELECT out FROM supported_by WHERE in = ${claimId}`,
  ].join(';\n') + ';');
  if (id(first(claims)?.application) !== app || first(claims)?.basis !== 'observed' ||
      first(claims)?.source !== 'app_explorer' ||
      id(first(featuresAfter)?.application) !== app || first(featuresAfter)?.slug !== args.featureSlug ||
      first(featuresAfter)?.name !== name || first(featuresAfter)?.purpose !== purpose ||
      id(first(edges)?.in) !== featureId ||
      id(first(edges)?.out) !== screenId || covers.length !== 2 ||
      !covers.some((row) => id(row.out) === featureId) || !covers.some((row) => id(row.out) === edgeId) ||
      supports.length !== 1 || id(first(supports)?.out) !== args.observationId) {
    throw new Error('Feature proposal was not stored with the exact evidence and relation');
  }
  return { featureId, screenId, edgeId, claimId, standing: first(claims)?.standing,
    evidenceId: args.observationId, basis: 'candidate until independently reviewed' };
}

export function createFeatureProposalExtension(config) {
  const validated = configFor(config);
  return defineExtension({ name: 'quest-feature-proposal', tools: [
    defineTool({ name: 'read_feature_opportunities', replay: 'safe',
      description: 'Read exact same-context active presence claim and observation IDs for one recorded screen, plus existing feature links. These IDs are leads; inspect the verified visible UI before proposing a feature.',
      parameters: obj({ screenId: str() }),
      async execute(args) { return readFeatureOpportunities(validated, args.screenId); },
    }),
    defineTool({ name: 'propose_feature_screen', replay: 'safe',
      description: 'Propose a named feature and its use of a screen from a verified, independently accepted same-context presence observation. The feature and relation remain candidate until a separate reviewer checks the exact visible anchor and purpose. Do not create a feature per screen mechanically.',
      parameters: obj({ featureSlug: str(), name: str(), purpose: str(), visibleQuote: str(),
        screenId: str(), observationId: str(), presenceClaimId: str() }),
      async execute(args) { return proposeFeatureScreen(validated, args); },
    }),
  ] });
}
