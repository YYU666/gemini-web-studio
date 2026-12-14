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

for (const [name, input] of [
  ['unseen child replaced before goto', { before: [request('transient', outside)] }],
  ['root commit and hidden child mixed', { batches: [[attach(), request(), landed, attach(), request(child, outside)]] }],
  ['cross-batch swap and detach', { batches: [[start, attach()], [landed, detach('swap')], [detach('remove'), detach('remove')]] }],
  ['late activity during handoff', { batches: [[landed], [], [request(child, outside)], [commit(image)]] }],
  ['old child ID with a different parent', { before: [attach(), commit({ ...image, parentId: 'other' })] }],
  ['unannounced child detach', { before: [detach('remove')] }],
  ['nested parent-first removal', { before: [attach(), attach('nested', child), detach('remove'),
    event('frameDetached', { frameId: 'nested', reason: 'remove' })] }],
  ['new OGS with reused ID', { treeChild: true, flowChild: true, batches: [[landed, attach(), request(child, ogs)]] }],
]) test('startup tolerates ' + name, async t => {
  const { reply, trace } = await run(t, input);
  assert.ok(reply.ok && reply.identityMatched && reply.finished);
  assert.deepEqual(trace, ['goto', 'status', 'publish', 'finish']);
});

function detach(reason) { return event('frameDetached', { frameId: child, reason }); }

for (const [name, input] of [
  ['late root after child removal', { batches: [[landed], [], [detach('remove'), request(root, outside)]] }],
  ['child request enclosing root ID', { before: [{ ...request(), frame: { id: root } }] }],
  ['root duplicate in a later batch', { batches: [[landed], [landed]] }],
  ['nested root detach', { batches: [[landed, event('frameDetached', { frameId: root, reason: 'remove' })]] }],
  ['root disguised as child of itself', { before: [attach(root, child)] }],
  ['unknown parentless document', { before: [commit({ ...flow, id: 'other' })] }],
  ['history before commit', { batches: [[event('navigatedWithinDocument', { frameId: root, url: flow.url }), landed]] }],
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

test('anonymous diagnostics reject arbitrary frame state', () => {
  const d = { reason: 'FRAME_UNKNOWN' };
  for (const injected of ['private-token', ['retired'], { secret: 'private-token' }]) {
    const taint = { ...d, frameState: injected };
    const projected = publicPageResult({ status: 'PAGE_CHANGED', diagnostic: taint,
      cleanupStatus: 'PAGE_CHANGED', cleanupDiagnostic: taint });
    assert.ok(!Object.hasOwn(projected.diagnostic, 'frameState') && !Object.hasOwn(projected.cleanupDiagnostic, 'frameState'));
  }
});
