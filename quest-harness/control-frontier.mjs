import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const SOURCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const EVIDENCE = /^(?:ui_observation|interaction_occurrence):[a-z][a-z0-9_]{0,79}$/;
const HEX = /^[a-f0-9]{64}$/;
const ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio',
  'switch', 'combobox', 'textbox', 'searchbox']);
const hash = (value) => createHash('sha256').update(value).digest('hex');

function safeLabel(value) {
  return String(value ?? '').replace(/https?:\/\/[^\s)"']+/gi, '[url]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[phone]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]')
    .replace(/\s+/g, ' ').trim().slice(0, 120);
}

export function controlRouteKey(value, origin) {
  const url = new URL(value);
  if (url.origin !== origin || url.username || url.password) throw new Error('foreign_url');
  const segments = url.pathname.split('/').filter(Boolean);
  const head = /^[a-z]{2,30}$/.test(segments[0] ?? '') ? segments[0] :
    `:path_${hash(segments[0] ?? '').slice(0, 10)}`;
  const route = segments.length === 0 ? '/' : segments.length === 1 ? `/${head}` :
    `/${head}/:path_${hash(url.pathname).slice(0, 10)}`;
  const tab = url.searchParams.get('tab');
  return route + (tab && /^[a-z][a-z0-9_-]{0,39}$/.test(tab) ? `?tab=${tab}` : '');
}

function roleOf(node) {
  const role = String(node.role ?? '').toLowerCase();
  if (ROLES.has(role)) return role;
  const tag = String(node.tag ?? node.tagName ?? '').toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a' && (node.href || node.attributes?.href)) return 'link';
  if (tag === 'input') return ['search', 'text'].includes(node.type) ?
    node.type === 'search' ? 'searchbox' : 'textbox' : null;
  return null;
}

/** Extract only interactive accessibility roles, never arbitrary page text. */
export function controlsFromSnapshot(snapshot, limit = 300, { includeRefs = false } = {}) {
  let value;
  try { value = JSON.parse(snapshot); } catch { value = snapshot; }
  const controls = [];
  function add(role, name, disabled = false, ref = null) {
    if (!ROLES.has(role) || controls.length >= limit) return;
    controls.push({ role, label: safeLabel(name) || '[unlabelled]',
      disabled: Boolean(disabled), ...(includeRefs && ref ? { ref } : {}) });
  }
  function lines(text) {
    for (const line of text.split('\n')) {
      // Interceptor's `read --full` tree uses indented `[e17] button "Name"`
      // lines. Playwright's ariaSnapshot uses `- button "Name"` instead.
      // The short-lived ref is never used as a durable control identity.
      const match = /^\s*(?:-\s*|\[(e\d+(?:_\d+)?)\]\s*)?(button|link|tab|menuitem|checkbox|radio|switch|combobox|textbox|searchbox)\b(?:\s+"([^"]*)"|:\s*([^\[]+))?(.*)$/i.exec(line);
      if (match) add(match[2].toLowerCase(), match[3] ?? match[4] ?? '',
        /\bdisabled\b|\baria-disabled\s*=\s*true\b/i.test(match[5] ?? ''),
        match[1] ?? null);
    }
  }
  function walk(node, depth = 0) {
    if (depth > 30 || controls.length >= limit || node == null) return;
    if (typeof node === 'string') { lines(node); return; }
    if (Array.isArray(node)) { node.slice(0, 1000).forEach((item) => walk(item, depth + 1)); return; }
    if (typeof node !== 'object' || node.visible === false || node.hidden === true) return;
    const role = roleOf(node);
    if (role) add(role, node.accessibleName ?? node.name ?? node.ariaLabel ?? node.label ?? node.text,
      node.disabled === true || node.ariaDisabled === true || node.attributes?.['aria-disabled'] === 'true');
    for (const key of ['tree', 'accessibilityTree', 'ariaSnapshot', 'nodes', 'children', 'elements', 'content']) {
      if (node[key] != null) walk(node[key], depth + 1);
    }
    if (!role && !['tree', 'accessibilityTree', 'ariaSnapshot', 'nodes', 'children', 'elements', 'content']
      .some((key) => node[key] != null) && typeof node.text === 'string') lines(node.text);
  }
  walk(value);
  return { controls, truncated: controls.length >= limit };
}

function riskHint(control) {
  if (control.disabled) return 'disabled';
  if (/\b(?:apply|submit|send|share|upload|delete|remove|save|purchase|pay|connect|authorize|invite|sign in|log out|start|enroll|export)\b/i
    .test(control.label)) return 'consequential';
  if (['textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch'].includes(control.role)) return 'input';
  return 'unknown_effect';
}

async function verifiedFile(root, filename, digest, maximumBytes) {
  if (!path.isAbsolute(filename ?? '') || !HEX.test(digest ?? '')) throw new Error('missing_digest_or_path');
  const file = await realpath(filename);
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('outside_root');
  const info = await stat(file);
  if (!info.isFile() || info.size > maximumBytes) throw new Error('invalid_file');
  const bytes = await readFile(file);
  if (hash(bytes) !== digest) throw new Error('hash_mismatch');
  return { file, bytes };
}

function sourceParts(value) {
  const parts = String(value ?? '').split('/');
  if (parts.length !== 2 || !parts.every((part) => SOURCE.test(part))) throw new Error('invalid_source');
  return parts;
}

/** Read-only, bounded leads from same-job Interceptor captures and receipts.
 * Caller supplies scoped DB rows with exact artifact paths/digests. This does not
 * establish that any control is safe to activate or that a workflow completed.
 */
export async function deriveControlFrontier({ origin, evidenceRoot, observations, interactions = [],
  maxObservations = 200, maxInteractions = 200, maxControls = 250, controlAfterKey = '',
  knownObservationIds = null }) {
  const parsedOrigin = new URL(origin);
  if (!['http:', 'https:'].includes(parsedOrigin.protocol) || parsedOrigin.origin !== origin ||
      parsedOrigin.pathname !== '/' || parsedOrigin.search || parsedOrigin.hash ||
      !path.isAbsolute(evidenceRoot) || !Array.isArray(observations) || !Array.isArray(interactions) ||
      !Number.isInteger(maxControls) || maxControls < 1 || maxControls > 1000 ||
      (controlAfterKey && !/^[a-f0-9]{20}$/.test(controlAfterKey))) {
    throw new Error('Exact origin, absolute evidenceRoot, and evidence rows are required');
  }
  const root = await realpath(evidenceRoot);
  const boundedObservations = observations.slice(0, maxObservations);
  const boundedInteractions = interactions.slice(0, maxInteractions);
  const failures = [];
  const outOfWindowInteractions = [];
  const suppliedObservationIds = new Set(boundedObservations.map((row) => row.evidenceId));
  const knownIds = knownObservationIds == null ? null : new Set(knownObservationIds);
  if (knownIds && [...knownIds].some((id) => !EVIDENCE.test(id) || !id.startsWith('ui_observation:'))) {
    throw new Error('Invalid known observation ID');
  }
  const verified = new Map();
  const routes = new Map();
  for (const row of boundedObservations) {
    if (!EVIDENCE.test(row.evidenceId ?? '') || !row.evidenceId.startsWith('ui_observation:')) {
      throw new Error('Invalid observation ID');
    }
    try {
      const [jobId, part] = sourceParts(row.sourceId);
      const expectedDir = path.join(root, `job-${hash(jobId).slice(0, 16)}`);
      const image = await verifiedFile(root, row.screenshotPath, row.screenshotSha256, 30_000_000);
      const tree = await verifiedFile(root, row.snapshotPath, row.snapshotSha256, 5_000_000);
      if (path.dirname(image.file) !== expectedDir || path.dirname(tree.file) !== expectedDir) throw new Error('wrong_job');
      const manifestPath = path.join(expectedDir, `${part}.json`);
      const manifestFile = await realpath(manifestPath);
      if (path.dirname(manifestFile) !== expectedDir || (await stat(manifestFile)).size > 20_000) throw new Error('invalid_manifest');
      const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
      if (manifest.sourceId !== part || manifest.url !== row.url ||
          manifest.screenshotPath !== image.file || manifest.snapshotPath !== tree.file ||
          manifest.screenshotSha256 !== row.screenshotSha256 ||
          manifest.snapshotSha256 !== row.snapshotSha256) throw new Error('manifest_mismatch');
      const key = controlRouteKey(row.url, origin);
      const parsed = controlsFromSnapshot(tree.bytes.toString('utf8'), 300, { includeRefs: true });
      const occurrence = new Map();
      const refToKey = new Map();
      const controls = parsed.controls.map((control) => {
        const identity = `${control.role}\0${control.label}`;
        const ordinal = occurrence.get(identity) ?? 0;
        occurrence.set(identity, ordinal + 1);
        const controlKey = hash(`${key}\0${identity}\0${ordinal}`).slice(0, 20);
        if (control.ref) refToKey.set(control.ref, controlKey);
        const { ref, ...durableControl } = control;
        return { key: controlKey,
          ...durableControl, riskHint: riskHint(control), evidenceIds: [row.evidenceId],
          captureSourceIds: [row.sourceId] };
      });
      if (!routes.has(key)) routes.set(key, { key, observationIds: [], controls: new Map(),
        capturesWithoutParsedControls: 0, controlsTruncated: false,
        attributedAttemptCount: 0, unattributedAttemptCount: 0,
        unattributedInteractionEvidenceIds: [] });
      const route = routes.get(key);
      route.observationIds.push(row.evidenceId);
      route.controlsTruncated ||= parsed.truncated;
      if (!controls.length) route.capturesWithoutParsedControls++;
      for (const control of controls) {
        const prior = route.controls.get(control.key);
        if (prior) { prior.evidenceIds.push(row.evidenceId); prior.captureSourceIds.push(row.sourceId); }
        else route.controls.set(control.key, control);
      }
      verified.set(row.evidenceId, { ...row, key, jobId, part, refToKey });
    } catch (error) {
      failures.push({ evidenceId: row.evidenceId, reason: error.message === 'hash_mismatch' ?
        'hash_mismatch' : 'unverified_capture' });
    }
  }
  const ambiguousInteractions = [];
  const unattributedInteractions = [];
  for (const row of boundedInteractions) {
    if (!EVIDENCE.test(row.evidenceId ?? '') || !row.evidenceId.startsWith('interaction_occurrence:')) {
      throw new Error('Invalid interaction ID');
    }
    const before = verified.get(row.beforeEvidenceId), after = verified.get(row.afterEvidenceId);
    if (!before || !after) {
      const missing = [row.beforeEvidenceId, row.afterEvidenceId]
        .filter((id) => !suppliedObservationIds.has(id) && (!knownIds || knownIds.has(id)));
      if (missing.length) {
        outOfWindowInteractions.push({ evidenceId: row.evidenceId,
          endpointEvidenceIds: missing, reason: 'endpoint_outside_verified_window' });
      } else {
        failures.push({ evidenceId: row.evidenceId, reason: 'missing_verified_endpoints' });
      }
      continue;
    }
    try {
      const [jobId, part] = sourceParts(row.sourceId);
      if (jobId !== before.jobId || jobId !== after.jobId) throw new Error('wrong_job');
      const receipt = await verifiedFile(root, row.receiptPath, row.receiptSha256, 50_000);
      const expectedDir = path.join(root, `job-${hash(jobId).slice(0, 16)}`);
      if (path.dirname(receipt.file) !== expectedDir || path.basename(receipt.file) !== `${part}.interaction.json`) {
        throw new Error('wrong_job');
      }
      const record = JSON.parse(receipt.bytes.toString('utf8'));
      if (record.status !== 'performed' || record.interactionId !== part ||
          record.beforeSourceId !== before.part || record.url !== before.url ||
          record.resultUrl !== after.url || !['click', 'fill', 'press', 'select'].includes(record.action)) {
        throw new Error('receipt_mismatch');
      }
      const selectorRef = /^ref:(e\d+(?:_\d+)?)$/.exec(record.selector ?? '')?.[1] ?? null;
      if (record.targetRef !== undefined &&
          (!/^e\d+(?:_\d+)?$/.test(record.targetRef) ||
            (selectorRef && selectorRef !== record.targetRef))) {
        throw new Error('receipt_target_mismatch');
      }
      // Old CSS receipts without a recorded live ref cannot be attributed.
      const targetRef = record.targetRef ?? selectorRef;
      const attemptedControlKey = targetRef ? before.refToKey.get(targetRef) ?? null : null;
      const route = routes.get(before.key);
      const lead = attemptedControlKey ? route?.controls.get(attemptedControlKey) : null;
      if (lead) {
        lead.attemptedReceiptEvidenceIds ??= [];
        lead.attemptedReceiptEvidenceIds.push(row.evidenceId);
        route.attributedAttemptCount++;
      } else {
        route.unattributedAttemptCount++;
        route.unattributedInteractionEvidenceIds.push(row.evidenceId);
        unattributedInteractions.push({ evidenceId: row.evidenceId, routeKey: before.key,
          beforeEvidenceId: row.beforeEvidenceId, afterEvidenceId: row.afterEvidenceId,
          reason: 'control_not_attributable_from_before_capture' });
      }
      if (before.key === after.key) {
        ambiguousInteractions.push({ evidenceId: row.evidenceId,
          beforeEvidenceId: row.beforeEvidenceId, afterEvidenceId: row.afterEvidenceId,
          routeKey: before.key, action: record.action, attemptedControlKey,
          snapshotChanged: before.snapshotSha256 !== after.snapshotSha256,
          effect: 'requires_review' });
      }
    } catch (error) {
      failures.push({ evidenceId: row.evidenceId, reason: error.message === 'hash_mismatch' ?
        'hash_mismatch' : 'unverified_receipt' });
    }
  }
  const routeRows = [...routes.values()].sort((a, b) => a.key.localeCompare(b.key)).map((route) => {
    const allControls = [...route.controls.values()].sort((a, b) => a.key.localeCompare(b.key));
    const cursorIndex = controlAfterKey ? allControls.findIndex((item) => item.key === controlAfterKey) : -1;
    const cursorValid = !controlAfterKey || cursorIndex >= 0;
    const start = cursorIndex < 0 ? 0 : cursorIndex + 1;
    const controls = allControls.slice(start, start + maxControls).map((item) => ({
      ...item, attemptedReceiptCount: item.attemptedReceiptEvidenceIds?.length ?? 0,
      attemptedReceiptEvidenceIds: (item.attemptedReceiptEvidenceIds ?? []).slice().sort(),
    }));
    const controlsFingerprint = hash(JSON.stringify({
      controls: allControls.map((item) =>
        [item.key, [...item.evidenceIds].sort(),
          [...(item.attemptedReceiptEvidenceIds ?? [])].sort()]),
      unattributedInteractionEvidenceIds: route.unattributedInteractionEvidenceIds.slice().sort(),
    }));
    return {
      key: route.key, observationIds: route.observationIds.sort(),
      controls, controlCount: allControls.length,
      attemptedControlCount: allControls.filter((item) =>
        !item.disabled && (item.attemptedReceiptEvidenceIds?.length ?? 0) > 0).length,
      unattemptedControlCount: allControls.filter((item) =>
        !item.disabled && !(item.attemptedReceiptEvidenceIds?.length ?? 0)).length,
      controlsFingerprint,
      attributedAttemptCount: route.attributedAttemptCount,
      unattributedAttemptCount: route.unattributedAttemptCount,
      unattributedInteractionEvidenceIds: route.unattributedInteractionEvidenceIds.sort(),
      cursorValid, moreControlsAfter: allControls.length > start + controls.length,
      parsedControlsTruncated: route.controlsTruncated,
      controlsTruncated: route.controlsTruncated || start > 0 ||
        allControls.length > start + controls.length,
      capturesWithoutParsedControls: route.capturesWithoutParsedControls,
    };
  });
  return { routes: routeRows, ambiguousInteractions, unattributedInteractions, failures,
    outOfWindowInteractions,
    observationsScanned: boundedObservations.length, observationsVerified: verified.size,
    interactionsScanned: boundedInteractions.length,
    scanTruncated: observations.length > maxObservations || interactions.length > maxInteractions,
    truncated: observations.length > maxObservations || interactions.length > maxInteractions ||
      routeRows.some((route) => route.controlsTruncated),
    note: 'Controls are leads; attributed receipts prove only an attempted action, not its effect or safety.' };
}
