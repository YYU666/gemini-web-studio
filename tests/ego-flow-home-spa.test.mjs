import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, afterEach } from 'node:test';
import { runInNewContext } from 'node:vm';

const home = fs.mkdtempSync(join(tmpdir(), 'gws-spa-'));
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
const { navigationFence } = await import('../mcp/ego-space.mjs');
const email = 'private@example.test';
const flow = 'https://flow.google.com/', labs = 'https://labs.google/fx/tools/flow/';
const root = 'private-root', loader = 'private-home', outside = 'https://private.test/';
const event = (method, params) => ({ method: 'Page.' + method, params });
const commit = url => event('frameNavigated', { frame: { id: root, loaderId: loader, url } });
const within = (url, fields) => event('navigatedWithinDocument', { frameId: root, url, ...fields });
const history = url => within(url, { navigationType: 'historyApi' });

// Synthetic Page.events() drains. A successful open must survive status,
// publication and a distinct finish round reading the same document.
async function run(t, { url = flow, tree = url, before = [], batches = [[commit(url)]], status, finish }) {
  fs.writeFileSync(binding, createHash('sha256').update(email).digest('hex'), { flag: 'wx' });
  const trace = [], queue = structuredClone(batches);
  const rename = fs.renameSync;
  const spy = t.mock.method(fs, 'renameSync', (src, dst) => {
    rename(src, dst);
    if (dst === marker) trace.push('publish');
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
    assert.ok(!trace.includes('mouse') && !trace.includes('foreign') && !fs.existsSync(lock));
  });
  const tab = { label: 'p1', targetId: 'private-target', openedBy: 'agent' };
  const entry = before.length ? flow : 'chrome://new-tab-page/';
  const node = (innerText, ariaLabel) => ({ innerText, ariaLabel, isConnected: true, closest: () => null,
    getClientRects: () => [{}], checkVisibility: () => true, click: () => trace.push('mouse') });
  const buttons = [node('', 'Google Account: test (' + email + ')'), node('New project')];
  const document = { readyState: 'complete', body: node(''), hasFocus: () => false,
    querySelector: () => null, querySelectorAll: q => q.startsWith('button') ? buttons : [] };
  let exists = false, landed = false, finishing = false;
  const href = () => !landed ? entry : finishing && finish ? finish : url;
  const page = {
    ...tab, spaceId: 42, snapshot() {}, url: href,
    goto(target) { trace.push(new URL(target).href === flow ? 'goto' : 'foreign'); landed = true; },
    events: () => landed ? queue.shift() ?? [] : before.splice(0),
    cdp(method) {
      if (method !== 'Page.getFrameTree') return {};
      const address = landed && !finishing ? tree : href();
      return { frameTree: { frame: { id: root, url: address, loaderId: landed ? loader : 'private-entry' } } };
    },
    async evaluate(fn, data) {
      const result = await runInNewContext('(' + fn + ')(data)', {
        data, document, URL, crypto, TextEncoder, location: new URL(href()),
        getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
      });
      if (data?.[0] === 'status') {
        trace.push('status');
        if (status) queue.push([status]);
      }
      return result;
    },
    mouse: { click: () => trace.push('mouse'), move: () => trace.push('mouse') },
  };
  const task = { name: 'GWS-flow', ownership: 'agent', spaceId: 42, tabs: () => [tab], page: () => page,
    finish() { trace.push('finish'); exists = false; } };
  const api = {
    listTaskSpaces: () => exists ? [{ name: task.name, id: 42, ownership: 'agent' }] : [],
    createTaskSpace() { exists = true; return task; }, useTaskSpace: () => task,
  };
  const reply = await runFlow('open', {}, { ego: { cli: () => 'offline', invoke(_, req) {
    finishing = req.action === 'finish';
    return execute(api, req);
  } } });
  t.diagnostic(JSON.stringify({ status: reply.status, diagnostic: reply.diagnostic, finishStatus: reply.finishStatus, trace }));
  assert.doesNotMatch(JSON.stringify(reply), /private|example\.test/);
  assert.equal(reply.submitted, false);
  assert.ok(!fs.existsSync(marker));
  return { reply, trace, remaining: queue.length };
}

for (const base of [flow, labs]) {
  const short = base.slice(0, -1);
  for (const [name, input] of [
    ['control without SPA activity', {}],
    ['historyApi immediately after commit', { batches: [[commit(base), history(base)]] }],
    ['other in a later batch', { batches: [[commit(base)], [within(short, { navigationType: 'other' })]] }],
    ['navigation with a matching loader', { batches: [[commit(short), within(base, { navigationType: 'navigation', loaderId: loader })]] }],
    ['omitted type and slashless page URL', { url: short, tree: base, batches: [[commit(base), within(short)]] }],
    ['slashless tree and finish snapshot', { tree: short, finish: short, batches: [[commit(base)], [history(base)]] }],
    ['slashless resume without SPA activity', { finish: short }],
  ]) test('fresh ' + base + ' accepts ' + name, async t => {
    const { reply, trace, remaining } = await run(t, { url: base, ...input });
    assert.ok(reply.ok && reply.identityMatched && reply.finished);
    assert.deepEqual(trace, ['goto', 'status', 'publish', 'finish']);
    assert.equal(remaining, 0);
  });
}

const landed = commit(flow);
const changed = history(flow);
for (const [name, bad] of [
  ['foreign URL', history(outside)],
  ['cross-origin home', history(labs)],
  ['project', history(flow + 'project/private')],
  ['query', history(flow + '?private-token')],
  ['fragment in URL', history(flow + '#private-token')],
  ['double slash', history(flow + '/')],
  ['fragment type', within(flow, { navigationType: 'fragment' })],
  ['different document', within(flow, { navigationType: 'historyDifferentDocument' })],
  ['unreachable', within(flow, { unreachableUrl: outside })],
  ['different loader', within(flow, { loaderId: 'private-new' })],
  ['outer URL alias', { ...changed, url: outside }],
  ['inner frame alias', within(flow, { frame: { id: 'private-other' } })],
  ['outer loader alias', { ...changed, loaderId: 'private-new' }],
  ['outer type alias', { ...changed, navigationType: 'other' }],
  ['outer fragment', { ...changed, urlFragment: '#private-token' }],
  ['root posing as a child', within(flow, { parentFrameId: 'private-other' })],
]) test('SPA startup rejects ' + name, async t => {
  const { reply, trace } = await run(t, { batches: [[landed, bad, changed]] });
  assert.equal(reply.status, 'PAGE_CHANGED');
  assert.deepEqual(trace, ['goto']);
});

for (const [name, input] of [
  ['before goto', { before: [changed] }],
  ['Labs to Flow origin change', { url: labs, batches: [[commit(labs), changed]] }],
  ['start without a commit', { batches: [[event('frameStartedNavigating', { frameId: root, url: flow, loaderId: loader }), changed]] }],
  ['pending scheduled navigation', { batches: [[event('frameScheduledNavigation', { frameId: root, url: flow }), changed]] }],
  ['pending loading', { batches: [[event('frameStartedLoading', { frameId: root }), changed]] }],
  ['second root commit', { batches: [[landed, changed, landed]] }],
  ['root change after history', { batches: [[landed, changed, event('frameNavigated', {
    frame: { ...landed.params.frame, id: 'private-other' },
  })]] }],
  ['history while operating', { status: changed }],
  ['alias history while operating', { url: labs, status: history(labs.slice(0, -1)) }],
]) test('home history cannot conceal ' + name, async t => {
  const { reply, trace } = await run(t, input);
  assert.equal(reply.status, 'PAGE_CHANGED');
  assert.deepEqual(trace, input.before ? [] : input.status ? ['goto', 'status'] : ['goto']);
  if (name === 'second root commit') assert.equal(reply.diagnostic.event, 'Page.frameNavigated');
});

test('pinned One keeps its exact slash spelling', () => {
  const url = 'https://one.google.com/';
  const fence = navigationFence(url);
  const frame = { id: root, loaderId: loader, url };
  fence.observe({ frame });
  assert.throws(() => fence.observe({ frame: { ...frame, url: url.slice(0, -1) } }), { status: 'PAGE_CHANGED' });
});

for (const base of [flow, labs]) {
  const project = base + 'project/private';
  const pin = (url, loaderId = loader) => {
    const fence = navigationFence(url);
    fence.observe({ frame: { id: root, loaderId, url } });
    return fence;
  };
  const reject = fn => assert.throws(fn, { status: 'PAGE_CHANGED' });
  test('only the pinned project may normalize its trailing slash on ' + base, () => {
    const f = pin(project);
    f.begin([history(base.slice(0, -1)), history(project)], [project], pin(base));
    f.observe({ frame: { id: root, loaderId: loader, url: project + '/' } });
    f.drain([history(project + '/')]);
    f.drain([history(project + '/')]);
    reject(() => f.drain([history(project + '//')]));
    reject(() => f.drain([within(project, { navigationType: 'historySameDocument' })]));
    reject(() => f.drain([history(base)]));
    for (const suffix of ['//', '?', '#', '/edit', '2']) {
      reject(() => f.observe({ frame: { id: root, loaderId: loader, url: project + suffix } }));
    }
  });
  test('an explicit return to the same home is a one-time transition on ' + base, () => {
    const f = pin(base);
    f.begin([history(base.slice(0, -1))], [base], pin(project));
    reject(() => f.drain([history(project)]));
    reject(() => f.drain([history(base)]));
    reject(() => pin(base).begin([history(base)], [base]));
    reject(() => pin(base).begin([history(base)], [base], pin((base === labs ? flow : labs) + 'project/private')));
    reject(() => pin(base).begin([history(base)], [base], pin(project, 'previous')));
  });
  test('project history cannot clear a pending load or replace the document on ' + base, () => {
    for (const batch of [
      [history(base)], [history(project), history(base), history(project)],
      [history(project), event('frameStartedLoading', { frameId: root })],
      [within(project, { navigationType: 'historyDifferentDocument' })],
      [within(project, { unreachableUrl: project })], [within(project, { navigationType: 'fragment' })],
      [within(project, { reason: 'reload' })], [{ ...history(project), navigationType: 'other' }],
      [history(project), event('frameNavigated', { frame: { id: root, url: project, loaderId: loader } })],
    ]) reject(() => pin(project).begin(batch, [project], pin(base)));
  });
}
