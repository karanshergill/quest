import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { chromium } from 'playwright';

const execFileAsync = promisify(execFile);
const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const ELEMENT_REF = /^e\d+(?:_\d+)?$/;

function digest(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function output(data) { return { output: [{ type: 'text', text: JSON.stringify(data) }] }; }
function redactText(value) {
  return value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[phone]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]');
}
function preview(value) { return redactText(value).slice(0, 3000); }
function safeUrl(value, allowedOrigins) {
  const url = new URL(value);
  if (!allowedOrigins.has(url.origin)) throw new Error(`Origin is outside mapper scope: ${url.origin}`);
  if (url.username || url.password) throw new Error('URLs with embedded credentials are not allowed');
  const tab = url.searchParams.get('tab');
  url.search = '';
  // A short UI tab slug is route identity; search terms and token-like values are not.
  if (tab && /^[a-z][a-z0-9_-]{0,39}$/.test(tab)) url.searchParams.set('tab', tab);
  url.hash = '';
  return url.href;
}

/** The CLI emits trace lines on some versions; parse only a complete JSON reply. */
export function parseInterceptorJson(stdout) {
  const raw = String(stdout).trim();
  for (const match of raw.matchAll(/(?:^|\n)(?=[{[])/g)) {
    const candidate = raw.slice(match.index + (raw[match.index] === '\n' ? 1 : 0));
    try { return JSON.parse(candidate); } catch { /* A trace prefix is not JSON. */ }
  }
  throw new Error('Interceptor did not return a complete JSON response');
}

async function defaultRun(executable, args) {
  const { stdout } = await execFileAsync(executable, args, { timeout: 35_000, maxBuffer: 12 * 1024 * 1024 });
  return parseInterceptorJson(stdout);
}

export class IdleCdpTimeoutError extends Error {
  constructor(operation) {
    super(`CDP idle proof timed out during ${operation}`);
    this.name = 'IdleCdpTimeoutError';
  }
}

// Playwright's page.evaluate has no default deadline. A stalled attached tab
// must leave the proof unverified rather than hold a Pi tool indefinitely.
export async function withIdleCdpDeadline(operation, action, timeoutMs = 10_000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30_000) {
    throw new Error('idle CDP operation timeout must be 1000–30000 ms');
  }
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(action),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new IdleCdpTimeoutError(operation)), timeoutMs);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

function unwrap(reply, verb) {
  if (!reply || reply.success === false || reply.isError === true) {
    throw new Error(`Interceptor ${verb} failed: ${JSON.stringify(reply?.error ?? reply?.message ?? reply).slice(0, 500)}`);
  }
  return reply.data ?? reply;
}

function findTabId(value) {
  if (!value || typeof value !== 'object') return undefined;
  return value.tabId ?? value.tab?.id ?? value.id;
}

function findRefs(value, found = []) {
  if (!value || typeof value !== 'object') return found;
  if (typeof value.ref === 'string' && /^e\d+(?:_\d+)?$/.test(value.ref)) found.push(value.ref);
  if (Array.isArray(value)) value.forEach((item) => findRefs(item, found));
  else for (const [key, item] of Object.entries(value)) if (key !== 'ref') findRefs(item, found);
  return [...new Set(found)];
}

async function readManifest(file, sourceId, allowedOrigins, root) {
  let record;
  try { record = JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (record.sourceId !== sourceId) throw new Error('Capture ID does not match its manifest');
  safeUrl(record.url, allowedOrigins);
  for (const [pathKey, hashKey] of [
    ['screenshotPath', 'screenshotSha256'], ['snapshotPath', 'snapshotSha256'],
  ]) {
    const evidencePath = record[pathKey];
    if (path.dirname(evidencePath) !== root || !evidencePath.startsWith(path.join(root, sourceId))) {
      throw new Error('Capture manifest refers outside the evidence directory');
    }
    if (digest(await fs.readFile(evidencePath)) !== record[hashKey]) throw new Error('Capture hash mismatch');
  }
  return { ...record, preview: preview(await fs.readFile(record.snapshotPath, 'utf8')), reused: true };
}

async function writeExclusive(file, content) {
  const handle = await fs.open(file, 'wx', 0o600);
  try { await handle.writeFile(content); await handle.sync(); }
  finally { await handle.close(); }
}

async function writeAtomic(file, content) {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeExclusive(temporary, content);
  try { await fs.rename(temporary, file); }
  finally { await fs.rm(temporary, { force: true }); }
}

/**
 * Read-only readiness snapshot. It inspects existing Interceptor contexts and
 * tabs, and the loopback CDP version endpoint. It never opens or navigates a
 * page, reads its content, proves login, or changes the browser profile.
 */
export async function inspectInterceptorReadiness(config, {
  run = defaultRun, fetchImpl = fetch,
} = {}) {
  const settings = config.browser?.interceptor ?? config.interceptor ?? {};
  const origins = config.browser?.allowedOrigins ?? config.allowedOrigins;
  if (!Array.isArray(origins) || !origins.length) {
    throw new Error('Browser preflight requires exact allowedOrigins');
  }
  const allowedOrigins = new Set(origins.map((value) => new URL(value).origin));
  const report = {
    backend: 'interceptor', status: 'ready', contextCount: 0, scopedTabCount: 0,
    blockers: [], limitations: [], idleCdp: { status: 'not_configured' },
  };
  const block = (code, detail) => report.blockers.push({ code, detail });
  const limit = (code, detail) => report.limitations.push({ code, detail });
  const executable = settings.executable ?? 'interceptor';
  let entries;
  try {
    const result = unwrap(await run(executable, ['contexts', '--json']), 'contexts');
    entries = Array.isArray(result) ? result : result.contexts ?? result.items;
    if (!Array.isArray(entries)) throw new Error('Missing context list');
  } catch {
    block('interceptor_unavailable', 'Interceptor context listing failed; check its daemon and browser extension');
    entries = [];
  }
  const ids = [...new Set(entries.map((item) => typeof item === 'string' ? item : item?.id)
    .filter((item) => typeof item === 'string' && item.trim()))];
  report.contextCount = ids.length;
  if (!ids.length && !report.blockers.length) {
    block('no_connected_context', 'Interceptor has no connected Chromium context');
  }
  const byContext = new Map();
  if (ids.length) {
    for (const id of ids) {
      try {
        const result = unwrap(await run(executable, ['tabs', '--json', '--context', id]), 'tabs');
        const tabs = Array.isArray(result) ? result : result.tabs;
        if (!Array.isArray(tabs)) throw new Error('Missing tab list');
        byContext.set(id, tabs);
      } catch {
        block('tab_inventory_unavailable', 'Interceptor could not list tabs in a connected Chromium context');
        break;
      }
    }
  }
  const scoped = (tabs) => tabs.filter((item) => {
    try { return allowedOrigins.has(new URL(item.url).origin); } catch { return false; }
  });
  if (byContext.size === ids.length && ids.length) {
    const contextsWithScopedTabs = ids.filter((id) => scoped(byContext.get(id)).length);
    const selected = settings.contextId
      ? (ids.includes(settings.contextId) ? settings.contextId : null)
      : contextsWithScopedTabs.length === 1 ? contextsWithScopedTabs[0]
        : (ids.length === 1 ? ids[0] : null);
    if (settings.contextId && !selected) {
      block('configured_context_missing', 'The configured Interceptor context is not connected');
    } else if (!settings.contextId && contextsWithScopedTabs.length > 1) {
      block('multiple_scoped_contexts', 'More than one Chromium context has in-scope tabs; select a profile lane');
    } else if (!selected) {
      block('ambiguous_context', 'Multiple Chromium contexts lack a unique in-scope tab; select a profile lane');
    }
    if (selected) {
      const tabs = byContext.get(selected);
      report.scopedTabCount = scoped(tabs).length;
      if (!report.scopedTabCount) {
        limit('no_scoped_tab', 'No in-scope tab is open; the mapper can open a managed tab at the supplied domain');
      }
      const ownGroup = settings.group;
      if (ownGroup) {
        const owned = tabs.filter((item) => item.managed &&
          (item.group?.label ?? item.group) === ownGroup);
        for (const item of owned) {
          let origin;
          try { origin = new URL(item.url).origin; } catch { origin = 'invalid URL'; }
          if (!allowedOrigins.has(origin)) {
            block('managed_tab_outside_scope',
              'An existing mapper-owned tab is outside the supplied scope at ' + origin +
              '; a login redirect or another scope boundary may need a user session');
          }
        }
      }
      if (settings.authProbe) {
        limit('auth_not_verified', 'A read-only preflight cannot verify the configured signed-in page');
      }
    }
  }

  if (settings.idleCdpUrl) {
    try {
      const cdp = new URL(settings.idleCdpUrl);
      if (!['http:', 'ws:'].includes(cdp.protocol) ||
          !['127.0.0.1', 'localhost', '[::1]'].includes(cdp.hostname) ||
          cdp.username || cdp.password) {
        throw new Error('CDP must be a loopback HTTP or WebSocket endpoint');
      }
      const versionUrl = new URL('/json/version', cdp);
      versionUrl.protocol = 'http:';
      const response = await fetchImpl(versionUrl, {
        headers: { accept: 'application/json' }, signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) throw new Error('CDP version endpoint failed');
      const version = await response.json();
      if (typeof version?.webSocketDebuggerUrl !== 'string') {
        throw new Error('CDP browser endpoint was absent');
      }
      report.idleCdp = { status: 'reachable' };
    } catch {
      report.idleCdp = { status: 'unavailable' };
      limit('idle_cdp_unavailable',
        'The configured loopback CDP idle observer is unavailable; timed idle proof cannot be asserted');
    }
  } else {
    limit('idle_cdp_not_configured',
      'No CDP idle observer is configured; timed idle proof cannot be asserted');
  }
  report.status = report.blockers.length ? 'blocked' : 'ready';
  return report;
}

export class BrowserReadinessError extends Error {
  constructor(report) {
    super('Browser preflight blocked: ' + report.blockers.map((item) => item.code).join(', '));
    this.name = 'BrowserReadinessError';
    this.report = report;
  }
}

/**
 * Use Interceptor in an existing Chromium profile. The mapper owns a named
 * background tab group and never acts on a person's foreground tab. A profile
 * match does not establish whether the person is signed in.
 */
export function createInterceptorBrowserExtension(config, {
  run = defaultRun, connectCdp = (url, options) => chromium.connectOverCDP(url, options),
} = {}) {
  const settings = config.interceptor;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('interceptor settings are required');
  }
  if (!path.isAbsolute(config.evidenceRoot)) throw new Error('evidenceRoot must be absolute');
  if (!Array.isArray(config.allowedOrigins) || !config.allowedOrigins.length) {
    throw new Error('allowedOrigins must contain exact origins');
  }
  const allowedOrigins = new Set(config.allowedOrigins.map((value) => new URL(value).origin));
  if (!settings.group && !config.jobId) throw new Error('jobId is required for an automatically named Interceptor group');
  const group = settings.group ?? `quest_${digest(config.jobId).slice(0, 20)}`;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(group)) throw new Error('Interceptor group must be a short safe label');
  if (settings.contextId !== undefined && (typeof settings.contextId !== 'string' || !settings.contextId.trim())) {
    throw new Error('interceptor.contextId must be nonempty when provided');
  }
  const idleCdpTimeoutMs = settings.idleCdpTimeoutMs ?? 10_000;
  if (!Number.isSafeInteger(idleCdpTimeoutMs) ||
      idleCdpTimeoutMs < 1000 || idleCdpTimeoutMs > 30_000) {
    throw new Error('interceptor.idleCdpTimeoutMs must be 1000–30000 ms');
  }
  const probe = settings.authProbe;
  if (probe && (!probe.url || !probe.pathPrefix || !probe.requiredText)) {
    throw new Error('interceptor.authProbe requires a guarded URL, pathPrefix, and requiredText');
  }
  if (probe) safeUrl(probe.url, allowedOrigins);
  const root = path.resolve(config.evidenceRoot, config.jobId ? `job-${digest(config.jobId).slice(0, 16)}` : '.');
  const executable = settings.executable ?? 'interceptor';
  let contextId = settings.contextId;
  let tabId;
  let contextReady = false;
  let lastElementQuery;
  let idleCdpBrowser;

  async function context() {
    if (contextId) return contextId;
    const rawContexts = unwrap(await run(executable, ['contexts', '--json']), 'contexts');
    const entries = Array.isArray(rawContexts) ? rawContexts : rawContexts.contexts ?? rawContexts.items;
    const ids = Array.isArray(entries) ? [...new Set(entries.map((item) => typeof item === 'string' ? item : item?.id)
      .filter((item) => typeof item === 'string' && item.trim()))] : [];
    if (!ids.length) throw new Error('Interceptor has no connected Chromium context');
    const withScopedTab = [];
    for (const id of ids) {
      const reply = unwrap(await run(executable, ['tabs', '--json', '--context', id]), 'tabs');
      const list = Array.isArray(reply) ? reply : reply.tabs;
      if (!Array.isArray(list)) throw new Error(`Interceptor tabs reply lacks a list for context ${id}`);
      if (list.some((item) => {
        try { return allowedOrigins.has(new URL(item.url).origin); } catch { return false; }
      })) withScopedTab.push(id);
    }
    if (withScopedTab.length > 1) {
      throw new Error(`Multiple Interceptor contexts have in-scope tabs: ${withScopedTab.join(', ')}; select a profile lane before mapping`);
    }
    if (!withScopedTab.length && ids.length > 1) {
      throw new Error(`Multiple Interceptor contexts are available without an in-scope tab: ${ids.join(', ')}; select a profile lane before mapping`);
    }
    contextId = withScopedTab[0] ?? ids[0];
    return contextId;
  }

  async function command(verb, args = [], { tab = tabId, json = true } = {}) {
    const flags = [...(json ? ['--json'] : []), '--context', await context(), '--group', group];
    if (tab !== null && tab !== undefined) flags.push('--tab', String(tab));
    const reply = await run(executable, [verb, ...args, ...flags]);
    if (verb === 'read' && reply.warning) throw new Error(`Interceptor read is inconsistent: ${String(reply.warning).slice(0, 200)}`);
    return unwrap(reply, verb);
  }

  async function tabs() {
    const data = await command('tabs', [], { tab: null });
    const list = Array.isArray(data) ? data : data.tabs;
    if (!Array.isArray(list)) throw new Error('Interceptor tabs reply lacks a tab list');
    return list;
  }

  function ownTab(list) {
    const matching = list.filter((item) => item.managed &&
      (item.group?.label ?? item.group) === group);
    if (matching.length > 1) throw new Error('Multiple tabs exist in the mapper group; choose an explicit tab');
    return matching[0];
  }

  async function recoverTab() {
    if (tabId !== undefined) return;
    const recovered = ownTab(await tabs());
    if (recovered) {
      safeUrl(recovered.url, allowedOrigins);
      tabId = recovered.id;
    }
  }

  async function current() {
    await recoverTab();
    if (tabId === undefined) throw new Error('No mapper tab is open; observe a scoped URL first');
    const tab = (await tabs()).find((item) => String(item.id) === String(tabId));
    if (!tab) throw new Error('Mapper tab disappeared; do not fall back to another tab');
    if (!tab.managed) throw new Error('Mapper tab is no longer Interceptor-managed');
    safeUrl(tab.url, allowedOrigins);
    return tab;
  }

  async function selected(url, navigate) {
    if (url) safeUrl(url, allowedOrigins);
    await recoverTab();
    if (tabId === undefined && (!navigate || !url)) {
      throw new Error('Observe a scoped URL to open a managed tab before using this page');
    }
    if (probe && !contextReady && (!navigate || !url)) {
      throw new Error('Observe a scoped URL with the configured account probe before using this tab');
    }
    let openedNow = false;
    if (tabId === undefined) {
      const before = new Set((await tabs()).map((item) => String(item.id)));
      const opened = await command('open', [probe?.url ?? url], { tab: null });
      const after = await tabs();
      const fromReply = findTabId(opened);
      const candidate = after.find((item) => String(item.id) === String(fromReply))
        ?? after.find((item) => !before.has(String(item.id)) && item.managed && allowedOrigins.has(new URL(item.url).origin));
      if (!candidate || !candidate.managed) throw new Error('Interceptor did not identify a managed mapper tab');
      tabId = candidate.id;
      openedNow = true;
    }
    if (probe && !contextReady) {
      const page = await current();
      // A freshly opened guard that redirected to login has already failed.
      // Navigating it back could hide the redirect and falsely pass the check.
      if (openedNow && !new URL(page.url).pathname.startsWith(probe.pathPrefix)) {
        throw new Error('Authenticated probe redirected or failed');
      }
      if (!openedNow && page.url !== probe.url) await command('navigate', [probe.url]);
      const guarded = await current();
      if (!new URL(guarded.url).pathname.startsWith(probe.pathPrefix)) throw new Error('Authenticated probe redirected or failed');
      const read = await command('read', ['--full']);
      if (!JSON.stringify(read).toLowerCase().includes(probe.requiredText.toLowerCase())) {
        throw new Error('Authenticated probe did not show its required UI text');
      }
      contextReady = true;
    } else if (!probe && !contextReady) {
      await current();
      contextReady = true;
    }
    if (url && navigate) {
      const tab = await current();
      if (safeUrl(tab.url, allowedOrigins) !== safeUrl(url, allowedOrigins)) {
        await command('navigate', [url]);
      }
    }
    const tab = await current();
    if (url && !navigate && safeUrl(tab.url, allowedOrigins) !== safeUrl(url, allowedOrigins)) {
      throw new Error('Requested page is not open; use observe_page to navigate');
    }
    return tab;
  }

  const listPages = defineTool({
    name: 'list_scoped_pages',
    description: 'List the mapper-owned tab and sanitized in-scope entry candidates from the selected Chromium profile. Other tabs are never driven.',
    parameters: obj({}), replay: 'safe',
    execute: async () => {
      await recoverTab();
      const entryCandidates = [...new Set((await tabs()).flatMap((item) => {
        try { return [safeUrl(item.url, allowedOrigins)]; } catch { return []; }
      }))].slice(0, 10);
      if (!contextReady) return output({ pages: [], entryCandidates,
        note: probe ? 'Observe a scoped URL to verify the configured account probe.'
          : 'Observe a scoped URL to open a managed background tab; account identity is unknown.' });
      const tab = await current();
      return output({ pages: [{ url: safeUrl(tab.url, allowedOrigins), title: preview(tab.title ?? '').slice(0, 200) || 'Untitled page' }], entryCandidates });
    },
  });

  const observe = defineTool({
    name: 'observe_page',
    description: 'Capture a scoped view through Interceptor in an existing Chromium profile. Use a stable sourceId. Returns hashed screenshot and redacted tree/text evidence; account identity and outcome remain unverified.',
    parameters: obj({ sourceId: str(), url: str() }), replay: 'safe',
    execute: async ({ sourceId, url }) => {
      if (!SOURCE_ID.test(sourceId)) throw new Error('sourceId must be a short stable identifier');
      if (url) safeUrl(url, allowedOrigins);
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      const manifestPath = path.join(root, `${sourceId}.json`);
      const existing = await readManifest(manifestPath, sourceId, allowedOrigins, root);
      if (existing) return output(existing);
      const screenshotPath = path.join(root, `${sourceId}.png`);
      const snapshotPath = path.join(root, `${sourceId}.snapshot.txt`);
      for (const file of [screenshotPath, snapshotPath]) {
        try { await fs.access(file); throw new Error(`Incomplete capture already exists: ${file}`); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      const tab = await selected(url, true);
      const read = await command('read', ['--full']);
      const snapshot = redactText(JSON.stringify(read, null, 2));
      const readUrl = (await current()).url;
      await writeExclusive(screenshotPath, Buffer.alloc(0)); // Preserve 0600 when the CLI writes the image.
      await command('screenshot', ['--out', screenshotPath], { json: false });
      const screenshot = await fs.readFile(screenshotPath);
      const recorded = await current();
      if (readUrl !== recorded.url) throw new Error('Page navigated between text and screenshot captures');
      if (!screenshot.length) throw new Error('Interceptor wrote an empty screenshot');
      const capturedAt = new Date().toISOString();
      const record = {
        sourceId, url: safeUrl(recorded.url, allowedOrigins),
        title: preview(recorded.title ?? tab.title ?? '').slice(0, 200) || 'Untitled page', capturedAt,
        screenshotPath, screenshotSha256: digest(screenshot),
        snapshotPath, snapshotSha256: digest(Buffer.from(snapshot)),
        browserBackend: 'interceptor', fullUrlSha256: digest(Buffer.from(recorded.url)),
      };
      await writeExclusive(snapshotPath, snapshot);
      await writeExclusive(manifestPath, JSON.stringify(record, null, 2) + '\n');
      return output({ ...record, preview: preview(snapshot), reused: false });
    },
  });


  const verifyIdle = defineTool({
    name: 'verify_idle_page',
    description: 'Use Interceptor captures plus a read-only CDP observer on the exact managed tab to prove five unchanged seconds, no page action and no request open in the last second. Requires interceptor.idleCdpUrl. This returns proof and a new candidate capture, not an accepted state.',
    parameters: obj({ sourceJobId: str(), idleId: str(), beforeSourceId: str(), afterSourceId: str(), url: str() }),
    replay: 'safe',
    execute: async ({ sourceJobId, idleId, beforeSourceId, afterSourceId, url }) => {
      if (sourceJobId !== config.jobId) throw new Error('Source job ID differs from this Interceptor job');
      if (![idleId, beforeSourceId, afterSourceId].every((id) => SOURCE_ID.test(id ?? '')) ||
          new Set([idleId, beforeSourceId, afterSourceId]).size !== 3) {
        throw new Error('Distinct stable idle and capture IDs are required');
      }
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      const beforePath = path.join(root, beforeSourceId + '.json');
      const before = await readManifest(beforePath, beforeSourceId, allowedOrigins, root);
      if (!before) throw new Error('beforeSourceId must name a verified prior capture');
      if (url && safeUrl(url, allowedOrigins) !== before.url) throw new Error('Requested URL differs from prior capture');
      const proofPath = path.join(root, idleId + '.idle.json');
      const afterPath = path.join(root, afterSourceId + '.json');
      let priorBytes;
      try { priorBytes = await fs.readFile(proofPath); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (priorBytes) {
        const proof = JSON.parse(priorBytes.toString('utf8'));
        const after = await readManifest(afterPath, afterSourceId, allowedOrigins, root);
        if (!after || proof.sourceJobId !== sourceJobId || proof.idleId !== idleId || proof.beforeSourceId !== beforeSourceId ||
            proof.afterSourceId !== afterSourceId || proof.url !== before.url ||
            proof.beforeSnapshotSha256 !== before.snapshotSha256 ||
            proof.afterSnapshotSha256 !== after.snapshotSha256 ||
            proof.afterScreenshotSha256 !== after.screenshotSha256 ||
            proof.startScreenshotSha256 !== after.screenshotSha256 ||
            proof.afterCapturedAt !== after.capturedAt ||
            proof.beforeManifestSha256 !== digest(await fs.readFile(beforePath)) ||
            proof.afterManifestSha256 !== digest(await fs.readFile(afterPath)) ||
            proof.startScreenshotSha256 !== digest(await fs.readFile(path.join(root, idleId + '.idle-start.png'))) ||
            proof.requestOpen !== false || proof.domMutations !== 0 ||
            proof.userEvents !== 0 || proof.unchangedForMs < 5000) {
          throw new Error('Idle proof replay disagrees with verified Interceptor captures');
        }
        return output({ ...proof, idleProofPath: proofPath,
          idleProofSha256: digest(priorBytes), after, reused: true });
      }
      for (const file of [afterPath, path.join(root, afterSourceId + '.png'),
        path.join(root, afterSourceId + '.snapshot.txt'), path.join(root, idleId + '.idle-start.png')]) {
        try { await fs.access(file); throw new Error('Incomplete idle capture already exists: ' + file); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      const tab = await selected(before.url, false);
      if (safeUrl(tab.url, allowedOrigins) !== before.url ||
          (before.fullUrlSha256 && digest(Buffer.from(tab.url)) !== before.fullUrlSha256)) {
        throw new Error('Managed tab URL, including query, differs from the prior capture');
      }
      // The CLI's passive traffic log contains completed traffic, but does not
      // attest to requests still open. Attach read-only CDP only for this proof.
      if (!settings.idleCdpUrl) {
        throw new Error('Interceptor idle verification requires interceptor.idleCdpUrl for in-flight request evidence');
      }
      const cdpUrl = new URL(settings.idleCdpUrl);
      if (!['http:', 'ws:'].includes(cdpUrl.protocol) ||
          !['127.0.0.1', 'localhost', '[::1]'].includes(cdpUrl.hostname)) {
        throw new Error('idleCdpUrl must be a loopback HTTP or WebSocket endpoint');
      }
      if (!idleCdpBrowser) idleCdpBrowser = await connectCdp(settings.idleCdpUrl, { timeout: idleCdpTimeoutMs });
      const pages = idleCdpBrowser.contexts().flatMap((context) => context.pages())
        .filter((candidate) => candidate.url() === tab.url);
      if (pages.length !== 1) {
        throw new Error('CDP cannot uniquely identify the Interceptor managed tab; idle state is unverified');
      }
      const page = pages[0];
      const evaluate = (operation, fn, argument) =>
        withIdleCdpDeadline(operation, () => page.evaluate(fn, argument), idleCdpTimeoutMs);
      const pending = new Set();
      let lastNetworkActivity = 0;
      let navigations = 0;
      const onNavigation = () => { navigations++; };
      const onRequest = (request) => { pending.add(request); lastNetworkActivity = Date.now(); };
      const onSettled = (request) => { pending.delete(request); lastNetworkActivity = Date.now(); };
      page.on('framenavigated', onNavigation);
      page.on('request', onRequest);
      page.on('requestfinished', onSettled);
      page.on('requestfailed', onSettled);
      const token = idleId + '-' + Math.random().toString(36).slice(2);
      const temporaryStart = path.join(root, idleId + '.' + process.pid + '.start-tmp.png');
      const temporaryAfter = path.join(root, idleId + '.' + process.pid + '.after-tmp.png');
      async function screenshot(file) {
        await writeExclusive(file, Buffer.alloc(0));
        await command('screenshot', ['--out', file], { json: false });
        const bytes = await fs.readFile(file);
        if (!bytes.length) throw new Error('Interceptor wrote an empty idle screenshot');
        return bytes;
      }
      try {
        await page.waitForLoadState('networkidle', { timeout: 10_000 });
        pending.clear();
        const initial = redactText(JSON.stringify(await command('read', ['--full']), null, 2));
        if (digest(Buffer.from(initial)) !== before.snapshotSha256) {
          throw new Error('Live Interceptor tree differs from the prior capture');
        }
        const startImage = await screenshot(temporaryStart);
        if ((await current()).url !== tab.url || page.url() !== tab.url) {
          throw new Error('Managed tab navigated before idle verification');
        }
        await evaluate('install probe', (probeToken) => {
          if (window.__questIdleProbe) throw new Error('Another idle proof is running');
          const probe = { token: probeToken, mutations: 0, events: 0,
            scrollX: window.scrollX, scrollY: window.scrollY,
            width: window.innerWidth, height: window.innerHeight };
          const observer = new MutationObserver((records) => { probe.mutations += records.length; });
          observer.observe(document.documentElement, {
            subtree: true, childList: true, attributes: true, characterData: true,
          });
          const mark = () => { probe.events++; };
          const events = ['click', 'pointerdown', 'keydown', 'input', 'change', 'submit', 'scroll', 'resize'];
          for (const event of events) window.addEventListener(event, mark, true);
          probe.stop = () => {
            observer.disconnect();
            for (const event of events) window.removeEventListener(event, mark, true);
          };
          window.__questIdleProbe = probe;
        }, token);
        const start = Date.now();
        await page.waitForTimeout(5250);
        if ((await current()).url !== tab.url || page.url() !== tab.url || navigations !== 0) {
          throw new Error('Managed tab navigated during idle verification');
        }
        const final = redactText(JSON.stringify(await command('read', ['--full']), null, 2));
        const finalImage = await screenshot(temporaryAfter);
        const endedAtMs = Date.now();
        const probe = await evaluate('read probe', (probeToken) => {
          const value = window.__questIdleProbe;
          if (!value || value.token !== probeToken) throw new Error('Idle probe was lost');
          const result = { mutations: value.mutations, events: value.events,
            scrollX: window.scrollX, scrollY: window.scrollY,
            width: window.innerWidth, height: window.innerHeight,
            initialScrollX: value.scrollX, initialScrollY: value.scrollY,
            initialWidth: value.width, initialHeight: value.height };
          value.stop(); delete window.__questIdleProbe;
          return result;
        }, token);
        const unchangedForMs = endedAtMs - start;
        if ((await current()).url !== tab.url || page.url() !== tab.url || navigations !== 0 ||
            unchangedForMs < 5000 || unchangedForMs > 30_000 ||
            probe.mutations !== 0 || probe.events !== 0 ||
            probe.scrollX !== probe.initialScrollX || probe.scrollY !== probe.initialScrollY ||
            probe.width !== probe.initialWidth || probe.height !== probe.initialHeight ||
            digest(Buffer.from(final)) !== before.snapshotSha256 ||
            digest(finalImage) !== digest(startImage) ||
            pending.size !== 0 || endedAtMs - lastNetworkActivity < 1000) {
          throw new Error('View changed or a request remained open during idle verification');
        }
        const recorded = await current();
        const capturedAt = new Date(endedAtMs).toISOString();
        const startScreenshotPath = path.join(root, idleId + '.idle-start.png');
        const screenshotPath = path.join(root, afterSourceId + '.png');
        const snapshotPath = path.join(root, afterSourceId + '.snapshot.txt');
        await writeExclusive(startScreenshotPath, startImage);
        await writeExclusive(screenshotPath, finalImage);
        await writeExclusive(snapshotPath, final);
        const after = {
          sourceId: afterSourceId, url: before.url,
          title: preview(recorded.title ?? '').slice(0, 200) || 'Untitled page',
          capturedAt, screenshotPath, screenshotSha256: digest(finalImage),
          snapshotPath, snapshotSha256: digest(Buffer.from(final)),
          browserBackend: 'interceptor', fullUrlSha256: digest(Buffer.from(tab.url)),
        };
        const afterBytes = Buffer.from(JSON.stringify(after, null, 2) + '\n');
        await writeExclusive(afterPath, afterBytes);
        const proof = {
          sourceJobId, idleId, beforeSourceId, afterSourceId, url: before.url,
          startedAt: new Date(start).toISOString(), afterCapturedAt: capturedAt,
          unchangedForMs, requestOpen: false, domMutations: 0, userEvents: 0,
          beforeSnapshotSha256: before.snapshotSha256, afterSnapshotSha256: after.snapshotSha256,
          startScreenshotSha256: digest(startImage), afterScreenshotSha256: digest(finalImage),
          beforeManifestSha256: digest(await fs.readFile(beforePath)),
          afterManifestSha256: digest(afterBytes), browserBackend: 'interceptor',
          fullUrlSha256: digest(Buffer.from(tab.url)),
        };
        const proofBytes = Buffer.from(JSON.stringify(proof, null, 2) + '\n');
        await writeExclusive(proofPath, proofBytes);
        return output({ ...proof, idleProofPath: proofPath,
          idleProofSha256: digest(proofBytes),
          after: { ...after, preview: preview(final), reused: false }, reused: false });
      } catch (error) {
        if (error instanceof IdleCdpTimeoutError) {
          // Disconnect only this read-only CDP client, never the managed tab.
          const staleConnection = idleCdpBrowser;
          idleCdpBrowser = undefined;
          await withIdleCdpDeadline('disconnect', () => staleConnection.close(), 5000)
            .catch(() => {});
        }
        throw error;
      } finally {
        try {
          await evaluate('remove probe', (probeToken) => {
            const value = window.__questIdleProbe;
            if (value?.token === probeToken) { value.stop(); delete window.__questIdleProbe; }
          }, token);
        } catch { /* A navigation may have destroyed the probe. */ }
        page.off('framenavigated', onNavigation);
        page.off('request', onRequest);
        page.off('requestfinished', onSettled);
        page.off('requestfailed', onSettled);
        await fs.rm(temporaryStart, { force: true });
        await fs.rm(temporaryAfter, { force: true });
      }
    },
  });

  const listLinks = defineTool({
    name: 'list_scoped_links',
    description: 'List visible same-origin links from the mapper-owned tab. Query and fragment values and external links are omitted.',
    parameters: obj({ url: str() }), replay: 'safe',
    execute: async ({ url }) => {
      const tab = await selected(url, false);
      const raw = await command('links');
      const entries = Array.isArray(raw) ? raw : raw.links ?? raw.items;
      if (!Array.isArray(entries)) throw new Error('Interceptor links reply lacks an array');
      const links = [];
      for (const link of entries.slice(0, 300)) {
        if (link.visible === false) continue;
        const href = link.href ?? link.url;
        if (!href) continue;
        try {
          const destination = new URL(href, tab.url);
          if (destination.origin !== new URL(tab.url).origin) continue;
          links.push({ href: safeUrl(destination.href, allowedOrigins),
            accessibleText: preview(String(link.text ?? link.name ?? link.label ?? '')).slice(0, 200) || '[unlabelled link]' });
        } catch { /* Exclude malformed or external links. */ }
        if (links.length === 100) break;
      }
      return output({ url: safeUrl(tab.url, allowedOrigins), links,
        scanned: Math.min(entries.length, 300), truncated: entries.length > 300 || links.length === 100 });
    },
  });

  const queryElements = defineTool({
    name: 'query_scoped_elements',
    description: 'Find controls in the managed scoped tab by a bounded CSS selector, including buttons and tabs omitted from the accessibility tree. Returns up to 20 redacted elements with short-lived refs; use ref:eN in interact_page after a before capture.',
    parameters: obj({ url: str(), selector: str() }), replay: 'safe',
    execute: async ({ url, selector }) => {
      if (!selector || selector.length > 500) throw new Error('A bounded CSS selector is required');
      const tab = await selected(url, false);
      const raw = await command('query', [selector]);
      const entries = raw.elements ?? raw.matches;
      if (!Array.isArray(entries) || !Number.isInteger(raw.count) || raw.count < 0) {
        throw new Error('Interceptor query reply lacks a count and elements');
      }
      const elements = entries.slice(0, 20).filter((item) => ELEMENT_REF.test(item.ref ?? '')).map((item) => ({
        ref: item.ref,
        tag: preview(String(item.tag ?? '')).slice(0, 40),
        text: preview(String(item.text ?? '')).slice(0, 180),
      }));
      lastElementQuery = {
        selector, tabId: String(tab.id), urlHash: digest(Buffer.from(tab.url)),
        matches: entries.slice(0, 20).filter((item) => ELEMENT_REF.test(item.ref ?? '')).map((item) => ({
          ref: item.ref, tag: String(item.tag ?? ''), textHash: digest(Buffer.from(String(item.text ?? ''))),
        })),
      };
      return output({ url: safeUrl(tab.url, allowedOrigins), selector, count: raw.count,
        returned: elements.length, truncated: Boolean(raw.truncated || raw.count > elements.length), elements });
    },
  });

  const interact = defineTool({
    name: 'interact_page',
    description: 'Act on one element in the managed tab after a verified before capture. Use a unique CSS selector or ref:eN returned by query_scoped_elements. A started receipt blocks uncertain duplicate delivery; capture and record the result separately.',
    parameters: obj({ interactionId: str(), beforeSourceId: str(), url: str(), action: str(), selector: str(), value: str() }),
    execute: async ({ interactionId, beforeSourceId, url, action, selector, value }) => {
      if (!SOURCE_ID.test(interactionId) || !SOURCE_ID.test(beforeSourceId)) throw new Error('Stable interactionId and beforeSourceId are required');
      if (!selector || selector.length > 500) throw new Error('A bounded CSS selector or verified ref is required');
      if (!['click', 'fill', 'press', 'select'].includes(action)) throw new Error('Unsupported browser action');
      if (value.length > 1000) throw new Error('Interaction value is too long');
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      const before = await readManifest(path.join(root, `${beforeSourceId}.json`), beforeSourceId, allowedOrigins, root);
      if (!before) throw new Error('beforeSourceId must name a verified prior observation');
      const receiptPath = path.join(root, `${interactionId}.interaction.json`);
      let prior;
      try { prior = JSON.parse(await fs.readFile(receiptPath, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw new Error('Interaction receipt is unreadable; outcome is uncertain'); }
      if (prior) {
        if (prior.interactionId !== interactionId || prior.beforeSourceId !== beforeSourceId || prior.action !== action || prior.selector !== selector) {
          throw new Error('Interaction ID already belongs to a different action');
        }
        if (prior.status !== 'performed') throw new Error('Interaction started but its outcome is uncertain; inspect before continuing');
        return output({ interactionId, beforeSourceId, interactionReceiptPath: receiptPath,
          interactionReceiptSha256: digest(await fs.readFile(receiptPath)), performedAt: prior.performedAt,
          url: prior.resultUrl, reused: true });
      }
      const tab = await selected(url, false);
      if (safeUrl(tab.url, allowedOrigins) !== before.url) throw new Error('Current URL differs from the before observation');
      if (before.fullUrlSha256 && digest(Buffer.from(tab.url)) !== before.fullUrlSha256) {
        throw new Error('Current URL, including query, differs from the before observation');
      }
      let targetRef;
      if (selector.startsWith('ref:')) {
        const ref = selector.slice(4);
        const cached = lastElementQuery?.matches.find((item) => item.ref === ref);
        if (!ELEMENT_REF.test(ref) || !cached || lastElementQuery.tabId !== String(tab.id) ||
            lastElementQuery.urlHash !== digest(Buffer.from(tab.url))) {
          throw new Error('Element ref must come from a recent query on this page');
        }
        const query = await command('query', [lastElementQuery.selector]);
        const matches = query.elements ?? query.matches;
        const currentMatch = Array.isArray(matches) ? matches.filter((item) => item.ref === ref) : [];
        if (currentMatch.length !== 1 || String(currentMatch[0].tag ?? '') !== cached.tag ||
            digest(Buffer.from(String(currentMatch[0].text ?? ''))) !== cached.textHash) {
          throw new Error('Element ref changed; query_scoped_elements again before acting');
        }
        targetRef = ref;
      } else {
        const query = await command('query', [selector]);
        const count = query.count ?? query.total ?? query.matches?.length;
        const refs = findRefs(query);
        if (count !== 1 || refs.length !== 1) throw new Error('Selector must match exactly one element');
        targetRef = refs[0];
      }
      const started = { interactionId, beforeSourceId, status: 'started', url: before.url,
        action, selector, targetRef, startedAt: new Date().toISOString() };
      await writeExclusive(receiptPath, JSON.stringify(started, null, 2) + '\n');
      if (action === 'click') await command('act', [targetRef]);
      else if (action === 'fill') await command('type', [targetRef, value]);
      else if (action === 'select') await command('select', [targetRef, value]);
      else {
        await command('focus', [targetRef]);
        await command('keys', [value]);
      }
      const resultTab = await current();
      const performedAt = new Date().toISOString();
      const completed = { ...started, status: 'performed', performedAt,
        resultUrl: safeUrl(resultTab.url, allowedOrigins) };
      const receipt = JSON.stringify(completed, null, 2) + '\n';
      await writeAtomic(receiptPath, receipt);
      return output({ interactionId, beforeSourceId, interactionReceiptPath: receiptPath,
        interactionReceiptSha256: digest(Buffer.from(receipt)), performedAt, url: completed.resultUrl,
        result: 'performed; capture a new observation', reused: false });
    },
  });

  const extension = defineExtension({ name: 'quest-browser-interceptor',
    tools: [listPages, listLinks, queryElements, observe, verifyIdle, interact] });
  Object.defineProperty(extension, 'close', { value: async () => {
    // A connected CDP Browser.close disconnects this observer. It does not
    // close the separately managed Chromium tab.
    const connection = idleCdpBrowser;
    idleCdpBrowser = undefined;
    if (connection) {
      await withIdleCdpDeadline('disconnect', () => connection.close(), 5000)
        .catch(() => {});
    }
  } });
  return extension;
}
