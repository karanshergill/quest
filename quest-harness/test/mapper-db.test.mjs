import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildPresenceSql, readMapContext, recordMapPresence, confirmMapIdle } from "../mapper-db.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "quest-mapper-"));
  const evidenceRoot = path.join(dir, "evidence");
  await mkdir(evidenceRoot);
  const screenshotPath = path.join(evidenceRoot, "view.png");
  const snapshotPath = path.join(evidenceRoot, "view.txt");
  await writeFile(screenshotPath, "fixture screenshot");
  await writeFile(snapshotPath, "fixture accessibility tree");
  return {
    dir,
    config: {
      url: "http://127.0.0.1:8000",
      namespace: "quest",
      database: "fixture",
      username: "root",
      password: "fixture-only",
      applicationId: "app",
      contextId: "fixture",
      scopeId: "fixture",
      jobId: "job-1",
      evidenceRoot,
      allowedOrigin: "https://example.invalid",
    },
    args: {
      sourceId: "view-1",
      url: "https://example.invalid/explore",
      title: "Explore",
      capturedAt: new Date().toISOString(),
      screenshotPath,
      screenshotSha256: sha("fixture screenshot"),
      snapshotPath,
      snapshotSha256: sha("fixture accessibility tree"),
      stateSlug: "explore-project",
      stateName: "Project listing",
      screenId: "explore",
    },
  };
}

test("rejects changed or out-of-root evidence before a database write", async () => {
  const { dir, config, args } = await fixture();
  let calls = 0;
  config.fetchImpl = () => { calls++; throw new Error("unexpected database call"); };
  await assert.rejects(recordMapPresence(config, { ...args, screenshotSha256: "0".repeat(64) }), /hash mismatch/);
  const outside = path.join(dir, "outside.png");
  await writeFile(outside, "outside");
  await assert.rejects(recordMapPresence(config, { ...args, screenshotPath: outside, screenshotSha256: sha("outside") }), /outside the configured evidence root/);
  assert.equal(calls, 0);
});

test("required capture manifest must agree with observed metadata before a database write", async () => {
  const { config, args } = await fixture();
  config.requireManifest = true;
  const manifest = path.join(config.evidenceRoot, `${args.sourceId}.json`);
  await writeFile(manifest, JSON.stringify({
    sourceId: args.sourceId, url: args.url, title: "Wrong title", capturedAt: args.capturedAt,
    screenshotPath: args.screenshotPath, screenshotSha256: args.screenshotSha256,
    snapshotPath: args.snapshotPath, snapshotSha256: args.snapshotSha256,
  }));
  let calls = 0;
  config.fetchImpl = () => { calls++; throw new Error("unexpected database call"); };
  await assert.rejects(recordMapPresence(config, args), /manifest title does not match/);
  assert.equal(calls, 0);
});

test("writes one candidate with evidence links and returns verification summaries", async () => {
  const { config, args } = await fixture();
  const bodies = [];
  config.fetchImpl = async (_url, options) => {
    bodies.push(options.body);
    const result = bodies.length === 1
      ? [
          [{ id: "application:app" }],
          [{ id: "observation_context:fixture", application: "application:app" }],
          [{ id: "mapping_scope:fixture", application: "application:app" }],
          [{ id: "screen:explore", application: "application:app" }],
          [], [], [], [], [], [], [],
        ]
      : bodies.length === 2 ? [[]] : [{ number: 0 }, { number: 7 }, [{ standing: "candidate" }]];
    return { ok: true, json: async () => result.map((item) => ({ status: "OK", result: item })) };
  };
  const result = await recordMapPresence(config, args);
  assert.equal(result.standing, "candidate");
  assert.equal(result.checkMap, 0);
  assert.equal(result.openGaps, 7);
  assert.match(bodies[1], /BEGIN;\nUPDATE ONLY application:app SET turn \+= 1/);
  assert.match(bodies[1], /INSERT RELATION IGNORE INTO captured_in/);
  assert.match(bodies[1], /INSERT RELATION IGNORE INTO supported_by/);
  assert.match(bodies[1], new RegExp(`sha256: "${args.screenshotSha256}"`));
  assert.match(bodies[1], new RegExp(`sha256: "${args.snapshotSha256}"`));
  assert.doesNotMatch(bodies[1], /standing_change|standing: "active"/);
});

test("a replay reuses the same records and does not overwrite an existing state", async () => {
  const { config, args } = await fixture();
  let saved;
  let tampered = false;
  const batches = [];
  config.fetchImpl = async (_url, options) => {
    const body = options.body;
    let results;
    if (body.startsWith("SELECT id FROM application:")) {
      results = [
        [{ id: "application:app" }],
        [{ id: "observation_context:fixture", application: "application:app" }],
        [{ id: "mapping_scope:fixture", application: "application:app" }],
        [{ id: "screen:explore", application: "application:app" }],
        saved ? [{ id: saved.state, parent: "screen:explore", slug: args.stateSlug }] : [],
        saved ? [{ id: saved.observation, source_id: saved.sourceId, context: "observation_context:fixture", address_shown: args.url }] : [],
        saved ? [{ id: saved.artifacts[0], reference: args.screenshotPath,
          sha256: tampered ? "0".repeat(64) : args.screenshotSha256 }] : [],
        saved ? [{ id: saved.artifacts[1], reference: args.snapshotPath, sha256: args.snapshotSha256 }] : [],
        saved ? [{ in: saved.observation, out: saved.artifacts[0] }] : [],
        saved ? [{ in: saved.observation, out: saved.artifacts[1] }] : [],
        saved ? [{ application: "application:app", source_id: config.jobId, context: "observation_context:fixture" }] : [],
      ];
    } else if (body.startsWith("BEGIN;")) {
      batches.push(body);
      results = [[]];
    } else {
      results = [{ number: 0 }, { number: 7 }, [{ standing: "candidate" }]];
    }
    return { ok: true, json: async () => results.map((result) => ({ status: "OK", result })) };
  };
  saved = await recordMapPresence(config, args);
  const repeated = await recordMapPresence(config, args);
  assert.deepEqual(repeated, saved);
  assert.equal(batches.length, 2);
  assert.doesNotMatch(batches[1], /INSERT IGNORE INTO ui_state/);
  assert.match(batches[1], /INSERT IGNORE INTO ui_observation/);
  assert.match(batches[1], /WHERE sha256 = NONE RETURN NONE/);
  tampered = true;
  await assert.rejects(recordMapPresence(config, args), /different evidence SHA-256/);
  assert.equal(batches.length, 2, "a changed stored digest must be rejected before a write");
});

test("recapture claims the fixed state note only when its stored value matches", async () => {
  const { config, args } = await fixture();
  const refs = {
    application: "application:app", context: "observation_context:fixture",
    session: "exploration_session:map_job", screenshot: "artifact:map_image",
    snapshot: "artifact:map_tree", state: "ui_state:map_state",
    screen: "screen:explore", observation: "ui_observation:map_observation",
    instance: "instance_of:map_classification", claim: "claim:map_presence_observation",
    short: "observation", dbSourceId: "job-1/view-1",
  };
  const writer = { ...config, source: "app_explorer", author: "quest-mapper/job-1" };
  const matching = buildPresenceSql(writer, args, refs, true, true);
  assert.match(matching, /LET \$sameNote = SELECT id FROM ui_state:map_state WHERE recognition_note = .* AND revision = 1;/);
  assert.match(matching, /IF \$sameNote\.len\(\) != 1 \{ THROW /);
  assert.match(matching, /values: \["existence", "recognition_note"\]/);
  const changed = buildPresenceSql(writer, args, refs, true, false);
  assert.doesNotMatch(changed, /recognition_note/);
  assert.match(changed, /values: \["existence"\]/);
});

test("read context is bounded and redacts personal labels", async () => {
  const { config } = await fixture();
  let query;
  config.fetchImpl = async (_url, options) => {
    query = options.body;
    const results = [
      Array.from({ length: 51 }, (_, i) => ({ id: `screen:s${i}`, slug: `s${i}`, name: i === 0 ? "For alice@example.com" : `Screen ${i}` })),
      [{ id: "ui_state:s1", parent: "screen:s1", slug: "default", name: "Call +1 415 555 0123" }],
      [{ id: "coverage_case:c1", source_id: "case-1", area: "explore", label: "alice@example.com", status: "unvisited", reason: "" }],
      { number: 3, gaps: [{ gap: "untried controls", id: "screen:s1", record: "alice@example.com", would_close_it: "Try controls" }] },
      [],
    ];
    return { ok: true, json: async () => results.map((result) => ({ status: "OK", result })) };
  };
  const context = await readMapContext(config);
  assert.equal(context.screens.length, 50);
  assert.equal(context.more.screens, true);
  assert.equal(context.gaps.number, 3);
  assert.equal(context.gaps.sample.length, 1);
  assert.equal("name" in context.screens[0], false);
  assert.equal("label" in context.coverageCases[0], false);
  assert.equal("record" in context.gaps.sample[0], false);
  assert.doesNotMatch(JSON.stringify(context), /alice@example\.com|415 555 0123/);
  assert.match(query, /LIMIT 51/);
  assert.match(query, /records: 20/);
  assert.match(query, /in\.standing AS standing FROM covers/);
  assert.doesNotMatch(query, /SELECT \*/);
});

test("labels raw definitions by existence claim standing without accepting candidates", async () => {
  const { config } = await fixture();
  config.fetchImpl = async () => {
    const results = [
      [
        { id: "screen:accepted", slug: "accepted" },
        { id: "screen:unclaimed", slug: "unclaimed" },
      ],
      [
        { id: "ui_state:accepted", parent: "screen:accepted", slug: "accepted" },
        { id: "ui_state:tentative", parent: "screen:accepted", slug: "tentative" },
        { id: "ui_state:withdrawn", parent: "screen:accepted", slug: "withdrawn" },
        { id: "ui_state:other_field", parent: "screen:accepted", slug: "other-field" },
      ],
      [], { number: 0, gaps: [] },
      [
        { out: "screen:accepted", values: ["existence"], standing: "active" },
        { out: "ui_state:accepted", values: "all", standing: "active" },
        { out: "ui_state:tentative", values: ["existence"], standing: "candidate" },
        { out: "ui_state:withdrawn", values: ["existence"], standing: "withdrawn" },
        { out: "ui_state:other_field", values: ["recognition_note"], standing: "active" },
      ],
    ];
    return { ok: true, json: async () => results.map((result) => ({ status: "OK", result })) };
  };
  const context = await readMapContext(config);
  assert.deepEqual(context.screens.map((item) => item.definitionStanding), ["active", "unclaimed"]);
  assert.deepEqual(context.states.map((item) => item.definitionStanding),
    ["active", "candidate", "withdrawn", "unclaimed"]);
  assert.equal(context.more.definitionClaims, false);
});

test("idle confirmation rejects candidate classifications, then persists only verified at-rest fields", async () => {
  const { dir, config } = await fixture();
  config.jobId = "later-review-job";
  const sourceJobId = "original-mapper-job";
  const idleId = "idle-proof";
  const beforeSourceId = "view-before";
  const afterSourceId = "view-after";
  const stateId = "ui_state:map_state";
  const proofDir = path.join(config.evidenceRoot, "job-" + sha(sourceJobId).slice(0, 16));
  await mkdir(proofDir);
  const startTime = Date.now() - 8000;
  const endTime = startTime + 5300;
  const url = "https://example.invalid/explore";
  const image = "unchanged screenshot bytes";
  const snapshot = "- heading Explore";
  async function capture(sourceId, capturedAt) {
    const screenshotPath = path.join(proofDir, sourceId + ".png");
    const snapshotPath = path.join(proofDir, sourceId + ".snapshot.txt");
    await writeFile(screenshotPath, image);
    await writeFile(snapshotPath, snapshot);
    const manifest = { sourceId, url, title: "Explore", capturedAt,
      screenshotPath, screenshotSha256: sha(image),
      snapshotPath, snapshotSha256: sha(snapshot),
      browserBackend: "interceptor", fullUrlSha256: sha(url) };
    const bytes = JSON.stringify(manifest, null, 2) + "\n";
    await writeFile(path.join(proofDir, sourceId + ".json"), bytes);
    return { manifest, hash: sha(bytes) };
  }
  const before = await capture(beforeSourceId, new Date(startTime - 1000).toISOString());
  const after = await capture(afterSourceId, new Date(endTime).toISOString());
  await writeFile(path.join(proofDir, idleId + ".idle-start.png"), image);
  const proof = { sourceJobId, idleId, beforeSourceId, afterSourceId, url,
    startedAt: new Date(startTime).toISOString(), afterCapturedAt: after.manifest.capturedAt,
    unchangedForMs: 5300, requestOpen: false, domMutations: 0, userEvents: 0,
    beforeSnapshotSha256: sha(snapshot), afterSnapshotSha256: sha(snapshot),
    startScreenshotSha256: sha(image), afterScreenshotSha256: sha(image),
    beforeManifestSha256: before.hash, afterManifestSha256: after.hash,
    browserBackend: "interceptor", fullUrlSha256: sha(url) };
  const idleProofPath = path.join(proofDir, idleId + ".idle.json");
  const proofBytes = JSON.stringify(proof, null, 2) + "\n";
  await writeFile(idleProofPath, proofBytes);
  const args = { sourceJobId, idleId, beforeSourceId, afterSourceId, stateId,
    idleProofPath, idleProofSha256: sha(proofBytes) };
  const short = (sourceId) => sha(config.applicationId + "/app_explorer/" + sourceJobId + "/" + sourceId).slice(0, 24);
  const beforeShort = short(beforeSourceId);
  const afterShort = short(afterSourceId);
  const obsIds = ["ui_observation:map_" + beforeShort, "ui_observation:map_" + afterShort];
  const claims = ["claim:map_presence_" + beforeShort, "claim:map_presence_" + afterShort];
  const classes = ["instance_of:map_" + beforeShort, "instance_of:map_" + afterShort];
  const artifactId = (file) => "artifact:map_" + sha(config.applicationId + "/" + file).slice(0, 24);
  const captures = [before.manifest, after.manifest];
  const captureLinks = captures.flatMap((manifest, index) => [
    { in: obsIds[index], out: artifactId(manifest.screenshotPath), position: "screenshot" },
    { in: obsIds[index], out: artifactId(manifest.snapshotPath), position: "accessibility snapshot" },
  ]);
  const artifacts = captures.flatMap((manifest) => [
    { id: artifactId(manifest.screenshotPath), reference: manifest.screenshotPath,
      sha256: manifest.screenshotSha256, availability: "available", source: "app_explorer" },
    { id: artifactId(manifest.snapshotPath), reference: manifest.snapshotPath,
      sha256: manifest.snapshotSha256, availability: "available", source: "app_explorer" },
  ]);
  const session = "exploration_session:map_" + sha("app/app_explorer/" + sourceJobId).slice(0, 24);
  let active = false;
  const writes = [];
  config.fetchImpl = async (_url, options) => {
    const body = options.body;
    let results;
    if (body.startsWith("SELECT id FROM application:")) {
      results = [
        [{ id: "application:app" }],
        [{ id: "observation_context:fixture", application: "application:app" }],
        [{ id: "mapping_scope:fixture", application: "application:app" }],
        [{ id: "ui_state:map_state", application: "application:app" }],
        [{ id: obsIds[0], context: "observation_context:fixture", session,
          source: "app_explorer", source_id: sourceJobId + "/" + beforeSourceId,
          observed_at: before.manifest.capturedAt, address_shown: url }],
        [{ id: obsIds[1], context: "observation_context:fixture", session,
          source: "app_explorer", source_id: sourceJobId + "/" + afterSourceId,
          observed_at: after.manifest.capturedAt, address_shown: url }],
        classes.map((id, index) => ({ id, in: obsIds[index], out: "ui_state:map_state" })),
        claims.map((id, index) => ({ id, application: "application:app",
          standing: active || index === 0 ? "active" : "candidate",
          basis: "observed", source: "app_explorer" })),
        claims.flatMap((id, index) => [
          { in: id, out: classes[index], values: ["existence"] },
          { in: id, out: "ui_state:map_state", values: ["existence"] },
        ]),
        claims.map((id, index) => ({ in: id, out: obsIds[index] })),
        captureLinks, artifacts, [], [],
      ];
    } else if (body.startsWith("BEGIN;")) {
      writes.push(body);
      results = [[]];
    } else {
      results = [
        [{ id: obsIds[1], unchanged_for: "5s300ms", request_open: false, at_rest: true }],
        [{ id: "artifact:proof", reference: idleProofPath, sha256: args.idleProofSha256 }],
        [{ id: "claim:proof", standing: "candidate" }],
      ];
    }
    return { ok: true, json: async () => results.map((result) => ({ status: "OK", result })) };
  };
  try {
    await assert.rejects(confirmMapIdle(config, args), /independently active/);
    assert.equal(writes.length, 0);
    active = true;
    const recorded = await confirmMapIdle(config, args);
    assert.equal(recorded.atRest, true);
    assert.equal(recorded.standing, "candidate");
    assert.equal(writes.length, 1);
    assert.match(writes[0], /unchanged_for = 5300ms, request_open = false/);
    assert.match(writes[0], /standing = 'active'/);
    assert.match(writes[0], /INSERT RELATION IGNORE INTO supported_by/);
    const bad = { ...args, idleProofSha256: "0".repeat(64) };
    await assert.rejects(confirmMapIdle(config, bad), /hash mismatch/);
    assert.equal(writes.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
