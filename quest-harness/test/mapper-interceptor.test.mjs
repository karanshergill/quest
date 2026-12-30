import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createInterceptorBrowserExtension, inspectInterceptorReadiness,
  parseInterceptorJson, withIdleCdpDeadline, IdleCdpTimeoutError } from '../mapper-interceptor.mjs';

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
      authProbe: { url: `${origin}/profile?tab=location`, pathPrefix: '/profile', requiredText: 'sEtTiNgS' } },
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
    assert.equal(JSON.parse(await fs.readFile(tabClick.interactionReceiptPath, 'utf8')).targetRef, 'e14');
    assert.equal(mock.actionCount, 1);
    const action = { interactionId: 'click-next', beforeSourceId: 'before', url: `${origin}/explore`,
      action: 'click', selector: '#next', value: '' };
    const performed = await invoke(extension, 'interact_page', action);
    assert.match(performed.interactionReceiptSha256, /^[a-f0-9]{64}$/);
    assert.equal(JSON.parse(await fs.readFile(performed.interactionReceiptPath, 'utf8')).targetRef, 'e7');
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

function autoInterceptor({ contexts = ['other-profile', 'matching-profile'], matching = ['matching-profile'] } = {}) {
  const calls = [];
  let managed;
  const run = async (_executable, argv) => {
    calls.push(argv);
    const [verb, ...args] = argv;
    if (verb === 'contexts') return contexts;
    const context = argv[argv.indexOf('--context') + 1];
    if (verb === 'tabs') return { success: true, data: [
      ...(matching.includes(context) ? [{ id: 21, url: `${origin}/profile?tab=location`,
        title: 'Existing tab', managed: false, group: null }] : []),
      ...(managed?.context === context ? [managed] : []),
    ] };
    if (verb === 'open') {
      const groupName = argv[argv.indexOf('--group') + 1];
      managed = { id: 22, url: args[0], title: 'Explore', managed: true,
        group: groupName, context };
      return { success: true, data: { tabId: managed.id, url: managed.url } };
    }
    if (verb === 'read') return { success: true, data: { tree: '- button "Sign in"', text: 'Sign in' } };
    if (verb === 'screenshot') {
      await fs.writeFile(args[args.indexOf('--out') + 1], Buffer.from('guest-screenshot'));
      return { filePath: args[args.indexOf('--out') + 1] };
    }
    throw new Error(`Unexpected auto-discovery command: ${verb}`);
  };
  return { run, calls };
}

test('domain-only Interceptor chooses the profile with an in-scope tab and keeps identity unknown', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-interceptor-auto-'));
  const mock = autoInterceptor();
  const jobId = 'domain-only-001';
  const extension = createInterceptorBrowserExtension({
    allowedOrigins: [origin], evidenceRoot: path.join(directory, 'evidence'), jobId,
    interceptor: {},
  }, { run: mock.run });
  try {
    const listed = await invoke(extension, 'list_scoped_pages', {});
    assert.deepEqual(listed.pages, []);
    assert.deepEqual(listed.entryCandidates, [`${origin}/profile?tab=location`]);
    assert.match(listed.note, /identity is unknown/);
    const observed = await invoke(extension, 'observe_page', { sourceId: 'guest-entry', url: `${origin}/explore` });
    assert.equal(observed.url, `${origin}/explore`);
    assert.match(observed.preview, /Sign in/);
    const expectedGroup = `quest_${createHash('sha256').update(jobId).digest('hex').slice(0, 20)}`;
    const opened = mock.calls.find((call) => call[0] === 'open');
    assert.equal(opened[1], `${origin}/explore`);
    assert.equal(opened[opened.indexOf('--context') + 1], 'matching-profile');
    assert.equal(opened[opened.indexOf('--group') + 1], expectedGroup);
    assert.ok(mock.calls.every((call) => !call.includes('--any-tab')));
    assert.equal(mock.calls.some((call) => call[0] === 'navigate'), false);
  } finally {
    await extension.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('domain-only Interceptor refuses ambiguous profile selection', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-interceptor-ambiguous-'));
  const mock = autoInterceptor({ matching: ['other-profile', 'matching-profile'] });
  const extension = createInterceptorBrowserExtension({
    allowedOrigins: [origin], evidenceRoot: path.join(directory, 'evidence'), jobId: 'ambiguous',
    interceptor: {},
  }, { run: mock.run });
  try {
    await assert.rejects(tool(extension, 'list_scoped_pages').execute({}), /Multiple Interceptor contexts have in-scope tabs/);
    assert.equal(mock.calls.some((call) => call[0] === 'open'), false);
  } finally {
    await extension.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('domain-only Interceptor refuses multiple profiles when none has a scoped tab', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-interceptor-no-match-'));
  const mock = autoInterceptor({ matching: [] });
  const extension = createInterceptorBrowserExtension({
    allowedOrigins: [origin], evidenceRoot: path.join(directory, 'evidence'), jobId: 'no-match',
    interceptor: {},
  }, { run: mock.run });
  try {
    await assert.rejects(tool(extension, 'list_scoped_pages').execute({}), /Multiple Interceptor contexts are available without an in-scope tab/);
    assert.equal(mock.calls.some((call) => call[0] === 'open'), false);
  } finally {
    await extension.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('domain-only Interceptor uses the sole connected context when no scoped tab is open', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-interceptor-sole-'));
  const mock = autoInterceptor({ contexts: ['sole-profile'], matching: [] });
  const extension = createInterceptorBrowserExtension({
    allowedOrigins: [origin], evidenceRoot: path.join(directory, 'evidence'), jobId: 'sole',
    interceptor: {},
  }, { run: mock.run });
  try {
    const observed = await invoke(extension, 'observe_page', { sourceId: 'entry', url: `${origin}/` });
    assert.equal(observed.url, `${origin}/`);
    const opened = mock.calls.find((call) => call[0] === 'open');
    assert.equal(opened[opened.indexOf('--context') + 1], 'sole-profile');
  } finally {
    await extension.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('Interceptor leaves idle state unverified without an in-flight request observer', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-interceptor-idle-'));
  const mock = mockInterceptor();
  const extension = createInterceptorBrowserExtension(config(directory), { run: mock.run });
  try {
    await invoke(extension, 'observe_page', { sourceId: 'idle-before', url: `${origin}/explore` });
    await assert.rejects(tool(extension, 'verify_idle_page').execute({
      sourceJobId: 'fixture-001', idleId: 'idle-proof',
      beforeSourceId: 'idle-before', afterSourceId: 'idle-after', url: `${origin}/explore`,
    }), /idleCdpUrl for in-flight request evidence/);
    await assert.rejects(fs.access(path.join(config(directory).evidenceRoot,
      'job-' + createHash('sha256').update('fixture-001').digest('hex').slice(0, 16),
      'idle-after.json')), /ENOENT/);
    assert.equal(mock.calls.some((call) => call[0] === 'act'), false);
  } finally {
    await extension.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('read-only preflight reports a missing Interceptor context before mapping', async () => {
  const calls = [];
  const result = await inspectInterceptorReadiness({
    allowedOrigins: [origin], interceptor: {},
  }, { run: async (_executable, args) => {
    calls.push(args);
    return { success: true, data: [] };
  } });
  assert.equal(result.status, 'blocked');
  assert.deepEqual(result.blockers.map((item) => item.code), ['no_connected_context']);
  assert.equal(result.idleCdp.status, 'not_configured');
  assert.ok(result.limitations.some((item) => item.code === 'idle_cdp_not_configured'));
  assert.deepEqual(calls, [['contexts', '--json']]);
});

test('read-only preflight sees a scoped tab and reachable idle observer without driving a page', async () => {
  const calls = [], fetches = [];
  const result = await inspectInterceptorReadiness({
    allowedOrigins: [origin], interceptor: { idleCdpUrl: 'http://127.0.0.1:9222' },
  }, {
    run: async (_executable, args) => {
      calls.push(args);
      if (args[0] === 'contexts') return { success: true, data: [{ id: contextId }] };
      return { success: true, data: [{ id: 7, url: origin + '/explore?token=private' }] };
    },
    fetchImpl: async (url) => {
      fetches.push(String(url));
      return { ok: true, json: async () => ({ webSocketDebuggerUrl:
        'ws://127.0.0.1:9222/devtools/browser/example' }) };
    },
  });
  assert.equal(result.status, 'ready');
  assert.equal(result.scopedTabCount, 1);
  assert.equal(result.idleCdp.status, 'reachable');
  assert.deepEqual(calls.map((args) => args[0]), ['contexts', 'tabs']);
  assert.deepEqual(fetches, ['http://127.0.0.1:9222/json/version']);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('preflight distinguishes an out-of-scope managed tab from a missing context', async () => {
  const result = await inspectInterceptorReadiness({
    allowedOrigins: [origin], interceptor: { contextId, group },
  }, { run: async (_executable, args) => args[0] === 'contexts'
    ? { success: true, data: [{ id: contextId }] }
    : { success: true, data: [{
      id: 7, url: 'https://access.mercor.com/login?token=private',
      managed: true, group: { label: group },
    }] } });
  assert.equal(result.status, 'blocked');
  assert.deepEqual(result.blockers.map((item) => item.code), ['managed_tab_outside_scope']);
  assert.match(result.blockers[0].detail, /https:\/\/access\.mercor\.com/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('unavailable CDP idle observer is a recorded limitation, not a UI mapping blocker', async () => {
  const result = await inspectInterceptorReadiness({
    allowedOrigins: [origin], interceptor: { idleCdpUrl: 'http://127.0.0.1:9222' },
  }, {
    run: async (_executable, args) => args[0] === 'contexts'
      ? { success: true, data: [{ id: contextId }] }
      : { success: true, data: [] },
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.equal(result.status, 'ready');
  assert.equal(result.idleCdp.status, 'unavailable');
  assert.ok(result.limitations.some((item) => item.code === 'idle_cdp_unavailable'));
  assert.ok(result.limitations.some((item) => item.code === 'no_scoped_tab'));
});


test('hung attached tab cannot create an idle proof or after-capture', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-idle-cdp-hang-'));
  const settings = config(directory);
  settings.interceptor.idleCdpUrl = 'http://127.0.0.1:9222';
  settings.interceptor.idleCdpTimeoutMs = 1000;
  const mock = mockInterceptor();
  let disconnected = false;
  const page = {
    url: () => `${origin}/explore`,
    on() {}, off() {},
    waitForLoadState: async () => {},
    evaluate: () => disconnected
      ? Promise.reject(new Error('CDP disconnected'))
      : new Promise(() => {}),
  };
  const observer = {
    contexts: () => [{ pages: () => [page] }],
    close: async () => { disconnected = true; },
  };
  const extension = createInterceptorBrowserExtension(settings, {
    run: mock.run, connectCdp: async () => observer,
  });
  try {
    await invoke(extension, 'observe_page', {
      sourceId: 'idle-before', url: `${origin}/explore`,
    });
    await assert.rejects(tool(extension, 'verify_idle_page').execute({
      sourceJobId: 'fixture-001', idleId: 'idle-proof',
      beforeSourceId: 'idle-before', afterSourceId: 'idle-after',
      url: `${origin}/explore`,
    }), (error) => error instanceof IdleCdpTimeoutError);
    assert.equal(disconnected, true);
    const jobRoot = path.join(settings.evidenceRoot,
      'job-' + createHash('sha256').update('fixture-001').digest('hex').slice(0, 16));
    await assert.rejects(fs.access(path.join(jobRoot, 'idle-proof.idle.json')), /ENOENT/);
    await assert.rejects(fs.access(path.join(jobRoot, 'idle-after.json')), /ENOENT/);
    assert.equal(mock.calls.some((call) => call[0] === 'act'), false);
  } finally {
    await extension.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('unresponsive CDP evaluation times out without accepting idle proof', async () => {
  let release;
  const never = new Promise((resolve) => { release = resolve; });
  const began = Date.now();
  await assert.rejects(
    withIdleCdpDeadline('read probe', () => never, 1000),
    (error) => error instanceof IdleCdpTimeoutError && /read probe/.test(error.message),
  );
  assert.ok(Date.now() - began < 3000);
  release();
});

test('invalid CDP deadline is rejected before attaching to a browser', async () => {
  const settings = config('/tmp');
  settings.interceptor.idleCdpTimeoutMs = 0;
  assert.throws(() => createInterceptorBrowserExtension(settings),
    /idleCdpTimeoutMs must be 1000–30000 ms/);
});
