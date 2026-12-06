import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { cleanupGeminiTabs } from '../mcp/chrome-cdp.mjs';

const origin = 'https://gemini.google.com';

function page(id, state = {}) {
  return {
    target: { type: 'page', id, url: origin + '/app' + (state.home ? '' : '/' + id), webSocketDebuggerUrl: 'ws://fixture/' + id },
    state,
  };
}

function pageContext(tab) {
  const { state, target } = tab;
  const location = new URL(target.url);
  const control = {
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    getAttribute: () => state.generating ? 'Stop response' : 'Continue generating',
    classList: { contains: () => false },
  };
  const composer = {
    querySelector: () => state.attachment || null,
    querySelectorAll: () => [],
  };
  const input = {
    closest: () => composer,
    querySelector: () => null,
    textContent: state.draft || '',
  };
  const reply = { querySelector: () => ({ textContent: 'Finished model reply' }) };
  const document = {
    visibilityState: state.visible ? 'visible' : 'hidden',
    hasFocus: () => Boolean(state.focused),
    querySelector: (selector) => selector.startsWith('rich-textarea') ? input : null,
    querySelectorAll: (selector) => {
      if (selector === 'button') return state.generating || state.paused ? [control] : [];
      if (selector.startsWith('a[aria-current')) return state.saved === false ? [] : [location];
      if (selector.startsWith('model-response')) return state.home ? [] : [reply];
      if (selector === 'user-query') return state.home ? [] : [{ compareDocumentPosition: () => state.unanswered ? 2 : 4 }];
      throw new Error('Unknown page selector');
    },
  };
  const context = createContext({ location, document, getComputedStyle: () => ({ visibility: 'visible' }), Node: { DOCUMENT_POSITION_FOLLOWING: 4 } });
  if (state.busy) {
    runInContext("globalThis[Symbol.for('gemini-web-studio.composer')] = {expires: Date.now() + 60000}", context);
  }
  return context;
}

test('cleanup keeps recent, active, unsaved and unfinished pages and rechecks drafts after preview', async (t) => {
  const tabs = new Map([
    page('current'),
    page('recent'),
    page('older'),
    page('changed'),
    page('visible', { visible: true, focused: true }),
    page('other-window', { windowId: 2 }),
    page('empty-home', { home: true, visible: true }),
    page('draft-home', { home: true, draft: 'unfinished task' }),
    page('generating', { generating: true }),
    page('paused', { paused: true }),
    page('busy', { busy: true }),
    page('draft', { draft: 'unsent' }),
    page('attachment', { attachment: true }),
    page('not-saved', { saved: false }),
    page('awaiting-reply', { unanswered: true }),
  ].map((tab) => [tab.target.id, tab]));
  const closed = [];
  t.mock.method(globalThis, 'fetch', async (address) => {
    const { pathname } = new URL(address);
    if (pathname === '/json/version') return Response.json({ webSocketDebuggerUrl: 'ws://fixture/browser' });
    assert.equal(pathname, '/json/list');
    return Response.json(Array.from(tabs.values(), (tab) => tab.target));
  });
  const originalSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = originalSocket; });
  globalThis.WebSocket = class FixtureSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;

    constructor(url) {
      super();
      const id = new URL(url).pathname.slice(1);
      this.context = id === 'browser' ? null : pageContext(tabs.get(id));
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }

    send(wire) {
      const { id, method, params } = JSON.parse(wire);
      let result;
      if (method === 'Runtime.evaluate') {
        result = { result: { value: runInContext(params.expression, this.context) } };
      } else if (method === 'Browser.getWindowForTarget') {
        result = { windowId: tabs.get(params.targetId).state.windowId || 1 };
      } else {
        assert.equal(method, 'Target.closeTarget');
        closed.push(params.targetId);
        result = { success: tabs.delete(params.targetId) };
      }
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) })));
    }

    close() { this.dispatchEvent(new Event('close')); }
  };

  const preview = await cleanupGeminiTabs({ keepRecent: 2, dryRun: true });
  assert.equal(preview.conversationTabs, 13);
  assert.equal(preview.homeTabs, 2);
  assert.equal(preview.eligible, 3);
  assert.equal(preview.closed, 0);
  assert.deepEqual(closed, []);

  tabs.get('changed').state.draft = 'new unsent draft';
  const cleaned = await cleanupGeminiTabs({ keepRecent: 2 });
  assert.equal(cleaned.closed, 2);
  assert.equal(cleaned.skipped, 11);
  assert.deepEqual(closed, ['older', 'empty-home']);
});

test('opens and switches conversations in the fixed tab while preserving a user draft', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'gws-fixed-tab-'));
  const configPath = join(profileDir, 'storage.config.json');
  writeFileSync(configPath, JSON.stringify({ chrome: { profileDir } }));
  const previousConfig = process.env.GEMINI_WEB_STUDIO_CONFIG;
  process.env.GEMINI_WEB_STUDIO_CONFIG = configPath;
  const previousSocket = globalThis.WebSocket;
  t.after(() => {
    if (previousConfig === undefined) delete process.env.GEMINI_WEB_STUDIO_CONFIG;
    else process.env.GEMINI_WEB_STUDIO_CONFIG = previousConfig;
    globalThis.WebSocket = previousSocket;
    rmSync(profileDir, { recursive: true, force: true });
  });

  const { openGeminiWeb, askGeminiWeb } = await import('../mcp/chrome-cdp.mjs?fixed-tab');
  const prior = page('prior').target;
  const fixed = page('fixed', { home: true }).target;
  const storage = new Map();
  let draft = '';
  const focused = [];
  const navigations = [];
  t.mock.method(globalThis, 'fetch', async (address) => {
    const { pathname } = new URL(address);
    if (pathname === '/json/version') return Response.json({ webSocketDebuggerUrl: 'ws://fixture/browser' });
    assert.equal(pathname, '/json/list', 'must never create another tab');
    return Response.json([prior, fixed]);
  });
  const home = origin + '/app';
  const context = createContext({
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    URL,
    document: {
      querySelector: (selector) => selector.startsWith('rich-textarea')
        ? { textContent: draft, closest: () => null, querySelector: () => null }
        : null,
      querySelectorAll: (selector) => selector === 'a[href]' ? [home, prior.url].map((url) => ({
        href: url,
        getClientRects: () => [{}],
        hasAttribute: () => false,
        click() { fixed.url = url; navigations.push(url); },
      })) : [],
    },
  });
  globalThis.WebSocket = class FixtureSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;

    constructor(url) {
      super();
      assert.equal(url, fixed.webSocketDebuggerUrl);
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }

    send(wire) {
      const { id, method, params } = JSON.parse(wire);
      let result = {};
      if (method === 'Runtime.evaluate') {
        const value = params.expression.includes('return { status, href, title, hasInput, currentModel }')
          ? { status: 'READY', href: fixed.url, hasInput: true, currentModel: 'Neon High' }
          : runInContext(params.expression, context);
        result = { result: { value } };
      } else if (method === 'Page.bringToFront') {
        focused.push(fixed.id);
      } else {
        assert.ok(['Page.enable', 'Runtime.enable'].includes(method), method);
      }
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) })));
    }

    close() { this.dispatchEvent(new Event('close')); }
  };

  assert.equal((await openGeminiWeb({ chatUrl: prior.url })).href, prior.url);
  draft = 'keep this draft';
  assert.equal((await askGeminiWeb({ prompt: 'Do not replace the local draft.' })).status, 'UNSENT_DRAFT');
  assert.deepEqual(navigations, [prior.url]);
  draft = '';
  assert.equal((await openGeminiWeb({ newChat: true })).href, home);
  assert.deepEqual(navigations, [prior.url, home]);
  assert.deepEqual(focused, ['fixed', 'fixed', 'fixed']);
  assert.equal(storage.size, 0);
});
