/**
 * Classify exact, scoped case queues for the next responsible worker. This is
 * routing only: a case is never made eligible or reconciled by this read.
 */
const ROUTES = [
  'contract_review', 'proposal', 'claim_review', 'split_review',
  'evidence_repair', 'decision_resolution', 'other_blocker',
];
const SAFE_SOURCE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;

function reasons(queue, sourceId) {
  return queue.blockedCases.find((item) => item.caseSourceId === sourceId)?.blockers ?? [];
}

function routeFor(proposal, review, sourceId) {
  const proposalBlockers = reasons(proposal, sourceId);
  const reviewBlockers = reasons(review, sourceId);
  if (review.eligible.some((item) => item.caseSourceId === sourceId)) return 'contract_review';
  if (proposal.eligible.some((item) => item.caseSourceId === sourceId)) return 'proposal';
  if (reviewBlockers.includes('claim_not_independently_accepted')) return 'claim_review';
  if (proposalBlockers.includes('evidence_not_one_state_action_path') ||
      proposalBlockers.includes('case_evidence_shape_invalid')) return 'split_review';
  if (reviewBlockers.includes('claim_has_unresolved_review_decision') ||
      reviewBlockers.includes('case_contract_already_reviewed')) return 'decision_resolution';
  if (proposalBlockers.includes('verified_visible_quote_unavailable') ||
      proposalBlockers.includes('claim_artifacts_or_receipt_unverified') ||
      proposalBlockers.includes('claim_structure_unverified') ||
      proposalBlockers.includes('claim_inspection_unavailable') ||
      reviewBlockers.includes('claim_artifacts_or_shape_unverified')) return 'evidence_repair';
  return 'other_blocker';
}

export function deriveCaseFollowups(domain, inventory, proposal, review, { sampleLimit = 20 } = {}) {
  if (!Number.isInteger(sampleLimit) || sampleLimit < 1 || sampleLimit > 100 ||
      proposal.domain !== domain || review.domain !== domain ||
      !Array.isArray(proposal.eligible) || !Array.isArray(proposal.blockedCases) ||
      !Array.isArray(review.eligible) || !Array.isArray(review.blockedCases) ||
      !Array.isArray(inventory.cases)) throw new Error('Invalid exact scoped case queues');
  const cases = inventory.cases.filter((item) => item.status === 'observed_unmapped');
  if (cases.length !== proposal.observedUnmapped ||
      cases.length !== review.observedUnmapped ||
      cases.some((item) => !SAFE_SOURCE.test(item.sourceId ?? ''))) {
    throw new Error('Case follow-up queues disagree on the open scope');
  }
  const known = new Set(cases.map((item) => item.sourceId));
  for (const queue of [proposal, review]) {
    const entries = [...queue.eligible, ...queue.blockedCases];
    if (entries.length !== cases.length || entries.some((item) =>
        !known.has(item.caseSourceId)) ||
        new Set(entries.map((item) => item.caseSourceId)).size !== cases.length) {
      throw new Error('Case follow-up queue is incomplete or duplicated');
    }
  }
  const groups = Object.fromEntries(ROUTES.map((route) => [route, []]));
  const states = inventory.frontier?.states ?? [];
  for (const item of cases) {
    const route = routeFor(proposal, review, item.sourceId);
    const focusKeys = states.filter((state) =>
      state.caseSourceIds?.includes(item.sourceId) &&
      typeof state.key === 'string' && state.key.startsWith('/') &&
      typeof state.entryRoute === 'string' && state.entryRoute.startsWith('/') &&
      !state.entryRoute.startsWith('//') && !state.entryRoute.includes(':path_'))
      .map((state) => state.key).slice(0, 3);
    groups[route].push({ caseSourceId: item.sourceId,
      proposalBlockers: reasons(proposal, item.sourceId),
      reviewBlockers: reasons(review, item.sourceId),
      focusKeys,
      // A proposed/decided case is immutable. Appending a new observation to
      // an unproposed one-state case also destroys its single-path shape.
      sameCaseRecaptureIsRepair: false });
  }
  return { domain, observedUnmapped: cases.length,
    scannedComplete: proposal.scannedComplete === true && review.scannedComplete === true,
    inspectionFailures: (proposal.inspectionFailures ?? 0) + (review.inspectionFailures ?? 0),
    routes: Object.fromEntries(ROUTES.map((route) => [route, {
      count: groups[route].length,
      cases: groups[route].slice(0, sampleLimit),
      more: groups[route].length > sampleLimit,
    }])),
    note: 'Routing is read-only. Evidence repair and decision resolution require verified successor evidence or a reviewed revision; never append to or accept the blocked case by inference.' };
}
