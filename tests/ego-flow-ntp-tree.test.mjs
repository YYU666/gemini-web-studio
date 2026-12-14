import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(join(tmpdir(), 'gws-ntp-'));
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
const open = invoke => runFlow('open', {}, { ego: { cli: () => 'offline', invoke } });
const root = 'private-root', id = 'private-image', outside = 'https://private-origin.test/?private-token';
// Built-in new_tab_page.js uses URLSearchParams for both frame URLs.
const prefix = 'chrome-untrusted://new-tab-page/';
const background = prefix + 'custom_background_image?' + new URLSearchParams({ url: outside, size: 'cover' });
const bar = prefix + 'one-google-bar?paramsencoded=';
const image = { id, parentId: root, name: 'backgroundImage', loaderId: 'private-loaded', url: background };
const one = { ...image, id: 'private-bar', name: 'iframe', loaderId: 'private-toolbar', url: bar };
const empty = { ...image, url: '', loaderId: '' };
const flow = { id: root, loaderId: 'private-home', url: FLOW + '/' };
const event = (name, params) => ({ method: 'Page.' + name, params });
const request = url => event('frameRequestedNavigation', { frameId: id, url });
const commit = frame => event('frameNavigated', { frame });
const node = (frame, ...childFrames) => ({ frame, childFrames });
const clean = reply => assert.doesNotMatch(JSON.stringify(reply), /private|chrome-untrusted|backgroundImage|paramsencoded|a{64}/i);

async function run(t, children, { during = [commit(flow)], good = false } = {}) {
  const trace = [];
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
  let exists = false, landed = false;
  const ntp = { id: root, loaderId: 'private-entry', url: 'chrome://new-tab-page/' };
  const tab = { label: 'p1', targetId: 'private-tab', openedBy: 'agent' };
  const page = {
    ...tab, spaceId: 7, url: () => landed ? flow.url : ntp.url, snapshot() {},
    goto(url) { trace.push([FLOW, flow.url].includes(url) ? 'goto' : 'foreign'); landed = true; },
    events: () => landed ? during.splice(0) : [],
    cdp(method) {
      if (method !== 'Page.getFrameTree') return {};
      return { frameTree: structuredClone(landed ? node(flow) : node(ntp, ...children)) };
    },
    evaluate(fn, [action]) {
      if (fn.name === 'flowIdle') return true;
      trace.push(action);
      return { status: 'SIGNED_IN', bound: true, identityMatched: true };
    },
    mouse: { click: () => trace.push('click') },
  };
  const task = { name: 'GWS-flow', ownership: 'agent', spaceId: 7, tabs: () => [tab], page: () => page,
    finish() { trace.push('finish'); exists = false; } };
  const api = { createTaskSpace() { exists = true; return task; }, useTaskSpace: () => task,
    listTaskSpaces: () => exists ? [{ id: 7, name: task.name, ownership: 'agent' }] : [] };
  // Apply the same last public projection as the server's toolResult.
  const reply = publicPageResult(await open((_, req) => execute(api, req)));
  clean(reply);
  t.diagnostic(JSON.stringify({ status: reply.status, diagnostic: reply.diagnostic, trace }));
  assert.equal(reply.submitted, false);
  assert.equal(fs.existsSync(marker), false);
  if (good) {
    assert.ok(reply.ok && reply.finished && reply.identityMatched);
    assert.deepEqual(trace, ['goto', 'status', 'publish', 'finish']);
  } else {
    assert.equal(reply.status, 'PAGE_CHANGED');
    assert.ok(!reply.ok && trace.every(x => x === 'goto'));
  }
  return reply.diagnostic;
}

for (const [name, children, during] of [
  ['built-in background and One Google Bar', [node(image), node(one)]],
  ['blank descendant of the toolbar', [node(one, node({ ...image, parentId: one.id, url: 'about:blank' }))]],
  ['uncommitted empty child without navigation', [node(empty)]],
  ['empty child navigating to the background', [node(empty)], [request(background), commit(image), commit(flow)]],
]) test('outgoing NTP admits ' + name, t => run(t, children, { good: true, during }));

for (const [name, child] of [
  ['external URL despite background name', { ...image, url: outside }],
  ['unreachable built-in URL', { ...image, unreachableUrl: outside }],
  ['unreachable empty child', { ...empty, unreachableUrl: outside }],
  ['invented path on the real host', { ...image, url: prefix + 'private-other' }],
  ['spoofed internal origin', { ...image, url: 'chrome-untrusted://new-tab-page.private-host/one-google-bar' }],
  ['unverified srcdoc', { ...image, url: 'about:srcdoc' }],
  ['missing URL on a loaded child', { id, parentId: root, loaderId: image.loaderId }],
]) test('initial tree rejects ' + name + ' without inventing an event', async t => {
  const d = await run(t, [node(child)]);
  assert.deepEqual([d.reason, d.phase, d.frame, d.event], ['FRAME_DESTINATION', 'bootstrap', 'child', undefined]);
  assert.match(d.frameKind, /^[a-z][a-z0-9_]{0,47}$/);
});

test('mixed tree rejects a nested external frame even under a known toolbar', async t => {
  const nested = { ...image, id: 'private-nested', parentId: one.id, url: outside };
  const d = await run(t, [node(image), node(one, node(nested))]);
  assert.equal(d.reason, 'FRAME_DESTINATION');
  assert.equal(d.event, undefined);
});

for (const [name, bad] of [
  ['external request', request(outside)],
  ['empty request destination', request('')],
  ['missing request destination', event('frameRequestedNavigation', { frameId: id })],
  ['empty commit', commit(empty)],
  ['unreachable commit', commit({ ...image, unreachableUrl: outside })],
]) test('placeholder does not authorize ' + name, async t => {
  const d = await run(t, [node(empty)], { during: [bad, commit(flow)] });
  assert.equal(d.reason, 'FRAME_DESTINATION');
  assert.equal(d.event, bad.method);
  assert.match(d.frameKind, /^[a-z][a-z0-9_]{0,47}$/);
});

test('a loaded background cannot request an external URL under its trusted ID', async t => {
  const d = await run(t, [node(image)], { during: [request(outside), commit(flow)] });
  assert.deepEqual([d.reason, d.event], ['FRAME_DESTINATION', 'Page.frameRequestedNavigation']);
  assert.match(d.frameKind, /^[a-z][a-z0-9_]{0,47}$/);
});

for (const url of [background, bar]) test('Flow rejects the old ' + (url === bar ? 'bar' : 'background') +
  ' URL after root commit on a freshly attached child', async t => {
  const attach = event('frameAttached', { frameId: 'fresh', parentFrameId: root });
  // Distinct methods ensure that rejecting the earlier legal commit cannot pass.
  const old = url === bar ? { ...one, id } : image;
  const d = await run(t, [node({ ...empty, name: old.name })], {
    during: [commit(old), commit(flow), attach, event('frameRequestedNavigation', { frameId: 'fresh', url })],
  });
  assert.deepEqual([d.reason, d.frame, d.event], ['FRAME_DESTINATION', 'child', 'Page.frameRequestedNavigation']);
});

for (const url of [background, bar]) test('R7 denies reattachment before the old ' +
  (url === bar ? 'bar' : 'background') + ' can navigate', async t => {
  const old = url === bar ? { ...one, id } : image;
  const d = await run(t, [node({ ...empty, name: old.name })], {
    during: [commit(old), commit(flow), event('frameAttached', { frameId: id, parentFrameId: root }), request(url)],
  });
  assert.deepEqual([d.reason, d.frameState, d.event], ['FRAME_UNKNOWN', 'retired', 'Page.frameAttached']);
});

test('frameKind cannot relay arbitrary strings, URLs, identifiers or nested fields', async () => {
  for (const frameKind of ['private_canary', outside, ['private-array'], { url: outside }]) {
    const diagnostic = { reason: 'FRAME_DESTINATION', phase: 'bootstrap', frame: 'child',
      frameKind, source: 'private-source', url: outside, frameId: id, account: 'private-user' };
    const reply = await open(() => ({ result: { ok: false, status: 'PAGE_CHANGED', submitted: false,
      diagnostic, cleanupStatus: 'PAGE_CHANGED', cleanupDiagnostic: diagnostic } }));
    clean(reply);
    clean(publicPageResult(reply));
  }
});
