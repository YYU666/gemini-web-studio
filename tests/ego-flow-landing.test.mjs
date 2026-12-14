import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

// As in the proof fixture, isolate FLOW_HOME before importing the real round.
const home = fs.mkdtempSync(join(tmpdir(), 'gws-landing-'));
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
const marker = join(FLOW_HOME, 'ego-space.sha256');
const lock = join(FLOW_HOME, 'generation.lock');
fs.mkdirSync(FLOW_HOME, { recursive: true });
fs.writeFileSync(join(FLOW_HOME, 'mu-ultra.sha256'), 'a'.repeat(64), { flag: 'wx' });
const url = 'https://flow.google.com/';
const external = 'https://private-origin.test/?token=private-token';
const frame = { id: 'private-root', loaderId: 'private-loader', url };
const event = (name, params) => ({ method: 'Page.' + name, params });
const commit = fields => event('frameNavigated', { frame: { ...frame, ...fields } });
const trip = () => [commit({ url: external, loaderId: 'private-away' }), commit()];
const pending = () => [
  event('frameScheduledNavigation', { frameId: frame.id, url: external }),
  event('navigatedWithinDocument', { frameId: frame.id, url, navigationType: 'historyApi' }),
];

// Model one task across rounds. A final clean frame tree must not erase the
// intervening root events. Log marker publication even if a later failure clears it.
function fixture(t) {
  const log = [], queue = [];
  const tab = { label: 'p1', targetId: 'private-target', openedBy: 'agent' };
  const f = { log, queue, tabs: [tab], frame: { ...frame, url: 'about:blank' } };
  const rename = fs.renameSync;
  const spy = t.mock.method(fs, 'renameSync', (src, dst) => {
    rename(src, dst);
    if (dst === marker) log.push('publish');
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(marker, { force: true });
  });
  const page = {
    ...tab, spaceId: 42,
    goto(href) {
      log.push('goto');
      f.frame.url = new URL(href).href;
      f.onGoto?.();
    },
    url: () => f.frame.url, snapshot() {},
    events() {
      const batch = queue.splice(0);
      f.onDrain?.();
      return batch;
    },
    cdp(method) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...f.frame } } };
      if (method !== 'Page.enable') log.push(method);
      return {};
    },
    evaluate(fn, [action] = []) {
      if (fn.name === 'flowIdle') {
        f.onIdle?.();
        return true;
      }
      log.push(action);
      f.onStatus?.();
      return { status: 'SIGNED_IN', identityMatched: true };
    },
    mouse: { click: () => log.push('click') }, close: () => log.push('close'),
  };
  f.page = page;
  const task = { name: 'GWS-flow', ownership: 'agent', spaceId: 42, page: () => page,
    tabs: () => f.tabs.map(item => ({ ...item })), finish() { log.push('finish'); f.exists = false; },
    newPage: () => log.push('proof') };
  const api = {
    listTaskSpaces: () => f.exists ? [{ name: task.name, ownership: task.ownership, id: 42 }] : [],
    createTaskSpace() { log.push('create'); f.exists = true; return task; },
    useTaskSpace() { log.push('use'); return task; },
  };
  // Seed a verified home without the host's separate finish round.
  f.seed = async () => {
    const opened = await execute(api, { site: 'flow', name: task.name, action: 'open', args: {} });
    assert.ok(opened.result.ok && opened.idle && log.includes('publish'));
    log.length = 0;
    return fs.readFileSync(marker, 'utf8');
  };
  const backend = { ego: { cli: () => 'offline', invoke: (_, request) => execute(api, request) } };
  f.call = (action = 'open') => runFlow(action, action === 'generate_image' ?
    { prompt: 'private-prompt', outputDir: home } : {}, backend);
  return f;
}

function refused(reply, statuses) {
  assert.ok(statuses.includes(reply.status), reply.status);
  assert.equal(reply.ok, false);
  assert.equal(reply.submitted, false);
  assert.equal(reply.retryAutomatically, false);
  assert.doesNotMatch(JSON.stringify(reply), /private-|spaceId|targetId|loaderId|frameId|ego-space\.sha256|gws-landing-|a{64}/);
  assert.equal(fs.existsSync(lock), false);
}

for (const [name, inject] of [
  ['foreign commit between blank and home', f => f.queue.push(commit({ url: 'about:blank', loaderId: 'blank' }), ...trip())],
  ['foreign navigation request before a clean home commit', f => f.queue.push(
    event('frameStartedNavigating', { frameId: frame.id, url: external }), commit())],
  ['project instead of home', f => { f.frame.url = url + 'project/private-project'; }],
  ['home with a query', f => { f.frame.url = url + '?email=private-user'; }],
  ['same label with a replaced target', f => { f.tabs[0].targetId = 'replacement'; }],
  ['unexpected second agent page', f => f.tabs.push({ ...f.tabs[0], label: 'p2', targetId: 'second' })],
  ['pending root redirect after home commit', f => f.queue.push(commit(), ...pending())],
]) {
  test('fresh Flow rejects ' + name + ' without publishing a checkpoint', async t => {
    const f = fixture(t);
    f.onGoto = () => inject(f);
    const first = await f.call();
    refused(first, ['PAGE_CHANGED', 'EGO_PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']);
    assert.equal(fs.existsSync(marker), false);
    // Simulate a subsequently clean, signed-in page in the same Space.
    f.frame = { ...frame };
    f.tabs.length = 1;
    f.tabs[0].targetId = 'private-target';
    f.queue.length = 0;
    f.onGoto = undefined;
    for (const action of ['open', 'status', 'open']) refused(await f.call(action), ['EGO_SPACE_UNVERIFIED']);
    assert.deepEqual(f.log, ['create', 'goto']);
    t.diagnostic(JSON.stringify({ first: first.status, stage: first.stage, retriesBlocked: 3, trace: f.log }));
  });
}

for (const [name, events] of [['foreign trip', trip], ['pending root redirect', pending]]) {
  for (const resume of [false, true]) {
    test('Flow rejects ' + name + ' during ' + (resume ? 'verifyIdle' : 'initial idle check'), async t => {
      const f = fixture(t);
      const checkpoint = resume && await f.seed();
      f.onIdle = () => { f.onIdle = undefined; f.log.push('inject'); f.queue.push(...events()); };
      const reply = await f.call();
      refused(reply, ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']);
      assert.deepEqual(f.log, [...(resume ? ['use'] : ['create', 'goto']), 'inject']);
      if (fs.existsSync(marker)) assert.equal(fs.readFileSync(marker, 'utf8'), checkpoint);
      t.diagnostic(JSON.stringify({ status: reply.status, trace: f.log }));
    });
  }
}

for (const [name, change] of [
  ['target replaced', f => { f.tabs[0].targetId = 'replacement'; }],
  ['user tab inserted', f => f.tabs.push({ targetId: 'extra', label: 'p2', openedBy: 'user' })],
]) {
  test('Flow rejects ' + name + ' after idle event drain before marker publication', async t => {
    const f = fixture(t);
    f.onIdle = () => {
      f.onDrain = () => { f.onDrain = undefined; f.log.push('inject'); change(f); };
    };
    const reply = await f.call();
    refused(reply, ['EGO_PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']);
    assert.deepEqual(f.log, ['create', 'goto', 'inject']);
    assert.equal(fs.existsSync(marker), false);
  });
}

test('Flow never claims an existing clean unmarked Space, even for a bound generation', async t => {
  const f = fixture(t);
  f.exists = true;
  f.frame = { ...frame };
  for (const action of ['open', 'status', 'generate_image']) refused(await f.call(action), ['EGO_SPACE_UNVERIFIED']);
  assert.deepEqual(f.log, []);
  assert.equal(fs.existsSync(marker), false);
});

for (const status of ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']) {
  test('Flow keeps exception details out of public ' + status + ' replies', async t => {
    const f = fixture(t);
    const fail = () => { throw Object.assign(Error('private-message'), {
      status, url: external, frame, targetId: 'private-target', path: home,
    }); };
    if (status === 'PAGE_CHANGED') f.page.goto = fail;
    else {
      await f.seed();
      f.onIdle = fail;
    }
    refused(await f.call(), [status]);
    assert.deepEqual(f.log, status === 'PAGE_CHANGED' ? ['create'] : ['use']);
  });
}

for (const action of ['open', 'generate_image']) {
  test('Flow invalidates trust on a foreign trip during the first status read of ' + action, async t => {
    const f = fixture(t);
    f.onStatus = () => f.queue.push(...trip());
    const reply = await f.call(action);
    refused(reply, ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']);
    assert.equal(fs.existsSync(marker), false);
    refused(await f.call(), ['EGO_SPACE_UNVERIFIED']);
    assert.deepEqual(f.log.filter(item => item !== 'publish'), ['create', 'goto', 'status']);
    assert.equal(f.log.at(-1), 'status');
    t.diagnostic(JSON.stringify({ status: reply.status, trace: f.log }));
  });
}
