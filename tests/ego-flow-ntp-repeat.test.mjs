import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(join(tmpdir(), 'gws-repeat-'));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = process.env.USERPROFILE = home;
const { FLOW_HOME, FLOW } = await import('../mcp/flow-browser.mjs').finally(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
assert.equal(FLOW_HOME, join(home, '.gemini-web-studio', 'flow'));
const { execute } = await import('../mcp/ego-round.mjs');
const { runFlow } = await import('../mcp/flow.mjs');
fs.mkdirSync(FLOW_HOME, { recursive: true });
fs.writeFileSync(join(FLOW_HOME, 'mu-ultra.sha256'), 'a'.repeat(64), { flag: 'wx' });
const marker = join(FLOW_HOME, 'ego-space.sha256');
const root = 'private-f1', old = 'private-f2', nested = 'private-f3', fresh = 'private-widget';
const ntp = { id: root, loaderId: 'private-entry', url: 'chrome://new-tab-page/' };
const flow = { id: root, loaderId: 'private-flow', url: FLOW + '/' };
const image = { id: old, parentId: root, loaderId: 'private-bg', url: 'chrome-untrusted://new-tab-page/background_image' };
const ogs = 'https://ogs.google.com/widget', outside = 'https://private-origin.test/';
const widget = { id: old, parentId: root, loaderId: 'private-ogs', url: ogs };
const event = (name, params = {}) => ({ method: 'Page.' + name, params });
const detach = (frameId, extra) => event('frameDetached', { frameId, reason: 'remove', ...extra });
const attach = (frameId, parentFrameId = root) => event('frameAttached', { frameId, parentFrameId });
const request = (frameId, url = ogs) => event('frameRequestedNavigation', { frameId, url });
const commit = frame => event('frameNavigated', { frame });

// All reason sequences are synthetic. The field report only identified
// Page.frameDetached on a consumed child, without its reason or ordering.
const homeCommit = commit(flow);
const swap = detach(old, { reason: 'swap' }), remove = detach(old);
const leafSwap = detach(nested, { reason: 'swap', parentFrameId: old });
const leafRemove = { ...detach(nested, { parentId: old }), parentFrameId: old, id: nested };
const repeat = [homeCommit, swap, remove];

async function run(t, batches, { late, reuseTree, finish = [] } = {}) {
  const trace = [], queue = structuredClone(batches);
  const leaf = { id: nested, parentId: old, loaderId: 'private-sub', url: 'about:blank' };
  const child = { frame: image, childFrames: [{ frame: leaf }] };
  let exists = false, landed = false, finishing = false, samples = 0;
  const rename = fs.renameSync;
  const spy = t.mock.method(fs, 'renameSync', (src, dst) => {
    rename(src, dst);
    if (dst === marker) trace.push('publish');
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(marker, { force: true });
    assert.ok(!trace.includes('click') && !fs.existsSync(join(FLOW_HOME, 'generation.lock')));
  });
  const tab = { label: 'p1', targetId: 'private-target', openedBy: 'agent' };
  const page = {
    ...tab, spaceId: 42, snapshot() {}, url: () => landed ? flow.url : ntp.url,
    goto(href) { trace.push([FLOW, flow.url].includes(href) ? 'goto' : 'foreign'); landed = true; },
    events() {
      if (finishing) return finish.splice(0);
      if (landed) return queue.shift() ?? [];
      return late && samples === 2 ? [swap, remove] : [];
    },
    cdp(method) {
      if (method !== 'Page.getFrameTree') return {};
      const frameTree = landed ? { frame: flow } : { frame: ntp, childFrames: ++samples === 1 && late ? [] : [child] };
      if (landed && reuseTree && queue.length === 0) frameTree.childFrames = [{ frame: widget }];
      return { frameTree: structuredClone(frameTree) };
    },
    evaluate(fn, [action]) {
      if (fn.name === 'flowIdle') return true;
      trace.push(action);
      return { status: 'SIGNED_IN', bound: true, identityMatched: true };
    },
    mouse: { click: () => trace.push('click') },
  };
  const task = { name: 'GWS-flow', spaceId: 42, ownership: 'agent', tabs: () => [tab], page: () => page,
    finish() { trace.push('finish'); exists = false; }, newPage: () => trace.push('proof') };
  const api = {
    listTaskSpaces: () => exists ? [{ name: task.name, id: 42, ownership: 'agent' }] : [],
    createTaskSpace() { exists = true; return task; }, useTaskSpace: () => task,
  };
  const reply = await runFlow('open', {}, { ego: { cli: () => 'offline', invoke(_, req) {
    finishing = req.action === 'finish';
    return execute(api, req);
  } } });
  t.diagnostic(JSON.stringify({ status: reply.status, diagnostic: reply.diagnostic, finishStatus: reply.finishStatus, trace }));
  assert.doesNotMatch(JSON.stringify(reply), /private-|chrome-untrusted/);
  assert.equal(reply.submitted, false);
  assert.equal(queue.length, 0, 'refusal before the final injected batch');
  return { reply, trace };
}

for (const [name, batches] of [
  ['swap then remove before home', [[swap, remove, homeCommit]]],
  ['swap twice then remove across home', [[swap, swap, homeCommit, remove]]],
  ['remove twice before a later commit', [[remove], [remove, homeCommit]]],
  ['after home across batches', [[homeCommit, swap], [remove]]],
  ['interleaved with a new OGS child', [[homeCommit, attach(fresh), swap, request(fresh), remove]]],
  ['from bootstrap into the first pinned drain', [repeat, [], [remove]]],
  ['both reports in the first pinned drain', [[homeCommit], [], [swap, remove]]],
  ['nested child after parent removal', [[swap, leafSwap, homeCommit], [leafRemove, remove]]],
  ['original nested parent at handoff', [[homeCommit, remove, leafSwap], [], [leafRemove]]],
]) test('synthetic NTP teardown accepts ' + name, async t => {
  const { reply, trace } = await run(t, batches);
  assert.ok(reply.ok && reply.identityMatched && reply.finished);
  assert.deepEqual(trace, ['goto', 'status', 'publish', 'finish']);
  assert.ok(!fs.existsSync(marker));
});

async function reject(t, batches, options) {
  const { reply, trace } = await run(t, batches, options);
  assert.equal(reply.status, 'PAGE_CHANGED');
  assert.ok(!reply.ok && !fs.existsSync(marker));
  assert.deepEqual(trace, options?.late ? [] : ['goto']);
  return reply.diagnostic;
}

// After the first valid report, validate each duplicate against the original
// child and its original (now absent) parent. Neither is the root.
for (const [name, params, outer] of [
  ['root posed as parent', { parentId: root }],
  ['contradictory parent alias', { parentFrameId: old }, { parentId: fresh }],
  ['contradictory key alias', { id: old }],
  ['contradictory outer frame ID', {}, { frameId: root }],
  ['missing reason despite outer reason', { reason: undefined }, { reason: 'remove' }],
  ['invented reason', { reason: 'private-reason' }],
  ['disagreeing reasons', {}, { reason: 'swap' }],
  ['hidden destination', { url: outside }],
  ['outer unreachable URL', {}, { unreachableUrl: outside }],
  ['loader injected', { loaderId: 'private-loader' }],
  ['navigation type injected', { navigationType: 'reload' }],
  ['navigation payload', { frame: { id: nested, parentId: old, url: ogs } }],
  ['fragment alias', {}, { urlFragment: '#private-fragment' }],
]) test('synthetic duplicate revalidates ' + name, async t => {
  const bad = { ...detach(nested, params), ...outer };
  const d = await reject(t, [[homeCommit, remove, leafSwap, bad]]);
  assert.equal(d.event, bad.method);
  assert.equal(d.reason, 'FRAME_CONFLICT');
});

for (const [name, bad] of [
  ['request with a trusted destination', request(old)],
  ['full navigation', commit(widget)],
  ['loading', event('frameStartedLoading', { frameId: old })],
  ['reattachment', attach(old)],
  ['adoption by a consumed parent', attach(fresh, old)],
  ['unknown loading', event('frameStartedLoading', { frameId: fresh })],
  ['unknown request', request(fresh)],
  ['root leaving before returning', request(root, outside)],
]) test('synthetic repeats do not authorize ' + name, async t => {
  const d = await reject(t, [[...repeat, bad, homeCommit]]);
  assert.equal(d.event, bad.method);
});

for (const [name, batches] of [
  ['first repeat after the second root commit', [[swap, homeCommit], [homeCommit, remove]]],
  ['first repeat after an empty pinned drain', [[homeCommit, swap], [], [], [remove]]],
  ['next root commit', [repeat, [homeCommit, remove]]],
  ['empty first pinned drain', [repeat, [], [], [remove]]],
  ['first pinned drain with a duplicate', [[homeCommit, swap], [], [remove], [remove]]],
  ['another child in the first pinned drain', [repeat, [], [detach(nested)], [remove]]],
  ['unknown frame after repeats', [repeat, [detach(fresh)]]],
  ['root after repeats', [repeat, [detach(root)]]],
]) test('synthetic repeats grant no extension to ' + name, async t => {
  const d = await reject(t, batches);
  assert.equal(d.event, remove.method);
});

test('synthetic duplicate before home cannot substitute the parent', async t => {
  const bad = detach(nested, { parentFrameId: root });
  const d = await reject(t, [[leafSwap, bad, homeCommit]]);
  assert.equal(d.reason, 'FRAME_CONFLICT');
});

test('synthetic repeat at handoff cannot substitute the nested parent', async t => {
  const d = await reject(t, [[homeCommit, remove, leafSwap], [], [detach(nested, { parentId: root })]]);
  assert.equal(d.reason, 'FRAME_CONFLICT');
});

test('synthetic first pinned drain checks the request following both detaches', async t => {
  const d = await reject(t, [[homeCommit], [], [swap, remove, request(old)]]);
  assert.equal(d.event, 'Page.frameRequestedNavigation');
});

test('synthetic repeats cannot reuse a consumed ID in a later Flow tree', async t => {
  const d = await reject(t, [repeat], { reuseTree: true });
  assert.equal(d.event, undefined);
});

test('synthetic late tree cannot confirm earlier detach reports', async t => {
  const d = await reject(t, [], { late: true });
  assert.equal(d.frameState, 'unconfirmed');
});

test('synthetic duplicate permission never crosses into a finish round', async t => {
  const { reply, trace } = await run(t, [repeat], { finish: [remove] });
  assert.ok(reply.ok && !reply.finished);
  assert.equal(reply.finishStatus, 'EGO_SPACE_UNVERIFIED');
  assert.deepEqual(trace, ['goto', 'status', 'publish']);
});
