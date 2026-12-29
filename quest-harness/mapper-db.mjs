import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";

const ID = /^[a-z][a-z0-9_]{0,79}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const RECOGNITION_NOTE = "Captured view; durable state and complete behavior not verified.";

function required(value, label, max = 240) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${label} must be nonempty text of at most ${max} characters`);
  }
  return value;
}

function identifier(value, label) {
  if (!ID.test(value ?? "")) throw new Error(`${label} must be a simple record identifier`);
  return value;
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function quoted(value) {
  // JSON strings are SurrealQL string literals. Record IDs are validated separately.
  return JSON.stringify(value);
}

function recordId(table, id) {
  return `${table}:${identifier(id, table)}`;
}

function configFor(config) {
  const url = new URL(config.url ?? config.surrealUrl ?? "http://127.0.0.1:8000");
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("SurrealDB URL must use HTTP(S)");
  const applicationId = identifier(config.applicationId, "applicationId");
  const contextId = identifier(config.contextId, "contextId");
  const scopeId = identifier(config.scopeId, "scopeId");
  const jobId = required(config.jobId, "jobId", 120);
  if (!SOURCE_ID.test(jobId)) throw new Error("jobId has unsupported characters");
  const allowedOrigin = new URL(required(config.allowedOrigin, "allowedOrigin")).origin;
  if (config.source && config.source !== "app_explorer") {
    throw new Error("This browser mapper records only app_explorer evidence");
  }
  return {
    ...config,
    url,
    applicationId,
    contextId,
    scopeId,
    jobId,
    allowedOrigin,
    namespace: required(config.namespace, "namespace", 80),
    database: required(config.database, "database", 80),
    username: required(config.username ?? config.user, "username", 80),
    password: required(config.password, "password", 1024),
    source: config.source ?? "app_explorer",
    author: config.author ?? `quest-mapper/${jobId}`,
    evidenceRoot: path.resolve(required(config.evidenceRoot, "evidenceRoot", 4096)),
    fetchImpl: config.fetchImpl ?? fetch,
  };
}

function validateArgs(config, args) {
  if (!SOURCE_ID.test(args.sourceId ?? "")) throw new Error("sourceId must be stable and use letters, digits, slash, dot, underscore or hyphen");
  if (!SLUG.test(args.stateSlug ?? "")) throw new Error("stateSlug must be a lowercase kebab slug");
  if (!ID.test(args.screenId ?? "")) throw new Error("screenId must be a simple screen record identifier");
  const url = new URL(required(args.url, "url", 4096));
  if (url.origin !== config.allowedOrigin) throw new Error(`Observed URL origin ${url.origin} is outside this job`);
  const capturedAt = new Date(required(args.capturedAt, "capturedAt"));
  if (!Number.isFinite(capturedAt.getTime()) || capturedAt.getTime() > Date.now() + 300_000) {
    throw new Error("capturedAt must be a valid nonfuture timestamp");
  }
  return {
    sourceId: args.sourceId,
    stateSlug: args.stateSlug,
    stateName: required(args.stateName, "stateName", 200),
    screenId: args.screenId,
    url: url.href,
    title: required(args.title, "title", 240),
    capturedAt: capturedAt.toISOString(),
    screenshotPath: required(args.screenshotPath, "screenshotPath", 4096),
    screenshotSha256: args.screenshotSha256,
    snapshotPath: required(args.snapshotPath, "snapshotPath", 4096),
    snapshotSha256: args.snapshotSha256,
  };
}

async function verifiedFile(root, filename, expectedHex) {
  if (!SHA256.test(expectedHex ?? "")) throw new Error("Evidence SHA-256 must be lowercase hex");
  if (!path.isAbsolute(filename)) throw new Error("Evidence path must be absolute");
  const actualRoot = await realpath(root);
  const actualPath = await realpath(filename);
  const relative = path.relative(actualRoot, actualPath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Evidence path is outside the configured evidence root");
  }
  if (!(await stat(actualPath)).isFile()) throw new Error("Evidence path is not a file");
  const bytes = await readFile(actualPath);
  const actual = createHash("sha256").update(bytes).digest();
  const expected = Buffer.from(expectedHex, "hex");
  if (!timingSafeEqual(actual, expected)) throw new Error(`Evidence hash mismatch: ${relative}`);
  return actualPath;
}

async function verifyCaptureManifest(config, args) {
  if (!config.requireManifest) return;
  const manifestPath = path.join(path.dirname(args.screenshotPath), `${args.sourceId}.json`);
  const root = await realpath(config.evidenceRoot);
  const file = await realpath(manifestPath);
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Capture manifest is outside the evidence root");
  }
  if (path.dirname(file) !== path.dirname(args.screenshotPath) ||
      path.dirname(file) !== path.dirname(args.snapshotPath)) {
    throw new Error("Capture manifest is not beside both evidence files");
  }
  const manifest = JSON.parse(await readFile(file, "utf8"));
  const expected = {
    sourceId: args.sourceId, url: args.url, title: args.title,
    capturedAt: args.capturedAt, screenshotPath: args.screenshotPath,
    screenshotSha256: args.screenshotSha256, snapshotPath: args.snapshotPath,
    snapshotSha256: args.snapshotSha256,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (manifest[key] !== value) throw new Error(`Capture manifest ${key} does not match the observation`);
  }
}

async function sql(config, statement) {
  const endpoint = new URL("sql", config.url.href.endsWith("/") ? config.url : `${config.url.href}/`);
  const response = await config.fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString("base64")}`,
      "Surreal-NS": config.namespace,
      "Surreal-DB": config.database,
      Accept: "application/json",
      "Content-Type": "text/plain",
    },
    body: statement,
  });
  if (!response.ok) throw new Error(`SurrealDB HTTP ${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error("SurrealDB returned a non-statement response");
  const failed = rows.filter((row) => row.status !== "OK");
  if (failed.length) {
    throw new Error(`SurrealDB rejected the batch: ${failed.map((row) => row.detail ?? row.result ?? row.status).join("; ")}`);
  }
  return rows.map((row) => row.result);
}

function first(result) {
  return Array.isArray(result) ? result[0] : result;
}

function idText(value) {
  if (typeof value === "string") return value;
  if (value?.tb && value?.id !== undefined) return `${value.tb}:${value.id}`;
  return value?.id !== undefined ? idText(value.id) : String(value);
}

function safeLabel(value, max = 180) {
  if (typeof value !== "string") return "";
  return value
    .replace(/https?:\/\/[^\s)"']+/gi, (match) => {
      try { const url = new URL(match); return `${url.origin}/[path]`; } catch { return "[url]"; }
    })
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, "[phone]")
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, "[token]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[long value]")
    .slice(0, max);
}

/** A bounded read for the mapping child, with no raw artifacts or personal fields. */
export async function readMapContext(rawConfig) {
  const config = configFor(rawConfig);
  const application = recordId("application", config.applicationId);
  const scope = recordId("mapping_scope", config.scopeId);
  const [screenRows, stateRows, caseRows, gapResult, coverRows] = await sql(config, [
    `SELECT id, slug FROM screen WHERE application = ${application} ORDER BY key LIMIT 51`,
    `SELECT id, parent, slug FROM ui_state WHERE application = ${application} ORDER BY key LIMIT 101`,
    `SELECT id, source_id, area, status FROM coverage_case WHERE application = ${application} AND scope = ${scope} ORDER BY source_id LIMIT 101`,
    `RETURN fn::list_mapping_gaps(${application}, NONE, { scope: ${scope}, parts: ["gaps"], records: 20 })`,
    // A row in screen/ui_state is only a proposed definition until an active
    // claim covers its existence. This read is deliberately bounded like the
    // definitions above; truncated matches remain unknown, never accepted.
    `SELECT out, values, in.standing AS standing FROM covers WHERE ` +
      `out IN (SELECT VALUE id FROM screen WHERE application = ${application} ORDER BY key LIMIT 51) ` +
      `OR out IN (SELECT VALUE id FROM ui_state WHERE application = ${application} ORDER BY key LIMIT 101) LIMIT 1501`,
  ].join(";\n") + ";");
  const rows = (value) => Array.isArray(value) ? value : [];
  const gaps = gapResult?.gaps;
  const coverage = new Map();
  const acceptedStandings = new Set(["active", "candidate", "disputed", "superseded", "withdrawn"]);
  for (const row of rows(coverRows).slice(0, 1500)) {
    if (row.values !== "all" && !(Array.isArray(row.values) && row.values.includes("existence"))) continue;
    const standing = Array.isArray(row.standing) ? row.standing[0] : row.standing;
    if (!acceptedStandings.has(standing)) continue;
    const id = idText(row.out);
    if (!coverage.has(id)) coverage.set(id, new Set());
    coverage.get(id).add(standing);
  }
  const coveragesTruncated = rows(coverRows).length > 1500;
  const standingFor = (id) => {
    const seen = coverage.get(idText(id));
    for (const standing of ["active", "disputed", "candidate", "superseded", "withdrawn"]) {
      if (seen?.has(standing)) return standing;
    }
    return coveragesTruncated ? "unknown" : "unclaimed";
  };
  return {
    application,
    scope,
    screens: rows(screenRows).slice(0, 50).map((item) => ({
      id: safeLabel(idText(item.id), 120), slug: safeLabel(item.slug, 80),
      definitionStanding: standingFor(item.id),
    })),
    states: rows(stateRows).slice(0, 100).map((item) => ({
      id: safeLabel(idText(item.id), 120), parent: safeLabel(idText(item.parent), 120), slug: safeLabel(item.slug, 80),
      definitionStanding: standingFor(item.id),
    })),
    coverageCases: rows(caseRows).slice(0, 100).map((item) => ({
      id: safeLabel(idText(item.id), 120), sourceId: safeLabel(item.source_id, 120), area: safeLabel(item.area, 80),
      status: safeLabel(item.status, 40),
    })),
    gaps: {
      number: typeof gapResult?.number === "number" ? gapResult.number : null,
      sample: rows(gaps).slice(0, 20).map((item) => ({
        kind: safeLabel(item.gap, 80), id: safeLabel(idText(item.id), 120),
        wouldCloseIt: safeLabel(item.would_close_it),
      })),
    },
    more: {
      screens: rows(screenRows).length > 50,
      states: rows(stateRows).length > 100,
      coverageCases: rows(caseRows).length > 100,
      gaps: Boolean(gapResult?.more?.gaps),
      definitionClaims: coveragesTruncated,
    },
  };
}

async function existingRecords(config, refs, args) {
  const [application, context, scope, screen, sameState, observation, screenshot, snapshot, imageLink, textLink, session] = await sql(config, [
    `SELECT id FROM ${refs.application}`,
    `SELECT id, application FROM ${refs.context}`,
    `SELECT id, application FROM ${refs.scope}`,
    `SELECT id, application FROM ${refs.screen}`,
    `SELECT id, parent, slug, recognition_note, revision FROM ui_state WHERE parent = ${refs.screen} AND slug = ${quoted(args.stateSlug)}`,
    `SELECT id, source_id, context, address_shown, observed_at FROM ${refs.observation}`,
    `SELECT id, reference, sha256 FROM ${refs.screenshot}`,
    `SELECT id, reference, sha256 FROM ${refs.snapshot}`,
    `SELECT in, out FROM captured_in:map_${refs.short}_screenshot`,
    `SELECT in, out FROM captured_in:map_${refs.short}_snapshot`,
    `SELECT application, source_id, context FROM ${refs.session}`,
  ].join(";\n") + ";");
  if (!first(application)) throw new Error(`Missing ${refs.application}`);
  for (const [name, row] of [["context", first(context)], ["scope", first(scope)], ["screen", first(screen)]]) {
    if (!row || idText(row.application) !== refs.application) throw new Error(`Missing or foreign ${name} for this mapping job`);
  }
  if (sameState.length > 1) throw new Error("Ambiguous existing state key");
  const state = first(sameState);
  if (state && !/^ui_state:[a-zA-Z0-9_:-]+$/.test(idText(state.id))) {
    throw new Error("Existing state has an unsupported record ID; resolve it before importing");
  }
  const prior = first(observation);
  const existingSession = first(session);
  if (existingSession && (idText(existingSession.application) !== refs.application || existingSession.source_id !== config.jobId || idText(existingSession.context) !== refs.context)) {
    throw new Error("jobId already identifies a different exploration session");
  }
  if (prior && (prior.source_id !== refs.dbSourceId || idText(prior.context) !== refs.context || prior.address_shown !== args.url)) {
    throw new Error("sourceId already identifies a different observation");
  }
  if (prior?.observed_at && new Date(prior.observed_at).getTime() !== new Date(args.capturedAt).getTime()) {
    throw new Error("sourceId already has a different capture time");
  }
  for (const [kind, row, filename, expectedSha] of [
    ["screenshot", first(screenshot), args.screenshotPath, args.screenshotSha256],
    ["snapshot", first(snapshot), args.snapshotPath, args.snapshotSha256],
  ]) {
    if (row && row.reference !== filename) throw new Error(`${kind} ID already points to different evidence`);
    if (row?.sha256 && row.sha256 !== expectedSha) {
      throw new Error(`${kind} ID already has a different evidence SHA-256`);
    }
  }
  if (prior) {
    for (const [kind, link, artifact] of [["screenshot", first(imageLink), refs.screenshot], ["snapshot", first(textLink), refs.snapshot]]) {
      if (!link || idText(link.in) !== refs.observation || idText(link.out) !== artifact) {
        throw new Error(`sourceId has a different ${kind} capture; use a new sourceId`);
      }
    }
  }
  return { stateId: state ? idText(state.id) : refs.newState, stateExists: Boolean(state),
    fixedNoteMatches: Boolean(state && state.recognition_note === RECOGNITION_NOTE &&
      state.revision === 1) };
}

/** The SQL is built only from validated IDs and quoted captured metadata. */
export function buildPresenceSql(config, args, refs, stateExists, fixedNoteMatches = false) {
  const artifact = (kind, filename, sha256) => {
    const id = refs[kind];
    return `INSERT IGNORE INTO artifact { id: ${id}, application: ${refs.application}, source: ${quoted(config.source)}, artifact_type: "interface recording", name: ${quoted(`${args.stateName} ${kind}`)}, reference: ${quoted(filename)}, sha256: ${quoted(sha256)}, created_at: d${quoted(args.capturedAt)}, availability: "available" };`;
  };
  const state = stateExists ? "" : `INSERT IGNORE INTO ui_state { id: ${refs.state}, parent: ${refs.screen}, slug: ${quoted(args.stateSlug)}, name: ${quoted(args.stateName)}, recognition_note: ${quoted(RECOGNITION_NOTE)} };`;
  return [
    "BEGIN;",
    `UPDATE ONLY ${refs.application} SET turn += 1 RETURN NONE;`,
    `INSERT IGNORE INTO exploration_session { id: ${refs.session}, application: ${refs.application}, source: ${quoted(config.source)}, source_id: ${quoted(config.jobId)}, context: ${refs.context} };`,
    artifact("screenshot", args.screenshotPath, args.screenshotSha256),
    artifact("snapshot", args.snapshotPath, args.snapshotSha256),
    // Legacy artifacts may predate the digest field. Bytes were verified above;
    // backfill only a missing digest, never overwrite an existing one.
    `UPDATE ONLY ${refs.screenshot} SET sha256 = ${quoted(args.screenshotSha256)} WHERE sha256 = NONE RETURN NONE;`,
    `UPDATE ONLY ${refs.snapshot} SET sha256 = ${quoted(args.snapshotSha256)} WHERE sha256 = NONE RETURN NONE;`,
    state,
    // Only claim the existing note if its recorded value still matches the fixed
    // mapper note at commit time. A modified note needs independent support.
    stateExists && fixedNoteMatches ? `LET $sameNote = SELECT id FROM ${refs.state} WHERE recognition_note = ${quoted(RECOGNITION_NOTE)} AND revision = 1;` : "",
    stateExists && fixedNoteMatches ? `IF $sameNote.len() != 1 { THROW "Existing state recognition note changed before capture" };` : "",
    `INSERT IGNORE INTO ui_observation { id: ${refs.observation}, context: ${refs.context}, source: ${quoted(config.source)}, source_id: ${quoted(refs.dbSourceId)}, session: ${refs.session}, title: ${quoted(args.title)}, address_shown: ${quoted(args.url)}, observed_at: d${quoted(args.capturedAt)} };`,
    `INSERT RELATION IGNORE INTO captured_in { id: captured_in:map_${refs.short}_screenshot, in: ${refs.observation}, out: ${refs.screenshot}, position: "screenshot" };`,
    `INSERT RELATION IGNORE INTO captured_in { id: captured_in:map_${refs.short}_snapshot, in: ${refs.observation}, out: ${refs.snapshot}, position: "accessibility snapshot" };`,
    `INSERT RELATION IGNORE INTO instance_of { id: ${refs.instance}, in: ${refs.observation}, out: ${refs.state}, matched_by: "Candidate classification from captured interface" };`,
    `INSERT IGNORE INTO claim { id: ${refs.claim}, application: ${refs.application}, basis: "observed", source: ${quoted(config.source)}, author: ${quoted(config.author)} };`,
    `INSERT RELATION IGNORE INTO covers { id: covers:map_${refs.short}_state, in: ${refs.claim}, out: ${refs.state}, values: ${stateExists && !fixedNoteMatches ? '["existence"]' : '["existence", "recognition_note"]'} };`,
    `INSERT RELATION IGNORE INTO covers { id: covers:map_${refs.short}_classification, in: ${refs.claim}, out: ${refs.instance}, values: ["existence"] };`,
    `INSERT RELATION IGNORE INTO supported_by { id: supported_by:map_${refs.short}, in: ${refs.claim}, out: ${refs.observation}, added_by: ${quoted(config.author)} };`,
    "COMMIT;",
  ].filter(Boolean).join("\n");
}

/** Save a single observed view; neither a presence nor classification candidate is auto-accepted. */
export async function recordMapPresence(rawConfig, rawArgs) {
  const config = configFor(rawConfig);
  const args = validateArgs(config, rawArgs);
  const [screenshotPath, snapshotPath] = await Promise.all([
    verifiedFile(config.evidenceRoot, args.screenshotPath, args.screenshotSha256),
    verifiedFile(config.evidenceRoot, args.snapshotPath, args.snapshotSha256),
  ]);
  args.screenshotPath = screenshotPath;
  args.snapshotPath = snapshotPath;
  await verifyCaptureManifest(config, args);
  const short = digest(`${config.applicationId}/${config.source}/${config.jobId}/${args.sourceId}`);
  const refs = {
    short,
    application: recordId("application", config.applicationId),
    context: recordId("observation_context", config.contextId),
    scope: recordId("mapping_scope", config.scopeId),
    screen: recordId("screen", args.screenId),
    session: `exploration_session:map_${digest(`${config.applicationId}/${config.source}/${config.jobId}`)}`,
    observation: `ui_observation:map_${short}`,
    newState: `ui_state:map_${digest(`${config.applicationId}/${args.screenId}/${args.stateSlug}`)}`,
    screenshot: `artifact:map_${digest(`${config.applicationId}/${screenshotPath}`)}`,
    snapshot: `artifact:map_${digest(`${config.applicationId}/${snapshotPath}`)}`,
    instance: `instance_of:map_${short}`,
    claim: `claim:map_presence_${short}`,
    dbSourceId: `${config.jobId}/${args.sourceId}`,
  };
  const prior = await existingRecords(config, refs, args);
  refs.state = prior.stateId;
  const batch = buildPresenceSql(config, args, refs, prior.stateExists, prior.fixedNoteMatches);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await sql(config, batch);
      break;
    } catch (error) {
      if (!/can be retried/i.test(error.message) || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  const [checkMap, gaps, claim] = await sql(config, [
    `RETURN fn::check_map(NONE, { scope: ${refs.scope} })`,
    `RETURN fn::list_mapping_gaps(${refs.application}, NONE, { scope: ${refs.scope} })`,
    `SELECT id, standing FROM ${refs.claim}`,
  ].join(";\n") + ";");
  return {
    sourceId: refs.dbSourceId,
    observation: refs.observation,
    state: refs.state,
    claim: refs.claim,
    standing: first(claim)?.standing ?? "candidate",
    artifacts: [refs.screenshot, refs.snapshot],
    evidence: [screenshotPath, snapshotPath],
    checkMap: first(checkMap)?.number ?? null,
    openGaps: first(gaps)?.number ?? null,
  };
}

/** Install only on a mapper conversation, never on the coordinator. */
export function createMapperExtension(config) {
  const validated = configFor(config);
  const readContext = defineTool({
    name: "read_map_context",
    description: "Read bounded Quest screens, states, coverage cases and open gaps for this mapping job. Use before naming a state or choosing the next case; no raw evidence or account values are returned.",
    replay: "safe",
    parameters: obj({}),
    execute: async () => ({
      output: [{ type: "text", text: JSON.stringify(await readMapContext(validated)) }],
    }),
  });
  const record = defineTool({
    name: "record_map_presence",
    description: "Verify captured UI evidence and write a candidate state/observation with provenance to Quest SurrealDB. This does not establish behavior or accept a claim.",
    replay: "safe",
    parameters: obj({
      sourceId: str(),
      url: str(),
      title: str(),
      capturedAt: str(),
      screenshotPath: str(),
      screenshotSha256: str(),
      snapshotPath: str(),
      snapshotSha256: str(),
      stateSlug: str(),
      stateName: str(),
      screenId: str(),
    }),
    execute: async (args) => ({
      output: [{ type: "text", text: JSON.stringify(await recordMapPresence(validated, args)) }],
    }),
  });
  return defineExtension({ name: "quest-mapper-db", tools: [readContext, record] });
}
