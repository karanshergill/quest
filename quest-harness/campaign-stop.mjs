const count = (value) => Number.isInteger(value) && value > 0 ? value : 0;
const gapCount = (inventory, kind) =>
  count((inventory.gaps?.byKind ?? []).find((entry) => entry.kind === kind)?.count);

/**
 * A stopping certificate for the *recorded scope*. It distinguishes leads
 * available to the current mapper from independent review and map curation.
 * It never treats a control sighting or a clean check_map as app coverage.
 */
export function assessCampaignStop(inventories) {
  if (!Array.isArray(inventories) || !inventories.length) {
    throw new Error('At least one scoped inventory is required');
  }
  const domains = inventories.map(({ domain, inventory }) => {
    const frontier = inventory.frontier ?? {};
    const controls = frontier.controls ?? {};
    const shownStates = frontier.states ?? [];
    const shownControls = (controls.routes ?? []).flatMap((route) => route.controls ?? []);
    const unattemptedShownControls = shownControls.filter((control) =>
      !control.disabled && !count(control.attemptedReceiptCount)).length;
    const leadCounts = {
      statesWithoutCase: shownStates.filter((state) =>
        !(state.caseSourceIds ?? []).length).length,
      unlinkedObservations: count(frontier.unlinkedObservations?.count),
      unlinkedInteractions: count(frontier.unlinkedInteractions?.count),
      unrepresentedObservedStates: count(controls.unrepresentedObservedStates?.count),
      unattemptedShownControls,
      unattemptedVerifiedControls: Number.isInteger(controls.unattemptedVerifiedControlCount)
        ? count(controls.unattemptedVerifiedControlCount) : unattemptedShownControls,
      ambiguousActions: count(controls.ambiguousInteractionCount),
      unsettledStateGaps: gapCount(inventory, 'unsettled state'),
      unclassifiedOccurrenceGaps: gapCount(inventory, 'unclassified occurrence'),
      untriedControlGaps: gapCount(inventory, 'untried controls'),
      pendingIdleConfirmations: count(inventory.pendingIdleProofs?.count),
    };
    // The same observation can appear in several lead categories; count
    // categories with work, not fictitious distinct tasks.
    const mapperLeadSignals = Object.entries(leadCounts).filter(([kind, n]) =>
      kind !== 'unattemptedShownControls' && n > 0).length;
    const review = {
      waitingForReview: gapCount(inventory, 'waiting for review'),
      conflicts: gapCount(inventory, 'conflict'),
      candidateClaims: count(inventory.claimStanding?.candidate),
    };
    const reviewBacklog = review.waitingForReview + review.conflicts;
    const blockedCasesWithoutCertificate = count(inventory.counts?.blocked);
    const caseBacklog = count(inventory.counts?.observed_unmapped) +
      count(inventory.counts?.unvisited) + blockedCasesWithoutCertificate;
    const otherGapCount = Math.max(0, count(inventory.gaps?.number) -
      (inventory.gaps?.byKind ?? []).filter((row) =>
        ['unsettled state', 'unclassified occurrence', 'untried controls',
          'waiting for review', 'conflict'].includes(row.kind))
        .reduce((sum, row) => sum + count(row.count), 0));
    const incompleteSources = {
      bootstrapNeeded: Boolean(inventory.bootstrapNeeded),
      gapSummaryMissing: !Number.isInteger(inventory.gaps?.number) ||
        !Array.isArray(inventory.gaps?.byKind),
      evidenceWindowTruncated: Boolean(frontier.truncated),
      statesPaged: Boolean(frontier.moreStates || frontier.statePageNeeded),
      controlFrontierTruncated: Boolean(controls.sourceTruncated ||
        (typeof controls.verificationTruncated === 'boolean'
          ? controls.verificationTruncated
          : controls.truncated || controls.moreRoutes || controls.moreControls)),
      controlVerificationFailed: count(controls.failures?.count) > 0,
      controlSourceUnavailable: !['verified_leads', 'empty'].includes(controls.status),
      capturesNotParsed: count(controls.unparsedCaptureCount) > 0,
      pendingProofScanIncomplete: inventory.pendingIdleProofs?.scannedComplete === false,
      pendingProofVerificationFailed:
        count(inventory.pendingIdleProofs?.verificationFailures?.count) > 0,
    };
    const incomplete = Object.values(incompleteSources).some(Boolean);
    const integrityProblems = count(inventory.checkMap?.number);
    const scopedWorkExhausted = !incomplete && mapperLeadSignals === 0 &&
      reviewBacklog === 0 && review.candidateClaims === 0 &&
      caseBacklog === 0 && otherGapCount === 0 &&
      count(inventory.gaps?.number) === 0 && integrityProblems === 0;
    return { domain, scopedWorkExhausted, mapperLeadSignals, leadCounts,
      controlDisplayPaged: Boolean(controls.moreRoutes || controls.moreControls),
      reviewBacklog, review, caseBacklog,
      externalBlockers: { verified: 0, blockedCasesWithoutCertificate },
      otherGapCount, integrityProblems,
      incomplete, incompleteSources };
  });
  const scopedWorkExhausted = domains.every((item) => item.scopedWorkExhausted);
  let reason = 'scoped_evidence_exhausted';
  if (!scopedWorkExhausted) {
    reason = domains.some((item) => item.incomplete) ? 'incomplete_evidence_source' :
      domains.some((item) => item.mapperLeadSignals) ? 'current_context_mapper_leads' :
      domains.some((item) => item.reviewBacklog || item.review.candidateClaims) ?
        'independent_review_backlog' :
      domains.some((item) => item.externalBlockers.blockedCasesWithoutCertificate) ?
        'blocked_cases_need_specific_certificate' :
      domains.some((item) => item.caseBacklog) ? 'unreconciled_case_backlog' :
      'semantic_mapping_backlog';
  }
  return { scopedWorkExhausted, reason, domains,
    boundary: 'recorded scope and current account only; no whole-application completeness claim' };
}
