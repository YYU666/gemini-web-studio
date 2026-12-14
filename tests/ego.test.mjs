import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routeGemini } from '../mcp/desktop.mjs';
import { capture, ownSpace, execute, geminiIdentity } from '../mcp/ego-round.mjs';
import { runEgo } from '../mcp/ego.mjs';
import { runFlow } from '../mcp/flow.mjs';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gws-ego-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture() {
  const name = 'GWS-gemini-' + randomUUID();
  const page = { label: 'p1', spaceId: 42, url: async () => 'https://gemini.google.com/app' };
  const tabs = [{ label: 'p1', openedBy: 'agent' }];
  const list = [], log = [];
  const task = {
    name, spaceId: 42, ownership: 'agent', tabs: async () => tabs,
    page: label => { assert.equal(label, 'p1'); return page; },
    finish: async opts => log.push(opts),
  };
  const api = {
    async createTaskSpace(key) {
      assert.equal(key, name);
      list.push({ name, id: 42, ownership: 'agent' });
      log.push('create');
      return task;
    },
    async listTaskSpaces() { return list; },
    async useTaskSpace(key) { assert.equal(key, name); log.push('use'); return task; },
  };
  return { api, page, list, tabs, log, request: { site: 'gemini', name, action: 'status', args: {} } };
}

test('ego creates only a fresh p1 and finishes using the exact agent-owned space in a separate round', async () => {
  const f = fixture();
  await ownSpace(f.api, f.request);
  await assert.rejects(ownSpace(f.api, f.request), /EGO_SPACE_MISMATCH/);
  const end = { ...f.request, action: 'finish', spaceId: 42 };
  await assert.rejects(ownSpace(f.api, { ...end, spaceId: 43 }), /EGO_SPACE_MISMATCH/);
  await assert.rejects(ownSpace(f.api, { ...end, site: 'flow' }), /EGO_SPACE_MISMATCH/);
  assert.deepEqual(await execute(f.api, end), { finished: true });
  assert.deepEqual(f.log, ['create', 'use', { keep: [] }]);
});

for (const issue of ['takeover', 'foreign page', 'foreign space', 'user tab', 'disconnect']) {
  test('ego permanently stops round on ' + issue, async () => {
    const f = fixture();
    const s = await ownSpace(f.api, f.request);
    if (issue === 'takeover') f.list[0].ownership = 'agentDelegatedToUser';
    if (issue === 'foreign page') f.page.spaceId++;
    if (issue === 'foreign space') f.list[0].id++;
    if (issue === 'user tab') f.tabs.push({ label: 'p2', openedBy: 'unknown' });
    if (issue === 'disconnect') f.api.disconnected = () => true;
    await assert.rejects(s.step(f.page, () => f.log.push('click')), /EGO_/);
    await assert.rejects(ownSpace(f.api, { ...f.request, action: 'finish', spaceId: 42 }), /EGO_/);
    f.list[0].ownership = 'agent';
    await assert.rejects(s.step(f.page, () => f.log.push('click')), /EGO_/);
    assert.ok(!f.log.some(e => e === 'click' || typeof e === 'object'));
  });
}

test('ego missing or untrusted CLI never connects to another backend or leaks stderr', async () => {
  for (const status of ['EGO_CLI_MISSING', 'EGO_CLI_UNTRUSTED', 'EGO_NOT_RUNNING']) {
    const ego = { cli: async () => { throw Object.assign(Error('private-token'), { status }); } };
    const replies = await Promise.all([
      routeGemini('status', { target: 'ego' }, {}, { ego }),
      runFlow('open', { target: 'ego' }, { ego }),
      runFlow('generate_image', { target: 'ego', prompt: 'offline' }, { ego }),
    ]);
    for (const r of replies) {
      assert.equal(r.status, status);
      assert.equal(r.submitted, false);
      assert.equal(JSON.stringify(r).includes('private-token'), false);
    }
  }
});

test('Flow serializes callers while Gemini retains independent identities and stops on challenge', async () => {
  const seen = new Set();
  const deps = { cli: async () => 'fixture', invoke: async (_, req) => {
    assert.ok(!seen.has(req.name));
    seen.add(req.name);
    assert.notEqual(req.action, 'finish');
    return { spaceId: 7, result: { ok: false, submitted: false, status: req.site === 'flow' ? 'AUTH_REQUIRED' : 'VERIFICATION_REQUIRED' } };
  } };
  const out = await Promise.all(Array.from({ length: 8 }, (_, i) => i % 2 ?
    runFlow('status', { target: 'ego' }, { ego: deps }) :
    routeGemini('open', { target: 'ego' }, { chrome: {} }, { ego: deps })));
  assert.equal(seen.size, 5);
  assert.ok(seen.has('GWS-flow'));
  assert.equal(out.filter(r => r.status === 'EGO_SPACE_BUSY').length, 3);
  for (const r of out.filter(r => r.status !== 'EGO_SPACE_BUSY')) {
    if (r.status === 'AUTH_REQUIRED') {
      assert.match(r.message, /Flow.*绑定账号/);
      assert.doesNotMatch(r.message, /Ultra|订阅/);
    } else assert.match(r.message, /mu.*Ultra/);
    assert.equal(r.retryAutomatically, false);
    assert.equal(r.submitted, false);
  }
});

test('ego rejects unexpected targets, obsolete quote limit, caller spaces and video', async () => {
  const args = { target: 'ego', prompt: 'test' };
  for (const change of [{ target: 'default' }, { spaceId: 42 }, { maxPlanCredits: 1 }, { mode: 'video' }]) {
    const r = await runFlow('generate_image', { ...args, ...change }, { ego: { cli: () => assert.fail() } });
    assert.equal(r.status, change.mode ? 'VIDEO_UNSUPPORTED' : 'INVALID_ARGUMENT');
  }
  assert.equal((await routeGemini('ask', { target: 'ego', skill: 'x' }, {})).status, 'DESKTOP_SKILL_ONLY');
});

test('ego Gemini labelled account requires a visible link, its own label, mu and bound digest', async () => {
  const label = { textContent: 'Google 账户：mu (mu@example.test)' };
  const node = {
    origin: 'https://accounts.google.com', getAttribute: () => 'account',
    getClientRects: () => [1], checkVisibility: () => true,
    closest: selector => selector === 'sidenav-mavatar-footer', contains: e => e === label, isConnected: true,
  };
  const document = { querySelectorAll: () => [node], getElementById: () => label };
  const hash = createHash('sha256').update('mu@example.test').digest('hex');
  const inspect = () => runInNewContext('(' + geminiIdentity.toString() + ')(hash)', { hash, document, crypto, TextEncoder });
  assert.equal(await inspect(), 'OK');
  label.textContent = 'Google Account: other (mu@example.test)';
  assert.equal(await inspect(), 'ACCOUNT_UNCONFIRMED');
  label.textContent = 'Google Account: mu (other@example.test)';
  assert.equal(await inspect(), 'ACCOUNT_MISMATCH');
  node.contains = () => false;
  assert.equal(await inspect(), 'ACCOUNT_UNCONFIRMED');
});

test('ego long context uses a temporary attachment with cleanup even on lost response', async () => {
  let bundle;
  const result = await runEgo('gemini', 'ask', { prompt: '中文'.repeat(3000) }, { chrome: {} }, {
    cli: async () => 'mock',
    invoke: async (_, req) => {
      bundle = req.bundle;
      assert.match(readFileSync(bundle, 'utf8'), /中文/);
      throw Object.assign(Error('private'), { delivered: true });
    },
  });
  assert.equal(result.submission, 'unknown');
  assert.ok(!existsSync(bundle));
});

test('ego download waits before click, calls saveAs within the same round and removes staging on errors', async t => {
  const dir = temporary(t), f = fixture(), log = [];
  const s = await ownSpace(f.api, f.request);
  f.page.waitForEvent = async kind => {
    log.push(kind);
    return { saveAs(file) { log.push('saveAs'); writeFileSync(file, 'bytes'); } };
  };
  await assert.rejects(capture(s, dir, async () => log.push('original'), 8000, path => {
    log.push(readFileSync(path, 'utf8')); throw Error('INVALID_IMAGE');
  }), /INVALID_IMAGE/);
  assert.deepEqual(log, ['download', 'original', 'saveAs', 'bytes']);
  assert.deepEqual(readdirSync(dir), []);
});

test('ego and Chrome share operation admission across replay, conflict, pending and transport loss', async () => {
  let calls = 0;
  const backend = { ego: { cli: async () => 'mock', invoke: async () => {
    calls++;
    throw Object.assign(Error('lost'), { delivered: true });
  } } };
  const args = { target: 'ego', opId: 'abc', prompt: 'fixture' };
  const run = data => runFlow('generate_image', data, backend);
  const pending = run(args);
  assert.equal((await run(args)).status, 'OPERATION_IN_PROGRESS');
  const lost = await pending;
  assert.equal(lost.submission, 'unknown');
  assert.deepEqual(await run(args), lost);
  assert.equal((await run({ ...args, target: 'chrome' })).status, 'OPERATION_CONFLICT');
  assert.equal(calls, 1);
});

// Launch with a private home before importing production modules. The fixture
// asserts the lock location before any generation, even if the OS ignores HOME.
test('ego offline end-to-end Gemini and Flow dispatch, locks, downloads and final guards', t => {
  const dir = temporary(t);
  const r = spawnSync(process.execPath, ['tests/fixtures/ego-offline.mjs', dir], {
    encoding: 'utf8', timeout: 90000, env: { ...process.env, USERPROFILE: dir, HOME: dir },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /offline passed/);
  t.diagnostic(r.stdout.trim());
});

test('fixed Flow space lifecycle, ownership, recovery and cross-process exclusion', t => {
  const dir = temporary(t);
  const r = spawnSync(process.execPath, ['tests/fixtures/space-offline.mjs', dir], {
    encoding: 'utf8', timeout: 90000, env: { ...process.env, USERPROFILE: dir, HOME: dir },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /exclusion passed/);
  t.diagnostic(r.stdout.trim());
});

test('Flow resumes one checked home, generates directly and replays without a second page', {
  skip: process.platform !== 'win32',
}, t => {
  const dir = temporary(t);
  const r = spawnSync(process.execPath, ['tests/fixtures/flow-proof-offline.mjs', dir], {
    encoding: 'utf8', timeout: 90000, env: { ...process.env, USERPROFILE: dir, HOME: dir },
  });
  t.diagnostic(r.stdout.trim());
  assert.equal(r.status, 0, r.stderr + r.stdout);
});
