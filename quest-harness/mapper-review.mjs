import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { arr, obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';

const SIMPLE = /^[a-z][a-z0-9_]{0,79}$/;
const CLAIM = /^claim:map_(?:presence|transition|feature)_[a-f0-9]{24}$/;
const EVIDENCE = /^(?:ui_observation|interaction_occurrence):[a-z][a-z0-9_]{0,79}$/;
const SHA = /^[a-f0-9]{64}$/;
const SOURCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const REVIEW_JOB = /^quest_[a-f0-9]{24}\.review_[a-f0-9]{20}$/;
const first = (rows) => Array.isArray(rows) ? rows[0] : rows;
const id = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? `${value.tb}:${value.id}` :
  value?.id !== undefined ? id(value.id) : String(value);
const q = JSON.stringify;

function configFor(raw) {
  const config = { ...raw };
  for (const field of ['applicationId', 'contextId', 'scopeId']) {
    if (!SIMPLE.test(config[field] ?? '')) throw new Error(`Invalid ${field}`);
  }
  for (const field of ['namespace', 'database', 'username', 'password']) {
    if (typeof config[field] !== 'string' || !config[field]) throw new Error(`${field} is required`);
  }
  config.url = new URL(config.url ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(config.url.protocol)) throw new Error('SurrealDB URL must be HTTP(S)');
  const origin = new URL(config.allowedOrigin);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== config.allowedOrigin ||
      origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
    throw new Error('allowedOrigin must be an exact origin');
  }
  config.evidenceRoot = path.resolve(config.evidenceRoot ?? '');
  if (!path.isAbsolute(raw.evidenceRoot ?? '')) throw new Error('Absolute evidenceRoot is required');
  config.fetchImpl = config.fetchImpl ?? fetch;
  return config;
}

async function sql(config, statement) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : `${config.url.href}/`);
  const response = await config.fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`,
      'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
      Accept: 'application/json', 'Content-Type': 'text/plain',
    }, body: statement,
  });
  if (!response.ok) throw new Error(`SurrealDB HTTP ${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.some((row) => row.status !== 'OK')) {
    throw new Error('SurrealDB rejected reviewer query');
  }
  return rows.map((row) => row.result);
}

function text(value, name, min = 1, max = 400) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max) {
    throw new Error(`${name} must be ${min}–${max} characters`);
  }
  return value.trim();
}
function redacted(value) {
  return String(value)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[phone]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]');
}
/** Extract only the accessibility tree from verified snapshot bytes; never expose JSON text. */
export function accessibilityTreePreview(bytes) {
  const raw = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes ?? '');
  let tree = raw;
  if (raw.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      tree = typeof parsed?.tree === 'string' ? parsed.tree : '';
    } catch { tree = ''; }
  }
  return redacted(tree).slice(0, 5000);
}

function safeUrl(value, origin) {
  const url = new URL(value);
  if (url.origin !== origin) throw new Error('Evidence URL is outside scope');
  const segments = url.pathname.split('/').filter(Boolean);
  const firstSegment = /^[a-z]{2,30}$/.test(segments[0] ?? '') ? segments[0] :
    `:path_${createHash('sha256').update(segments[0] ?? '').digest('hex').slice(0, 10)}`;
  const route = segments.length === 0 ? '/' : segments.length === 1 ? `/${firstSegment}` :
    `/${firstSegment}/:path_${createHash('sha256').update(url.pathname).digest('hex').slice(0, 10)}`;
  const tab = url.searchParams.get('tab');
  return `${url.origin}${route}${tab && /^[a-z][a-z-]{0,39}$/.test(tab) ? `?tab=${tab}` : ''}`;
}
function sourcePart(dbSourceId) {
  const slash = String(dbSourceId ?? '').indexOf('/');
  const part = slash < 0 ? '' : dbSourceId.slice(slash + 1);
  if (!SOURCE.test(part)) throw new Error('Evidence has no safe capture source ID');
  return part;
}
async function verifiedFile(config, filename, sha) {
  if (!SHA.test(sha ?? '') || !path.isAbsolute(filename ?? '')) throw new Error('Artifact has no absolute path and SHA-256');
  const root = await realpath(config.evidenceRoot);
  const file = await realpath(filename);
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !(await stat(file)).isFile()) {
    throw new Error('Artifact is outside evidenceRoot or is not a file');
  }
  const bytes = await readFile(file);
  const actual = createHash('sha256').update(bytes).digest();
  if (!timingSafeEqual(actual, Buffer.from(sha, 'hex'))) throw new Error('Artifact SHA-256 mismatch');
  return { file, bytes };
}
async function verifiedManifest(config, filename, jobId) {
  const root = await realpath(config.evidenceRoot);
  const file = await realpath(filename);
  // Interceptor uses job-<digest>; accept that exact directory only.
  const actualJobDir = path.join(root, `job-${createHash('sha256').update(jobId).digest('hex').slice(0, 16)}`);
  if (path.dirname(file) !== actualJobDir || !(await stat(file)).isFile()) {
    throw new Error('Capture manifest is outside its delegated job directory');
  }
  const bytes = await readFile(file);
  return { file, manifest: JSON.parse(bytes.toString('utf8')),
    sha256: createHash('sha256').update(bytes).digest('hex') };
}
function exactly(actual, expected, label) {
  if (actual.length !== expected.length || actual.some((value, i) => value !== expected[i])) {
    throw new Error(`${label} is not the expected direct evidence or covered facts`);
  }
}
function sorted(values) { return [...values].sort(); }
function table(value) { return id(value).split(':')[0]; }

/** Verify local evidence and narrow graph shape; never decide semantic truth. */
export async function inspectObservedClaim(rawConfig, claimId) {
  const config = configFor(rawConfig);
  if (!CLAIM.test(claimId ?? '')) throw new Error('Only mapper presence/navigation/feature claim IDs can be reviewed');
  const app = `application:${config.applicationId}`;
  const scope = `mapping_scope:${config.scopeId}`;
  const context = `observation_context:${config.contextId}`;
  const [claims, covered, supported, cases, contexts, scopes] = await sql(config, [
    `SELECT id, application, basis, source, standing, missing, history FROM ${claimId}`,
    `SELECT out, values FROM covers WHERE in = ${claimId}`,
    `SELECT out FROM supported_by WHERE in = ${claimId}`,
    `SELECT id, status, observed_context, evidence_refs FROM coverage_case WHERE application = ${app} AND scope = ${scope} LIMIT 1001`,
    `SELECT id, application FROM ${context}`,
    `SELECT id, application FROM ${scope}`,
  ].join(';\n') + ';');
  const claim = first(claims);
  if (!claim || id(claim.application) !== app || claim.basis !== 'observed' ||
      claim.source !== 'app_explorer' || claim.missing != null ||
      !['candidate', 'active'].includes(claim.standing)) throw new Error('Claim is not a narrow observed candidate');
  if (id(first(contexts)?.application) !== app || id(first(scopes)?.application) !== app) {
    throw new Error('Reviewer context or scope is foreign');
  }
  if (cases.length > 1000) throw new Error('Coverage inventory is truncated');
  const evidenceIds = sorted(supported.map((row) => id(row.out)));
  if (!evidenceIds.length || evidenceIds.some((value) => !EVIDENCE.test(value))) {
    throw new Error('Claim lacks direct typed UI evidence');
  }
  const linked = new Set(cases
    .filter((row) => ['observed_unmapped', 'reconciled'].includes(row.status) &&
      id(row.observed_context) === context)
    .flatMap((row) => (row.evidence_refs ?? []).map(id)));
  const linkedCount = evidenceIds.filter((value) => linked.has(value)).length;
  // Case linkage helps coverage bookkeeping, but direct same-context evidence
  // can be independently reviewed before a coverage case references it.
  const coveredIds = sorted(covered.map((row) => id(row.out)));
  const kind = claimId.startsWith('claim:map_presence_') ? 'presence' :
    claimId.startsWith('claim:map_feature_') ? 'feature' : 'navigation';
  const allowedValues = kind === 'feature' ? ['existence', 'name', 'purpose'] :
    ['existence', 'recognition_note'];
  if (covered.some((row) => row.values === 'all' || !Array.isArray(row.values) ||
      row.values.some((value) => !allowedValues.includes(value)))) {
    throw new Error('Claim covers facts broader than its narrow observed shape');
  }
  const coveredTables = sorted(coveredIds.map(table));
  if (kind === 'presence') exactly(coveredTables,
    ['instance_of', 'ui_state'], 'Claim coverage');
  else if (kind === 'feature') {
    exactly(coveredTables, ['feature', 'has_screen'], 'Claim coverage');
    const featureValues = covered.find((row) => table(id(row.out)) === 'feature')?.values;
    const edgeValues = covered.find((row) => table(id(row.out)) === 'has_screen')?.values;
    exactly(sorted(featureValues ?? []), ['existence', 'name', 'purpose'], 'Feature values');
    exactly(sorted(edgeValues ?? []), ['existence'], 'Screen relation values');
  } else if (![
    'action,leads_to,offers,ui_state',
    'action,leads_to,offers,ui_state,ui_state',
  ].includes(coveredTables.join(','))) {
    throw new Error('Claim coverage is not the expected direct evidence or covered facts');
  }
  const evidenceTables = sorted(evidenceIds.map(table));
  exactly(evidenceTables, kind === 'navigation' ?
    ['interaction_occurrence', 'ui_observation', 'ui_observation'] :
    ['ui_observation'], 'Claim support');

  const [observations, interactions, captures] = await sql(config, [
    `SELECT id, application, context, source, source_id, address_shown, observed_at FROM ui_observation WHERE id IN [${evidenceIds.filter((value) => table(value) === 'ui_observation').join(',')}]`,
    kind === 'navigation' ? `SELECT id, application, context, source, source_id, kind, origin, before, after, observed_at FROM interaction_occurrence WHERE id IN [${evidenceIds.filter((value) => table(value) === 'interaction_occurrence').join(',')}]` : 'RETURN []',
    `SELECT in, out, position, content FROM captured_in WHERE in IN [${evidenceIds.join(',')}] LIMIT 20`,
  ].join(';\n') + ';');
  if (observations.length !== (kind === 'navigation' ? 2 : 1) ||
      interactions.length !== (kind === 'navigation' ? 1 : 0)) throw new Error('Evidence records are missing');
  const evidence = [...observations, ...interactions];
  for (const row of evidence) if (id(row.application) !== app || id(row.context) !== context || row.source !== 'app_explorer') {
    throw new Error('Evidence belongs to another application/context/source');
  }
  const artifactsByEvidence = new Map();
  for (const link of captures) {
    const from = id(link.in);
    if (!evidenceIds.includes(from)) throw new Error('Capture has an unexpected occurrence');
    if (!artifactsByEvidence.has(from)) artifactsByEvidence.set(from, []);
    artifactsByEvidence.get(from).push(link);
  }
  const artifactIds = sorted(new Set(captures.map((link) => id(link.out))));
  if (!artifactIds.length || artifactIds.some((value) => table(value) !== 'artifact')) throw new Error('Capture artifacts are missing');
  const [artifacts] = await sql(config,
    `SELECT id, application, source, reference, sha256, availability FROM artifact WHERE id IN [${artifactIds.join(',')}] LIMIT 20;`);
  if (artifacts.length !== artifactIds.length) throw new Error('Capture artifact records are missing');
  const artifactById = new Map(artifacts.map((item) => [id(item.id), item]));
  const previews = [];
  for (const observation of observations) {
    safeUrl(observation.address_shown, config.allowedOrigin);
    const links = artifactsByEvidence.get(id(observation.id)) ?? [];
    const screenshot = links.find((link) => link.position === 'screenshot');
    const snapshot = links.find((link) => link.position === 'accessibility snapshot');
    if (links.length !== 2 || !screenshot || !snapshot) throw new Error('UI observation lacks its two captures');
    const image = artifactById.get(id(screenshot.out));
    const tree = artifactById.get(id(snapshot.out));
    for (const item of [image, tree]) {
      if (!item || id(item.application) !== app || item.source !== 'app_explorer' ||
          item.availability !== 'available') throw new Error('Foreign or unavailable artifact');
    }
    const [imageFile, treeFile] = await Promise.all([
      verifiedFile(config, image.reference, image.sha256),
      verifiedFile(config, tree.reference, tree.sha256),
    ]);
    if (path.dirname(imageFile.file) !== path.dirname(treeFile.file)) throw new Error('Capture files are not together');
    const sourceId = sourcePart(observation.source_id);
    const jobId = String(observation.source_id).slice(0, String(observation.source_id).indexOf('/'));
    const manifestFile = path.join(path.dirname(imageFile.file), `${sourceId}.json`);
    const { manifest, sha256: manifestSha256 } = await verifiedManifest(config, manifestFile, jobId);
    if (manifest.sourceId !== sourceId || manifest.url !== observation.address_shown ||
        new Date(manifest.capturedAt).getTime() !== new Date(observation.observed_at).getTime() ||
        manifest.screenshotPath !== imageFile.file || manifest.snapshotPath !== treeFile.file ||
        manifest.screenshotSha256 !== image.sha256 || manifest.snapshotSha256 !== tree.sha256) {
      throw new Error('Capture manifest disagrees with the observed occurrence');
    }
    previews.push({ evidenceId: id(observation.id), url: safeUrl(observation.address_shown, config.allowedOrigin),
      sourceId, screenshotSha256: image.sha256, snapshotSha256: tree.sha256,
      manifestSha256, snapshot: accessibilityTreePreview(treeFile.bytes) });
  }

  let action = null;
  let definitions = [];
  if (kind === 'navigation') {
    const occurrence = interactions[0];
    if (occurrence.kind !== 'ui' || occurrence.origin !== 'normal') throw new Error('Navigation is not a normal UI interaction');
    const before = observations.find((row) => id(row.id) === id(occurrence.before));
    const after = observations.find((row) => id(row.id) === id(occurrence.after));
    if (!before || !after || !(new Date(before.observed_at) <= new Date(occurrence.observed_at) &&
        new Date(occurrence.observed_at) <= new Date(after.observed_at))) {
      throw new Error('Navigation evidence does not bracket the action');
    }
    const links = artifactsByEvidence.get(id(occurrence.id)) ?? [];
    if (links.length !== 1) throw new Error('UI action lacks one receipt capture');
    const link = links[0];
    const artifact = artifactById.get(id(link.out));
    const sha = link.content?.sha256;
    if (!artifact || !SHA.test(sha ?? '') || artifact.sha256 !== sha) {
      throw new Error('Receipt digest is absent or disagrees with artifact');
    }
    const file = await verifiedFile(config, artifact.reference, sha);
    const receipt = JSON.parse(file.bytes.toString('utf8'));
    if (receipt.status !== 'performed' || !['click', 'fill', 'press', 'select'].includes(receipt.action) ||
        receipt.interactionId !== sourcePart(occurrence.source_id) ||
        receipt.url !== before.address_shown || receipt.resultUrl !== after.address_shown ||
        new Date(receipt.performedAt).getTime() !== new Date(occurrence.observed_at).getTime()) {
      throw new Error('Receipt disagrees with before/action/after evidence');
    }
    const leadId = coveredIds.find((value) => table(value) === 'leads_to');
    const offerId = coveredIds.find((value) => table(value) === 'offers');
    const actionId = coveredIds.find((value) => table(value) === 'action');
    const [leads, offers, actions, classifications, states] = await sql(config, [
      `SELECT in, out, cause FROM ${leadId}`,
      `SELECT in, out FROM ${offerId}`,
      `SELECT id, application, name FROM ${actionId}`,
      `SELECT in, out FROM instance_of WHERE in IN [${id(before.id)},${id(after.id)},${id(occurrence.id)}]`,
      `SELECT id, name FROM ui_state WHERE id IN [${coveredIds.filter((value) => table(value) === 'ui_state').join(',')}]`,
    ].join(';\n') + ';');
    const lead = first(leads), offer = first(offers);
    if (id(lead?.cause) !== actionId || id(offer?.out) !== actionId ||
        id(lead?.in) !== id(offer?.in) || id(first(actions)?.application) !== app ||
        !coveredIds.includes(id(lead?.in)) || !coveredIds.includes(id(lead?.out)) ||
        !classifications.some((row) => id(row.in) === id(before.id) && id(row.out) === id(lead.in)) ||
        !classifications.some((row) => id(row.in) === id(after.id) && id(row.out) === id(lead.out)) ||
        !classifications.some((row) => id(row.in) === id(occurrence.id) && id(row.out) === actionId)) {
      throw new Error('Navigation definition does not match observed states and action');
    }
    // Before and after are distinct observations, but a same-view UI action may
    // classify both to one state. The schema's covers_once index retains one
    // state edge for that shared state; classifications below bind both endpoints.
    const stateIds = sorted(new Set(coveredIds.filter((value) => table(value) === 'ui_state')));
    if (states.length !== stateIds.length ||
        states.some((state) => !stateIds.includes(id(state.id)))) {
      throw new Error('Navigation states are missing');
    }
    definitions = [{ id: actionId, name: redacted(first(actions).name).slice(0, 120) },
      ...states.map((state) => ({ id: id(state.id), name: redacted(state.name).slice(0, 120) }))];
    action = { evidenceId: id(occurrence.id), action: receipt.action,
      receiptSha256: sha,
      beforeUrl: safeUrl(before.address_shown, config.allowedOrigin),
      afterUrl: safeUrl(after.address_shown, config.allowedOrigin) };
  } else if (kind === 'feature') {
    const observation = observations[0];
    const featureId = coveredIds.find((value) => table(value) === 'feature');
    const edgeId = coveredIds.find((value) => table(value) === 'has_screen');
    if (!/^ui_observation:map_[a-f0-9]{24}$/.test(id(observation.id)) ||
        !/^feature:[a-z][a-z0-9_]{0,79}$/.test(featureId) ||
        !/^has_screen:map_[a-f0-9]{24}$/.test(edgeId)) {
      throw new Error('Feature has no narrow mapper relation or presence observation');
    }
    const presenceId = 'claim:map_presence_' + id(observation.id).slice('ui_observation:map_'.length);
    const presence = await inspectObservedClaim(config, presenceId);
    if (presence.kind !== 'presence' || presence.standing !== 'active' ||
        presence.evidenceIds.length !== 1 || presence.evidenceIds[0] !== id(observation.id)) {
      throw new Error('Feature screen requires an independently active presence claim');
    }
    const stateId = presence.coveredIds.find((value) => table(value) === 'ui_state');
    if (!/^ui_state:[a-z][a-z0-9_]{0,79}$/.test(stateId ?? '')) {
      throw new Error('Feature presence state ID requires explicit reconciliation');
    }
    const [features, edges, states] = await sql(config, [
      `SELECT id, application, name, purpose FROM ${featureId}`,
      `SELECT id, application, in, out FROM ${edgeId}`,
      `SELECT id, application, parent FROM ${stateId}`,
    ].join(';\n') + ';');
    const feature = first(features), edge = first(edges), state = first(states);
    const screenId = id(edge?.out);
    if (!/^screen:[a-z][a-z0-9_]{0,79}$/.test(screenId)) {
      throw new Error('Feature screen ID is not a narrow mapper record');
    }
    const [screens] = await sql(config,
      `SELECT id, application, name FROM ${screenId};`);
    const screen = first(screens);
    if (!feature || !edge || !state || !screen ||
        [feature, edge, state, screen].some((row) => id(row.application) !== app) ||
        id(edge.in) !== featureId || id(state.parent) !== screenId ||
        !feature.name || !feature.purpose) {
      throw new Error('Feature relation is not the observed same-application screen');
    }
    definitions = [{ id: featureId, name: redacted(feature.name).slice(0, 120),
      purpose: redacted(feature.purpose).slice(0, 180) },
      { id: screenId, name: redacted(screen.name).slice(0, 120) }];
  } else {
    const observation = observations[0];
    const stateId = coveredIds.find((value) => table(value) === 'ui_state');
    const classificationId = coveredIds.find((value) => table(value) === 'instance_of');
    const [classification, states] = await sql(config, [
      `SELECT id, in, out FROM ${classificationId}`,
      `SELECT id, parent, name FROM ${stateId}`,
    ].join(';\n') + ';');
    if (id(first(classification)?.in) !== id(observation.id) ||
        id(first(classification)?.out) !== stateId || !first(states)) {
      throw new Error('Presence classification does not match observation');
    }
    definitions = [{ id: stateId, name: redacted(first(states).name).slice(0, 120) }];
  }
  return { claimId, standing: claim.standing, kind, evidenceIds, coveredIds,
    caseLinkedEvidenceCount: linkedCount,
    definitions, previews, action, history: claim.history ?? [] };
}

/** The caller must independently inspect the quoted visible facts before acceptance. */
export async function acceptObservedClaim(rawConfig, args) {
  const config = configFor(rawConfig);
  const review = await inspectObservedClaim(config, args.claimId);
  if (review.standing === 'active') {
    const last = review.history.at(-1);
    if (last?.by?.source === 'app_explorer' && last?.by?.name === 'quest-reviewer' &&
        last?.reason === args.reason) return { claimId: args.claimId, standing: 'active', replay: true };
    throw new Error('Claim was already accepted by another review');
  }
  exactly(sorted(args.reviewedEvidenceIds ?? []), review.evidenceIds, 'Reviewed evidence');
  const anchors = args.observationAnchors ?? [];
  if (anchors.length !== review.previews.length ||
      new Set(anchors.map((anchor) => anchor.evidenceId)).size !== anchors.length) {
    throw new Error('Provide one concrete visible anchor per observation');
  }
  for (const preview of review.previews) {
    const anchor = anchors.find((item) => item.evidenceId === preview.evidenceId);
    const quote = text(anchor?.quote, 'Visible anchor', 12, 160);
    if (/^\[(?:email|phone|token|long value)\]$/i.test(quote) ||
        !preview.snapshot.toLowerCase().includes(quote.toLowerCase())) {
      throw new Error('Visible anchor is absent from the verified snapshot preview');
    }
    if (review.kind === 'feature' &&
        quote.toLowerCase() !== review.definitions.find((item) => item.id.startsWith('feature:'))?.name.toLowerCase()) {
      throw new Error('Feature name is not the independently inspected visible anchor');
    }
  }
  const reason = text(args.reason, 'Review reason', 30, 400);
  if (/(?:permission granted|persisted|durable outcome|business outcome|at.rest)/i.test(reason)) {
    throw new Error('Review reason asserts an outcome the UI evidence cannot establish');
  }
  const app = `application:${config.applicationId}`;
  const scope = `mapping_scope:${config.scopeId}`;
  await sql(config, [
    'BEGIN',
    `UPDATE ONLY ${app} SET turn += 1 RETURN NONE`,
    `UPDATE ONLY ${args.claimId} MERGE fn::standing_change(${args.claimId}, 'active', ${q(reason)}, 'app_explorer', 'quest-reviewer') WHERE standing = 'candidate' RETURN AFTER`,
    'COMMIT',
  ].join(';\n') + ';');
  const [claims, map, gapReport] = await sql(config, [
    `SELECT id, standing, history FROM ${args.claimId}`,
    `RETURN fn::check_map(NONE, { scope: ${scope} })`,
    `RETURN fn::list_mapping_gaps(${app}, NONE, { scope: ${scope}, parts: [] })`,
  ].join(';\n') + ';');
  const claim = first(claims);
  const last = claim?.history?.at(-1);
  if (claim?.standing !== 'active' || last?.by?.source !== 'app_explorer' ||
      last?.by?.name !== 'quest-reviewer' || last?.reason !== reason) {
    throw new Error('Review did not activate this exact claim');
  }
  return { claimId: args.claimId, standing: claim.standing,
    checkMap: first(map)?.number, openGaps: first(gapReport)?.number ?? null };
}

/** Record a scoped review that did not accept a claim; claim standing is untouched. */
export async function recordReviewDecision(rawConfig, args) {
  const config = configFor(rawConfig);
  if (!CLAIM.test(args.claimId ?? '') || !REVIEW_JOB.test(config.reviewJobId ?? '')) {
    throw new Error('A delegated reviewer job and narrow claim ID are required');
  }
  if (!['declined', 'inconclusive'].includes(args.outcome)) {
    throw new Error('Only declined or inconclusive review decisions are recorded here');
  }
  const reason = text(args.reason, 'Review reason', 30, 400);
  if (redacted(reason) !== reason) throw new Error('Review reason contains a personal or secret value');
  const app = `application:${config.applicationId}`;
  const scope = `mapping_scope:${config.scopeId}`;
  const context = `observation_context:${config.contextId}`;
  const decisionId = 'quest_review_decision:review_' +
    createHash('sha256').update(config.reviewJobId + '/' + args.claimId).digest('hex').slice(0, 24);
  const decisionFields = 'id, application, scope, context, subject, outcome, reason, ' +
    'evidence_refs, evidence_verified, verification_issue, review_job_id, reviewer';
  const [priorRows] = await sql(config, `SELECT ${decisionFields} FROM ${decisionId};`);
  const prior = first(priorRows);
  if (prior) {
    if (id(prior.id) !== decisionId || id(prior.application) !== app ||
        id(prior.scope) !== scope || id(prior.context) !== context ||
        id(prior.subject) !== args.claimId || prior.outcome !== args.outcome ||
        prior.reason !== reason || prior.review_job_id !== config.reviewJobId ||
        prior.reviewer !== 'quest-reviewer') {
      throw new Error('Review decision replay disagrees with the stored result');
    }
    return { decisionId, claimId: args.claimId, outcome: prior.outcome,
      evidenceRefs: sorted((prior.evidence_refs ?? []).map(id)),
      evidenceVerified: prior.evidence_verified,
      verificationIssue: prior.verification_issue ?? null,
      claimStanding: 'candidate_at_decision', replay: true };
  }
  let inspected = null;
  let verificationIssue = null;
  try { inspected = await inspectObservedClaim(config, args.claimId); }
  catch (error) {
    if (args.outcome === 'declined') throw new Error('Decline requires verified scoped evidence');
    verificationIssue = /(?:digest|sha-256|artifact|manifest|receipt|capture|file)/i.test(error.message) ?
      'artifact_or_capture_verification_failed' : 'structural_review_incomplete';
  }
  const [claims, supports, cases, contexts, scopes] = await sql(config, [
    `SELECT id, application, basis, source, standing, missing FROM ${args.claimId}`,
    `SELECT out FROM supported_by WHERE in = ${args.claimId} LIMIT 21`,
    `SELECT id, status, observed_context, evidence_refs FROM coverage_case WHERE application = ${app} AND scope = ${scope} LIMIT 1001`,
    `SELECT id, application FROM ${context}`,
    `SELECT id, application FROM ${scope}`,
  ].join(';\n') + ';');
  const claim = first(claims);
  if (!claim || id(claim.application) !== app || claim.basis !== 'observed' ||
      claim.source !== 'app_explorer' || claim.standing !== 'candidate' ||
      claim.missing != null || id(first(contexts)?.application) !== app ||
      id(first(scopes)?.application) !== app || cases.length > 1000 || supports.length > 20) {
    throw new Error('Review decision is not a scoped observed candidate');
  }
  const evidenceIds = sorted(supports.map((row) => id(row.out)));
  if (!evidenceIds.length || evidenceIds.some((value) => !EVIDENCE.test(value))) {
    throw new Error('Review decision lacks direct typed evidence');
  }
  const linked = new Set(cases.filter((row) =>
    ['observed_unmapped', 'reconciled'].includes(row.status) &&
    id(row.observed_context) === context)
    .flatMap((row) => (row.evidence_refs ?? []).map(id)));
  const linkedEvidenceIds = evidenceIds.filter((value) => linked.has(value));
  // A decision may be made from direct scoped occurrence evidence even when
  // no coverage case has incorporated the capture yet. Declines still require
  // full verified artifacts via inspectObservedClaim above.
  const obsIds = evidenceIds.filter((value) => value.startsWith('ui_observation:'));
  const interactionIds = evidenceIds.filter((value) => value.startsWith('interaction_occurrence:'));
  const [observations, interactions] = await sql(config, [
    obsIds.length ? `SELECT id, application, context, source FROM ui_observation WHERE id IN [${obsIds.join(',')}] LIMIT 20` : 'RETURN []',
    interactionIds.length ? `SELECT id, application, context, source FROM interaction_occurrence WHERE id IN [${interactionIds.join(',')}] LIMIT 20` : 'RETURN []',
  ].join(';\n') + ';');
  const evidence = [...observations, ...interactions];
  if (evidence.length !== evidenceIds.length ||
      evidence.some((row) => id(row.application) !== app ||
        id(row.context) !== context || row.source !== 'app_explorer') ||
      sorted(evidence.map((row) => id(row.id))).some((value, i) => value !== evidenceIds[i])) {
    throw new Error('Review decision evidence belongs to another context or is missing');
  }
  if (inspected && (inspected.standing !== 'candidate' ||
      inspected.evidenceIds.length !== evidenceIds.length ||
      inspected.evidenceIds.some((value, i) => value !== evidenceIds[i]))) {
    throw new Error('Verified review evidence changed before decision');
  }
  const evidenceVerified = Boolean(inspected);
  await sql(config, [
    'BEGIN',
    `UPDATE ONLY ${app} SET turn += 1 RETURN NONE`,
    `INSERT IGNORE INTO quest_review_decision { id: ${decisionId}, application: ${app}, scope: ${scope}, context: ${context}, subject: ${args.claimId}, outcome: ${q(args.outcome)}, reason: ${q(reason)}, evidence_refs: [${evidenceIds.join(',')}], evidence_verified: ${evidenceVerified}, verification_issue: ${verificationIssue ? q(verificationIssue) : 'NONE'}, review_job_id: ${q(config.reviewJobId)}, reviewer: 'quest-reviewer' }`,
    'COMMIT',
  ].join(';\n') + ';');
  const [decisions] = await sql(config, `SELECT ${decisionFields} FROM ${decisionId};`);
  const decision = first(decisions);
  if (!decision || id(decision.id) !== decisionId || id(decision.application) !== app ||
      id(decision.scope) !== scope || id(decision.context) !== context ||
      id(decision.subject) !== args.claimId || decision.outcome !== args.outcome ||
      decision.reason !== reason || decision.evidence_verified !== evidenceVerified ||
      (decision.verification_issue ?? null) !== verificationIssue ||
      decision.review_job_id !== config.reviewJobId || decision.reviewer !== 'quest-reviewer' ||
      sorted((decision.evidence_refs ?? []).map(id)).join(',') !== evidenceIds.join(',')) {
    throw new Error('Review decision replay disagrees with the stored result');
  }
  return { decisionId, claimId: args.claimId, outcome: args.outcome,
    evidenceRefs: evidenceIds, caseLinkedEvidenceRefs: linkedEvidenceIds,
    evidenceVerified, verificationIssue, claimStanding: 'candidate' };
}

/** Install on a review child only. It has no browser or map-authoring tools. */
export function createClaimReviewerExtension(config) {
  const validated = configFor(config);
  return defineExtension({ name: 'quest-claim-reviewer', tools: [
    defineTool({ name: 'inspect_claim_evidence', replay: 'safe',
      description: 'Read and verify one narrow candidate claim, exact same-context UI evidence, local artifact SHA-256 and redacted snapshots. Case linkage is reported separately and is not proof. This does not accept it.',
      parameters: obj({ claimId: str() }),
      execute: async ({ claimId }) => {
        const { history, ...summary } = await inspectObservedClaim(validated, claimId);
        void history;
        return { output: [{ type: 'text', text: JSON.stringify(summary) }] };
      },
    }),
    defineTool({ name: 'accept_observed_claim', replay: 'safe',
      description: 'After independently inspecting visible evidence, accept only an observed presence or UI navigation claim with exact reviewed IDs, concrete quotes from each capture, and a narrow reason. Never infer roles, business effects, persistence or at_rest.',
      parameters: obj({ claimId: str(), reviewedEvidenceIds: arr(str()),
        observationAnchors: arr(obj({ evidenceId: str(), quote: str() })), reason: str() }),
      execute: async (args) => ({ output: [{ type: 'text', text: JSON.stringify(await acceptObservedClaim(validated, args)) }] }),
    }),
    defineTool({ name: 'record_review_decision', replay: 'safe',
      description: 'Record a scoped declined or inconclusive review without changing claim standing. Decline requires verified artifacts; inconclusive records whether evidence verification failed.',
      parameters: obj({ claimId: str(), outcome: str(), reason: str() }),
      execute: async (args) => ({ output: [{ type: 'text', text: JSON.stringify(await recordReviewDecision(validated, args)) }] }),
    }),
  ] });
}
