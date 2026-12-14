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
async function run(t, { entry = ntp, treeChild, flowChild, before = [], batches = [[landed]], generate = false }) {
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
    events() { return navigating ? queue.shift() ?? [] : before.splice(0); },
    cdp(method) {
      if (method !== 'Page.getFrameTree') return {};
      const frameTree = { frame: navigating ? flow : initial };
      if (!navigating && treeChild) frameTree.childFrames = [{ frame: image }];
      if (navigating && flowChild) frameTree.childFrames = [{ frame: { ...image, url: ogs, loaderId: 'new-widget' } }];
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
  ['old background then newly attached OGS with the same ID', {
    batches: [[start, attach(), request(), landed, attach(), request(child, ogs)]],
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
    const current = [attach(), commit({ ...image, loaderId: 'private-reused' })];
    const diagnostic = await reject(t, { generate: true, batches: split ? [old, current] : [[...old, ...current]] });
    assert.equal(diagnostic.reason, 'FRAME_DESTINATION');
    assert.equal(diagnostic.event, 'Page.frameNavigated');
    assert.equal(diagnostic.frame, 'child');
  });
}

for (const [name, input] of [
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
