import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createBrowserExtension } from '../mapper-browser.mjs';

test('browser mapper captures scoped evidence and reuses a stable source ID', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-browser-'));
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end('<title>Fixture</title><h1>Explore</h1><a href="/explore?token=secret#tab" aria-label="Explore opportunities">Open</a><a href="https://example.com/">External</a><a href="/hidden" style="display:none">Hidden</a><button id="next" onclick="document.querySelector(\'#status\').textContent=\'Done\';document.querySelector(\'#count\').textContent=String(Number(document.querySelector(\'#count\').textContent)+1)">Next</button><p id="status">Ready</p><p id="count">0</p>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let extension;
  try {
    extension = createBrowserExtension({
      allowedOrigins: [origin],
      evidenceRoot: path.join(directory, 'evidence'),
      launch: {
        userDataDir: path.join(directory, 'profile'),
        headless: true,
        ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
      },
    });
    const observe = extension.tools.find((tool) => tool.name === 'observe_page');
    const interact = extension.tools.find((tool) => tool.name === 'interact_page');
    const listLinks = extension.tools.find((tool) => tool.name === 'list_scoped_links');
    const first = JSON.parse((await observe.execute({ sourceId: 'fixture-home', url: `${origin}/` })).output[0].text);
    assert.equal(first.sourceId, 'fixture-home');
    assert.match(first.preview, /Explore/);
    assert.match(first.screenshotSha256, /^[a-f0-9]{64}$/);
    assert.equal(await fs.readFile(first.snapshotPath, 'utf8').then((text) => text.includes('Ready')), true);
    const listed = JSON.parse((await listLinks.execute({ url: `${origin}/` })).output[0].text);
    assert.deepEqual(listed.links, [{ href: `${origin}/explore`, accessibleText: 'Explore opportunities' }]);

    const action = { interactionId: 'fixture-click', beforeSourceId: 'fixture-home', url: `${origin}/`, action: 'click', selector: '#next', value: '' };
    const performed = JSON.parse((await interact.execute(action)).output[0].text);
    assert.match(performed.interactionReceiptSha256, /^[a-f0-9]{64}$/);
    assert.equal(JSON.parse(await fs.readFile(performed.interactionReceiptPath, 'utf8')).status, 'performed');
    const repeated = JSON.parse((await interact.execute(action)).output[0].text);
    assert.equal(repeated.reused, true);
    assert.equal(repeated.interactionReceiptSha256, performed.interactionReceiptSha256);
    await fs.writeFile(path.join(directory, 'evidence', 'uncertain.interaction.json'), JSON.stringify({
      interactionId: 'uncertain', beforeSourceId: 'fixture-home', action: 'click', selector: '#next', status: 'started',
    }));
    await assert.rejects(interact.execute({ ...action, interactionId: 'uncertain' }), /outcome is uncertain/);
    const replay = JSON.parse((await observe.execute({ sourceId: 'fixture-home', url: `${origin}/` })).output[0].text);
    assert.equal(replay.reused, true);
    assert.equal(replay.screenshotSha256, first.screenshotSha256);
    const later = JSON.parse((await observe.execute({ sourceId: 'fixture-done', url: '' })).output[0].text);
    assert.match(later.preview, /Done/);
    assert.match(await fs.readFile(later.snapshotPath, 'utf8'), /paragraph: "1"/);
    assert.ok(Date.parse(later.capturedAt) >= Date.parse(performed.performedAt));
    await assert.rejects(observe.execute({ sourceId: 'outside', url: 'https://example.com/' }), /outside mapper scope/);
  } finally {
    await extension?.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('idle proof requires five seconds of unchanged visible state and verified replay', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-idle-browser-'));
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end(request.url === '/dynamic'
      ? '<title>Dynamic</title><h1>Dynamic</h1><p id="tick">Ready</p><script>setInterval(() => document.querySelector("#tick").setAttribute("data-tick", String(Date.now())), 100)</script>'
      : '<title>Stable</title><h1>Stable view</h1><p>Ready</p>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let extension;
  try {
    extension = createBrowserExtension({
      allowedOrigins: [origin], evidenceRoot: path.join(directory, 'evidence'),
      launch: { userDataDir: path.join(directory, 'profile'), headless: true,
        ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) },
    });
    const observe = extension.tools.find((tool) => tool.name === 'observe_page');
    const idle = extension.tools.find((tool) => tool.name === 'verify_idle_page');
    const before = JSON.parse((await observe.execute({ sourceId: 'stable-before', url: origin + '/' })).output[0].text);
    const args = { sourceJobId: 'stable-job', idleId: 'stable-proof', beforeSourceId: 'stable-before',
      afterSourceId: 'stable-after', url: origin + '/' };
    const verified = JSON.parse((await idle.execute(args)).output[0].text);
    assert.ok(verified.unchangedForMs >= 5000);
    assert.equal(verified.requestOpen, false);
    assert.equal(verified.domMutations, 0);
    assert.equal(verified.after.snapshotSha256, before.snapshotSha256);
    assert.equal(verified.after.screenshotSha256, verified.startScreenshotSha256);
    assert.match(verified.idleProofSha256, /^[a-f0-9]{64}$/);
    const replay = JSON.parse((await idle.execute(args)).output[0].text);
    assert.equal(replay.reused, true);
    assert.equal(replay.idleProofSha256, verified.idleProofSha256);

    await observe.execute({ sourceId: 'dynamic-before', url: origin + '/dynamic' });
    await assert.rejects(idle.execute({ sourceJobId: 'stable-job', idleId: 'dynamic-proof', beforeSourceId: 'dynamic-before',
      afterSourceId: 'dynamic-after', url: origin + '/dynamic' }), /View changed/);
    await assert.rejects(fs.access(path.join(directory, 'evidence', 'dynamic-after.json')), /ENOENT/);
    const tampered = { ...JSON.parse(await fs.readFile(verified.idleProofPath, 'utf8')), requestOpen: true };
    await fs.writeFile(verified.idleProofPath, JSON.stringify(tampered));
    await assert.rejects(idle.execute(args), /replay disagrees/);
  } finally {
    await extension?.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
});
