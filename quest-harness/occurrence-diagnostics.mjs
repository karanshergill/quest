import { Buffer } from 'node:buffer';

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const RECORD = /^[a-z][a-z0-9_]{0,63}:[a-z][a-z0-9_]{0,79}$/;
const STAMP = /^[a-f0-9]{8}$/;
const PAGE_SIZE = 100;
const BATCH_SIZE = 50;
const MAX_GAPS = 5000;
const MAX_RELATED = 1000;

function id(value) {
  if (typeof value === 'string') return value;
  if (value?.tb && value?.id !== undefined) return value.tb + ':' + value.id;
  if (value?.id !== undefined) return id(value.id);
  return String(value);
}
function exact(value, table) {
  const text = id(value);
  if (!RECORD.test(text) || (table && !text.startsWith(table + ':'))) {
    throw new Error('Unexpected scoped record identifier');
  }
  return text;
}
function configFor(raw) {
  if (!ID.test(raw?.applicationId ?? '') || !ID.test(raw?.scopeId ?? '')) {
    throw new Error('Exact application and scope IDs are required');
  }
  for (const field of ['namespace', 'database', 'username', 'password']) {
    if (typeof raw[field] !== 'string' || !raw[field]) {
      throw new Error(field + ' is required');
    }
  }
  const url = new URL(raw.url ?? raw.surrealUrl ?? 'http://127.0.0.1:8000');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SurrealDB URL must use HTTP(S)');
  return { ...raw, url, fetchImpl: raw.fetchImpl ?? fetch };
}
async function sql(config, statements) {
  const endpoint = new URL('sql', config.url.href.endsWith('/') ? config.url : config.url.href + '/');
  const response = await config.fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
      'Surreal-NS': config.namespace, 'Surreal-DB': config.database,
      Accept: 'application/json', 'Content-Type': 'text/plain',
    },
    body: statements.join(';\n') + ';',
  });
  if (!response.ok) throw new Error('SurrealDB occurrence read HTTP ' + response.status);
  const result = await response.json();
  if (!Array.isArray(result) || result.length !== statements.length ||
      result.some((row) => row.status !== 'OK')) {
    throw new Error('SurrealDB rejected scoped occurrence read');
  }
  return result.map((row) => row.result);
}
function rows(value) {
  if (!Array.isArray(value) || value.length > MAX_RELATED) {
    throw new Error('Scoped occurrence relation query exceeded its bound');
  }
  return value;
}
function unique(values) { return [...new Set(values)].sort(); }

async function gapIds(config) {
  const application = 'application:' + config.applicationId;
  const scope = 'mapping_scope:' + config.scopeId;
  const found = [];
  let next = null, total = null, initialStamp = null;
  do {
    const request = next ?
      '{ scope: ' + scope + ', records: ' + PAGE_SIZE +
        ', continue: { gaps: { from: ' + next.from + ', total: ' + next.total +
        ', list: "' + next.list + '" } } }' :
      '{ scope: ' + scope + ', parts: ["gaps"], records: ' + PAGE_SIZE + ' }';
    const [result] = await sql(config, [
      'RETURN fn::list_mapping_gaps(' + application + ', "unclassified occurrence", ' + request + ')',
    ]);
    const page = Array.isArray(result) ? result[0] : result;
    if (!page || page.problem || page.limited || page.changed_since ||
        !Number.isInteger(page.number) || page.number < 0 ||
        !Array.isArray(page.gaps ?? (page.number === 0 ? [] : null))) {
      throw new Error('Scoped occurrence-gap page is unavailable or changed');
    }
    if (total === null) total = page.number;
    if (page.number !== total || total > MAX_GAPS) {
      throw new Error('Scoped occurrence gaps changed or exceeded the reader budget');
    }
    for (const gap of page.gaps ?? []) {
      if (gap.gap !== 'unclassified occurrence') throw new Error('Unexpected occurrence gap kind');
      const record = exact(gap.id);
      if (!record.startsWith('ui_observation:') &&
          !record.startsWith('interaction_occurrence:')) {
        throw new Error('Unexpected occurrence gap record');
      }
      found.push(record);
    }
    if (found.length > total) throw new Error('Scoped occurrence gaps exceeded total');
    next = page.more?.gaps ?? null;
    if (next && (!Number.isInteger(next.from) || next.from !== found.length ||
        next.total !== total || !STAMP.test(next.list ?? '') || !page.gaps.length)) {
      throw new Error('Malformed occurrence-gap continuation');
    }
    if (!initialStamp && next) initialStamp = next.list;
  } while (next);
  if (found.length !== total || unique(found).length !== total) {
    throw new Error('Scoped occurrence-gap pages are incomplete');
  }
  // A same-count replacement during relation reads still needs a new run.
  return { ids: found, number: total, firstPageStamp: initialStamp };
}

function byField(records, field) {
  const grouped = new Map();
  for (const row of records) {
    const key = exact(row[field]);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }
  return grouped;
}

/**
 * This only prioritizes work. A candidate is never treated as a certain link.
 * Captured-in edges establish the existence of a reference, not verified bytes.
 */
export function classifyOccurrence(record, facts) {
  const row = facts.occurrences.get(record);
  if (!row) return { record, reasonCode: 'record_missing',
    reason: 'The gap names an occurrence that no longer exists.' };
  const kind = record.startsWith('ui_observation:') ? 'ui' : 'network';
  const captures = facts.captures.get(record) ?? [];
  const edges = facts.edges.get(record) ?? [];
  const eligible = edges.filter((edge) => {
    const target = exact(edge.out);
    if (kind === 'network') return target.startsWith('operation:') || target.startsWith('event:');
    return target.startsWith('component:') ||
      (target.startsWith('ui_state:') &&
       facts.states.has(target) &&
       id(facts.states.get(target).parent).startsWith('screen:'));
  });
  const claimIds = unique(eligible.flatMap((edge) =>
    (facts.coverage.get(exact(edge.id, 'instance_of')) ?? []).map((cover) => exact(cover.in, 'claim'))));
  const claims = claimIds.map((claimId) => facts.claims.get(claimId)).filter(Boolean);
  const accepted = claims.filter((claim) => ['active', 'disputed'].includes(claim.standing));
  const candidates = claims.filter((claim) => claim.standing === 'candidate');
  const candidateIds = unique(candidates.map((claim) => exact(claim.id, 'claim')));
  const direct = candidateIds.filter((claimId) =>
    (facts.support.get(claimId) ?? []).some((support) => id(support.out) === record));
  const base = { record, kind, captureCount: captures.length,
    classificationCount: edges.length, eligibleClassificationCount: eligible.length,
    candidateClaimIds: candidateIds, acceptedClaimIds: unique(accepted.map((c) => exact(c.id, 'claim'))) };
  if (!captures.length) return { ...base, reasonCode: 'capture_missing',
    reason: 'No captured artifact references this occurrence; first recover its source evidence.' };
  if (eligible.some((edge) => !(facts.coverage.get(exact(edge.id, 'instance_of')) ?? []).length)) {
    return { ...base, reasonCode: 'uncovered_link_inconsistent',
      reason: 'An eligible import link has no covering claim but the scoped gap still exists; reconcile the view or context.' };
  }
  if (accepted.length) return { ...base, reasonCode: 'accepted_link_not_certain',
    reason: 'A covering claim is active or disputed but is not certain for this scoped view; inspect its applicability and context.' };
  if (candidateIds.length && direct.length !== candidateIds.length) {
    return { ...base, reasonCode: 'candidate_support_incomplete',
      reason: 'At least one candidate classification does not directly cite this occurrence; inspect its support before review.' };
  }
  if (candidateIds.length) {
    const presence = kind === 'ui' && candidates.every((claim) =>
      /^claim:map_presence_[a-f0-9]{24}$/.test(id(claim.id)) &&
      claim.source === 'app_explorer' && claim.basis === 'observed');
    return { ...base, reasonCode: presence ? 'presence_review_pending' : 'specialist_review_pending',
      reason: presence ?
        'An independent reviewer can inspect the captured mapper presence claim and accept or decline it.' :
        'A candidate classification exists, but the narrow mapper presence reviewer does not cover this claim.' };
  }
  if (eligible.length) return { ...base, reasonCode: 'classification_claim_inactive',
    reason: 'An eligible relation has no candidate or certain claim; inspect withdrawn, superseded, or missing coverage.' };
  if (kind === 'ui') return { ...base,
    reasonCode: edges.length ? 'screen_level_classification_missing' : 'ui_classification_missing',
    reason: edges.length ?
      'Existing links do not identify a component or state with a screen parent; verify a screen-level match.' :
      'No semantic instance link identifies what this captured page shows.' };
  if (row.origin === 'unknown') return { ...base, reasonCode: 'network_origin_unverified',
    reason: 'The request origin is unknown; establish ordinary-use provenance before classifying it.' };
  if (!row.endpoint) return { ...base, reasonCode: 'network_endpoint_unresolved',
    reason: 'The request lacks an endpoint match; inspect captured request evidence and endpoint placement.' };
  return { ...base, reasonCode: 'operation_or_event_unverified',
    reason: 'The endpoint alone cannot identify the operation or event; inspect request and response evidence.' };
}

async function factBatch(config, ids) {
  const list = ids.join(',');
  const application = 'application:' + config.applicationId;
  const [ui, network, links, captures] = await sql(config, [
    'SELECT id, application FROM ui_observation WHERE id IN [' + list + '] LIMIT ' + (ids.length + 1),
    'SELECT id, application, kind, origin, endpoint FROM interaction_occurrence WHERE id IN [' + list + '] LIMIT ' + (ids.length + 1),
    'SELECT id, in, out FROM instance_of WHERE in IN [' + list + '] LIMIT ' + (MAX_RELATED + 1),
    'SELECT in, out FROM captured_in WHERE in IN [' + list + '] LIMIT ' + (MAX_RELATED + 1),
  ]);
  const occurrenceRows = [...rows(ui), ...rows(network)];
  for (const item of occurrenceRows) {
    if (exact(item.application, 'application') !== application ||
        !ids.includes(exact(item.id))) throw new Error('Occurrence escaped its application');
  }
  const edges = rows(links), captured = rows(captures);
  const targets = unique(edges.map((edge) => exact(edge.out)));
  const stateIds = targets.filter((target) => target.startsWith('ui_state:'));
  const edgeIds = edges.map((edge) => exact(edge.id, 'instance_of'));
  const [states, covers] = await sql(config, [
    stateIds.length ? 'SELECT id, parent FROM ui_state WHERE id IN [' + stateIds.join(',') +
      '] LIMIT ' + (stateIds.length + 1) : 'RETURN []',
    edgeIds.length ? 'SELECT in, out FROM covers WHERE out IN [' + edgeIds.join(',') +
      '] LIMIT ' + (MAX_RELATED + 1) : 'RETURN []',
  ]);
  const coverage = rows(covers);
  const claimIds = unique(coverage.map((cover) => exact(cover.in, 'claim')));
  const [claims, support] = await sql(config, [
    claimIds.length ? 'SELECT id, standing, basis, source FROM claim WHERE id IN [' +
      claimIds.join(',') + '] LIMIT ' + (claimIds.length + 1) : 'RETURN []',
    claimIds.length ? 'SELECT in, out FROM supported_by WHERE in IN [' +
      claimIds.join(',') + '] LIMIT ' + (MAX_RELATED + 1) : 'RETURN []',
  ]);
  return {
    occurrences: new Map(occurrenceRows.map((row) => [exact(row.id), row])),
    captures: byField(captured, 'in'),
    edges: byField(edges, 'in'),
    states: new Map(rows(states).map((row) => [exact(row.id, 'ui_state'), row])),
    coverage: byField(coverage, 'out'),
    claims: new Map(rows(claims).map((row) => [exact(row.id, 'claim'), row])),
    support: byField(rows(support), 'in'),
  };
}

/** Read-only, exact per-record blockers for the scoped occurrence gaps. */
export async function readOccurrenceBlockers(rawConfig) {
  const config = configFor(rawConfig);
  const gap = await gapIds(config);
  const blockers = [];
  for (let offset = 0; offset < gap.ids.length; offset += BATCH_SIZE) {
    const batch = gap.ids.slice(offset, offset + BATCH_SIZE);
    const facts = await factBatch(config, batch);
    blockers.push(...batch.map((record) => classifyOccurrence(record, facts)));
  }
  const afterRead = await gapIds(config);
  if (afterRead.number !== gap.number ||
      afterRead.ids.some((record, index) => record !== gap.ids[index])) {
    throw new Error('Scoped occurrence gaps changed during diagnosis; retry the read');
  }
  const byReason = Object.entries(blockers.reduce((all, blocker) => {
    all[blocker.reasonCode] = (all[blocker.reasonCode] ?? 0) + 1; return all;
  }, {})).sort(([a], [b]) => a.localeCompare(b))
    .map(([reasonCode, count]) => ({ reasonCode, count }));
  return { number: gap.number, scannedComplete: blockers.length === gap.number,
    byReason, blockers,
    note: 'Read-only diagnosis. Candidate classifications require independent artifact review; no claim was accepted.' };
}
