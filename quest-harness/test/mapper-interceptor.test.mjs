import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createInterceptorBrowserExtension, parseInterceptorJson } from '../mapper-interceptor.mjs';

const origin = 'https://work.mercor.com';
const contextId = 'fixture-context';
const group = 'quest_fixture_001';

function mockInterceptor({ signedIn = true } = {}) {
  let tab;
  let actionCount = 0;
  const calls = [];
  const run = async (_executable, argv) => {
    calls.push(argv);
    const [verb, ...args] = argv;
    assert.ok(argv.includes('--context') && argv.includes(contextId));
    assert.ok(argv.includes('--group') && argv.includes(group));
    if (verb === 'tabs') return { success: true, data: tab ? [tab] : [] };
    if (verb === 'open') {
      tab = { id: 77, url: signedIn ? args[0] : `${origin}/login`, title: 'Mercor | Settings',
        managed: true, group: { label: group } };
      return { success: true, data: { tabId: tab.id, url: tab.url } };
    }
    if (verb === 'navigate') {
      tab.url = args[0];
      tab.title = 'Mercor | Explore';
      return { success: true, data: { url: tab.url } };
    }
    if (verb === 'read') return { success: true, data: {
      tree: tab.url.includes('/profile') ? '- heading "Settings"' : '- heading "Explore"\n- button "Next"',
      text: tab.url.includes('/profile') ? 'Settings Location' : `Explore ${actionCount ? 'Done' : 'Ready'}`,
    } };
    if (verb === 'screenshot') {
      assert.equal(argv.includes('--json'), false, 'the screenshot must not return a large data URL');
      const target = args[args.indexOf('--out') + 1];
      await fs.writeFile(target, Buffer.from(`fake-png-${actionCount}`));
      return { filePath: target };
    }
    if (verb === 'links') return { success: true, data: [
      { href: '/profile?tab=location', text: 'Settings' },
      { href: '/explore?search=secret', text: 'Explore' },
      { href: 'https://example.com/', text: 'External' },
    ] };
    if (verb === 'query') {
      if (args[0] === '[role=tab]') return { success: true, data: {
        count: 6, returned: 6, truncated: false,
        elements: ['Contracts', 'Offers', 'Amendments', 'Applications', 'Assessments', 'Saved']
          .map((text, index) => ({ ref: `e${index + 10}`, tag: 'BUTTON', text })),
      } };
      return { success: true, data: { count: 1, elements: [{ ref: 'e7', tag: 'BUTTON', text: 'Next' }] } };
    }
    if (['act', 'type', 'select', 'keys'].includes(verb)) {
      actionCount++;
      return { success: true, data: { diff: 'Changed' } };
    }
    if (verb === 'focus') return { success: true, data: {} };
    throw new Error(`Unexpected mock command: ${verb}`);
  };
  return { run, calls, get actionCount() { return actionCount; } };
}

function config(directory) {
  return {
    allowedOrigins: [origin], evidenceRoot: path.join(directory, 'evidence'), jobId: 'fixture-001',
    interceptor: { contextId, group,
      authProbe: { url: `${origin}/profile?tab=location`, pathPrefix: '/profile', requiredText: 'Settings' } },
  };
}

function tool(extension, name) { return extension.tools.find((entry) => entry.name === name); }
async function invoke(extension, name, input) {
  return JSON.parse((await tool(extension, name).execute(input)).output[0].text);
}

test('Interceptor captures a signed-in managed tab, scopes links, and makes actions replay safe', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-interceptor-'));
  const mock = mockInterceptor();
  const extension = createInterceptorBrowserExtension(config(directory), { run: mock.run });
  try {
    const empty = await invoke(extension, 'list_scoped_pages', {});
    assert.equal(empty.pages.length, 0);
    const first = await invoke(extension, 'observe_page', { sourceId: 'before', url: `${origin}/explore` });
    assert.equal(first.url, `${origin}/explore`);
    assert.match(first.preview, /Explore/);
    assert.match(first.screenshotSha256, /^[a-f0-9]{64}$/);
    assert.equal((await fs.stat(first.screenshotPath)).mode & 0o777, 0o600);
    assert.match(first.screenshotPath, /job-[a-f0-9]{16}\/before\.png$/);
    assert.ok(mock.calls.some((call) => call[0] === 'open' && call[1].includes('/profile')));
    assert.ok(mock.calls.some((call) => call[0] === 'navigate' && call[1].endsWith('/explore')));
    assert.equal(mock.calls.some((call) => call.includes('--any-tab')), false);
    assert.equal((await invoke(extension, 'list_scoped_pages', {})).pages[0].url, `${origin}/explore`);
    const links = await invoke(extension, 'list_scoped_links', { url: `${origin}/explore` });
    assert.deepEqual(links.links, [
      { href: `${origin}/profile?tab=location`, accessibleText: 'Settings' },
      { href: `${origin}/explore`, accessibleText: 'Explore' },
    ]);
    const tabs = await invoke(extension, 'query_scoped_elements', {
      url: `${origin}/explore`, selector: '[role=tab]',
    });
    assert.equal(tabs.count, 6);
    assert.equal(tabs.returned, 6);
    assert.deepEqual(tabs.elements.map((item) => [item.ref, item.text]), [
      ['e10', 'Contracts'], ['e11', 'Offers'], ['e12', 'Amendments'],
      ['e13', 'Applications'], ['e14', 'Assessments'], ['e15', 'Saved'],
    ]);
    await assert.rejects(tool(extension, 'interact_page').execute({
      interactionId: 'unknown-ref', beforeSourceId: 'before', url: `${origin}/explore`,
      action: 'click', selector: 'ref:e99', value: '',
    }), /recent query/);
    assert.equal(mock.actionCount, 0);
    const tabClick = await invoke(extension, 'interact_page', {
      interactionId: 'click-assessments', beforeSourceId: 'before', url: `${origin}/explore`,
      action: 'click', selector: 'ref:e14', value: '',
    });
    assert.match(tabClick.interactionReceiptSha256, /^[a-f0-9]{64}$/);
    assert.equal(mock.actionCount, 1);
    const action = { interactionId: 'click-next', beforeSourceId: 'before', url: `${origin}/explore`,
      action: 'click', selector: '#next', value: '' };
    const performed = await invoke(extension, 'interact_page', action);
    assert.match(performed.interactionReceiptSha256, /^[a-f0-9]{64}$/);
    assert.equal(mock.actionCount, 2);
    const replay = await invoke(extension, 'interact_page', action);
    assert.equal(replay.reused, true);
    assert.equal(mock.actionCount, 2);
    const after = await invoke(extension, 'observe_page', { sourceId: 'after', url: '' });
    assert.match(after.preview, /Done/);
    assert.ok(Date.parse(after.capturedAt) >= Date.parse(performed.performedAt));
    assert.equal((await invoke(extension, 'observe_page', { sourceId: 'before', url: `${origin}/explore` })).reused, true);
    await assert.rejects(tool(extension, 'observe_page').execute({ sourceId: 'outside', url: 'https://example.com/' }), /outside mapper scope/);
    await fs.writeFile(path.join(path.dirname(first.screenshotPath), 'uncertain.interaction.json'), JSON.stringify({
      interactionId: 'uncertain', beforeSourceId: 'before', action: 'click', selector: '#next', status: 'started',
    }));
    await assert.rejects(tool(extension, 'interact_page').execute({ ...action, interactionId: 'uncertain' }), /outcome is uncertain/);
  } finally {
    await extension.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('Interceptor refuses a profile that redirects to sign-in before capture', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-interceptor-auth-'));
  const mock = mockInterceptor({ signedIn: false });
  const extension = createInterceptorBrowserExtension(config(directory), { run: mock.run });
  try {
    await assert.rejects(tool(extension, 'observe_page').execute({ sourceId: 'blocked', url: `${origin}/explore` }), /Authenticated probe redirected/);
    assert.equal(mock.calls.some((call) => call[0] === 'screenshot'), false);
    assert.equal(mock.calls.some((call) => call[0] === 'navigate' && call[1].endsWith('/explore')), false);
  } finally {
    await extension.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('Interceptor JSON parser tolerates a trace prefix but requires a complete reply', () => {
  assert.deepEqual(parseInterceptorJson('[1234abcd] → read\n{"success":true,"data":{"text":"Ready"}}'),
    { success: true, data: { text: 'Ready' } });
  assert.throws(() => parseInterceptorJson('not json'), /complete JSON/);
});
