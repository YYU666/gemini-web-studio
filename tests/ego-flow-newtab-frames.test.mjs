import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(join(tmpdir(), 'gws-frames-'));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = process.env.USERPROFILE = home;
const { FLOW_HOME, FLOW, publicPageResult } = await import('../mcp/flow-browser.mjs').finally(() => {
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
const ntp = 'chrome://new-tab-page/', alias = 'chrome://newtab/';
const background = 'chrome-untrusted://new-tab-page/background_image?private-token';
const ogs = 'https://ogs.google.com/widget', outside = 'https://private-host.test/';
const root = 'private-root', child = 'private-background';
const flow = { id: root, loaderId: 'private-home', url: FLOW + '/' };
const image = { id: child, parentId: root, name: 'backgroundImage', loaderId: 'private-image', url: background };
const event = (name, params) => ({ method: 'Page.' + name, params });
const attach = (frameId = child, parentFrameId = root) => event('frameAttached', { frameId, parentFrameId });
const request = (frameId = child, url = background) => event('frameRequestedNavigation', { frameId, url });
const commit = frame => event('frameNavigated', { frame });
const start = event('frameStartedNavigating', { frameId: root, url: flow.url, loaderId: flow.loaderId });
const landed = commit(flow);

// The tree may already show Flow when events from the old document arrive.
// Deliver batches in order, without deriving their ownership from that tree.
async function run(t, { entry = ntp, treeChild, flowChild, before = [], batches = [[landed]], generate = false, samples }) {
  const trace = [], queue = structuredClone(batches);
  let exists = false, navigating = false;
  const initial = { id: root, url: entry, loaderId: 'private-old' };
  const tab = { label: 'p1', targetId: 'private-target', openedBy: 'agent' };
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
  const page = {
    ...tab, spaceId: 42, url: () => navigating ? flow.url : entry, snapshot() {},
    goto(href) { trace.push([FLOW, flow.url].includes(href) ? 'goto' : 'foreign'); navigating = true; },
    events() {
      const batch = navigating ? queue.shift() ?? [] : before.splice(0);
      samples?.push(batch.map(e => e.method));
      return batch;
    },
    cdp(method) {
      if (method !== 'Page.getFrameTree') return {};
      const frameTree = { frame: navigating ? flow : initial };
      if (!navigating && treeChild) frameTree.childFrames = [{ frame: image }];
      if (navigating && flowChild) {
        frameTree.childFrames = [{ frame: { ...image, url: ogs, loaderId: 'new-widget' } }];
        if (flowChild === 'once') flowChild = false;
      }
      samples?.push([navigating ? 'landing' : 'ntp', frameTree.childFrames?.length ?? 0]);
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
  const backend = { ego: { cli: () => 'offline', invoke: (_, req) => execute(api, req) } };
  const reply = generate ? await runFlow('generate_image', { prompt: 'offline', outputDir: home }, backend) :
    await runFlow('open', {}, backend);
  t.diagnostic(JSON.stringify({ status: reply.status, diagnostic: reply.diagnostic, trace }));
  assert.doesNotMatch(JSON.stringify(reply), /private-|chrome-untrusted|backgroundImage/);
  assert.equal(reply.submitted, false);
  assert.equal(fs.existsSync(marker), false);
  return { reply, trace };
}

for (const [name, input] of [
  ['attached background before goto', { before: [attach(), request(), commit(image)] }],
  ['background identified by the initial tree', { treeChild: true, before: [request()] }],
  ['background commit before goto without a request event', { before: [attach(), commit(image)] }],
  ['Chrome alias background committing during goto', { entry: alias, batches: [[start, attach(), request(), commit(image), landed]] }],
  ['old tree child requesting while the home commit is queued', { treeChild: true, batches: [[start, request(), landed]] }],
  ['attachment before goto and request in a separate batch', { before: [attach()], batches: [[start, request()], [commit(image), landed]] }],
  ['old background then newly attached OGS with a fresh ID', {
    batches: [[start, attach(), request(), landed, attach('fresh'), request('fresh', ogs)]],
  }],
  ['ordinary Flow OGS child after commit', { batches: [[landed, attach(), request(child, ogs)]] }],
]) test('Flow accepts ' + name, async t => {
  const { reply, trace } = await run(t, input);
  assert.ok(reply.ok && reply.identityMatched && reply.finished);
  assert.deepEqual(trace, ['goto', 'status', 'publish', 'finish']);
});

async function reject(t, input) {
  const { reply, trace } = await run(t, input);
  assert.equal(reply.status, 'PAGE_CHANGED');
  assert.ok(!reply.ok && trace.every(step => step === 'goto'));
  assert.ok(trace.length <= 1);
  return reply.diagnostic;
}

// A rejection at the old request would be a false positive. The bad event
// after the root commit deliberately uses a different CDP method.
for (const split of [false, true]) {
  test('Flow rejects only the post-commit child in ' + (split ? 'separate batches' : 'one batch'), async t => {
    const old = [start, attach(), request(), landed];
    const current = [attach('fresh'), commit({ ...image, id: 'fresh', loaderId: 'private-new' })];
    const diagnostic = await reject(t, { generate: true, batches: split ? [old, current] : [[...old, ...current]] });
    assert.equal(diagnostic.reason, 'FRAME_DESTINATION');
    assert.equal(diagnostic.event, 'Page.frameNavigated');
    assert.equal(diagnostic.frame, 'child');
  });
}

for (const [name, input] of [
  // R7 retires NTP IDs even when an attachment explicitly reuses one.
  ['old background then newly attached OGS with the same ID', {
    batches: [[start, attach(), request(), landed, attach(), request(child, ogs)]],
  }],
  ['Chrome child on a blank entry', { entry: 'about:blank', before: [attach(), request()] }],
  ['Chrome child on an existing Flow document', { entry: flow.url, before: [attach(), request()] }],
  ['Chrome request after Flow commit', { batches: [[landed, attach(), request()]] }],
  ['stale child ID without a new attachment', { batches: [[attach(), landed, request(child, ogs)]] }],
  ['stale ID across batches', { batches: [[start, attach(), landed], [request(child, ogs)]] }],
  ['unknown old ID matching a later Flow tree child', { flowChild: true, batches: [[start, request(child, ogs), landed]] }],
  ['detached ID used before commit', { before: [attach(), event('frameDetached', { frameId: child, reason: 'remove' }), request()] }],
  ['unknown old child', { batches: [[start, request(), landed]] }],
  ['unknown parent', { before: [attach(child, 'missing'), request()] }],
  ['conflicting child parent', { before: [attach(), commit({ ...image, parentId: 'missing' })] }],
  ['conflicting root and child IDs', { before: [attach(), { ...request(), frameId: root }] }],
  ['root disguised as background', { batches: [[attach(), commit({ ...image, id: root, parentId: child }), landed]] }],
  ['root requesting the background', { batches: [[attach(), request(root), landed]] }],
  ['root going outside and back before home', { batches: [[attach(), request(), commit({ ...flow, url: outside }), landed]] }],
  ['pending root navigation before goto', { before: [attach(), request(), request(root, ntp)] }],
]) test('Flow rejects ' + name, async t => { await reject(t, input); });

// ego-lite 0.6.5.30 loopback control. Reproduce the anonymized trees and
// event order with synthetic URLs and loaders. No detach was observed.
test('R7 replays the observed five batches with no child detach', async t => {
  const samples = [];
  const batch = [start, event('frameStartedLoading', { frameId: root }), landed,
    event('domContentEventFired', {}), event('loadEventFired', {}), event('frameStoppedLoading', { frameId: root })];
  const { reply, trace } = await run(t, { treeChild: true, batches: [batch, [], []], samples });
  assert.deepEqual(samples.slice(0, 10), [
    ['ntp', 1], [], ['ntp', 1], [], ['landing', 0], batch.map(e => e.method),
    ['landing', 0], [], ['landing', 0], [],
  ]);
  assert.ok(reply.ok && reply.identityMatched && reply.finished);
  assert.deepEqual(trace, ['goto', 'status', 'publish', 'finish']);
});

// All detach cases below are synthetic.
const detach = (frameId = child, reason = 'remove') => event('frameDetached', { frameId, reason });
const branch = [attach('middle', child), attach('leaf', 'middle')];
for (const [name, batches] of [
  ['before root', [[start, detach(), landed]]],
  ['after root', [[start, landed, detach()]]],
  ['next batch', [[start, landed], [detach()]]],
  ['first pinned verification', [[landed], [], [detach()]]],
  ['swap', [[landed, detach(child, 'swap')]]],
  ['parent and subtree before root', [[...branch, detach(), detach('middle'), detach('leaf'), landed]]],
  ['parent then subtree across root', [[...branch, detach(), landed], [detach('middle'), detach('leaf')]]],
  ['descendant before parent', [[...branch, detach('leaf'), landed, detach('middle'), detach()]]],
  ['Flow widget interleaved', [[landed, attach('fresh'), detach(), request('fresh', ogs)]]],
  ['duplicate across root', [[detach(), landed, detach()]]],
  ['duplicate after root', [[landed, detach()], [detach()]]],
]) test('R7 synthetic NTP cleanup ' + name, async t => {
  const { reply, trace } = await run(t, { treeChild: true, batches });
  assert.ok(reply.ok && reply.identityMatched && reply.finished, JSON.stringify(reply));
  assert.deepEqual(trace, ['goto', 'status', 'publish', 'finish']);
});

for (const [name, batches] of [
  ['second root commit', [[landed, landed, detach()]]],
  ['retired attachment', [[landed, attach()]]],
  ['retired full navigation', [[landed, commit({ ...image, url: ogs })]]],
  ['consumed before root cannot reattach', [[detach(), attach(), landed]]],
  ['destroyed parent cannot adopt', [[...branch, detach(), attach('fresh', 'middle'), landed]]],
  ['expired after empty first verification', [[landed], [], [], [detach()]]],
  ['forged detach at handoff', [[landed], [], [{ ...detach(), frameId: root }]]],
  ['mixed handoff', [[landed], [], [detach(), request(child, ogs)]]],
  ['attachment after bootstrap', [[landed], [], [attach(), request(child, ogs)]]],
  ['conflicting parent', [[landed, { ...detach(), parentFrameId: 'private-wrong' }]]],
  ['conflicting reason', [[landed, { ...detach(), reason: 'swap' }]]],
  ['forged URL before root', [[event('frameDetached', { ...detach().params, url: background }), landed]]],
  ['forged URL after root', [[landed, event('frameDetached', { ...detach().params, url: outside })]]],
  ['missing reason', [[landed, event('frameDetached', { frameId: child })]]],
  ['unknown reason', [[landed, detach(child, 'private-probe')]]],
]) test('R7 synthetic rejects ' + name, async t => {
  await reject(t, { treeChild: true, batches });
});

for (const flowChild of [true, 'once']) test('R7 synthetic retired ID in landing tree ' + flowChild, async t => {
  await reject(t, { treeChild: true, flowChild });
});

for (const [name, input, frameState] of [
  ['unknown early', { before: [detach()] }, 'unseen'],
  ['request after removal', { treeChild: true, batches: [[landed, detach(), request(child, ogs)]] }, 'consumed'],
  ['retired', { treeChild: true, batches: [[landed, request(child, ogs)]] }, 'retired'],
]) test('R7 anonymous frame diagnostics ' + name, async t => {
  const d = await reject(t, input);
  assert.equal(d.reason, 'FRAME_UNKNOWN');
  assert.equal(d.frameState, frameState);
  for (const injected of ['private-token', ['retired'], { secret: 'private-token' }]) {
    const taint = { ...d, frameState: injected };
    const projected = publicPageResult({ status: 'PAGE_CHANGED', diagnostic: taint,
      cleanupStatus: 'PAGE_CHANGED', cleanupDiagnostic: taint });
    assert.ok(!Object.hasOwn(projected.diagnostic, 'frameState') && !Object.hasOwn(projected.cleanupDiagnostic, 'frameState'));
  }
});

for (const split of [false, true]) test('R7 rejects the former attachment before its bad commit, split=' + split, async t => {
  const old = [start, attach(), request(), landed];
  const current = [attach(), commit({ ...image, loaderId: 'private-reused' })];
  const diagnostic = await reject(t, { generate: true, batches: split ? [old, current] : [[...old, ...current]] });
  assert.equal(diagnostic.event, 'Page.frameAttached');
  assert.equal(diagnostic.frameState, 'retired');
});
