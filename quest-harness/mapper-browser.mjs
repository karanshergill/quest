import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { chromium } from 'playwright';

const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function safeUrl(value, allowedOrigins) {
  const url = new URL(value);
  if (!allowedOrigins.has(url.origin)) throw new Error(`Origin is outside mapper scope: ${url.origin}`);
  if (url.username || url.password) throw new Error('URLs with embedded credentials are not allowed');
  // Authentication links and search terms can appear in queries or fragments.
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href;
}

function redactText(text) {
  return text
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[phone]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[long value]');
}

function preview(text) {
  return redactText(text).slice(0, 3000);
}

function output(data) {
  return { output: [{ type: 'text', text: JSON.stringify(data) }] };
}

async function writeExclusive(file, bytes) {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeAtomic(file, bytes) {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeExclusive(temporary, bytes);
  try {
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function verifyExisting(manifestPath, sourceId, allowedOrigins, root) {
  let record;
  try {
    record = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (record.sourceId !== sourceId) throw new Error('Capture ID does not match its manifest');
  safeUrl(record.url, allowedOrigins);
  for (const [fileKey, hashKey] of [
    ['screenshotPath', 'screenshotSha256'],
    ['snapshotPath', 'snapshotSha256'],
  ]) {
    const file = record[fileKey];
    if (path.dirname(file) !== root || !file.startsWith(path.join(root, sourceId))) {
      throw new Error('Capture manifest refers outside the evidence directory');
    }
    if (digest(await fs.readFile(file)) !== record[hashKey]) throw new Error('Capture hash mismatch');
  }
  const snapshot = await fs.readFile(record.snapshotPath, 'utf8');
  return { ...record, preview: preview(snapshot), reused: true };
}

/**
 * Browser evidence tools for the mapping child only. A stable sourceId is an
 * idempotency key: a replay returns the original verified capture.
 */
export function createBrowserExtension(config) {
  if (!path.isAbsolute(config.evidenceRoot)) throw new Error('evidenceRoot must be absolute');
  if (!Array.isArray(config.allowedOrigins) || config.allowedOrigins.length === 0) {
    throw new Error('allowedOrigins must contain exact origins');
  }
  if (Boolean(config.cdpUrl) === Boolean(config.launch)) {
    throw new Error('Configure exactly one of cdpUrl or launch');
  }
  const allowedOrigins = new Set(config.allowedOrigins.map((item) => new URL(item).origin));
  const root = path.resolve(config.evidenceRoot);
  let connection;

  async function browserContext() {
    if (!connection) {
      connection = (async () => {
        if (config.cdpUrl) {
          const browser = await chromium.connectOverCDP(config.cdpUrl);
          const context = browser.contexts()[0];
          if (!context) throw new Error('CDP browser has no default context');
          return context;
        }
        const { userDataDir, executablePath, headless = true } = config.launch;
        if (!path.isAbsolute(userDataDir)) throw new Error('launch.userDataDir must be absolute');
        return chromium.launchPersistentContext(userDataDir, { executablePath, headless });
      })().catch((error) => {
        connection = undefined;
        throw error;
      });
    }
    return connection;
  }

  async function selectedPage(url, navigate) {
    const context = await browserContext();
    const pages = context.pages().filter((page) => {
      try { return allowedOrigins.has(new URL(page.url()).origin); } catch { return false; }
    });
    if (url) {
      const requested = safeUrl(url, allowedOrigins);
      let page = pages.find((candidate) => safeUrl(candidate.url(), allowedOrigins) === requested);
      if (!page && navigate) {
        page = pages.length === 1 ? pages[0] : await context.newPage();
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      }
      if (!page) throw new Error('Requested page is not open; use observe_page to navigate');
      safeUrl(page.url(), allowedOrigins);
      return page;
    }
    if (pages.length !== 1) throw new Error('Specify a URL when zero or multiple scoped tabs are open');
    return pages[0];
  }

  const observe = defineTool({
    name: 'observe_page',
    description: 'Capture one scoped browser view. Supply a stable sourceId for retries and a URL, or an empty URL to observe the sole scoped tab. Returns evidence paths and SHA-256 hashes; it does not assert a transition or at-rest state.',
    parameters: obj({ sourceId: str(), url: str() }),
    replay: 'safe',
    execute: async ({ sourceId, url }) => {
      if (!SOURCE_ID.test(sourceId)) throw new Error('sourceId must be a short stable identifier');
      if (url) safeUrl(url, allowedOrigins);
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      const manifestPath = path.join(root, `${sourceId}.json`);
      const existing = await verifyExisting(manifestPath, sourceId, allowedOrigins, root);
      if (existing) return output(existing);
      const screenshotPath = path.join(root, `${sourceId}.png`);
      const snapshotPath = path.join(root, `${sourceId}.snapshot.txt`);
      for (const file of [screenshotPath, snapshotPath]) {
        try { await fs.access(file); throw new Error(`Incomplete capture already exists: ${file}`); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }

      const page = await selectedPage(url, true);
      const recordedUrl = safeUrl(page.url(), allowedOrigins);
      const title = preview(await page.title()).slice(0, 200) || 'Untitled page';
      const capturedAt = new Date().toISOString();
      const snapshot = redactText(await page.locator('body').ariaSnapshot({ timeout: 10_000 }));
      const screenshot = await page.screenshot({ fullPage: true });
      await fs.writeFile(screenshotPath, screenshot, { flag: 'wx', mode: 0o600 });
      await fs.writeFile(snapshotPath, snapshot, { flag: 'wx', mode: 0o600 });
      const record = {
        sourceId, url: recordedUrl, title, capturedAt,
        screenshotPath, screenshotSha256: digest(screenshot),
        snapshotPath, snapshotSha256: digest(Buffer.from(snapshot)),
      };
      await fs.writeFile(manifestPath, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      return output({ ...record, preview: preview(snapshot), reused: false });
    },
  });


  const verifyIdle = defineTool({
    name: 'verify_idle_page',
    description: 'In the same open scoped page, compare a verified prior capture to the live view, observe five seconds without page activity, and recapture the same URL, accessibility tree and screenshot. A stable proof is local evidence only; record and review the new presence before confirming at-rest in SurrealDB.',
    parameters: obj({ sourceJobId: str(), idleId: str(), beforeSourceId: str(), afterSourceId: str(), url: str() }),
    replay: 'safe',
    execute: async ({ sourceJobId, idleId, beforeSourceId, afterSourceId, url }) => {
      if (!SOURCE_ID.test(sourceJobId ?? '')) throw new Error('A stable source job ID is required');
      if (config.jobId && sourceJobId !== config.jobId) throw new Error('Source job ID differs from this browser job');
      for (const id of [idleId, beforeSourceId, afterSourceId]) {
        if (!SOURCE_ID.test(id)) throw new Error('Idle and capture IDs must be short stable identifiers');
      }
      if (new Set([idleId, beforeSourceId, afterSourceId]).size !== 3) {
        throw new Error('Idle and capture IDs must be distinct');
      }
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      const beforePath = path.join(root, beforeSourceId + '.json');
      const before = await verifyExisting(beforePath, beforeSourceId, allowedOrigins, root);
      if (!before) throw new Error('beforeSourceId must name a verified prior capture');
      if (url && safeUrl(url, allowedOrigins) !== before.url) throw new Error('Requested URL differs from the prior capture');
      const proofPath = path.join(root, idleId + '.idle.json');
      const afterPath = path.join(root, afterSourceId + '.json');
      let existingBytes;
      try { existingBytes = await fs.readFile(proofPath); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (existingBytes) {
        const proof = JSON.parse(existingBytes.toString('utf8'));
        const after = await verifyExisting(afterPath, afterSourceId, allowedOrigins, root);
        if (!after || proof.sourceJobId !== sourceJobId || proof.idleId !== idleId || proof.beforeSourceId !== beforeSourceId ||
            proof.afterSourceId !== afterSourceId || proof.url !== before.url ||
            proof.beforeSnapshotSha256 !== before.snapshotSha256 ||
            proof.afterSnapshotSha256 !== after.snapshotSha256 ||
            proof.afterScreenshotSha256 !== after.screenshotSha256 ||
            proof.afterCapturedAt !== after.capturedAt ||
            digest(await fs.readFile(beforePath)) !== proof.beforeManifestSha256 ||
            digest(await fs.readFile(afterPath)) !== proof.afterManifestSha256 ||
            digest(await fs.readFile(path.join(root, idleId + '.idle-start.png'))) !== proof.startScreenshotSha256 ||
            proof.startScreenshotSha256 !== proof.afterScreenshotSha256 ||
            proof.requestOpen !== false || proof.domMutations !== 0 ||
            proof.userEvents !== 0 || proof.unchangedForMs < 5000) {
          throw new Error('Idle proof replay disagrees with verified captures');
        }
        return output({ ...proof, idleProofPath: proofPath,
          idleProofSha256: digest(existingBytes), after, reused: true });
      }
      for (const file of [afterPath, path.join(root, afterSourceId + '.png'),
        path.join(root, afterSourceId + '.snapshot.txt'), path.join(root, idleId + '.idle-start.png')]) {
        try { await fs.access(file); throw new Error('Incomplete idle capture already exists: ' + file); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      const context = await browserContext();
      const matchingPages = context.pages().filter((candidate) => {
        try { return safeUrl(candidate.url(), allowedOrigins) === before.url; }
        catch { return false; }
      });
      if (matchingPages.length !== 1) {
        throw new Error('Idle proof needs exactly one matching scoped tab');
      }
      const page = matchingPages[0];
      const fullUrl = page.url();
      if (before.fullUrlSha256 && digest(Buffer.from(fullUrl)) !== before.fullUrlSha256) {
        throw new Error('Current full URL differs from the prior capture');
      }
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
      try {
        // Begin from a quiet browser network state so requests already in flight
        // cannot be missed by the event listeners installed above.
        await page.waitForLoadState('networkidle', { timeout: 10_000 });
        pending.clear();
        const initialSnapshot = redactText(await page.locator('body').ariaSnapshot({ timeout: 10_000 }));
        if (digest(Buffer.from(initialSnapshot)) !== before.snapshotSha256) {
          throw new Error('Live accessibility tree differs from the prior capture');
        }
        const startScreenshot = await page.screenshot({ fullPage: true });
        await page.evaluate((probeToken) => {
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
        if (page.url() !== fullUrl || navigations !== 0) throw new Error('Page navigated during idle verification');
        const finalSnapshot = redactText(await page.locator('body').ariaSnapshot({ timeout: 10_000 }));
        const finalScreenshot = await page.screenshot({ fullPage: true });
        const endedAtMs = Date.now();
        const probe = await page.evaluate((probeToken) => {
          const value = window.__questIdleProbe;
          if (!value || value.token !== probeToken) throw new Error('Idle probe was lost');
          const result = { mutations: value.mutations, events: value.events,
            scrollX: window.scrollX, scrollY: window.scrollY,
            width: window.innerWidth, height: window.innerHeight,
            initialScrollX: value.scrollX, initialScrollY: value.scrollY,
            initialWidth: value.width, initialHeight: value.height };
          value.stop();
          delete window.__questIdleProbe;
          return result;
        }, token);
        const unchangedForMs = endedAtMs - start;
        if (unchangedForMs < 5000 || unchangedForMs > 30_000 ||
            probe.mutations !== 0 || probe.events !== 0 ||
            probe.scrollX !== probe.initialScrollX || probe.scrollY !== probe.initialScrollY ||
            probe.width !== probe.initialWidth || probe.height !== probe.initialHeight ||
            digest(Buffer.from(finalSnapshot)) !== before.snapshotSha256 ||
            digest(finalScreenshot) !== digest(startScreenshot) ||
            page.url() !== fullUrl || navigations !== 0 ||
            pending.size !== 0 || endedAtMs - lastNetworkActivity < 1000) {
          throw new Error('View changed or a request remained open during idle verification');
        }
        const title = preview(await page.title()).slice(0, 200) || 'Untitled page';
        const capturedAt = new Date(endedAtMs).toISOString();
        const startScreenshotPath = path.join(root, idleId + '.idle-start.png');
        const screenshotPath = path.join(root, afterSourceId + '.png');
        const snapshotPath = path.join(root, afterSourceId + '.snapshot.txt');
        await writeExclusive(startScreenshotPath, startScreenshot);
        await writeExclusive(screenshotPath, finalScreenshot);
        await writeExclusive(snapshotPath, finalSnapshot);
        const after = {
          sourceId: afterSourceId, url: before.url, title, capturedAt,
          screenshotPath, screenshotSha256: digest(finalScreenshot),
          snapshotPath, snapshotSha256: digest(Buffer.from(finalSnapshot)),
        };
        const afterBytes = Buffer.from(JSON.stringify(after, null, 2) + '\n');
        await writeExclusive(afterPath, afterBytes);
        const proof = {
          sourceJobId, idleId, beforeSourceId, afterSourceId, url: before.url,
          startedAt: new Date(start).toISOString(), afterCapturedAt: capturedAt,
          unchangedForMs, requestOpen: false, domMutations: 0, userEvents: 0,
          beforeSnapshotSha256: before.snapshotSha256,
          afterSnapshotSha256: after.snapshotSha256,
          startScreenshotSha256: digest(startScreenshot),
          afterScreenshotSha256: after.screenshotSha256,
          beforeManifestSha256: digest(await fs.readFile(beforePath)),
          afterManifestSha256: digest(afterBytes),
        };
        const proofBytes = Buffer.from(JSON.stringify(proof, null, 2) + '\n');
        await writeExclusive(proofPath, proofBytes);
        return output({ ...proof, idleProofPath: proofPath,
          idleProofSha256: digest(proofBytes),
          after: { ...after, preview: preview(finalSnapshot), reused: false }, reused: false });
      } finally {
        try {
          await page.evaluate((probeToken) => {
            const value = window.__questIdleProbe;
            if (value?.token === probeToken) { value.stop(); delete window.__questIdleProbe; }
          }, token);
        } catch { /* Navigation may have destroyed the probe. */ }
        page.off('framenavigated', onNavigation);
        page.off('request', onRequest);
        page.off('requestfinished', onSettled);
        page.off('requestfailed', onSettled);
      }
    },
  });

  const interact = defineTool({
    name: 'interact_page',
    description: 'Interact with exactly one element in a scoped open tab after a captured before observation. Supply a stable interactionId and beforeSourceId. A durable receipt prevents duplicate actions; an interrupted started receipt requires inspection. Capture the result with a new observe_page sourceId.',
    parameters: obj({ interactionId: str(), beforeSourceId: str(), url: str(), action: str(), selector: str(), value: str() }),
    execute: async ({ interactionId, beforeSourceId, url, action, selector, value }) => {
      if (!SOURCE_ID.test(interactionId) || !SOURCE_ID.test(beforeSourceId)) {
        throw new Error('interactionId and beforeSourceId must be short stable identifiers');
      }
      if (!selector || selector.length > 500) throw new Error('A bounded CSS selector is required');
      if (!['click', 'fill', 'press', 'select'].includes(action)) throw new Error('Unsupported browser action');
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      const before = await verifyExisting(path.join(root, `${beforeSourceId}.json`), beforeSourceId, allowedOrigins, root);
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
        const bytes = await fs.readFile(receiptPath);
        return output({ interactionId, beforeSourceId, interactionReceiptPath: receiptPath,
          interactionReceiptSha256: digest(bytes), performedAt: prior.performedAt, url: prior.resultUrl, reused: true });
      }
      const page = await selectedPage(url, false);
      if (safeUrl(page.url(), allowedOrigins) !== before.url) {
        throw new Error('Current URL differs from the before observation');
      }
      const locator = page.locator(selector);
      if (await locator.count() !== 1) throw new Error('Selector must match exactly one element');
      const started = { interactionId, beforeSourceId, status: 'started', url: before.url,
        action, selector, startedAt: new Date().toISOString() };
      await writeExclusive(receiptPath, JSON.stringify(started, null, 2) + '\n');
      if (action === 'click') await locator.click();
      else if (action === 'fill') await locator.fill(value);
      else if (action === 'press') await locator.press(value);
      else if (action === 'select') await locator.selectOption(value);
      const currentUrl = safeUrl(page.url(), allowedOrigins);
      const performedAt = new Date().toISOString();
      const completed = { ...started, status: 'performed', performedAt, resultUrl: currentUrl };
      const receipt = JSON.stringify(completed, null, 2) + '\n';
      await writeAtomic(receiptPath, receipt);
      return output({ interactionId, beforeSourceId, interactionReceiptPath: receiptPath,
        interactionReceiptSha256: digest(Buffer.from(receipt)), performedAt, url: currentUrl,
        result: 'performed; capture a new observation', reused: false });
    },
  });

  const listPages = defineTool({
    name: 'list_scoped_pages',
    description: 'List open tabs within the configured origin scope, with queries and fragments removed.',
    parameters: obj({}),
    replay: 'safe',
    execute: async () => {
      const context = await browserContext();
      const pages = [];
      for (const page of context.pages()) {
        try {
          pages.push({ url: safeUrl(page.url(), allowedOrigins), title: preview(await page.title()).slice(0, 200) || 'Untitled page' });
        } catch { /* Ignore tabs outside scope. */ }
      }
      return output({ pages });
    },
  });

  const listLinks = defineTool({
    name: 'list_scoped_links',
    description: 'List visible same-origin links from a scoped open page. Returns up to 100 sanitized URLs and redacted accessible names; queries, fragments, hidden links, and external links are omitted.',
    parameters: obj({ url: str() }),
    replay: 'safe',
    execute: async ({ url }) => {
      const page = await selectedPage(url, false);
      const anchors = page.locator('a[href]:visible');
      const total = await anchors.count();
      const scanned = Math.min(total, 300);
      const links = [];
      for (let i = 0; i < scanned && links.length < 100; i++) {
        const anchor = anchors.nth(i);
        const href = await anchor.getAttribute('href');
        if (!href) continue;
        let safeHref;
        try {
          const destination = new URL(href, page.url());
          if (destination.origin !== new URL(page.url()).origin) continue;
          safeHref = safeUrl(destination.href, allowedOrigins);
        }
        catch { continue; }
        let accessibleText = '';
        try {
          const firstLine = (await anchor.ariaSnapshot({ timeout: 3000 })).split('\n')[0];
          accessibleText = /^- link "(.*)"(?::|$)/.exec(firstLine)?.[1] ?? '';
        } catch { /* Fall back to attributes and rendered text. */ }
        accessibleText ||= await anchor.getAttribute('aria-label') || await anchor.innerText() || await anchor.getAttribute('title') || '';
        links.push({ href: safeHref, accessibleText: preview(accessibleText).slice(0, 200) || '[unlabelled link]' });
      }
      return output({ url: safeUrl(page.url(), allowedOrigins), links,
        scanned, truncated: total > scanned || links.length >= 100 });
    },
  });

  const extension = defineExtension({ name: 'quest-browser', tools: [listPages, listLinks, observe, verifyIdle, interact] });
  Object.defineProperty(extension, 'close', {
    value: async () => {
      if (connection && config.launch) await (await connection).close();
      connection = undefined;
    },
  });
  return extension;
}
