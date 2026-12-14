import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(join(tmpdir(), 'gws-entry-'));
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
const blank = 'about:blank', newtab = 'chrome://newtab/', native = 'chrome://new-tab-page/';
const foreign = 'https://private-host.test/?token=private-user@example.test';
const commit = frame => ({ method: 'Page.frameNavigated', params: { frame: { ...frame } } });
const call = invoke => runFlow('open', {}, { ego: { cli: () => 'offline', invoke } });
const clean = reply => assert.doesNotMatch(JSON.stringify(reply), /private|@|chrome:|ego:|https?:|about:|a{64}/i);

function fixture(t, entry) {
  const trace = [], queue = [];
  const tab = { label: 'p1', targetId: 'private-target', openedBy: 'agent' };
  const frame = { id: 'private-root', loaderId: 'private-entry', url: entry };
  const f = { trace, queue, frame, tab };
  // Observe transient publications too, including a marker removed by finish.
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
    assert.ok(!trace.some(step => ['click', 'goto-empty', 'goto-foreign'].includes(step)));
    assert.ok(!fs.existsSync(join(FLOW_HOME, 'generation.lock')));
  });
  const page = {
    ...tab, spaceId: 42, url: () => frame.url, snapshot() {}, events: () => queue.splice(0),
    cdp(method) {
      if (method !== 'Page.getFrameTree') return {};
      const snapshot = { ...frame };
      // The URL read can see a newer document than this frame tree.
      if (f.between) {
        f.between();
        f.between = undefined;
      }
      return { frameTree: { frame: snapshot } };
    },
    goto(href) {
      trace.push(!frame.url ? 'goto-empty' : [FLOW, FLOW + '/'].includes(href) ? 'goto' : 'goto-foreign');
      Object.assign(frame, { url: new URL(href).href, loaderId: 'private-home' });
      queue.push(commit(frame));
    },
    evaluate(fn, [action]) {
      if (fn.name === 'flowIdle') return true;
      trace.push(action);
      return { status: 'SIGNED_IN', bound: true, identityMatched: true };
    },
    mouse: { click: () => trace.push('click') },
  };
  const task = { name: 'GWS-flow', spaceId: 42, ownership: 'agent', page: () => page, tabs: () => [{ ...tab }],
    finish() { trace.push('finish'); f.exists = false; } };
  const api = {
    listTaskSpaces: () => f.exists ? [{ name: task.name, id: 42, ownership: 'agent' }] : [],
    createTaskSpace() { trace.push('create'); f.exists = true; return task; },
    useTaskSpace() { trace.push('use'); return task; },
  };
  f.open = () => call((_, request) => execute(api, request));
  f.seed = () => execute(api, { name: task.name, site: 'flow', action: 'open', args: {} });
  return f;
}

for (const [name, initial, next] of [
  ['blank', blank], ['Chrome new tab', newtab], ['Chrome new tab page', native],
  ['Flow origin', FLOW], ['Flow home', FLOW + '/'],
  ['blank to Chrome', blank, newtab], ['Chrome alias transition', newtab, native],
  ['empty to blank', '', blank], ['Flow slash normalization', FLOW, FLOW + '/'],
]) test('fresh Flow verifies ' + name + ' before navigating only to home', async t => {
  const f = fixture(t, initial);
  if (next) f.between = () => {
    Object.assign(f.frame, { url: next, loaderId: 'private-next' });
    f.queue.push(commit(f.frame));
  };
  const reply = await f.open();
  assert.ok(reply.ok && reply.identityMatched && reply.finished, JSON.stringify(reply));
  assert.deepEqual(f.trace, ['create', 'goto', 'status', 'publish', 'use', 'finish']);
  assert.ok(!fs.existsSync(marker));
});

for (const [name, entry, kind] of [
  ['external site', foreign, 'other_origin'], ['spoofed host', FLOW + '.private.test/'],
  ['credential prefix', 'https://private-user@flow.google.com/'], ['Flow project', FLOW + '/project/private-id'],
  ['Flow query', FLOW + '/?private-user'], ['Chrome settings', 'chrome://settings/'],
  ['Chrome lookalike', 'chrome://newtab.private/'], ['Chrome query', newtab + '?private-user'],
  ['Chrome fragment', native + '#private-user'], ['ego settings', 'ego://settings/'],
  ['blank with a query', blank + '?private-user'], ['Chrome path normalizing to newtab', newtab + 'private/../'],
  ['other scheme', 'file:///private-user', 'other_scheme'], ['persistent empty entry', ''],
]) test('fresh Flow rejects ' + name + ' before goto', { timeout: 12000 }, async t => {
  const f = fixture(t, entry);
  const reply = await f.open();
  assert.deepEqual(f.trace, ['create']);
  assert.ok(!reply.ok && reply.submitted === false && !fs.existsSync(marker));
  clean(reply);
  if (kind) {
    assert.equal(reply.diagnostic.reason, 'INITIAL_PAGE');
    assert.equal(reply.diagnostic.entryKind, kind);
  }
});

for (const [name, inject] of [
  ['separate URL fragment', f => { f.frame.urlFragment = '#private-user'; }],
  ['foreign round trip', f => f.queue.push(commit({ ...f.frame, url: foreign, loaderId: 'away' }), commit(f.frame))],
  ['target swap', f => { f.between = () => { f.tab.targetId = 'replacement'; }; }],
  ['root swap', f => { f.between = () => {
    f.frame.id = 'replacement';
    f.queue.push(commit(f.frame));
  }; }],
  ['foreign trip en route to an allowed new tab', f => { f.between = () => {
    f.queue.push(commit({ ...f.frame, url: foreign, loaderId: 'away' }));
    Object.assign(f.frame, { url: newtab, loaderId: 'next' });
    f.queue.push(commit(f.frame));
  }; }],
  ['foreign first snapshot', f => { f.frame.url = foreign; f.between = () => { f.frame.url = blank; }; }],
  ['foreign second snapshot', f => { f.between = () => { f.frame.url = foreign; }; }],
  ['pending navigation', f => f.queue.push({ method: 'Page.frameStartedLoading', params: { frameId: f.frame.id } })],
]) test('Flow preserves pre-goto evidence of ' + name, async t => {
  const f = fixture(t, blank);
  inject(f);
  const reply = await f.open();
  assert.deepEqual(f.trace, ['create']);
  assert.ok(!reply.ok && reply.submitted === false && !fs.existsSync(marker));
  clean(reply);
});

for (const seeded of [false, true]) test('Chrome new tab cannot bootstrap a ' + (seeded ? 'verified' : 'markerless') +
  ' existing Space', async t => {
  const f = fixture(t, blank);
  if (seeded) assert.ok((await f.seed()).idle);
  f.exists = true;
  f.frame.url = newtab;
  f.trace.length = 0;
  const reply = await f.open();
  assert.ok(!reply.ok && !reply.submitted);
  assert.ok(f.trace.every(step => seeded && step === 'use'));
  clean(reply);
});

test('public INITIAL_PAGE diagnostics preserve only recognized entry kinds', async () => {
  for (const entryKind of ['about_blank', 'chrome_newtab', 'flow_home', 'other_scheme', 'other_origin']) {
    const diagnostic = { reason: 'INITIAL_PAGE', phase: 'bootstrap', frame: 'root', entryKind };
    const reply = await call(() => ({ result: { ok: false, status: 'PAGE_CHANGED', submitted: false,
      diagnostic: { ...diagnostic, url: foreign, account: 'private-user' } } }));
    assert.deepEqual(reply.diagnostic, diagnostic);
    clean(reply);
  }
});

test('public Flow diagnostics drop forged entry kinds and nested private data', async () => {
  for (const entryKind of ['private_user', foreign, ['flow_home'], { kind: 'flow_home', url: foreign }]) {
    const diagnostic = { reason: 'INITIAL_PAGE', phase: 'bootstrap', entryKind, debug: { url: foreign } };
    const reply = await call(() => ({ result: { ok: false, status: 'PAGE_CHANGED', submitted: false,
      diagnostic, cleanupStatus: 'PAGE_CHANGED', cleanupDiagnostic: diagnostic } }));
    for (const d of [reply.diagnostic, reply.cleanupDiagnostic]) {
      assert.equal(d.reason, 'INITIAL_PAGE');
      assert.ok(d.entryKind === undefined || d.entryKind === 'unknown');
    }
    clean(reply);
  }
});
