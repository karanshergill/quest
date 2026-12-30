import { createHash } from 'node:crypto';
import { readFile, realpath, lstat, mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { renderMapReport, verifyHandoff, REPORT_RENDERER,
  LEGACY_REPORT_RENDERERS } from './map-report.mjs';
import { deriveOfflineControlCoverage } from './offline-control-coverage.mjs';

const FORMAT = 'quest.black-box.review-bundle.v1';
const SHA = /^[a-f0-9]{64}$/;
const RECORD = /^[a-z_][a-z0-9_]*:[A-Za-z0-9_]+$/;
const MAX_HANDOFF = 20 * 1024 * 1024;
const MAX_ASSET = 16 * 1024 * 1024;
const MAX_ASSETS = 6500;
const MAX_TOTAL_ASSETS = 256 * 1024 * 1024;
const MAX_JSON = 380 * 1024 * 1024;
const MAX_BUNDLE = 300 * 1024 * 1024;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fail = (message) => { throw new Error(message); };

function relativeName(value) {
  if (typeof value !== 'string' || !value || path.posix.isAbsolute(value) ||
      value.includes('\\') || value.split('/').some((part) =>
        !/^[A-Za-z0-9._-]{1,160}$/.test(part) || part === '.' || part === '..' || part.includes('@'))) {
    fail('Unsafe or missing evidence relative path');
  }
  return value;
}

function unique(items, key, name) {
  const seen = new Set();
  for (const item of items) {
    const value = key(item);
    if (seen.has(value)) fail(`Duplicate ${name}`);
    seen.add(value);
  }
}

function evidenceIndex(handoff) {
  verifyHandoff(handoff);
  if (handoff.audit?.evidenceReferencesComplete !== true) {
    fail('Evidence references are incomplete; repair the handoff before bundling');
  }
  const artifacts = handoff.artifacts;
  if (!Array.isArray(artifacts) || artifacts.length > MAX_ASSETS) fail('Invalid artifact index');
  unique(artifacts, (item) => item.id, 'artifact ID');
  unique(artifacts, (item) => item.relativePath, 'artifact path');
  for (const item of artifacts) {
    if (!RECORD.test(item.id ?? '') || item.status !== 'verified' ||
        !SHA.test(item.expectedSha256 ?? '') || item.expectedSha256 !== item.actualSha256) {
      fail('Handoff includes an unverified artifact');
    }
    relativeName(item.relativePath);
  }
  const byId = new Map(artifacts.map((item) => [item.id, item]));
  for (const edge of handoff.captures ?? []) {
    if (!byId.has(edge.out) || (edge.content != null &&
        (!SHA.test(edge.content.sha256 ?? '') ||
          edge.content.sha256 !== byId.get(edge.out).expectedSha256))) {
      fail('Capture edge lacks a matching verified artifact digest');
    }
  }
  if ((handoff.audit?.artifactStatus?.verified ?? 0) !== artifacts.length) {
    fail('Artifact audit count disagrees with the index');
  }
  return byId;
}

async function scopedBytes(root, relative) {
  relativeName(relative);
  const filename = path.join(root, ...relative.split('/'));
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_ASSET) {
    fail('Evidence is not a bounded regular file');
  }
  const actual = await realpath(filename);
  if (!actual.startsWith(root + path.sep)) fail('Evidence escapes its private root');
  const bytes = await readFile(actual);
  if (bytes.length !== info.size || bytes.length > MAX_ASSET) fail('Evidence changed while bundling');
  return { bytes, actual };
}

function asset(id, kind, relativePath, bytes, expectedSha256 = null) {
  const sha256 = digest(bytes);
  if (expectedSha256 && sha256 !== expectedSha256) fail(`Evidence SHA-256 changed: ${id}`);
  return { id, kind, relativePath, sha256, byteLength: bytes.length,
    encoding: 'base64', bytes: bytes.toString('base64') };
}

function roleOutline(bytes) {
  let value = bytes.toString('utf8');
  try {
    const parsed = JSON.parse(value);
    value = typeof parsed.tree === 'string' ? parsed.tree : value;
  } catch { /* Plain accessibility snapshots are valid. */ }
  const counts = {};
  const roles = new Set(['link', 'button', 'heading', 'tab', 'menuitem', 'checkbox',
    'radio', 'switch', 'combobox', 'textbox', 'searchbox', 'list', 'listitem',
    'dialog', 'navigation', 'main', 'form', 'table', 'row', 'cell']);
  for (const line of value.split('\n').slice(0, 20000)) {
    const match = line.match(/^\s*(?:-\s*)?(?:\[e\d+\]\s*)?([a-z]+)\b/);
    if (match && roles.has(match[1])) counts[match[1]] = (counts[match[1]] ?? 0) + 1;
  }
  return counts; // Deliberately omits labels, page text, names, and values.
}

const GUIDE_TRACE = {
  [REPORT_RENDERER]: 'Use `node handoff-bundle.mjs index --bundle /private/review.bundle.gz` and `trace --bundle /private/review.bundle.gz --id RECORD:ID` to follow a case, claim, observation, or interaction to exact capture IDs. If a diagnostic ID has no exported record, trace gives its gap reason and explicitly reports that no capture is available in this handoff.',
  'evidence-trace-v1': 'Use `node handoff-bundle.mjs index --bundle /private/review.bundle.gz` and `trace --bundle /private/review.bundle.gz --id RECORD:ID` to follow a case, claim, observation, or interaction to exact capture IDs. Gap diagnostics include record IDs that can be traced this way.',
  'initial-v1': 'Use `node handoff-bundle.mjs index --bundle /private/review.bundle.gz` and `trace --bundle /private/review.bundle.gz --id claim:ID` to follow case or claim evidence to artifact IDs.',
};

function guide(handoff, manifest, renderer = REPORT_RENDERER) {
  if (!GUIDE_TRACE[renderer]) fail('Unknown review guide renderer');
  return [
    `# Private offline review bundle: ${handoff.domain}`,
    '',
    `Handoff fingerprint: ${handoff.fingerprintSha256}`,
    `Scope: ${handoff.scope}; context: ${handoff.context}`,
    `Verified artifact files: ${manifest.artifactCount}`,
    `Capture links without their own digest: ${manifest.captureLinksWithoutDigest}`,
    `Verified capture sidecars: ${manifest.sidecarCount}`,
    `Capture sidecars unavailable: ${manifest.sidecarsUnavailable.length}`,
    '',
    'The index, human report, graph relations, case statuses, claim standing, review decisions, open gaps, bounded full control index, and exact capture files are inside this bundle.',
    'Use `node handoff-bundle.mjs verify --bundle /private/review.bundle.gz` on a machine with this repository. It needs no browser or database.',
    'Use `node handoff-bundle.mjs report --bundle /private/review.bundle.gz` for the redacted map.',
    GUIDE_TRACE[renderer],
    'Use `node handoff-bundle.mjs controls --bundle /private/review.bundle.gz` for every indexed control, attempted receipt IDs and explicit omissions. The JSON has no control labels.',
    'Use `node handoff-bundle.mjs graph --bundle /private/review.bundle.gz` for every evidence-reached graph relation and exact count.',
    'Use `node handoff-bundle.mjs extract --bundle /private/review.bundle.gz --artifact artifact:ID --out /private/capture` to inspect one raw file.',
    '',
    'The archive contains private screenshots, snapshots, and receipts. Keep it local with restricted file access. The role outline contains role counts only; it does not remove sensitive text from raw captures.',
    'SHA-256 verifies internal consistency and correspondence to the recorded handoff; it does not authenticate the server or prove the application is complete.',
    'A claim supported by a capture still requires human review of the exact evidence and its limits. Identity, other roles, server effects, and unvisited states remain as stated in the handoff.',
    '',
  ].join('\n');
}

/** Build a self-contained private archive from a frozen export, with no network or DB access. */
export async function createHandoffBundle({ handoff, evidenceRoot, destination, domain }) {
  const index = evidenceIndex(handoff);
  if (domain && domain !== handoff.domain) fail('Requested domain differs from frozen handoff');
  if (!path.isAbsolute(evidenceRoot ?? '')) fail('Private absolute evidenceRoot is required');
  const root = await realpath(evidenceRoot);
  const assets = [];
  const byPath = new Map();
  let total = 0;
  const add = (entry) => {
    if (assets.length >= MAX_ASSETS || total + entry.byteLength > MAX_TOTAL_ASSETS) {
      fail('Review bundle exceeds its bounded asset limit');
    }
    if (byPath.has(entry.relativePath)) fail('Duplicate bundled evidence path');
    byPath.set(entry.relativePath, entry);
    assets.push(entry);
    total += entry.byteLength;
  };
  for (const item of [...index.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const { bytes } = await scopedBytes(root, item.relativePath);
    add(asset(item.id, 'artifact', item.relativePath, bytes, item.expectedSha256));
  }
  const byId = new Map(assets.map((item) => [item.id, item]));
  const captureByEvidence = new Map();
  for (const edge of handoff.captures ?? []) {
    if (!captureByEvidence.has(edge.in)) captureByEvidence.set(edge.in, []);
    captureByEvidence.get(edge.in).push(edge);
  }
  const sidecarsUnavailable = [];
  const roleOutlines = [];
  let sidecarCount = 0;
  for (const observation of handoff.observations ?? []) {
    const links = captureByEvidence.get(observation.id) ?? [];
    const image = links.find((edge) => edge.position === 'screenshot');
    const tree = links.find((edge) => edge.position === 'accessibility snapshot');
    if (!image || !tree) continue; // The handoff audit already records this limit.
    const imageAsset = byId.get(image.out);
    const treeAsset = byId.get(tree.out);
    if (!imageAsset || !treeAsset || !imageAsset.relativePath.endsWith('.png') ||
        treeAsset.relativePath !== imageAsset.relativePath.replace(/\.png$/, '.snapshot.txt')) {
      fail('Observation capture paths do not form a matching pair');
    }
    roleOutlines.push({ observation: observation.id, snapshot: tree.out,
      roles: roleOutline(Buffer.from(treeAsset.bytes, 'base64')) });
    const relative = imageAsset.relativePath.replace(/\.png$/, '.json');
    let sidecar;
    try { sidecar = await scopedBytes(root, relative); }
    catch (error) {
      if (error.code === 'ENOENT') { sidecarsUnavailable.push(observation.id); continue; }
      throw error;
    }
    let record;
    try { record = JSON.parse(sidecar.bytes.toString('utf8')); }
    catch { fail('Capture sidecar is not valid JSON'); }
    if (record.sourceId !== path.basename(imageAsset.relativePath, '.png')) {
      fail('Capture sidecar source ID differs from its artifact filename');
    }
    if (new URL(record.url).origin !== handoff.origin) fail('Capture sidecar origin differs from scope');
    if (record.screenshotSha256 !== imageAsset.sha256 ||
        record.snapshotSha256 !== treeAsset.sha256) fail('Capture sidecar digest differs from artifact');
    if (await realpath(record.screenshotPath) !== await realpath(path.join(root, imageAsset.relativePath)) ||
        await realpath(record.snapshotPath) !== await realpath(path.join(root, treeAsset.relativePath))) {
      fail('Capture sidecar path differs from its artifact pair');
    }
    if (observation.observedAt && Date.parse(record.capturedAt) !== Date.parse(observation.observedAt)) {
      fail('Capture sidecar timestamp differs from observation');
    }
    add(asset(`sidecar:${observation.id}`, 'capture-sidecar', relative, sidecar.bytes));
    sidecarCount++;
  }
  // Caido samples are transport metadata only and are kept distinct from UI evidence.
  for (const item of handoff.audit?.networkEvidence?.sample ?? []) {
    if (!SHA.test(item.sha256 ?? '') || !RECORD.test(item.artifactId ?? '')) {
      fail('Invalid network metadata sample');
    }
    relativeName(item.relativePath);
    if (byPath.has(item.relativePath)) {
      if (byPath.get(item.relativePath).sha256 !== item.sha256) fail('Conflicting network digest');
      continue;
    }
    const { bytes } = await scopedBytes(root, item.relativePath);
    add(asset(`network:${item.artifactId}`, 'network-metadata', item.relativePath, bytes, item.sha256));
  }
  const report = renderMapReport(handoff);
  const controlCoverage = deriveOfflineControlCoverage(handoff,
    new Map(assets.map((item) => [item.id, item])));
  const manifest = {
    format: FORMAT, domain: handoff.domain, origin: handoff.origin,
    scope: handoff.scope, context: handoff.context, handoffFingerprintSha256: handoff.fingerprintSha256,
    reportRenderer: REPORT_RENDERER,
    reportSha256: digest(Buffer.from(report)),
    controlCoverageSha256: digest(Buffer.from(JSON.stringify(controlCoverage))),
    controlCoverageSummary: { routeCount: controlCoverage.routeCount,
      controlCount: controlCoverage.controlCount,
      attributedAttemptCount: controlCoverage.attributedAttemptCount,
      unattributedAttemptCount: controlCoverage.unattributedAttemptCount,
      truncated: controlCoverage.truncated, omissions: controlCoverage.omissions },
    artifactCount: index.size,
    captureLinksWithoutDigest: (handoff.captures ?? []).filter((edge) => !edge.content).length,
    sidecarCount, sidecarsUnavailable, roleOutlines,
    evidenceBoundary: handoff.boundary,
    privacy: 'private raw captures; role outlines and report omit raw page text',
    completeness: 'not asserted',
    assets: assets.map(({ id, kind, relativePath, sha256, byteLength }) =>
      ({ id, kind, relativePath, sha256, byteLength })),
  };
  const reviewGuide = guide(handoff, manifest);
  const envelope = { format: FORMAT, manifest, handoff, report, controlCoverage, reviewGuide, assets };
  const json = Buffer.from(JSON.stringify(envelope));
  if (json.length > MAX_JSON) fail('Review bundle exceeds its JSON size limit');
  const compressed = gzipSync(json, { level: 6 });
  if (compressed.length > MAX_BUNDLE) fail('Review bundle exceeds its file size limit');
  const target = path.resolve(destination);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const file = await open(target, 'wx', 0o600);
  try { await file.writeFile(compressed); await file.sync(); }
  finally { await file.close(); }
  return { destination: target, bytes: compressed.length, manifest };
}

/** Verifies every byte after the original evidence directory has been removed. */
export async function verifyHandoffBundle(filename) {
  const info = await lstat(filename);
  if (!info.isFile() || info.size > MAX_BUNDLE) fail('Invalid or oversized bundle file');
  const compressed = await readFile(filename);
  const uncompressed = gunzipSync(compressed, { maxOutputLength: MAX_JSON });
  let envelope;
  try { envelope = JSON.parse(uncompressed.toString('utf8')); }
  catch { fail('Bundle is not valid JSON'); }
  if (envelope?.format !== FORMAT || envelope.manifest?.format !== FORMAT) fail('Unknown bundle format');
  const handoff = verifyHandoff(envelope.handoff);
  const index = evidenceIndex(handoff);
  const manifest = envelope.manifest;
  if (manifest.domain !== handoff.domain || manifest.origin !== handoff.origin ||
      manifest.scope !== handoff.scope || manifest.context !== handoff.context ||
      manifest.handoffFingerprintSha256 !== handoff.fingerprintSha256 ||
      manifest.completeness !== 'not asserted' ||
      JSON.stringify(manifest.evidenceBoundary) !== JSON.stringify(handoff.boundary)) {
    fail('Bundle scope, boundary, or fingerprint mismatch');
  }
  if (typeof envelope.report !== 'string' ||
      manifest.reportSha256 !== digest(Buffer.from(envelope.report))) {
    fail('Redacted report disagrees with the frozen handoff');
  }
  const renderers = manifest.reportRenderer === REPORT_RENDERER ? [REPORT_RENDERER] :
    manifest.reportRenderer === undefined ? [REPORT_RENDERER, ...LEGACY_REPORT_RENDERERS] : [];
  const reportRenderer = renderers.find((renderer) =>
    envelope.report === renderMapReport(handoff, { renderer }));
  if (!reportRenderer) fail('Redacted report disagrees with the frozen handoff');
  const report = envelope.report;
  if (!Array.isArray(envelope.assets) || !Array.isArray(manifest.assets) ||
      envelope.assets.length !== manifest.assets.length || envelope.assets.length > MAX_ASSETS) {
    fail('Invalid bundled asset manifest');
  }
  unique(envelope.assets, (item) => item.id, 'bundle asset ID');
  unique(envelope.assets, (item) => item.relativePath, 'bundle asset path');
  let total = 0;
  const assetsById = new Map();
  for (let i = 0; i < envelope.assets.length; i++) {
    const item = envelope.assets[i];
    relativeName(item.relativePath);
    if (item.encoding !== 'base64' || typeof item.bytes !== 'string' ||
        item.byteLength > MAX_ASSET || !SHA.test(item.sha256 ?? '')) fail('Invalid asset encoding');
    const bytes = Buffer.from(item.bytes, 'base64');
    if (bytes.toString('base64') !== item.bytes || bytes.length !== item.byteLength ||
        digest(bytes) !== item.sha256) fail('Bundled asset bytes fail SHA-256 verification');
    total += bytes.length;
    if (total > MAX_TOTAL_ASSETS) fail('Bundled assets exceed size limit');
    const { bytes: ignored, encoding: ignoredEncoding, ...metadata } = item;
    if (JSON.stringify(metadata) !== JSON.stringify(manifest.assets[i])) fail('Asset manifest mismatch');
    assetsById.set(item.id, item);
  }
  if (manifest.artifactCount !== index.size) fail('Artifact denominator mismatch');
  if (manifest.captureLinksWithoutDigest !==
      (handoff.captures ?? []).filter((edge) => !edge.content).length) {
    fail('Capture link digest denominator mismatch');
  }
  for (const item of index.values()) {
    const bundled = assetsById.get(item.id);
    if (!bundled || bundled.kind !== 'artifact' || bundled.relativePath !== item.relativePath ||
        bundled.sha256 !== item.expectedSha256) fail('A handoff artifact is absent or changed');
  }
  for (const item of envelope.assets.filter((entry) => entry.kind === 'artifact')) {
    if (!index.has(item.id)) fail('Unscoped artifact in bundle');
  }
  const sidecars = envelope.assets.filter((item) => item.kind === 'capture-sidecar');
  if (manifest.sidecarCount !== sidecars.length ||
      !Array.isArray(manifest.sidecarsUnavailable)) fail('Sidecar denominator mismatch');
  const expectedPairs = [];
  const recomputedOutlines = [];
  for (const observation of handoff.observations ?? []) {
    const links = handoff.captures.filter((edge) => edge.in === observation.id);
    const image = index.get(links.find((edge) => edge.position === 'screenshot')?.out);
    const tree = index.get(links.find((edge) => edge.position === 'accessibility snapshot')?.out);
    if (!image || !tree) continue;
    expectedPairs.push(observation.id);
    const snapshot = assetsById.get(tree.id);
    recomputedOutlines.push({ observation: observation.id, snapshot: tree.id,
      roles: roleOutline(Buffer.from(snapshot.bytes, 'base64')) });
  }
  if (JSON.stringify(manifest.roleOutlines) !== JSON.stringify(recomputedOutlines)) {
    fail('Role outline disagrees with verified snapshots');
  }
  const includedSidecars = new Set(sidecars.map((item) => item.id.slice('sidecar:'.length)));
  unique(manifest.sidecarsUnavailable, (item) => item, 'unavailable sidecar ID');
  if (manifest.sidecarsUnavailable.length + sidecars.length !== expectedPairs.length ||
      expectedPairs.some((id) => includedSidecars.has(id) === manifest.sidecarsUnavailable.includes(id))) {
    fail('Capture sidecar coverage does not match observations');
  }
  for (const sidecar of sidecars) {
    const observationId = sidecar.id.slice('sidecar:'.length);
    if (!handoff.observations?.some((item) => item.id === observationId)) fail('Foreign capture sidecar');
    const record = JSON.parse(Buffer.from(sidecar.bytes, 'base64').toString('utf8'));
    const links = handoff.captures.filter((edge) => edge.in === observationId);
    const image = index.get(links.find((edge) => edge.position === 'screenshot')?.out);
    const tree = index.get(links.find((edge) => edge.position === 'accessibility snapshot')?.out);
    const observation = handoff.observations.find((item) => item.id === observationId);
    if (!image || !tree || record.sourceId !== path.basename(image.relativePath, '.png') ||
        (observation.observedAt && Date.parse(record.capturedAt) !== Date.parse(observation.observedAt)) ||
        path.basename(record.screenshotPath ?? '') !== path.basename(image.relativePath) ||
        path.basename(record.snapshotPath ?? '') !== path.basename(tree.relativePath) ||
        record.screenshotSha256 !== image.expectedSha256 ||
        record.snapshotSha256 !== tree.expectedSha256 ||
        sidecar.relativePath !== image.relativePath.replace(/\.png$/, '.json') ||
        new URL(record.url).origin !== handoff.origin) fail('Sidecar does not bind its capture pair');
  }
  const networkIds = new Set((handoff.audit?.networkEvidence?.sample ?? []).map((item) =>
    `network:${item.artifactId}`));
  for (const item of handoff.audit?.networkEvidence?.sample ?? []) {
    const bundled = envelope.assets.find((entry) => entry.relativePath === item.relativePath);
    if (!bundled || bundled.sha256 !== item.sha256 ||
        (bundled.kind === 'network-metadata' && bundled.id !== `network:${item.artifactId}`)) {
      fail('Network metadata sample is absent or changed');
    }
  }
  for (const item of envelope.assets) {
    if (item.kind === 'artifact') continue;
    if (item.kind === 'capture-sidecar') continue;
    if (item.kind !== 'network-metadata' || !networkIds.has(item.id)) fail('Unscoped bundled asset');
  }
  const controlCoverage = deriveOfflineControlCoverage(handoff, assetsById);
  if (JSON.stringify(envelope.controlCoverage) !== JSON.stringify(controlCoverage) ||
      manifest.controlCoverageSha256 !== digest(Buffer.from(JSON.stringify(controlCoverage))) ||
      JSON.stringify(manifest.controlCoverageSummary) !== JSON.stringify({
        routeCount: controlCoverage.routeCount, controlCount: controlCoverage.controlCount,
        attributedAttemptCount: controlCoverage.attributedAttemptCount,
        unattributedAttemptCount: controlCoverage.unattributedAttemptCount,
        truncated: controlCoverage.truncated, omissions: controlCoverage.omissions,
      })) fail('Offline control index disagrees with verified captures');
  if (envelope.reviewGuide !== guide(handoff, manifest, reportRenderer)) fail('Review guide mismatch');
  return { manifest, handoff, report, controlCoverage, assets: assetsById };
}

/** Stage-specific structural blocker certificate, with no inferred application restriction. */
function caseBlockerCertificate(data, caseItem) {
  const queues = data.inventory?.caseDiagnostics ?? {};
  const stage = (key) => {
    const queue = queues[key];
    if (!queue) return { classification: 'not_exported', scannedComplete: false,
      inspectionFailures: null, blockers: [] };
    if (caseItem.status !== 'observed_unmapped') return { classification: 'not_in_stage_scope',
      scannedComplete: Boolean(queue.scannedComplete),
      inspectionFailures: queue.inspectionFailures ?? null, blockers: [] };
    const blocked = (queue.blockedCases ?? []).find((item) => item.caseId === caseItem.id);
    const eligible = (queue.eligible ?? []).some((item) => item.caseId === caseItem.id);
    return { classification: blocked ? 'blocked' : eligible ? 'eligible' :
      queue.scannedComplete ? 'not_in_queue' : 'scan_incomplete',
    scannedComplete: Boolean(queue.scannedComplete),
    inspectionFailures: queue.inspectionFailures ?? null,
    blockers: blocked?.blockers ?? [] };
  };
  return { caseId: caseItem.id, caseSourceId: caseItem.sourceId,
    status: caseItem.status, recordedReason: caseItem.reason ?? null,
    proposal: stage('proposal'), contractReview: stage('contractReview'),
    interpretation: 'Queue codes describe mapping pipeline eligibility; they do not prove an external application blocker.' };
}

/** Safe ID-level path from a case, claim, observation, or interaction to exact capture files. */
export function traceBundleRecord(review, recordId) {
  if (!RECORD.test(recordId ?? '')) fail('Expected a case, claim, observation, or interaction record ID');
  const data = review.handoff;
  const caseItem = (data.inventory?.cases ?? []).find((item) => item.id === recordId);
  const claim = (data.claims ?? []).find((item) => item.id === recordId);
  const observationItem = (data.observations ?? []).find((item) => item.id === recordId);
  const interactionItem = (data.interactions ?? []).find((item) => item.id === recordId);
  const relatedGaps = (data.inventory?.gapDiagnostics?.items ?? [])
    .filter((item) => item.id === recordId)
    .map((item) => ({ key: item.key, kind: item.kind, disposition: item.disposition,
      reasonCode: item.reasonCode, reason: item.reason, wouldCloseIt: item.wouldCloseIt }));
  const matches = [caseItem, claim, observationItem, interactionItem].filter(Boolean).length;
  if (matches > 1 || (matches === 0 && relatedGaps.length === 0)) {
    fail('Unknown or ambiguous case/claim/evidence ID');
  }
  const gapOnly = matches === 0;
  const evidenceRefs = caseItem?.evidenceRefs ?? claim?.evidenceRefs ?? (gapOnly ? [] : [recordId]);
  const captureRefs = (id) => (data.captures ?? []).filter((edge) => edge.in === id).map((edge) => {
    const artifact = (data.artifacts ?? []).find((item) => item.id === edge.out);
    return { position: edge.position, artifactId: edge.out,
      relativePath: artifact?.relativePath ?? null, sha256: artifact?.expectedSha256 ?? null };
  });
  const evidence = evidenceRefs.map((id) => {
    const observation = (data.observations ?? []).find((item) => item.id === id);
    const interaction = (data.interactions ?? []).find((item) => item.id === id);
    const directArtifact = (data.artifacts ?? []).find((item) => item.id === id);
    const endpoints = interaction ? [interaction.before, interaction.after].map((endpointId) => {
      const endpoint = (data.observations ?? []).find((item) => item.id === endpointId);
      return { id: endpointId, routeKey: endpoint?.routeKey ?? null,
        captures: captureRefs(endpointId) };
    }) : [];
    return { id, kind: observation ? 'observation' : interaction ? 'interaction' :
      directArtifact ? 'artifact' : 'missing',
      routeKey: observation?.routeKey ?? null,
      before: interaction?.before ?? null, after: interaction?.after ?? null,
      captures: directArtifact ? [{ position: 'direct evidence', artifactId: id,
        relativePath: directArtifact.relativePath,
        sha256: directArtifact.expectedSha256 }] : captureRefs(id), endpoints };
  });
  const split = caseItem ? (data.caseSplits ?? []).find((item) =>
    item.id === caseItem.supersededBy || item.children?.includes(caseItem.id)) : null;
  const observationById = new Map((data.observations ?? []).map((item) => [item.id, item]));
  const interactionById = new Map((data.interactions ?? []).map((item) => [item.id, item]));
  const timeline = evidenceRefs.map((evidenceId) => {
    const observation = observationById.get(evidenceId);
    const action = interactionById.get(evidenceId);
    return { id: evidenceId,
      kind: observation ? 'observation' : action ? 'interaction' : 'other evidence',
      observedAt: observation?.observedAt ?? action?.observedAt ?? null,
      routeKey: observation?.routeKey ?? null,
      actionSummary: action?.summary ?? null,
      beforeObservationId: action?.before ?? null, afterObservationId: action?.after ?? null,
      beforeRouteKey: action ? observationById.get(action.before)?.routeKey ?? null : null,
      afterRouteKey: action ? observationById.get(action.after)?.routeKey ?? null : null,
      captureArtifactIds: captureRefs(evidenceId).map((entry) => entry.artifactId) };
  }).sort((a, b) => {
    const left = Date.parse(a.observedAt ?? ''), right = Date.parse(b.observedAt ?? '');
    return (Number.isFinite(left) ? left : Infinity) -
      (Number.isFinite(right) ? right : Infinity) || a.id.localeCompare(b.id);
  });
  const linkedClaims = caseItem || observationItem || interactionItem ? (data.claims ?? [])
    .filter((item) => item.evidenceRefs?.some((id) => evidenceRefs.includes(id)))
    .map((item) => ({ id: item.id, standing: item.standing, evidenceRefs: item.evidenceRefs })) : [];
  const linkedCases = observationItem || interactionItem ? (data.inventory?.cases ?? [])
    .filter((item) => item.evidenceRefs?.includes(recordId))
    .map((item) => ({ id: item.id, sourceId: item.sourceId, status: item.status })) : [];
  return { domain: data.domain, scope: data.scope, id: recordId,
    kind: gapOnly ? 'gap_subject' : caseItem ? 'case' : claim ? 'claim' :
      observationItem ? 'observation' : 'interaction',
    status: gapOnly ? 'unresolved' : caseItem?.status ?? claim?.standing ?? 'recorded',
    evidence, timeline, timelineBasis: 'recorded timestamps; before/after IDs are authoritative; effects are not inferred',
    linkedClaims, linkedCases, relatedGaps, covers: claim?.covers ?? [],
    underlyingRecord: gapOnly ? { status: 'not_exported', captureStatus: 'unavailable',
      explanation: 'The diagnostic names this ID, but no matching case, claim, observation, or interaction record or capture is present in this verified handoff. It may exist outside this export.' } : null,
    blockerCertificate: caseItem ? caseBlockerCertificate(data, caseItem) : null,
    caseSummary: caseItem ? { sourceId: caseItem.sourceId, area: caseItem.area,
      context: caseItem.context,
      observedContext: caseItem.observedContext ?? null,
      reason: caseItem.reason ?? null } : null,
    mapRecords: caseItem?.mapRecords ?? [],
    contracts: caseItem ? (data.caseContracts ?? [])
      .filter((item) => item.caseId === caseItem.id)
      .map((item) => ({ id: item.id, proposalSha256: item.proposalSha256,
        title: item.title, boundary: item.boundary,
        statePath: item.statePath, actionPath: item.actionPath,
        evidenceRefs: item.evidenceRefs, claimRefs: item.claimRefs,
        reviews: (data.caseContractReviews ?? [])
          .filter((decision) => decision.contractId === item.id)
          .map((decision) => ({ id: decision.id, outcome: decision.outcome,
            evidenceRefs: decision.evidenceRefs, verificationIssue: decision.verificationIssue,
            reason: decision.reason, recordedAt: decision.recordedAt })) })) : [],
    lineage: caseItem ? { sourceId: caseItem.sourceId,
      derivedFrom: caseItem.derivedFrom ?? null,
      supersededBy: caseItem.supersededBy ?? null,
      contractRef: caseItem.contractRef ?? null,
      split: split ? { id: split.id, parent: split.parent,
        children: split.children, assignmentSha256: split.assignmentSha256 } : null } : null,
    boundaries: data.boundary,
    completeness: 'not asserted' };
}

export function bundleGraph(review) {
  const data = review.handoff;
  const kinds = ['instanceOf', 'hasScreen', 'offers', 'leadsTo'];
  const relations = Object.fromEntries(kinds.map((kind) => [kind, data.graph?.[kind] ?? []]));
  return { format: 'quest.offline-evidence-graph.v1', domain: data.domain,
    scope: data.scope, context: data.context,
    boundary: 'evidence-reached relations only; no inferred effect or application completeness',
    definitions: data.definitions, relations,
    counts: Object.fromEntries(kinds.map((kind) => [kind, relations[kind].length])) };
}

export function bundleGapDiagnostics(review) {
  const inventory = review.handoff.inventory ?? {};
  const diagnostics = inventory.gapDiagnostics;
  return { domain: review.handoff.domain, scope: review.handoff.scope,
    reported: inventory.gaps?.number ?? null,
    indexed: diagnostics?.items?.length ?? 0,
    scannedComplete: diagnostics?.scannedComplete === true,
    pagesRead: diagnostics?.pagesRead ?? null, byKind: diagnostics?.byKind ?? [],
    items: diagnostics?.items ?? [],
    boundary: 'scoped diagnostic leads only; unknown roles and outcomes remain unknown' };
}

export function bundleControlCoverage(review) {
  if (review.controlCoverage?.format !== 'quest.offline-control-coverage.v1') {
    fail('Verified offline control index is required');
  }
  return review.controlCoverage;
}

export function bundleRecordIndex(review) {
  const data = review.handoff;
  return { domain: data.domain, scope: data.scope,
    cases: (data.inventory?.cases ?? []).map((item) => {
      const observationById = new Map((data.observations ?? []).map((row) => [row.id, row]));
      const interactionById = new Map((data.interactions ?? []).map((row) => [row.id, row]));
      const routes = [...new Set((item.evidenceRefs ?? []).flatMap((ref) => {
        const observation = observationById.get(ref);
        const action = interactionById.get(ref);
        return observation ? [observation.routeKey] : action ?
          [observationById.get(action.before)?.routeKey, observationById.get(action.after)?.routeKey] : [];
      }).filter(Boolean))].sort();
      return { id: item.id, sourceId: item.sourceId, status: item.status,
        area: item.area, observedContext: item.observedContext ?? null,
        reason: item.reason ?? null, routes,
        derivedFrom: item.derivedFrom ?? null,
        supersededBy: item.supersededBy ?? null,
        evidenceCount: item.evidenceRefs?.length ?? 0 };
    }),
    claims: (data.claims ?? []).map((item) =>
      ({ id: item.id, standing: item.standing, evidenceCount: item.evidenceRefs?.length ?? 0 })),
    contracts: (data.caseContracts ?? []).map((item) =>
      ({ id: item.id, caseId: item.caseId, evidenceCount: item.evidenceRefs?.length ?? 0,
        reviewOutcome: (data.caseContractReviews ?? []).find((decision) =>
          decision.contractId === item.id)?.outcome ?? 'pending' })),
    graph: { counts: bundleGraph(review).counts,
      boundary: 'evidence-reached relations only' },
    gapDiagnostics: { reported: data.inventory?.gaps?.number ?? null,
      indexed: data.inventory?.gapDiagnostics?.items?.length ?? 0,
      scannedComplete: data.inventory?.gapDiagnostics?.scannedComplete === true },
    caseQueueDiagnostics: Object.fromEntries(['proposal', 'contractReview'].map((key) => {
      const stage = data.inventory?.caseDiagnostics?.[key];
      return [key, { scannedComplete: stage?.scannedComplete === true,
        inspectionFailures: stage?.inspectionFailures ?? null,
        blockedCases: stage?.blockedCases?.length ?? null }];
    })),
    controlCoverage: review.controlCoverage ? {
      routeCount: review.controlCoverage.routeCount,
      controlCount: review.controlCoverage.controlCount,
      attributedAttemptCount: review.controlCoverage.attributedAttemptCount,
      unattributedAttemptCount: review.controlCoverage.unattributedAttemptCount,
      truncated: review.controlCoverage.truncated,
      omissions: review.controlCoverage.omissions,
    } : null,
    completeness: 'not asserted' };
}

function argsOf(argv, expected) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i]?.startsWith('--') || !argv[i + 1] || args[argv[i]]) fail('Invalid CLI arguments');
    args[argv[i]] = argv[i + 1];
  }
  if (Object.keys(args).sort().join(',') !== [...expected].sort().join(',')) fail('Unexpected CLI arguments');
  return args;
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (command === 'create') {
    const args = argsOf(argv, ['--domain', '--handoff', '--evidence-root', '--out']);
    const input = await readFile(args['--handoff']);
    if (input.length > MAX_HANDOFF) fail('Handoff exceeds input limit');
    const result = await createHandoffBundle({ handoff: JSON.parse(input.toString('utf8')),
      evidenceRoot: args['--evidence-root'], destination: args['--out'], domain: args['--domain'] });
    process.stdout.write(JSON.stringify({ destination: result.destination, bytes: result.bytes,
      artifactCount: result.manifest.artifactCount, sidecarCount: result.manifest.sidecarCount,
      fingerprintSha256: result.manifest.handoffFingerprintSha256 }) + '\n');
  } else if (command === 'verify' || command === 'report' || command === 'index' || command === 'controls' || command === 'graph' || command === 'gaps') {
    const args = argsOf(argv, ['--bundle']);
    const result = await verifyHandoffBundle(args['--bundle']);
    if (command === 'report') process.stdout.write(result.report);
    else if (command === 'index') process.stdout.write(JSON.stringify(bundleRecordIndex(result), null, 2) + '\n');
    else if (command === 'controls') process.stdout.write(JSON.stringify(bundleControlCoverage(result), null, 2) + '\n');
    else if (command === 'graph') process.stdout.write(JSON.stringify(bundleGraph(result), null, 2) + '\n');
    else if (command === 'gaps') process.stdout.write(JSON.stringify(bundleGapDiagnostics(result), null, 2) + '\n');
    else process.stdout.write(JSON.stringify({ domain: result.manifest.domain,
      scope: result.manifest.scope, artifactCount: result.manifest.artifactCount,
      sidecarCount: result.manifest.sidecarCount,
      captureLinksWithoutDigest: result.manifest.captureLinksWithoutDigest,
      sidecarsUnavailable: result.manifest.sidecarsUnavailable.length,
      controlCount: result.manifest.controlCoverageSummary.controlCount,
      controlIndexTruncated: result.manifest.controlCoverageSummary.truncated,
      handoffFingerprintSha256: result.manifest.handoffFingerprintSha256,
      completeness: result.manifest.completeness }) + '\n');
  } else if (command === 'trace') {
    const args = argsOf(argv, ['--bundle', '--id']);
    const result = await verifyHandoffBundle(args['--bundle']);
    process.stdout.write(JSON.stringify(traceBundleRecord(result, args['--id']), null, 2) + '\n');
  } else if (command === 'extract') {
    const args = argsOf(argv, ['--bundle', '--artifact', '--out']);
    const result = await verifyHandoffBundle(args['--bundle']);
    const item = result.assets.get(args['--artifact']);
    if (!item || item.kind !== 'artifact') fail('Unknown handoff artifact ID');
    const target = path.resolve(args['--out']);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const file = await open(target, 'wx', 0o600);
    try { await file.writeFile(Buffer.from(item.bytes, 'base64')); await file.sync(); }
    finally { await file.close(); }
    process.stdout.write(JSON.stringify({ destination: target, sha256: item.sha256 }) + '\n');
  } else {
    fail('Usage: node handoff-bundle.mjs create --domain exact.example --handoff /private/handoff.json --evidence-root /private/evidence --out /private/review.bundle.gz | verify|report|index|controls|graph|gaps --bundle /private/review.bundle.gz | trace --bundle /private/review.bundle.gz --id RECORD:ID | extract --bundle /private/review.bundle.gz --artifact artifact:ID --out /private/capture');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`Quest handoff bundle: ${error.message}\n`); process.exitCode = 1; });
}

