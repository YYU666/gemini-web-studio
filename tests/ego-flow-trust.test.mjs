import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, afterEach } from 'node:test';
import { runInNewContext } from 'node:vm';

const home = fs.mkdtempSync(join(tmpdir(), 'gws-trust-'));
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
const a = 'a@example.test', b = 'b@example.test';
const bind = value => value ? fs.writeFileSync(binding, value) : fs.rmSync(binding, { force: true });
const args = { prompt: 'fixture', opId: 'one', outputDir: home };
const backend = invoke => ({ ego: { cli: () => 'offline', invoke } });

function fixture(t) {
  const trace = [];
  const f = { trace, email: a, status: { status: 'SIGNED_IN', loggedIn: true, bound: true, identityMatched: true } };
  // A transient publication is a failure even if the round later deletes it.
  const rename = fs.renameSync;
  const spy = t.mock.method(fs, 'renameSync', (src, dst) => {
    rename(src, dst);
    if (dst === marker) trace.push('publish');
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  let exists = false, url = 'about:blank';
  const tab = { label: 'p1', targetId: 'target', openedBy: 'agent' };
  const page = {
    ...tab, spaceId: 42, events: () => [], url: () => url, snapshot() {},
    goto(s) { trace.push('goto'); url = new URL(s).href; },
    mouse: { click: () => trace.push('click') },
    cdp(method) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root', loaderId: 'loader', url } } };
      if (method.startsWith('Runtime.')) trace.push(method);
      return {};
    },
    async evaluate(fn, data) {
      if (fn.name !== 'flowIdle') {
        trace.push(data[0]);
        f.onStatus?.();
        return f.status;
      }
      const visible = { isConnected: true, getClientRects: () => [{}], checkVisibility: () => true };
      const buttons = [{ ...visible, ariaLabel: 'Google Account: mu (' + f.email + ')', innerText: '' },
        { ...visible, innerText: 'New project' }];
      const document = { readyState: 'complete', body: { innerText: '' }, hasFocus: () => false,
        querySelector: () => null, querySelectorAll: q => q.startsWith('button,') ? buttons : [] };
      const idle = await runInNewContext('(' + fn + ')(data)', { data, document, crypto, TextEncoder, location: new URL(url) });
      f.onIdle?.();
      return idle;
    },
  };
  const task = { name: 'GWS-flow', spaceId: 42, ownership: 'agent', page: () => page, tabs: () => [tab],
    finish() { trace.push('finish'); exists = false; }, newPage: () => trace.push('proof') };
  const api = { listTaskSpaces: () => exists ? [{ id: 42, name: task.name, ownership: 'agent' }] : [],
    createTaskSpace() { exists = true; return task; }, useTaskSpace() { trace.push('use'); return task; } };
  f.round = (action = 'open') => execute(api, { site: 'flow', name: task.name, action, spaceId: 42, args: {} });
  f.generate = () => runFlow('generate_image', args, backend((_, req) => execute(api, req)));
  f.seed = async () => {
    bind(sha(a));
    const opened = await f.round();
    assert.ok(opened.result.ok && opened.idle && trace.includes('publish') && fs.existsSync(marker));
    trace.length = 0;
  };
  f.change = value => { trace.push('change'); bind(value); f.onIdle = f.onStatus = undefined; };
  t.after(() => {
    t.diagnostic(JSON.stringify(trace));
    assert.ok(!trace.includes('click') && !trace.includes('proof') && !fs.existsSync(lock));
  });
  return f;
}

for (const [name, value, flags] of [
  ['missing', null, { bound: false, identityMatched: false }],
  ['malformed', 'z'.repeat(64), { bound: false, identityMatched: false }],
  ['unbound status', sha(a), { bound: false }],
  ['unmatched status', sha(a), { identityMatched: false }],
]) test('Flow never publishes even briefly for ' + name, async t => {
  const f = fixture(t);
  bind(value);
  Object.assign(f.status, flags);
  const reply = await f.round('status');
  assert.equal(reply.result.submitted, false);
  assert.ok(!f.trace.includes('publish') && !fs.existsSync(marker) && !reply.idle);
});

for (const [name, value] of [['removed', null], ['invalidated', 'bad'], ['replaced', sha(b)]]) {
  test('Flow binding ' + name + ' during bootstrap cannot authorize publication', async t => {
    const f = fixture(t);
    bind(sha(a));
    f.onIdle = () => f.change(value);
    await f.round();
    assert.ok(f.trace.includes('change') && !f.trace.includes('publish') && !fs.existsSync(marker));
  });
  test('Flow binding ' + name + ' between rounds cannot authorize the previous document', async t => {
    const f = fixture(t);
    await f.seed();
    bind(value);
    if (value === sha(b)) f.email = b; // Even the new visible account matches the new binding.
    const reply = await f.round('status');
    assert.ok(!reply.idle && !f.trace.some(k => ['goto', 'publish', 'status'].includes(k)));
  });
}

test('Flow refuses a binding swap during resume before navigating or starting generation', async t => {
  const f = fixture(t);
  await f.seed();
  f.onIdle = () => f.change(sha(b));
  const result = await f.generate();
  assert.ok(!result.ok && !result.submitted && f.trace.includes('change'));
  assert.ok(!f.trace.some(k => ['goto', 'publish', 'status', 'Runtime.evaluate'].includes(k)));
});

test('Flow cannot republish after status changes the binding', async t => {
  const f = fixture(t);
  bind(sha(a));
  f.onStatus = () => f.change(sha(b));
  const reply = await f.round();
  assert.ok(f.trace.includes('change') && !f.trace.slice(f.trace.indexOf('change')).includes('publish') && !reply.idle);
});

test('Flow rejects legacy checkpoints without an account digest even on the same document', async t => {
  const f = fixture(t);
  await f.seed();
  const digest = fields => sha(JSON.stringify(['GWS-flow', 42, ...fields]));
  fs.writeFileSync(marker, digest([]) + ':' + digest(['root', 'loader', 'https://flow.google.com/']));
  const result = await f.round('finish');
  assert.ok(!result.finished && !f.trace.includes('finish'));
});

test('Flow accepts a matching binding across rounds and a verified finish', async t => {
  const f = fixture(t);
  await f.seed();
  assert.ok((await f.round('status')).idle);
  assert.ok((await f.round('finish')).finished);
  assert.ok(f.trace.includes('finish') && !fs.existsSync(marker));
});

const secret = 'synthetic-private-token';
const taint = { reason: 'LOADER_CHANGED', phase: 'finish', frame: secret, detail: { secret } };
const extra = { stage: secret, diagnostic: taint, cleanupStatus: 'PAGE_CHANGED', cleanupDiagnostic: taint,
  finishDiagnostic: taint, debug: { secret }, lastObservation: { secret } };
const clean = reply => assert.deepEqual(Object.keys(reply).filter(k => JSON.stringify(reply[k])?.includes(secret)), []);
const image = { model: 'Nano Banana 3', outputs: 1, quotedCredits: 0, aspectRatio: '1:1',
  path: join(home, 'flow-00000000-0000-4000-8000-000000000000.png'), width: 512, height: 512, bytes: 1234, sha256: sha('fixture') };
const completed = { ok: true, status: 'COMPLETED', submitted: true, submission: 'confirmed', ...image };

for (const action of ['open', 'status']) test('Flow rejects a fabricated COMPLETED response to ' + action, async t => {
  const calls = [];
  const result = await runFlow(action, {}, backend((_, req) => {
    calls.push(req.action);
    return { spaceId: 42, idle: true, result: { ...completed, ...extra } };
  }));
  t.diagnostic(JSON.stringify({ calls, ok: result.ok, status: result.status }));
  assert.equal(result.ok, false);
  assert.deepEqual(calls, [action]);
  clean(result);
});

// Only a genuine matching receipt may settle the private fixture lock.
for (const [name, result, settle] of [
  ['successful generation', completed, true],
  ['wrong lock receipt', completed, false],
  ['wrong action with a matching lock receipt', { ok: true, status: 'SIGNED_IN', submitted: true, submission: 'unknown' }, false],
  ['uncertain submission', { ok: false, status: 'PAGE_CHANGED', submitted: true, submission: 'unknown' }, false],
]) test('Flow preserves submission and replay while sanitizing ' + name, async t => {
  const text = 'fixture-reservation';
  fs.writeFileSync(lock, text, { flag: 'wx' });
  const calls = [];
  const mock = backend((_, req) => {
    calls.push(req.action);
    if (req.action === 'finish') return { result: { status: 'PAGE_CHANGED', diagnostic: taint } };
    return { spaceId: 42, idle: true, result: { ...result, ...extra,
      lockReceipt: result.status === 'COMPLETED' && !settle ? sha('wrong') : sha(JSON.stringify(text)) } };
  });
  const generate = () => runFlow('generate_image', args, mock);
  const first = await generate();
  assert.deepEqual(await generate(), first);
  t.diagnostic(JSON.stringify({ calls, ok: first.ok, status: first.status, submitted: first.submitted,
    submission: first.submission, lock: fs.existsSync(lock) }));
  assert.equal(calls.filter(k => k === 'generate_image').length, 1);
  assert.deepEqual([first.submitted, first.submission, fs.existsSync(lock)], [true, result.submission, !settle]);
  if (settle) {
    assert.ok(first.ok && first.status === 'COMPLETED' && first.finished === false);
    for (const [key, value] of Object.entries(image)) assert.equal(first[key], value, key);
  } else assert.ok(!first.ok);
  assert.ok(!('lockReceipt' in first));
  clean(first);
});
