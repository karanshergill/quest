import { readGapDiagnostics } from './gap-diagnostics.mjs';

const CLAIM = /^claim:map_(?:presence|transition|feature)_[a-f0-9]{24}$/;
const ID = /^[a-z][a-z0-9_]{0,79}$/;

/**
 * The scoped gap view supplies candidate IDs beyond coverage-case evidence.
 * It is a queue of leads only. The reviewer must verify every direct support,
 * context, capture and covered fact before any standing change.
 */
export async function readScopedReviewCandidates(config, {
  readGaps = readGapDiagnostics,
} = {}) {
  if (!ID.test(config?.applicationId ?? '') ||
      !ID.test(config?.scopeId ?? '') ||
      !ID.test(config?.contextId ?? '')) {
    throw new Error('Exact application, scope and context IDs are required');
  }
  const report = await readGaps(config, { kind: 'waiting for review' });
  if (!report?.scannedComplete || report.snapshotChanged ||
      !Number.isInteger(report.number) || report.number < 0 ||
      !Array.isArray(report.items) || report.items.length !== report.number ||
      report.items.some((item) => item.kind !== 'waiting for review')) {
    throw new Error('Scoped candidate review queue is incomplete or changed');
  }
  const candidates = new Set();
  let unsupported = 0;
  let unlinked = 0;
  for (const item of report.items) {
    if (!CLAIM.test(item.id ?? '')) { unsupported++; continue; }
    candidates.add(item.id);
    if (item.reasonCode === 'unlinked_claim_review_pending') unlinked++;
  }
  return { candidateClaimIds: [...candidates].sort(),
    waitingGapCount: report.number,
    unsupportedClaimCount: unsupported,
    unlinkedCandidateCount: unlinked,
    source: 'scoped_waiting_review_gaps',
    scannedComplete: true };
}
