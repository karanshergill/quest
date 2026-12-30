import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const RECORD_ID = /^[a-z][a-z0-9_]{0,63}:[a-z][a-z0-9_]{0,79}$/;
const STAMP = /^[a-f0-9]{8}$/;
const GAP_KINDS = [
  'unexplained address', 'unplaced operation', 'no known way in',
  'untried controls', 'unsettled state', 'unknown result',
  'unknown value source', 'untested requirement', 'unclassified occurrence',
  'unknown access', 'missing role', 'waiting for review', 'conflict',
  'unsupported statement', 'checklist item not met',
];
const KINDS = new Set(GAP_KINDS);
const REASONS = {
  'unexplained address': ['mapping_backlog', 'address_not_explained',
    'A recorded address has no accepted operation or screen link.'],
  'unplaced operation': ['mapping_backlog', 'operation_not_placed',
    'A recorded operation lacks an accepted endpoint or feature placement.'],
  'no known way in': ['mapping_backlog', 'entry_path_unverified',
    'A recorded screen has no accepted entry path.'],
  'untried controls': ['mapper_followup', 'controls_not_tried',
    'Recorded controls need a safe attempted-action receipt or a specific blocker.'],
  'unsettled state': ['mapper_followup', 'state_stability_unverified',
    'A timed no-action recapture or an accepted actionless transition is required.'],
  'unknown result': ['mapping_backlog', 'result_branch_unverified',
    'A recorded action has a result branch without accepted evidence.'],
  'unknown value source': ['mapping_backlog', 'value_source_unverified',
    'A value source has not been established by accepted evidence.'],
  'untested requirement': ['mapping_backlog', 'requirement_unverified',
    'A recorded requirement has not been independently tested or documented.'],
  'unclassified occurrence': ['evidence_processing', 'occurrence_unclassified',
    'A certain reviewed semantic instance link is required; a candidate-only relation is insufficient.'],
  'unknown access': ['mapping_backlog', 'role_access_unverified',
    'Access for a recorded role and operation has not been established.'],
  'missing role': ['mapping_backlog', 'role_unidentified',
    'The relevant role has not been identified from evidence.'],
  'waiting for review': ['review_backlog', 'candidate_claim_pending',
    'An independent analyst must accept or withdraw the candidate claim.'],
  conflict: ['review_backlog', 'conflicting_claims_pending',
    'An independent analyst must resolve the recorded conflict.'],
  'unsupported statement': ['evidence_processing', 'statement_unsupported',
    'A recorded statement lacks an accepted supporting claim and evidence.'],
  'checklist item not met': ['mapping_backlog', 'checklist_evidence_missing',
    'A scoped checklist item is not supported by accepted evidence.'],
};
// These sentences come from the SurrealQL gap definitions. Values, labels, URLs,
// and other context-dependent prose are deliberately not exported.
const CLOSE = {
  'unexplained address': 'an operation or a screen for this address',
  'unplaced operation': 'an endpoint binding or a feature that uses the operation',
  'no known way in': 'an accepted entry path to this screen',
  'untried controls': 'a safe attempted-action receipt or a specific blocker',
  'unsettled state': 'an observation after the page was unchanged for five seconds, or of the change that follows',
  'unknown result': 'what decides between these results',
  'unknown value source': 'a second value, or a control or response that holds the same value',
  'untested requirement': 'a request without the field, or a document that states it',
  'unclassified occurrence': 'the state, operation, or event that the occurrence belongs to',
  'unknown access': 'a permission for this role, from documentation or from tries',
  'missing role': 'a share, group, or role field that explains the access',
  'waiting for review': 'an analyst accepts or withdraws the claim',
  conflict: 'an analyst compares the evidence and context of both sides',
  'unsupported statement': 'evidence and a claim that covers the statement',
  'checklist item not met': 'accepted evidence for the scoped checklist item',
};
const CHECKLIST_CLOSE = {
  Purpose: 'the purpose of the feature, from a document or an analyst',
  'Domain meaning': 'the domain type or property that each of these fields stands for',
  'Entry surface': 'the state or operation in which the feature begins',
  Operations: 'the operations of the feature, each with the endpoint it uses',
  Contracts: 'where the values of these fields come from',
  Outcomes: 'a recorded request with the missing kind of outcome, such as a refusal',
  Access: 'a permission for each of these pairs, from a document or from tries',
  Rules: 'the rules that apply, or a decision that none are known',
  Workflow: 'the steps and who performs each of them',
};
const idText = (value) => typeof value === 'string' ? value :
  value?.tb && value?.id !== undefined ? value.tb + ':' + value.id :
  value?.id !== undefined ? idText(value.id) : String(value);

function positiveInteger(value, name, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(name + ' must be an integer from 1 to ' + max);
  }
  return value;
}

function validateConfig(config) {
  if (!ID.test(config?.applicationId ?? '') || !ID.test(config?.scopeId ?? '')) {
    throw new Error('Exact application and mapping scope IDs are required');
  }
  for (const key of ['namespace', 'database', 'username', 'password']) {
    if (typeof config[key] !== 'string' || !config[key]) throw new Error(key + ' is required');
  }
  const url = new URL(config.url ?? config.surrealUrl ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SurrealDB URL must use HTTP(S)');
  return { ...config, url, fetchImpl: config.fetchImpl ?? fetch };
}

async function query(config, statement) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : config.url.href + '/');
  const response = await config.fetchImpl(endpoint, {
    method: 'POST', headers: {
      Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
      'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
      Accept: 'application/json', 'Content-Type': 'text/plain',
    }, body: statement,
  });
  if (!response.ok) throw new Error('SurrealDB gap read HTTP ' + response.status);
  const statements = await response.json();
  if (!Array.isArray(statements) || statements.length !== 1 ||
      statements[0]?.status !== 'OK') throw new Error('SurrealDB gap read was rejected');
  const result = Array.isArray(statements[0].result) ?
    statements[0].result[0] : statements[0].result;
  if (!result || typeof result !== 'object' || result.problem) {
    throw new Error('Scoped mapping-gap view is unavailable');
  }
  return result;
}

async function rowsQuery(config, statements) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : config.url.href + '/');
  const response = await config.fetchImpl(endpoint, {
    method: 'POST', headers: {
      Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
      'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
      Accept: 'application/json', 'Content-Type': 'text/plain',
    }, body: statements.join(';\n') + ';',
  });
  if (!response.ok) throw new Error('SurrealDB scoped review diagnostic HTTP ' + response.status);
  const result = await response.json();
  if (!Array.isArray(result) || result.length !== statements.length ||
      result.some((row) => row.status !== 'OK' || !Array.isArray(row.result))) {
    throw new Error('Scoped review diagnostic was rejected');
  }
  return result.map((row) => row.result);
}

async function annotateReviewGaps(config, scope, items) {
  const waiting = items.filter((item) => item.kind === 'waiting for review');
  if (!waiting.length) return;
  const application = 'application:' + config.applicationId;
  const [cases, decisions] = await rowsQuery(config, [
    'SELECT evidence_refs FROM coverage_case WHERE application = ' + application +
      ' AND scope = ' + scope + ' LIMIT 1001',
    'SELECT subject, outcome FROM quest_review_decision WHERE application = ' + application +
      ' AND scope = ' + scope + ' LIMIT 3001',
  ]);
  if (cases.length > 1000 || decisions.length > 3000) {
    throw new Error('Scoped claim review diagnostic is truncated');
  }
  const evidenceIds = [...new Set(cases.flatMap((row) => row.evidence_refs ?? [])
    .map(idText))];
  if (evidenceIds.length > 1000 || evidenceIds.some((id) =>
    !/^(?:ui_observation|interaction_occurrence|artifact):[a-z][a-z0-9_]{0,79}$/.test(id))) {
    throw new Error('Scoped claim review evidence is malformed or truncated');
  }
  const linked = new Set();
  if (evidenceIds.length) {
    const [support] = await rowsQuery(config, [
      'SELECT in, out FROM supported_by WHERE out IN [' +
        evidenceIds.join(',') + '] LIMIT 2001',
    ]);
    if (support.length > 2000) throw new Error('Scoped claim support diagnostic is truncated');
    for (const row of support) linked.add(idText(row.in));
  }
  const prior = new Set(decisions.filter((row) =>
    ['declined', 'inconclusive'].includes(row.outcome)).map((row) => idText(row.subject)));
  for (const item of waiting) {
    if (prior.has(item.id)) {
      item.disposition = 'review_blocked';
      item.reasonCode = 'prior_review_unresolved';
      item.reason = 'A prior declined or inconclusive decision needs new evidence or a revised claim before automatic re-review.';
    } else if (!linked.has(item.id)) {
      item.disposition = 'review_backlog';
      item.reasonCode = 'unlinked_claim_review_pending';
      item.reason = 'No scoped case references this claim yet. Independent review may use verified direct same-context UI evidence; a coverage case still needs its own linkage.';
    } else {
      item.reasonCode = 'candidate_claim_pending';
      item.reason = 'This case-linked candidate is eligible for independent evidence review.';
    }
  }
}

function kindCounts(report) {
  if (report?.number === 0 && report.by_kind === undefined) return [];
  if (!Array.isArray(report?.by_kind)) throw new Error('Gap kind counts are missing');
  const seen = new Set();
  return report.by_kind.map((row) => {
    const kind = row?.gap;
    if (!KINDS.has(kind) || seen.has(kind) ||
        !Number.isInteger(row.number) || row.number < 0) {
      throw new Error('Gap kind counts are malformed');
    }
    seen.add(kind);
    return { kind, count: row.number };
  });
}

export function normalizeGap(gap, index) {
  const kind = gap?.gap;
  if (!KINDS.has(kind) || !Number.isInteger(index) || index < 0) {
    throw new Error('Mapping gap kind or ordinal is invalid');
  }
  const rawId = idText(gap.id);
  const id = RECORD_ID.test(rawId) ? rawId : null;
  const [disposition, reasonCode, reason] = REASONS[kind];
  const checklistItem = kind === 'checklist item not met' &&
    Object.hasOwn(CHECKLIST_CLOSE, gap.item) ? gap.item : null;
  const wouldCloseIt = kind === 'checklist item not met' ?
    gap.state === 'undetermined' ? 'a decision whether this item applies here' :
      CHECKLIST_CLOSE[checklistItem] ?? CLOSE[kind] :
    kind === 'unclassified occurrence' ?
      id?.startsWith('ui_observation:') ? 'the state of a screen that it shows' :
        'the operation or event that it belongs to' : CLOSE[kind];
  // The digest keeps distinct checklist/conflict rows separate without
  // exposing record values or other potentially private gap fields.
  const key = createHash('sha256').update(JSON.stringify([kind, rawId,
    gap.item, gap.records?.map(idText), index])).digest('hex').slice(0, 24);
  return { key, kind, id, wouldCloseIt, checklistItem,
    disposition, reasonCode, reason };
}

/** Summary for the coordinator; never misrepresents the first page as complete. */
export function summarizeGapReport(report, sampleLimit = 20) {
  positiveInteger(sampleLimit, 'sampleLimit', 100);
  if (!Number.isInteger(report?.number) || report.number < 0 ||
      !Array.isArray(report.gaps ?? (report.number === 0 ? [] : null))) {
    throw new Error('Scoped gap summary is malformed');
  }
  const rows = report.gaps ?? [];
  const byKind = kindCounts(report);
  if (byKind.reduce((sum, row) => sum + row.count, 0) !== report.number) {
    throw new Error('Gap kind counts disagree with the total');
  }
  const sample = rows.slice(0, sampleLimit).map((gap, i) => normalizeGap(gap, i));
  const more = Boolean(report.more?.gaps);
  if (!more && sample.length !== report.number) throw new Error('Gap page omitted records');
  return { number: report.number, byKind, sample, more,
    scannedComplete: !more && sample.length === report.number,
    diagnosticsAvailable: true };
}

/**
 * Read every page from the scoped SurrealQL view. Its continuation fingerprint
 * detects a concurrent mutation; the result is incomplete if that occurs.
 * This is a read-only diagnostic, not a claim that the application is complete.
 */
export async function readGapDiagnostics(rawConfig, {
  pageSize = 100, maxItems = 10000, kind = null,
} = {}) {
  const config = validateConfig(rawConfig);
  positiveInteger(pageSize, 'pageSize', 100);
  positiveInteger(maxItems, 'maxItems', 10000);
  if (kind !== null && !KINDS.has(kind)) throw new Error('Unknown mapping gap kind');
  const scope = 'mapping_scope:' + config.scopeId;
  const application = 'application:' + config.applicationId;
  let continuation = null, number = null, byKind = null, pagesRead = 0;
  const items = [];
  let snapshotChanged = false, truncationReason = null;
  while (true) {
    const request = continuation ?
      '{ scope: ' + scope + ', records: ' + Math.min(pageSize, maxItems - items.length) +
        ', continue: { gaps: { from: ' + continuation.from +
        ', total: ' + continuation.total + ', list: "' + continuation.list + '" } } }' :
      '{ scope: ' + scope + ', parts: ["gaps", "by_kind"], records: ' +
        Math.min(pageSize, maxItems) + ' }';
    const report = await query(config,
      'RETURN fn::list_mapping_gaps(' + application + ', ' +
      (kind === null ? 'NONE' : JSON.stringify(kind)) + ', ' + request + ');');
    pagesRead++;
    if (!Number.isInteger(report.number) || report.number < 0 ||
        !Array.isArray(report.gaps ?? (report.number === 0 ? [] : null)) ||
        report.limited) {
      throw new Error('Scoped gap page was malformed or limited');
    }
    const rows = report.gaps ?? [];
    if (number === null) {
      number = report.number;
      byKind = kindCounts(report);
      if (byKind.reduce((sum, row) => sum + row.count, 0) !== number) {
        throw new Error('Gap kind counts disagree with the total');
      }
    } else if (report.number !== number) {
      snapshotChanged = true; truncationReason = 'gap_view_changed'; break;
    }
    if (report.changed_since) {
      snapshotChanged = true; truncationReason = 'gap_view_changed'; break;
    }
    if (rows.length > pageSize || items.length + rows.length > maxItems) {
      throw new Error('Scoped gap page exceeded its declared budget');
    }
    for (const gap of rows) items.push(normalizeGap(gap, items.length));
    const next = report.more?.gaps;
    if (!next) break;
    if (!Number.isInteger(next.from) || next.from !== items.length ||
        !Number.isInteger(next.total) || next.total !== number ||
        !STAMP.test(next.list ?? '') || !rows.length) {
      throw new Error('Scoped gap continuation is malformed');
    }
    if (items.length >= maxItems) {
      truncationReason = 'gap_item_budget_exceeded'; break;
    }
    continuation = next;
  }
  if (!snapshotChanged && !truncationReason && items.length !== number) {
    throw new Error('Scoped gap pages did not cover the declared total');
  }
  if (!truncationReason) await annotateReviewGaps(config, scope, items);
  return { number, byKind, items, scannedComplete: !truncationReason,
    pagesRead, snapshotChanged, truncationReason };
}
