import { Buffer } from 'node:buffer';
import { readScopedControlFrontier } from './control-frontier-cli.mjs';

const HEX = /^[a-f0-9]{64}$/;
const KEY = /^[a-f0-9]{20}$/;
const PAGE_SIZE = 12;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const validCutoff = (value) => typeof value === 'string' && ISO.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function parseToken(token, domain, routeKey) {
  if (token === 'start') return { afterKey: '', fingerprint: null, snapshotCutoff: null };
  if (typeof token !== 'string' || token.length > 900 ||
      !/^[A-Za-z0-9_-]+$/.test(token)) throw new Error('Invalid control page token');
  let value;
  try {
    value = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch { throw new Error('Invalid control page token'); }
  if (value?.v !== 1 || value.domain !== domain || value.routeKey !== routeKey ||
      !HEX.test(value.fingerprint ?? '') ||
      !/^mapping_scope:[A-Za-z0-9_]+$/.test(value.scopeId ?? '') ||
      !validCutoff(value.snapshotCutoff) ||
      (value.afterKey !== '' && !KEY.test(value.afterKey ?? ''))) {
    throw new Error('Control page token belongs to another route or scope');
  }
  return value;
}

function token(domain, routeKey, afterKey, fingerprint, scopeId, snapshotCutoff) {
  return Buffer.from(JSON.stringify({ v: 1, domain, routeKey, afterKey,
    fingerprint, scopeId, snapshotCutoff }))
    .toString('base64url');
}

/** A stable key cursor is bound to the exact verified control fingerprint.
 * A changing frontier requires a fresh start rather than silently skipping leads.
 */
export async function readVerifiedControlPage({
  operator, domain, routeKey, pageToken = 'start',
  readFrontier = readScopedControlFrontier, now = () => new Date(Date.now() - 1).toISOString(),
}) {
  if (!operator || typeof domain !== 'string' || typeof routeKey !== 'string' ||
      !routeKey.startsWith('/') || routeKey.startsWith('//') || routeKey.length > 200) {
    throw new Error('Operator, exact domain, and observed route key are required');
  }
  const cursor = parseToken(pageToken, domain, routeKey);
  const snapshotCutoff = cursor.snapshotCutoff ?? now();
  if (!validCutoff(snapshotCutoff)) throw new Error('Invalid frozen evidence cutoff');
  const frontier = await readFrontier(operator, domain, {
    maxControls: PAGE_SIZE, controlAfterKey: cursor.afterKey, snapshotCutoff,
  });
  if (frontier.sourceTruncated) {
    return { status: 'source_incomplete', domain, routeKey,
      scopeId: frontier.scopeId ?? null, snapshotCutoff, restartCursor: 'start',
      controls: [], sourceWindow: frontier.sourceWindow ?? null,
      sourceCursor: frontier.sourceCursor ?? null,
      note: 'The scoped capture scan reached its bounded budget; no complete route cursor is issued.' };
  }
  const route = frontier.routes.find((item) => item.key === routeKey);
  if (!route) throw new Error('Route is absent from verified control captures');
  if (!HEX.test(route.controlsFingerprint ?? '') ||
      !/^mapping_scope:[A-Za-z0-9_]+$/.test(frontier.scopeId ?? '')) {
    throw new Error('Scoped control fingerprint is missing');
  }
  if (cursor.fingerprint && (cursor.fingerprint !== route.controlsFingerprint ||
      cursor.scopeId !== frontier.scopeId ||
      frontier.snapshotCutoff && cursor.snapshotCutoff !== frontier.snapshotCutoff)) {
    return { status: 'frontier_changed', domain, routeKey, restartCursor: 'start',
      controls: [], note: 'Verified capture set changed; restart this route page.' };
  }
  if (!route.cursorValid) throw new Error('Control cursor key was not in this verified route');
  const current = token(domain, routeKey, cursor.afterKey,
    route.controlsFingerprint, frontier.scopeId, snapshotCutoff);
  const nextCursor = route.moreControlsAfter && route.controls.length
    ? token(domain, routeKey, route.controls.at(-1).key,
      route.controlsFingerprint, frontier.scopeId, snapshotCutoff)
    : null;
  return {
    status: 'verified_leads', domain, routeKey, scopeId: frontier.scopeId,
    snapshotCutoff,
    pageToken: current, nextCursor,
    controlCount: route.controlCount, returned: route.controls.length,
    attributedAttemptCount: route.attributedAttemptCount ?? 0,
    unattributedAttemptCount: route.unattributedAttemptCount ?? 0,
    unattributedInteractionEvidenceIds: (route.unattributedInteractionEvidenceIds ?? []).slice(0, 5),
    controls: route.controls.map((item) => ({
      key: item.key, role: item.role, label: item.label,
      disabled: item.disabled, riskHint: item.riskHint,
      evidenceIds: item.evidenceIds.slice(0, 3),
      captureSourceIds: (item.captureSourceIds ?? []).slice(0, 3),
      attemptedReceiptCount: item.attemptedReceiptCount ?? 0,
      attemptedReceiptEvidenceIds: (item.attemptedReceiptEvidenceIds ?? []).slice(0, 5),
    })),
    ambiguousActions: frontier.ambiguousInteractions
      .filter((item) => item.routeKey === routeKey).slice(0, 5)
      .map((item) => ({ evidenceId: item.evidenceId,
        beforeEvidenceId: item.beforeEvidenceId, afterEvidenceId: item.afterEvidenceId,
        action: item.action, attemptedControlKey: item.attemptedControlKey ?? null,
        snapshotChanged: item.snapshotChanged })),
    verification: {
      observationsVerified: frontier.observationsVerified,
      failures: frontier.failures.length,
      capturesWithoutParsedControls: route.capturesWithoutParsedControls,
      parsedControlsTruncated: route.parsedControlsTruncated,
      scanTruncated: Boolean(frontier.scanTruncated),
      sourceTruncated: Boolean(frontier.sourceTruncated),
      newerEvidenceDeferred: Boolean(frontier.newerEvidenceDeferred),
      omittedAtLeast: frontier.omittedAtLeast ?? { observations: 0, interactions: 0 },
      sourceWindow: frontier.sourceWindow ?? null,
      outOfWindowInteractionCount: frontier.outOfWindowInteractions?.length ?? 0,
    },
    note: 'Visible controls are leads. Attributed receipts prove an attempted action only; unattributed receipts require separate review. Neither proves a safe or completed effect.',
  };
}
