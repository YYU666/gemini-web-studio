import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(join(tmpdir(), 'gws-detach-'));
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
const start = [event('frameStartedNavigating', { frameId: root, url: flow.url, loaderId: flow.loaderId }),
  event('frameStartedLoading', { frameId: root })];
const land = [commit(flow), event('domContentEventFired'), event('loadEventFired'),
  event('frameStoppedLoading', { frameId: root })];
const navigation = [...start, ...land];

async function run(t, { batches = [navigation], cascade, reuseTree, before = [], finish = [] }) {
  const trace = [], queue = structuredClone(batches);
  const child = { frame: image };
  if (cascade) child.childFrames = [{ frame: { id: nested, parentId: old, loaderId: 'private-sub', url: 'about:blank' } }];
  let exists = false, landed = false, finishing = false;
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
    events() { return finishing ? finish.splice(0) : landed ? queue.shift() ?? [] : before.splice(0); },
    cdp(method) {
      if (method !== 'Page.getFrameTree') return {};
      const frameTree = landed ? { frame: flow } : { frame: ntp, childFrames: [child] };
      if (landed && reuseTree) frameTree.childFrames = [{ frame: widget }];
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
  return { reply, trace, remaining: queue.length };
}

async function accept(t, input) {
  const { reply, trace, remaining } = await run(t, input);
  assert.ok(reply.ok && reply.identityMatched && reply.finished);
  assert.equal(remaining, 0);
  assert.deepEqual(trace, ['goto', 'status', 'publish', 'finish']);
  assert.ok(!fs.existsSync(marker));
}

// SDK loopback trace: two empty drains on the NTP, six events in batch 3,
// then two empty drains. The child vanished from the tree without a reported
// detach. URLs and loaders here are synthetic. All permutations below are simulated.
test('observed five-batch order needs no detach', t => accept(t, { batches: [navigation, [], []] }));

for (const [name, batches, cascade] of [
  ['before root commit', [[...start, detach(old), ...land]]],
  ['immediately after root commit', [[...start, land[0], detach(old), ...land.slice(1)]]],
  ['next batch after root commit', [navigation, [detach(old)]]],
  ['first pinned document drain', [navigation, [], [detach(old)]]],
  ['parent then descendant before commit', [[...start, detach(old), detach(nested), ...land]], true],
  ['parent and descendant straddling commit', [[...start, detach(old), ...land], [detach(nested)]], true],
  ['parent then descendant across handoff', [navigation, [detach(old)], [detach(nested)]], true],
  ['fresh Flow OGS identity', [[...navigation, attach(fresh), request(fresh)]]],
  ['duplicate in one batch', [[...navigation, detach(old), detach(old)]]],
  ['duplicate across commit', [[...start, detach(old), ...land, detach(old)]]],
  ['duplicate across handoff', [navigation, [detach(old)], [detach(old)]]],
]) test('synthetic NTP cleanup accepts ' + name, t => accept(t, { batches, cascade }));

for (const [name, input, badEvent] of [
  ['unowned early detach before attachment', { before: [detach(fresh), attach(fresh)] }],
  ['root detach', { batches: [[...start, detach(root), ...land]] }],
  ['missing identity', { batches: [[...navigation, detach()]] }],
  ['unknown identity', { batches: [[...navigation, detach(fresh)]] }],
  ['contradictory frame IDs', { batches: [[...navigation, { ...detach(old), frameId: root }]] }],
  ['contradictory parent', { batches: [[...navigation, detach(old, { parentFrameId: fresh })]] }],
  ['detach carrying an outside URL', { batches: [[...navigation, detach(old, { url: outside })]] }],
  ['orphan navigating during cascade', { cascade: true, batches: [[...start, detach(old), request(nested, image.url), ...land]] },
    'Page.frameRequestedNavigation'],
  ['explicit old ID reattachment as OGS', { batches: [[...navigation, attach(old), request(old)]] }],
  ['old ID reattachment after removal', { batches: [[...start, detach(old), attach(old), ...land]] }],
  ['retired parent of a new widget', { batches: [[...navigation, attach(fresh, old)]] }],
  ['retired ID in the new Flow tree', { reuseTree: true }],
  ['retired parent after handoff', { batches: [navigation, [], [attach(fresh, old)]] }],
  ['reattachment after handoff', { batches: [navigation, [], [attach(old), request(old)]] }],
  ['navigation after handoff', { batches: [navigation, [], [commit(widget)]] }],
  ['unknown request after cleanup', { batches: [[...navigation, detach(old), request(fresh)]] }, 'Page.frameRequestedNavigation'],
  ['retired request after cleanup', { batches: [[...navigation, detach(old), request(old)]] }, 'Page.frameRequestedNavigation'],
  ['external root trip after cleanup', { batches: [[...navigation, detach(old), request(root, outside), commit(flow)]] },
    'Page.frameRequestedNavigation'],
  ['external child after cleanup', { batches: [navigation, [detach(old), attach(fresh), request(fresh, outside)]] },
    'Page.frameRequestedNavigation'],
]) test('synthetic NTP cleanup rejects ' + name, async t => {
  const { reply, trace } = await run(t, input);
  assert.equal(reply.status, 'PAGE_CHANGED');
  assert.ok(!reply.ok && !fs.existsSync(marker));
  assert.deepEqual(trace, input.before ? [] : ['goto']);
  if (badEvent) assert.equal(reply.diagnostic.event, badEvent);
});

test('synthetic late detach cannot borrow ownership in a separate finish round', async t => {
  const { reply, trace } = await run(t, { finish: [detach(old)] });
  assert.ok(reply.ok && !reply.finished);
  assert.equal(reply.finishStatus, 'EGO_SPACE_UNVERIFIED');
  assert.deepEqual(trace, ['goto', 'status', 'publish']);
});

// SDK Page.events() drains a session queue of CDP envelopes. The reason
// sequences below are permutations, not observations or ordering guarantees.
const swap = { ...detach(old, { reason: 'swap' }), sessionId: 'private-session' };
const remove = { ...detach(old), sessionId: 'private-session' };
const flat = { method: 'Page.frameDetached', frameId: old, reason: 'remove', parentFrameId: root };
for (const [name, bad] of [
  ['extra navigation field', detach(old, { navigationType: 'reload' })],
  ['outer navigation field', { ...remove, navigationType: 'reload' }],
  ['outer parent', { ...remove, parentFrameId: fresh }],
  ['injected payload', detach(old, { extra: { url: outside } })],
]) for (const pinned of [false, true]) test('R9 first detach rejects ' + name + ', handoff=' + pinned, async t => {
  const { reply, trace } = await run(t, { batches: pinned ? [navigation, [], [bad]] : [[bad, ...navigation]] });
  assert.equal(reply.status, 'PAGE_CHANGED');
  assert.deepEqual(trace, ['goto']);
  assert.equal(reply.diagnostic.reason, 'FRAME_CONFLICT');
  assert.equal(reply.diagnostic.event, 'Page.frameDetached');
  assert.equal(reply.diagnostic.phase, pinned ? 'operation' : 'bootstrap');
});

for (const [name, batches, cascade] of [
  ['swap then remove before home', [[...start, swap, remove, ...land]]],
  ['remove then swap across home', [[remove, ...navigation, swap]]],
  ['swap twice across drains', [[swap, ...navigation], [swap]]],
  ['both forms in first pinned drain', [navigation, [], [swap, flat, remove]]],
  ['matching aliases across handoff', [[...navigation, swap], [], [
    { ...detach(old, { parentFrameId: root }), frameId: old, parentId: root, reason: 'remove' }]]],
  ['cascade with original parents', [[swap, detach(nested), ...navigation], [remove],
    [detach(nested, { parentId: old }), flat]], true],
]) test('R9 synthetic cleanup accepts ' + name, t => accept(t, { batches, cascade }));

for (const [name, bad] of [
  ['inconsistent parent', detach(old, { parentId: fresh })],
  ['outer alias', { ...remove, id: root }],
  ['outer reason', { ...remove, reason: 'swap' }],
  ['missing reason', event('frameDetached', { frameId: old })],
  ['null params', { ...flat, params: null }],
  ['unreachable', { ...remove, unreachableUrl: outside }],
  ['extra destination', detach(old, { destination: outside })],
  ['nested session', detach(old, { sessionId: 'private-session' })],
  ['unexpected metadata', { ...remove, payload: { url: outside } }],
  ['malformed session', { ...remove, sessionId: {} }],
]) for (const pinned of [false, true]) test('R9 rechecks ' + name + ', handoff=' + pinned, async t => {
  const { reply, trace } = await run(t, { batches: pinned ? [[...navigation, swap], [], [bad]] :
    [[...start, swap, bad, ...land]] });
  assert.deepEqual(trace, ['goto']);
  assert.equal(reply.status, 'PAGE_CHANGED');
  assert.equal(reply.diagnostic.reason, 'FRAME_CONFLICT');
  assert.equal(reply.diagnostic.event, 'Page.frameDetached');
  assert.equal(reply.diagnostic.phase, pinned ? 'operation' : 'bootstrap');
});

for (const [name, batches, method] of [
  ['another pinned drain', [[...navigation, swap], [], [remove, remove], [remove]], 'frameDetached'],
  ['empty first drain', [[...navigation, swap, remove], [], [], [swap]], 'frameDetached'],
  ['second home commit', [[...navigation, swap, remove, commit(flow), swap]], 'frameDetached'],
  ['later request', [[...navigation, swap, remove, request(old, outside)]], 'frameRequestedNavigation'],
  ['loading at handoff', [[...navigation, swap], [], [remove, event('frameStartedLoading', { frameId: old })]], 'frameStartedLoading'],
  ['old parent', [[...navigation, swap, remove, attach(fresh, old)]], 'frameAttached'],
]) test('R9 repeats do not authorize ' + name, async t => {
  const { reply, trace } = await run(t, { batches });
  assert.equal(reply.status, 'PAGE_CHANGED');
  assert.equal(reply.diagnostic.event, 'Page.' + method);
  assert.deepEqual(trace, ['goto']);
});
