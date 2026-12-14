import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(join(tmpdir(), 'gws-slot-'));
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

const ntp = { id: 'private-root', url: 'chrome://new-tab-page/', loaderId: 'private-entry' };
const flow = { id: ntp.id, url: FLOW + '/', loaderId: 'private-flow' };
const frameId = 'private-slot', fresh = 'private-new';
const hex = 'A0123456789BCDEFA0123456789BCDEF', uuid = '9bbd8faf-61a0-4c9f-98a4-c458cf6c999d';
const slot = { id: frameId, parentId: ntp.id, url: '', loaderId: hex };
const blank = { ...slot, url: 'about:blank', loaderId: 'private-blank' };
const image = { ...slot, url: 'chrome-untrusted://new-tab-page/background_image', loaderId: 'private-loaded' };
const outside = 'https://private-origin.test/?private-token';
const node = (frame, ...childFrames) => ({ frame, childFrames });
const event = (name, params) => ({ method: 'Page.' + name, params });
const attach = (id, parentFrameId) => event('frameAttached', { frameId: id, parentFrameId });
const request = url => event('frameRequestedNavigation', { frameId, url });
const commit = frame => event('frameNavigated', { frame });
const attached = attach(frameId, ntp.id), loading = event('frameStartedLoading', { frameId });
const detached = event('frameDetached', { frameId, reason: 'remove' });
const loaded = [attached, loading, request(image.url), commit(image)];
const landed = commit(flow);

async function run(t, { initial = slot, nested = [], late, before = [], batches = [[landed]], afterHome } = {}) {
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
    fs.rmSync(marker, { force: true });
    assert.ok(!trace.includes('click') && !fs.existsSync(join(FLOW_HOME, 'generation.lock')));
  });
  let exists = false, navigating = false, samples = 0, homeSamples = 0;
  const tab = { label: 'p1', targetId: 'private-target', openedBy: 'agent' };
  const page = {
    ...tab, spaceId: 42, snapshot() {}, url: () => navigating ? flow.url : ntp.url,
    goto(href) { trace.push([FLOW, flow.url].includes(href) ? 'goto' : 'foreign'); navigating = true; },
    events() { return structuredClone(navigating ? queue.shift() ?? [] : samples === 2 ? before : []); },
    cdp(method) {
      if (method !== 'Page.getFrameTree') return {};
      // The observed tree and the event queue advance independently.
      const tree = node(navigating ? flow : ntp);
      if (!navigating && (++samples > 1 || !late)) tree.childFrames.push(node(initial, ...nested));
      if (navigating && ++homeSamples > 1 && afterHome) tree.childFrames.push(node(afterHome));
      return { frameTree: structuredClone(tree) };
    },
    evaluate(fn, [action]) {
      if (fn.name === 'flowIdle') return true;
      trace.push(action);
      return { status: 'SIGNED_IN', bound: true, identityMatched: true };
    },
    mouse: { click: () => trace.push('click') },
  };
  const task = { name: 'GWS-flow', spaceId: 42, ownership: 'agent', tabs: () => [tab], page: () => page,
    finish() { trace.push('finish'); exists = false; } };
  const api = {
    listTaskSpaces: () => exists ? [{ name: task.name, id: 42, ownership: 'agent' }] : [],
    createTaskSpace() { exists = true; return task; }, useTaskSpace: () => task,
  };
  const reply = await runFlow('open', {}, { ego: { cli: () => 'offline', invoke: (_, req) => execute(api, req) } });
  t.diagnostic(JSON.stringify({ status: reply.status, diagnostic: reply.diagnostic, trace }));
  assert.doesNotMatch(JSON.stringify(reply), /private-|chrome-untrusted|A0123456|9bbd8faf/);
  assert.equal(reply.submitted, false);
  assert.ok(!fs.existsSync(marker));
  return { reply, trace, remaining: queue.length };
}

async function accept(t, input) {
  const { reply, trace, remaining } = await run(t, input);
  assert.ok(reply.ok && reply.identityMatched && reply.finished);
  assert.equal(remaining, 0);
  assert.deepEqual(trace, ['goto', 'status', 'publish', 'finish']);
}

// Only this child shape was sampled (5/5). The loader value and all events are
// synthetic. No empty URL was observed in those five isolated NTP samples.
test('sampled NTP shape has one about:blank leaf with a loader', t => accept(t, { initial: blank }));

for (const [name, input] of [
  ['hex loader cleared by the home commit', {}],
  ['UUID loader and same-batch lifecycle', { initial: { ...slot, loaderId: uuid }, batches: [[...loaded, detached, landed]] }],
  ['opaque loader, split navigation and delayed teardown', { initial: { ...slot, loaderId: 'opaque!v2' },
    batches: [[attached, loading], [request(image.url), commit(image), landed], [detached]] }],
  ['late slot with independent attachment before request', { late: true, before: [attached, loading, request(image.url)],
    batches: [[commit(image), landed]] }],
  ['uncommitted slot removed across the handoff', { batches: [[landed], [], [detached]] }],
]) test('synthetic empty NTP leaf accepts ' + name, t => accept(t, input));

async function reject(t, input, expectedEvent) {
  const { reply, trace } = await run(t, input);
  assert.equal(reply.status, 'PAGE_CHANGED');
  assert.ok(!reply.ok && trace.every(x => x === 'goto') && trace.length <= 1);
  if (expectedEvent) assert.equal(reply.diagnostic.event, expectedEvent.method);
  return trace;
}

for (const [name, change] of [
  ['missing loader', { loaderId: undefined }], ['null loader', { loaderId: null }],
  ['non-string loader', { loaderId: 7 }], ['whitespace loader', { loaderId: '  ' }],
  ['unreachable URL', { unreachableUrl: outside }], ['fragment', { urlFragment: '#private-fragment' }],
  ['unknown parent', { parentId: fresh }], ['missing URL', { url: undefined }],
]) test('synthetic NTP tree rejects ' + name + ' before goto', async t => {
  assert.deepEqual(await reject(t, { initial: { ...slot, ...change } }), []);
});

test('synthetic empty slot cannot have a subtree', async t => {
  const nested = [node({ ...blank, id: fresh, parentId: frameId })];
  assert.deepEqual(await reject(t, { nested }), []);
});

for (const [name, bad, prefix = []] of [
  ['external request', request(outside), [attached, loading]],
  ['external commit after legal request', commit({ ...image, url: outside }), [request(image.url)]],
  ['empty commit despite loader', commit(slot)],
  ['descendant after request alone', attach(fresh, frameId), [request(image.url)]],
  ['conflicting attachment', attach(frameId, fresh)],
  ['unknown child request', event('frameRequestedNavigation', { frameId: fresh, url: image.url })],
  ['old ID reattachment after home', attached, [landed]],
  ['request after removal', request(image.url), [detached]],
  ['fresh empty Flow commit', commit({ ...slot, id: fresh }), [landed, attach(fresh, flow.id)]],
]) test('synthetic NTP leaf rejects ' + name + ' at the offending event', async t => {
  const events = [...prefix, bad];
  if (!prefix.includes(landed)) events.push(landed);
  await reject(t, { batches: [events] }, bad);
});

test('synthetic later tree cannot vouch for a queued request', async t => {
  const queued = request(image.url);
  await reject(t, { late: true, before: [queued] }, queued);
});

for (const loaderId of ['', hex]) test('a home snapshot alone cannot clear a synthetic slot with ' +
  (loaderId ? 'a hex loader' : 'an empty loader'), async t => {
  assert.deepEqual(await reject(t, { initial: { ...slot, loaderId }, batches: [] }), ['goto']);
});

test('a fresh empty child in the committed Flow tree is never an NTP slot', async t => {
  assert.deepEqual(await reject(t, { initial: blank, afterHome: { ...slot, id: fresh } }), ['goto']);
});
