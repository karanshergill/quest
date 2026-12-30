import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256 = /^[a-f0-9]{64}$/;
const q = JSON.stringify;
const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 24);
const first = (rows) => Array.isArray(rows) ? rows[0] : rows;
const idText = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? idText(value.id) : String(value);
function ref(table, id) {
  if (!ID.test(id ?? '')) throw new Error('Invalid ' + table + ' ID');
  return table + ':' + id;
}
function configFor(config) {
  const url = new URL(config.url ?? config.surrealUrl ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SurrealDB URL must use HTTP(S)');
  if (config.source && config.source !== 'app_explorer') throw new Error('Only app_explorer evidence is supported');
  for (const key of ['applicationId', 'contextId', 'scopeId']) ref(key, config[key]);
  if (!SOURCE_ID.test(config.jobId ?? '')) throw new Error('Invalid jobId');
  if (!path.isAbsolute(config.evidenceRoot ?? '')) throw new Error('Evidence root must be absolute');
  const allowedOrigin = new URL(config.allowedOrigin).origin;
  for (const key of ['namespace', 'database', 'username', 'password']) {
    if (typeof config[key] !== 'string' || !config[key]) throw new Error(key + ' is required');
  }
  return {
    ...config, url, allowedOrigin, source: 'app_explorer',
    author: config.author ?? 'quest-mapper/' + config.jobId,
    evidenceRoot: path.resolve(config.evidenceRoot), fetchImpl: config.fetchImpl ?? fetch,
  };
}
async function verifiedReceipt(config, filename, expectedHash) {
  if (!SHA256.test(expectedHash ?? '')) throw new Error('Receipt hash must be lowercase SHA-256');
  if (!path.isAbsolute(filename)) throw new Error('Receipt path must be absolute');
  const root = await realpath(config.evidenceRoot);
  const file = await realpath(filename);
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Receipt path is outside the evidence root');
  }
  if (!(await stat(file)).isFile()) throw new Error('Receipt is not a file');
  const bytes = await readFile(file);
  const actual = createHash('sha256').update(bytes).digest();
  if (!timingSafeEqual(actual, Buffer.from(expectedHash, 'hex'))) throw new Error('Receipt hash mismatch');
  return { file, receipt: JSON.parse(bytes.toString('utf8')) };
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
  if (!Array.isArray(rows)) throw new Error('SurrealDB returned a non-statement response');
  const failed = rows.filter((row) => row.status !== 'OK');
  if (failed.length) throw new Error('SurrealDB rejected the batch: ' + failed.map((row) => row.detail ?? row.status).join('; '));
  return rows.map((row) => row.result);
}
function checkedReceipt(config, receipt, args) {
  if (receipt.interactionId !== args.interactionId || !SOURCE_ID.test(receipt.interactionId ?? '')) {
    throw new Error('Interaction ID does not match receipt');
  }
  if (receipt.beforeSourceId !== args.beforeSourceId || !SOURCE_ID.test(receipt.beforeSourceId ?? '')) {
    throw new Error('Before source ID does not match receipt');
  }
  if (!SOURCE_ID.test(args.afterSourceId ?? '')) throw new Error('Invalid afterSourceId');
  if (receipt.status !== 'performed') throw new Error('Interaction is not confirmed as performed');
  if (!['click', 'fill', 'press', 'select'].includes(receipt.action)) throw new Error('Unsupported browser action');
  if (new URL(receipt.resultUrl ?? receipt.url).origin !== config.allowedOrigin) throw new Error('Receipt URL is outside scope');
  const performedAt = new Date(receipt.performedAt);
  if (!Number.isFinite(performedAt.getTime()) || performedAt.getTime() > Date.now() + 300_000) {
    throw new Error('Invalid interaction time');
  }
  if (!SLUG.test(args.actionSlug ?? '') || typeof args.actionName !== 'string' ||
      !args.actionName.trim() || args.actionName.length > 200) {
    throw new Error('A short action slug and name are required');
  }
  return performedAt;
}

/** Record the attempted action and candidate navigation, not a business outcome. */
export async function recordMapUiTransition(rawConfig, args) {
  const config = configFor(rawConfig);
  const application = ref('application', config.applicationId);
  const context = ref('observation_context', config.contextId);
  const scope = ref('mapping_scope', config.scopeId);
  const before = ref('ui_observation', args.beforeObservationId);
  const after = ref('ui_observation', args.afterObservationId);
  const beforeState = ref('ui_state', args.beforeStateId);
  const afterState = ref('ui_state', args.afterStateId);
  const { file, receipt } = await verifiedReceipt(config, args.interactionReceiptPath, args.interactionReceiptSha256);
  if (path.basename(file) !== args.interactionId + '.interaction.json') {
    throw new Error('Receipt filename does not match interaction ID');
  }
  const performedAt = checkedReceipt(config, receipt, args);
  const sourceId = config.jobId + '/' + args.interactionId;
  const short = hash(config.applicationId + '/' + sourceId);
  const interaction = 'interaction_occurrence:map_' + short;
  const claim = 'claim:map_transition_' + short;
  const artifact = 'artifact:map_' + hash(config.applicationId + '/' + file);

  const [appRows, contextRows, scopeRows, beforeRows, afterRows, beforeMatches, afterMatches,
    beforeCaptures, afterCaptures, actions, priorRows, artifactRows, receiptCaptureRows] = await sql(config, [
    'SELECT id FROM ' + application,
    'SELECT id, application FROM ' + context,
    'SELECT id, application FROM ' + scope,
    'SELECT id, source, source_id, context, observed_at, address_shown FROM ' + before,
    'SELECT id, source, source_id, context, observed_at, address_shown FROM ' + after,
    'SELECT id FROM instance_of WHERE in = ' + before + ' AND out = ' + beforeState,
    'SELECT id FROM instance_of WHERE in = ' + after + ' AND out = ' + afterState,
    'SELECT id FROM captured_in WHERE in = ' + before,
    'SELECT id FROM captured_in WHERE in = ' + after,
    'SELECT id, name FROM action WHERE application = ' + application + ' AND slug = ' + q(args.actionSlug),
    'SELECT id, source_id, context, before, after FROM ' + interaction,
    'SELECT id, reference, sha256 FROM ' + artifact,
    'SELECT id, content FROM captured_in:map_interaction_' + short,
  ].join(';\n') + ';');
  if (!first(appRows)) throw new Error('Application does not exist');
  for (const [label, rows] of [['context', contextRows], ['scope', scopeRows]]) {
    if (idText(first(rows)?.application) !== application) throw new Error(label + ' is missing or foreign');
  }
  for (const [phase, row, source, matches, captures] of [
    ['before', first(beforeRows), args.beforeSourceId, beforeMatches, beforeCaptures],
    ['after', first(afterRows), args.afterSourceId, afterMatches, afterCaptures],
  ]) {
    if (!row || row.source !== config.source || row.source_id !== config.jobId + '/' + source ||
        idText(row.context) !== context) throw new Error(phase + ' observation is missing or outside this job');
    if (new URL(row.address_shown).origin !== config.allowedOrigin) throw new Error(phase + ' URL is outside scope');
    if (!matches?.length || !captures?.length) throw new Error(phase + ' observation lacks state classification or capture');
  }
  if (receipt.url !== first(beforeRows).address_shown ||
      receipt.resultUrl !== first(afterRows).address_shown) {
    throw new Error('Receipt URLs do not match the before/after observations');
  }
  const beforeTime = new Date(first(beforeRows).observed_at).getTime();
  const afterTime = new Date(first(afterRows).observed_at).getTime();
  if (!(beforeTime <= performedAt.getTime() && performedAt.getTime() <= afterTime)) {
    throw new Error('Observations do not bracket the interaction');
  }
  if (actions.length > 1) throw new Error('Ambiguous action slug');
  if (actions.length && actions[0].name !== args.actionName) throw new Error('Action slug has another name');
  const action = actions.length ? idText(actions[0].id) :
    'action:map_' + hash(config.applicationId + '/' + args.actionSlug);
  const prior = first(priorRows);
  if (prior && (prior.source_id !== sourceId || idText(prior.context) !== context ||
      idText(prior.before) !== before || idText(prior.after) !== after)) {
    throw new Error('Interaction ID already describes different observations');
  }
  if (first(artifactRows) && first(artifactRows).reference !== file) throw new Error('Receipt artifact ID collision');
  if (first(artifactRows)?.sha256 && first(artifactRows).sha256 !== args.interactionReceiptSha256) {
    throw new Error('Existing receipt artifact digest differs from verified bytes');
  }
  if (first(receiptCaptureRows) && first(receiptCaptureRows).content?.sha256 !== args.interactionReceiptSha256) {
    throw new Error('Interaction ID already has a different receipt hash');
  }
  const [offerRows, leadRows, classificationRows] = await sql(config, [
    'SELECT id FROM offers WHERE in = ' + beforeState + ' AND out = ' + action,
    'SELECT id FROM leads_to WHERE in = ' + beforeState + ' AND out = ' + afterState + ' AND cause = ' + action,
    'SELECT id FROM instance_of WHERE in = ' + interaction + ' AND out = ' + action,
  ].join(';\n') + ';');
  if (offerRows.length > 1 || leadRows.length > 1 || classificationRows.length > 1) {
    throw new Error('Ambiguous existing UI relation');
  }
  const offer = first(offerRows) ? idText(first(offerRows).id) : 'offers:map_' + short;
  const lead = first(leadRows) ? idText(first(leadRows).id) : 'leads_to:map_' + short;
  const classification = first(classificationRows) ? idText(first(classificationRows).id) : 'instance_of:map_action_' + short;

  const statements = [
    'BEGIN;',
    'UPDATE ONLY ' + application + ' SET turn += 1 RETURN NONE;',
    'INSERT IGNORE INTO artifact { id: ' + artifact + ', application: ' + application +
      ', source: ' + q(config.source) + ', artifact_type: "interface recording", reference: ' + q(file) +
      ', sha256: ' + q(args.interactionReceiptSha256) + ', availability: "available" };',
    // Legacy receipt artifacts may predate the digest field. Their bytes were
    // verified above; a present but different digest was rejected before this batch.
    'UPDATE ONLY ' + artifact + ' SET sha256 = ' + q(args.interactionReceiptSha256) +
      ' WHERE sha256 = NONE RETURN NONE;',
    'INSERT IGNORE INTO action { id: ' + action + ', application: ' + application +
      ', slug: ' + q(args.actionSlug) + ', name: ' + q(args.actionName) + ' };',
    'INSERT IGNORE INTO interaction_occurrence { id: ' + interaction + ', context: ' + context +
      ', source: ' + q(config.source) + ', source_id: ' + q(sourceId) +
      ', kind: "ui", origin: "normal", summary: ' + q(receipt.action + ' ' + args.actionName) +
      ', observed_at: d' + q(performedAt.toISOString()) + ', before: ' + before + ', after: ' + after + ' };',
    'INSERT RELATION IGNORE INTO captured_in { id: captured_in:map_interaction_' + short +
      ', in: ' + interaction + ', out: ' + artifact + ', position: 1, content: { sha256: ' +
      q(args.interactionReceiptSha256) + ', interactionId: ' + q(args.interactionId) + ' } };',
    'INSERT RELATION IGNORE INTO instance_of { id: ' + classification + ', in: ' + interaction +
      ', out: ' + action + ', matched_by: "browser action receipt" };',
    'INSERT RELATION IGNORE INTO offers { id: ' + offer + ', in: ' + beforeState + ', out: ' + action + ' };',
    'INSERT RELATION IGNORE INTO leads_to { id: ' + lead + ', in: ' + beforeState +
      ', out: ' + afterState + ', cause: ' + action + ' };',
    'INSERT IGNORE INTO claim { id: ' + claim + ', application: ' + application +
      ', basis: "observed", source: ' + q(config.source) + ', author: ' + q(config.author) + ' };',
  ];
  for (const [target, label] of [[action, 'action'], [offer, 'offer'], [lead, 'navigation'],
    [beforeState, 'before_state'], [afterState, 'after_state']]) {
    statements.push('INSERT RELATION IGNORE INTO covers { id: covers:map_transition_' + short + '_' + label +
      ', in: ' + claim + ', out: ' + target + ', values: ["existence"] };');
  }
  for (const [target, index] of [[before, 0], [interaction, 1], [after, 2]]) {
    statements.push('INSERT RELATION IGNORE INTO supported_by { id: supported_by:map_transition_' + short + '_' + index +
      ', in: ' + claim + ', out: ' + target + ', added_by: ' + q(config.author) + ' };');
  }
  statements.push('COMMIT;');
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await sql(config, statements.join('\n')); break; }
    catch (error) {
      if (!/can be retried/i.test(error.message) || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  const [check, gaps, claimRows] = await sql(config, [
    'RETURN fn::check_map(NONE, { scope: ' + scope + ' })',
    'RETURN fn::list_mapping_gaps(' + application + ', NONE, { scope: ' + scope + ' })',
    'SELECT id, standing FROM ' + claim,
  ].join(';\n') + ';');
  return {
    interaction, action, offer, leadsTo: lead, claim,
    standing: first(claimRows)?.standing ?? 'candidate',
    receiptArtifact: artifact, checkMap: first(check)?.number ?? null,
    openGaps: first(gaps)?.number ?? null,
  };
}

export function createTransitionExtension(config) {
  const validated = configFor(config);
  const tool = defineTool({
    name: 'record_map_ui_transition',
    description: 'Record a candidate UI action and navigation from verified before/after captures and a browser receipt. This does not establish a business outcome.',
    replay: 'safe',
    parameters: obj({
      interactionId: str(), beforeSourceId: str(), afterSourceId: str(),
      beforeObservationId: str(), afterObservationId: str(),
      beforeStateId: str(), afterStateId: str(),
      actionSlug: str(), actionName: str(),
      interactionReceiptPath: str(), interactionReceiptSha256: str(),
    }),
    execute: async (args) => ({ output: [{ type: 'text', text: JSON.stringify(await recordMapUiTransition(validated, args)) }] }),
  });
  return defineExtension({ name: 'quest-mapper-transition', tools: [tool] });
}
