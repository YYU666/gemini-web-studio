import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, afterEach } from 'node:test';
import { runInNewContext } from 'node:vm';

const home = fs.mkdtempSync(join(tmpdir(), 'gws-boundary-'));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = process.env.USERPROFILE = home;
const { FLOW_HOME } = await import('../mcp/flow-browser.mjs').finally(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
assert.equal(FLOW_HOME, join(home, '.gemini-web-studio', 'flow'));
const { execute } = await import('../mcp/ego-round.mjs');
const { runFlow } = await import('../mcp/flow.mjs');
fs.mkdirSync(FLOW_HOME, { recursive: true });
const [binding, marker, lock] = ['mu-ultra.sha256', 'ego-space.sha256', 'generation.lock'].map(n => join(FLOW_HOME, n));
afterEach(() => { for (const path of [binding, marker, lock]) fs.rmSync(path, { force: true }); });
const sha = text => createHash('sha256').update(text).digest('hex');

const user = 'private-user@example.test';
const legacy = 'https://flow.google.com/', labs = 'https://labs.google/fx/tools/flow/';
const outside = 'https://private-origin.test/widget', trusted = 'https://sub.cdn.gstatic.com/widget';
const root = 'private-root', child = 'private-child';
const event = (name, params) => ({ method: 'Page.' + name, params });
const commit = frame => event('frameNavigated', { frame: { ...frame } });
const request = (frameId, url) => event('frameRequestedNavigation', { frameId, url });
const widget = url => ({ id: child, parentId: root, loaderId: 'private-widget', url });
const activity = url => [event('frameAttached', { frameId: child, parentFrameId: root }),
  request(child, url), event('frameStartedLoading', { frameId: child }), commit(widget(url))];

// Exercise the real page callbacks against a synthetic ready document. The
// event stream, frame snapshots and visible DOM deliberately vary independently.
function evaluate(fn, data, f) {
  const element = (innerText = '', ariaLabel) => ({
    innerText, ariaLabel, isConnected: true, closest: () => null, getClientRects: () => [{}],
    checkVisibility: () => true, click: () => f.trace.push('click'),
  });
  const header = element('', 'Google Account: test (' + f.email + ')');
  const iframe = { ...element(), src: f.visible ? trusted : outside,
    getClientRects: () => f.visible ? [{}] : [], checkVisibility: () => !!f.visible };
  const document = {
    readyState: 'complete', body: element(), hasFocus: () => false,
    querySelector: q => document.querySelectorAll(q)[0] ?? null,
    querySelectorAll(q) {
      const selectors = q.replaceAll('"', '').split(',').map(x => x.trim());
      if (selectors.includes('iframe')) return [iframe];
      if (selectors.includes('[role=alert]') && f.alert) return [element('Please wait')];
      if (selectors.includes('button')) return [header, element('New project')];
      return [];
    },
  };
  const getComputedStyle = el => ({ visibility: 'visible', display: el === iframe && !f.visible ? 'none' : 'block', opacity: '1' });
  return runInNewContext('(' + fn + ')(data)', {
    location: new URL(f.frame.url), document, data, URL, crypto, TextEncoder, getComputedStyle,
  });
}

function session(t, options = {}) {
  const trace = [], queue = [];
  const tab = { label: 'p1', targetId: 'private-target', openedBy: 'agent' };
  const frame = { id: root, loaderId: 'private-ntp', url: 'chrome://new-tab-page/' };
  const f = { frame, trace, queue, tab, tabs: [tab], email: user, ...options };
  if (!f.unbound) fs.writeFileSync(binding, sha(user), { flag: 'wx' });
  const rename = fs.renameSync;
  const spy = t.mock.method(fs, 'renameSync', (src, dst) => {
    rename(src, dst);
    if (dst === marker) trace.push('publish');
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
    assert.ok(!trace.includes('click') && !trace.includes('move') && !fs.existsSync(lock));
    assert.ok(!trace.includes('foreign'));
  });
  let exists = !!f.resumed, landed = false, samples = 0, reads = 0;
  const page = {
    ...tab, spaceId: 42, url: () => frame.url, snapshot() {}, events: () => queue.splice(0),
    goto(href) {
      const target = new URL(href).href;
      trace.push([legacy, labs].includes(target) ? 'goto' : 'foreign');
      landed = true;
      Object.assign(frame, { url: f.destination ?? target, loaderId: 'private-home' });
      queue.push(...(f.batch?.(frame) ?? [commit(frame)]));
    },
    cdp(method) {
      if (method !== 'Page.getFrameTree') return {};
      const tree = { frame: { ...frame } };
      const url = landed ? f.homeTree?.(++samples) : f.ntpTree;
      if (url || url === '') tree.childFrames = [{ frame: widget(url) }];
      return { frameTree: tree };
    },
    async evaluate(fn, data) {
      const result = await evaluate(fn, data, f);
      if (fn.name === 'flowIdle') f.idle?.(f, ++reads);
      if (data?.[0] === 'status') {
        trace.push('status');
        f.status?.(f);
      }
      return result;
    },
    mouse: { click: () => trace.push('click'), move: () => trace.push('move') },
  };
  const task = { name: 'GWS-flow', ownership: 'agent', spaceId: 42, tabs: () => f.tabs, page: () => page,
    finish(options) { assert.deepEqual(options, { keep: [] }); trace.push('finish'); exists = false; } };
  let creates = 0;
  const api = {
    listTaskSpaces: () => exists ? [{ name: task.name, id: 42, ownership: 'agent' }] : [],
    createTaskSpace() {
      creates++;
      exists = true;
      landed = false;
      Object.assign(frame, { url: 'chrome://new-tab-page/', loaderId: 'private-ntp' });
      return task;
    }, useTaskSpace: () => task,
  };
  const call = action => runFlow(action, {}, { ego: { cli: () => 'offline', invoke(_, req) {
    f.round?.(req.action);
    return execute(api, req);
  } } });
  return { trace, call, state: () => ({ creates, exists, marker: fs.existsSync(marker) }) };
}

async function open(t, options) {
  const { call, trace } = session(t, options);
  const reply = await call('open');
  t.diagnostic(JSON.stringify({ status: reply.status, diagnostic: reply.diagnostic, finishStatus: reply.finishStatus, trace }));
  assert.doesNotMatch(JSON.stringify(reply), /private-|example\.test/);
  assert.equal(reply.submitted, false);
  assert.ok(!fs.existsSync(marker));
  return { reply, trace };
}

for (const retained of [false, true]) {
  test('hidden empty Flow child on ' + (retained ? 'retained Space resume' : 'independent finish'), async t => {
    let empty = retained, finishes = 0;
    const checkpoints = [];
    const { call, trace, state } = session(t, {
      homeTree: () => empty ? '' : undefined,
      round(action) {
        if (action !== 'finish') return;
        empty = true;
        checkpoints.push(fs.readFileSync(marker, 'utf8'));
        if (++finishes === 1 && retained) throw Error('lost finish transport');
      },
    });
    const first = await call('open'), afterOpen = state();
    const next = await call('status');
    const result = r => ({ ok: r.ok, status: r.status, diagnostic: r.diagnostic, finished: r.finished,
      finishStatus: r.finishStatus, finishDiagnostic: r.finishDiagnostic });
    t.diagnostic(JSON.stringify({ retained, first: result(first), afterOpen, next: result(next), end: state(), trace }));
    assert.ok(first.ok && first.identityMatched && first.bound && first.loggedIn && first.status === 'SIGNED_IN');
    assert.equal(first.finished, !retained);
    assert.equal(first.finishStatus, retained ? 'EGO_FINISH_FAILED' : undefined);
    assert.deepEqual(afterOpen, { creates: 1, exists: retained, marker: retained });
    assert.ok(next.ok && next.identityMatched && next.finished && next.status === 'SIGNED_IN');
    assert.equal(next.finishStatus, undefined);
    assert.deepEqual(state(), { creates: retained ? 1 : 2, exists: false, marker: false });
    assert.equal(checkpoints.length, 2);
    for (const value of checkpoints) assert.match(value, /^[a-f0-9]{64}:[a-f0-9]{64}$/);
    assert.equal(trace.filter(x => x === 'publish').length, 2);
    assert.equal(trace.filter(x => x === 'finish').length, retained ? 1 : 2);
  });
}

test('hidden empty child becoming visible after status blocks publication', async t => {
  const { reply, trace } = await refuse(t, { homeTree: () => '', status(f) { f.visible = true; } });
  assert.deepEqual(trace, ['goto', 'status']);
  assert.equal((reply.diagnostic ?? reply.finishDiagnostic).idle, 'VISIBLE_FRAME');
});

test('hidden empty child gives no authority without a binding', t => refuse(t, { homeTree: () => '', unbound: true }));

async function accept(t, options) {
  const { reply, trace } = await open(t, options);
  assert.ok(reply.ok && reply.identityMatched && reply.finished);
  assert.deepEqual(trace, ['goto', 'status', 'publish', 'finish']);
}

async function refuse(t, options) {
  const { reply, trace } = await open(t, options);
  assert.ok(!trace.includes('publish') && !trace.includes('finish') && !reply.finished);
  return { reply, trace };
}

for (const [name, options] of [
  ['exact Labs landing', { destination: labs }],
  ['original Flow landing', { destination: legacy }],
  ['outgoing NTP request', { ntpTree: 'about:blank', batch: f => [request(child, outside), commit(f)] }],
  ['outgoing hidden tree', { ntpTree: outside }],
  ['hidden child on the landing snapshot', { homeTree: n => n === 1 && outside }],
  ['mixed batch with reused child ID', { batch: f => [...activity(outside), commit(f),
    event('frameDetached', { frameId: child, reason: 'remove' }), ...activity(outside)] }],
  ['hidden events queued during idle', { idle(f, n) { if (n === 1) f.queue.push(...activity(outside)); } }],
]) test('fresh Flow open accepts ' + name, t => accept(t, options));

for (const destination of ['https://labs.google/', 'https://labs.google/flow', labs + 'other',
  labs + '?private-token', labs + '#private-fragment', 'https://labs.google.evil.test/fx/tools/flow/']) {
  test('Flow rejects landing outside the exact route ' + destination, async t => {
    const { reply, trace } = await refuse(t, { destination });
    assert.equal(reply.status, 'PAGE_CHANGED');
    assert.deepEqual(trace, ['goto']);
  });
}

for (const [name, batch, method] of [
  ['foreign root round trip', f => [...activity(outside), commit({ ...f, url: outside }), commit(f)], 'frameNavigated'],
  ['root posing as child', f => [commit({ ...f, parentId: child }), commit(f)]],
  ['another root', f => [commit({ ...f, id: 'unknown' }), commit(f)]],
  ['conflicting identity', f => [{ ...request(child, outside), frameId: root }, commit(f)]],
  ['missing frame ID', f => [request(undefined, outside), commit(f)]],
  ['cross-origin history', f => [commit(f), event('navigatedWithinDocument', { frameId: root, url: labs, navigationType: 'historyApi' })]],
  ['refresh', f => [event('frameStartedNavigating', { frameId: root, url: f.url, navigationType: 'reload' }), commit(f)]],
  ['second home commit', f => [commit(f), commit(f)]],
  ['unreachable root', f => [commit({ ...f, unreachableUrl: outside })]],
]) test('startup child tolerance never hides ' + name, async t => {
  const { reply, trace } = await refuse(t, { batch });
  assert.equal(reply.status, 'PAGE_CHANGED');
  assert.deepEqual(trace, ['goto']);
  if (method) assert.equal(reply.diagnostic.event, 'Page.' + method);
});

// Inject only once status has run. These are new operations, not startup backlog.
const duringStatus = url => ({ status: f => f.queue.push(...activity(url)) });
for (const url of [trusted, 'https://nested.accounts.google.com/widget', 'about:srcdoc', 'about:blank']) {
  test('pinned Flow accepts hidden child ' + url, t => accept(t, duringStatus(url)));
}
for (const url of [outside, 'https://notgoogle.com/', 'https://www.google.com.evil.test/',
  'https://google.com/', 'https://gstatic.com/', 'https://user@cdn.gstatic.com/',
  'http://www.google.com/', 'about:srcdoc#private-fragment', 'about:blank?private-token']) {
  test('pinned Flow rejects child ' + url, async t => {
    const { reply, trace } = await refuse(t, duringStatus(url));
    assert.deepEqual(trace, ['goto', 'status']);
    assert.equal(reply.status, 'PAGE_CHANGED');
    assert.equal(reply.diagnostic.event, 'Page.frameRequestedNavigation');
  });
}

for (const [name, change] of [
  ['root pending', f => f.queue.push(request(root, trusted))],
  ['root changes loader', f => { f.frame.loaderId = 'private-replaced'; }],
  ['target replaced', f => { f.tab.targetId = 'private-replaced'; }],
  ['extra page', f => f.tabs.push({ ...f.tab, label: 'p2', targetId: 'private-other' })],
  ['account replaced', f => { f.email = 'private-other@example.test'; }],
  ['binding replaced', () => fs.writeFileSync(binding, sha('private-other@example.test'))],
  ['trusted iframe becomes visible', f => { f.visible = true; }],
  ['visible alert appears', f => { f.alert = true; }],
]) test('no marker if ' + name + ' after status', async t => {
  const { trace } = await refuse(t, { status: change });
  assert.deepEqual(trace, ['goto', 'status']);
});

test('a visible trusted iframe prevents idle authorization', t => refuse(t, { visible: true }));
test('no binding means no publication on an otherwise ready home', t => refuse(t, { unbound: true }));

test('late startup events cannot mask a root change during the idle read', async t => {
  const { reply, trace } = await refuse(t, { idle(f, n) {
    if (n === 1) f.queue.push(...activity(outside), commit({ ...f.frame, url: outside }), commit(f.frame));
  } });
  assert.deepEqual(trace, ['goto']);
  assert.equal(reply.diagnostic.event, 'Page.frameNavigated');
  assert.equal(reply.diagnostic.frame, 'root');
});

test('the same external URL tolerated during startup is blocked when requested again after status', async t => {
  const { reply, trace } = await refuse(t, { batch: f => [commit(f), ...activity(outside)], ...duringStatus(outside) });
  assert.deepEqual(trace, ['goto', 'status']);
  assert.equal(reply.diagnostic.event, 'Page.frameRequestedNavigation');
});
test('no fresh-page exception for an existing unmarked Space', async t => {
  const { reply, trace } = await refuse(t, { resumed: true });
  assert.deepEqual(trace, []);
  assert.equal(reply.status, 'EGO_SPACE_UNVERIFIED');
});

test('a previously observed home can restate its URL while idle is checked', t => accept(t, {
  batch: () => [],
  idle(f, n) {
    if (n === 1) f.queue.push(event('navigatedWithinDocument', {
      frameId: root, url: legacy.slice(0, -1), navigationType: 'historyApi', loaderId: f.frame.loaderId,
    }));
  },
}));

test('an accepted home history event cannot hide a silent loader swap', async t => {
  const { reply, trace } = await refuse(t, {
    batch: f => [commit(f), event('navigatedWithinDocument', { frameId: root, url: legacy, navigationType: 'historyApi' })],
    idle(f, n) { if (n === 1) f.frame.loaderId = 'private-replacement'; },
  });
  assert.deepEqual(trace, ['goto']);
  assert.equal(reply.diagnostic.reason, 'LOADER_CHANGED');
});
