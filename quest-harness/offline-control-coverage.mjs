import { createHash } from 'node:crypto';
import path from 'node:path';
import { controlRouteKey, controlsFromSnapshot } from './control-frontier.mjs';

const SHA = /^[a-f0-9]{64}$/;
const REF = /^e\d+(?:_\d+)?$/;
const MAX_OBSERVATIONS = 3000;
const MAX_INTERACTIONS = 3000;
const MAX_KEYS = 10000;
const MAX_CONTROLS_PER_CAPTURE = 1000;
const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 50000;
const MAX_IDS_PER_CONTROL = 256;
const MAX_TOTAL_IDS = 300000;
const SAMPLE = 20;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const sample = (items, value) => { if (items.length < SAMPLE) items.push(value); };

function linksFor(handoff) {
  const links = new Map();
  for (const edge of handoff.captures ?? []) {
    if (!links.has(edge.in)) links.set(edge.in, []);
    links.get(edge.in).push(edge);
  }
  return links;
}

function sourceAsset(links, assets, evidenceId, position) {
  const matching = (links.get(evidenceId) ?? []).filter((edge) => edge.position === position);
  if (matching.length !== 1) return null;
  const asset = assets.get(matching[0].out);
  return asset?.kind === 'artifact' ? asset : null;
}

/**
 * Derive a bounded, label-free control index from already verified bundle bytes.
 * The caller verifies artifact SHA-256, sidecars, and scope before using this.
 */
export function deriveOfflineControlCoverage(handoff, assets) {
  const links = linksFor(handoff);
  const observations = [...(handoff.observations ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  const interactions = [...(handoff.interactions ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  const routes = new Map();
  const captures = new Map();
  const skippedCaptures = [];
  const skippedReceipts = [];
  const unattributedActions = [];
  let skippedCaptureCount = 0;
  let skippedReceiptCount = 0;
  let omittedControlOccurrences = 0;
  let parsedControlCapCount = 0;
  let capturesWithoutParsedControls = 0;
  let attributedAttemptCount = 0;
  let unattributedAttemptCount = 0;
  let totalStoredIds = 0;
  let controlKeyCount = 0;

  const appendEvidence = (lead, field, countField, id) => {
    lead[countField]++;
    if (lead[field].length < MAX_IDS_PER_CONTROL && totalStoredIds < MAX_TOTAL_IDS) {
      lead[field].push(id);
      totalStoredIds++;
    }
  };

  for (const observation of observations.slice(0, MAX_OBSERVATIONS)) {
    const screenshot = sourceAsset(links, assets, observation.id, 'screenshot');
    const snapshot = sourceAsset(links, assets, observation.id, 'accessibility snapshot');
    const sidecar = assets.get('sidecar:' + observation.id);
    if (!screenshot || !snapshot || !sidecar || sidecar.kind !== 'capture-sidecar' ||
        !snapshot.relativePath.endsWith('.snapshot.txt') ||
        snapshot.byteLength > MAX_SNAPSHOT_BYTES) {
      skippedCaptureCount++;
      sample(skippedCaptures, observation.id);
      continue;
    }
    const record = JSON.parse(Buffer.from(sidecar.bytes, 'base64').toString('utf8'));
    const routeKey = controlRouteKey(record.url, handoff.origin);
    if (routeKey !== observation.routeKey) {
      throw new Error('Offline control route disagrees with verified sidecar');
    }
    const bytes = Buffer.from(snapshot.bytes, 'base64');
    if (!SHA.test(snapshot.sha256 ?? '') || hash(bytes) !== snapshot.sha256) {
      throw new Error('Offline control snapshot digest differs from bundle');
    }
    const parsed = controlsFromSnapshot(bytes.toString('utf8'),
      MAX_CONTROLS_PER_CAPTURE, { includeRefs: true });
    if (parsed.truncated) parsedControlCapCount++;
    if (!parsed.controls.length) capturesWithoutParsedControls++;
    if (!routes.has(routeKey)) routes.set(routeKey, new Map());
    const leads = routes.get(routeKey);
    const occurrences = new Map();
    const refToKey = new Map();
    for (const item of parsed.controls) {
      const identity = item.role + '\0' + item.label;
      const ordinal = occurrences.get(identity) ?? 0;
      occurrences.set(identity, ordinal + 1);
      const key = hash(routeKey + '\0' + identity + '\0' + ordinal).slice(0, 20);
      if (item.ref) refToKey.set(item.ref, key);
      let lead = leads.get(key);
      if (!lead) {
        if (controlKeyCount >= MAX_KEYS) {
          omittedControlOccurrences++;
          continue;
        }
        lead = { routeKey, key, role: item.role,
          disabledSeen: false, enabledSeen: false,
          status: 'seen_only', seenEvidenceCount: 0, seenEvidenceIds: [],
          attemptedReceiptCount: 0, attemptedReceiptEvidenceIds: [] };
        leads.set(key, lead);
        controlKeyCount++;
      }
      lead.disabledSeen ||= item.disabled;
      lead.enabledSeen ||= !item.disabled;
      appendEvidence(lead, 'seenEvidenceIds', 'seenEvidenceCount', observation.id);
    }
    captures.set(observation.id, { routeKey, url: record.url,
      sourceId: record.sourceId, directory: path.posix.dirname(snapshot.relativePath),
      refToKey });
  }

  for (const interaction of interactions.slice(0, MAX_INTERACTIONS)) {
    const before = captures.get(interaction.before);
    const after = captures.get(interaction.after);
    const receipt = sourceAsset(links, assets, interaction.id, '1');
    if (!before || !after || !receipt || receipt.byteLength > MAX_RECEIPT_BYTES) {
      skippedReceiptCount++;
      sample(skippedReceipts, interaction.id);
      continue;
    }
    let record;
    try { record = JSON.parse(Buffer.from(receipt.bytes, 'base64').toString('utf8')); }
    catch { skippedReceiptCount++; sample(skippedReceipts, interaction.id); continue; }
    const selectorRef = /^ref:(e\d+(?:_\d+)?)$/.exec(record.selector ?? '')?.[1] ?? null;
    const targetRef = record.targetRef ?? selectorRef;
    if (record.status !== 'performed' ||
        record.interactionId !== path.posix.basename(receipt.relativePath, '.interaction.json') ||
        record.beforeSourceId !== before.sourceId ||
        record.url !== before.url || record.resultUrl !== after.url ||
        before.directory !== after.directory ||
        receipt.relativePath !== before.directory + '/' + record.interactionId + '.interaction.json' ||
        !['click', 'fill', 'press', 'select'].includes(record.action) ||
        (record.targetRef !== undefined &&
          (!REF.test(record.targetRef) || (selectorRef && record.targetRef !== selectorRef)))) {
      skippedReceiptCount++;
      sample(skippedReceipts, interaction.id);
      continue;
    }
    const key = targetRef ? before.refToKey.get(targetRef) : null;
    const lead = key ? routes.get(before.routeKey)?.get(key) : null;
    if (!lead) {
      unattributedAttemptCount++;
      sample(unattributedActions, { evidenceId: interaction.id, routeKey: before.routeKey,
        reason: 'control_not_attributable_from_before_capture' });
      continue;
    }
    attributedAttemptCount++;
    lead.status = 'attempt_receipt';
    appendEvidence(lead, 'attemptedReceiptEvidenceIds', 'attemptedReceiptCount', interaction.id);
  }

  const controls = [...routes.values()].flatMap((map) => [...map.values()])
    .sort((a, b) => a.routeKey.localeCompare(b.routeKey) || a.key.localeCompare(b.key))
    .map((lead) => ({
      ...lead,
      seenEvidenceIds: lead.seenEvidenceIds.sort(),
      seenEvidenceOmitted: lead.seenEvidenceCount - lead.seenEvidenceIds.length,
      attemptedReceiptEvidenceIds: lead.attemptedReceiptEvidenceIds.sort(),
      attemptedReceiptEvidenceOmitted: lead.attemptedReceiptCount -
        lead.attemptedReceiptEvidenceIds.length,
    }));
  const source = handoff.inventory?.frontier?.controls ?? {};
  const sourceOmittedAtLeast =
    (source.sourceWindow?.observationsOmittedAtLeast ?? 0) +
    (source.sourceWindow?.interactionsOmittedAtLeast ?? 0);
  const omissions = {
    observationBudget: Math.max(0, observations.length - MAX_OBSERVATIONS),
    interactionBudget: Math.max(0, interactions.length - MAX_INTERACTIONS),
    skippedCaptureCount, skippedCaptures,
    skippedReceiptCount, skippedReceipts,
    parsedControlCapCount, omittedControlOccurrences,
    seenEvidenceIds: controls.reduce((sum, item) => sum + item.seenEvidenceOmitted, 0),
    attemptedReceiptEvidenceIds: controls.reduce((sum, item) =>
      sum + item.attemptedReceiptEvidenceOmitted, 0),
    declaredSourceOmittedAtLeast: sourceOmittedAtLeast,
    declaredSourceTruncated: Boolean(source.sourceTruncated),
  };
  const truncated = omissions.observationBudget > 0 || omissions.interactionBudget > 0 ||
    skippedCaptureCount > 0 || skippedReceiptCount > 0 || parsedControlCapCount > 0 ||
    omittedControlOccurrences > 0 || omissions.seenEvidenceIds > 0 ||
    omissions.attemptedReceiptEvidenceIds > 0 ||
    sourceOmittedAtLeast > 0 || omissions.declaredSourceTruncated;
  return { format: 'quest.offline-control-coverage.v1',
    boundary: 'verified bundled captures and performed receipts only; application completeness not asserted',
    domain: handoff.domain, scope: handoff.scope,
    observationsTotal: observations.length, observationsScanned: Math.min(observations.length, MAX_OBSERVATIONS),
    interactionsTotal: interactions.length, interactionsScanned: Math.min(interactions.length, MAX_INTERACTIONS),
    routeCount: routes.size, controlCount: controls.length,
    capturesWithoutParsedControls, attributedAttemptCount, unattributedAttemptCount,
    unattributedActions, omissions, truncated, controls };
}
