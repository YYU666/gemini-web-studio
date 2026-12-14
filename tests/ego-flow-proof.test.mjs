import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { runInNewContext } from 'node:vm';

// Resolve the production checkpoint and lock paths only under a private home.
const home = mkdtempSync(join(tmpdir(), 'gws-proof-'));
after(() => rmSync(home, { recursive: true, force: true }));
const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = process.env.USERPROFILE = home;
const { FLOW_HOME } = await import('../mcp/flow-browser.mjs').finally(() => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
assert.equal(FLOW_HOME, join(home, '.gemini-web-studio', 'flow'));
const { execute, flowRuntime, ownSpace } = await import('../mcp/ego-round.mjs');
const { runOnce } = await import('../mcp/flow.mjs');
const { flowUI } = await import('../mcp/flow-ui.mjs');
const account = 'a'.repeat(64);
mkdirSync(FLOW_HOME, { recursive: true });
writeFileSync(join(FLOW_HOME, 'mu-ultra.sha256'), account, { flag: 'wx' });
const marker = join(FLOW_HOME, 'ego-space.sha256');
const lock = join(FLOW_HOME, 'generation.lock');
const request = { name: 'GWS-flow', site: 'flow', action: 'generate_image',
  args: { prompt: 'offline', aspectRatio: '1:1', maxPlanCredits: 0, timeoutSeconds: 60, outputDir: home } };

// Keep handles separate from tab snapshots. A label can survive target replacement.
function fixture() {
  const tab = label => ({ label, openedBy: 'agent', targetId: 'id-' + label, url: 'about:blank', events: [], loaderId: 'doc-' + label });
  const flow = tab('p1'), one = tab('p2');
  const tabs = [flow], log = [];
  const f = { flow, one, tabs, log };
  function page(t) {
    return {
      label: t.label, targetId: t.targetId, spaceId: 7,
      url: () => t.url, snapshot() {}, events: () => t.events.splice(0),
      goto(url) { log.push('goto:' + t.label); t.url = new URL(url).href; },
      mouse: { click: () => log.push('click'), move: () => log.push('move') },
      close() {
        log.push('close:' + t.label);
        if (f.onClose) return f.onClose();
        tabs.splice(tabs.indexOf(t), 1);
      },
      evaluate(fn, [action] = []) {
        if (fn.name === 'flowIdle') {
          if (t !== one) return true;
          const iframe = { getClientRects: () => t.visible ? [{}] : [], checkVisibility: () => !!t.visible };
          const document = { querySelectorAll: q => q === 'iframe' ? [iframe] : [] };
          return runInNewContext('(' + fn + ')([null, true])', { document });
        }
        log.push(action);
        if (action === 'status') {
          f.onStatus?.();
          return { status: 'SIGNED_IN', bound: true, identityMatched: true };
        }
        if (action === 'new') {
          if (log.includes('create')) throw Object.assign(Error(), { status: 'UNEXPECTED_NEW' });
          t.url = 'https://flow.google.com/project/new';
        }
        return { status: 'OK', existing: [], project: 'new' };
      },
      cdp(method, params) {
        if (method === 'Page.bringToFront') f.onActivate?.();
        if (method === 'Page.getFrameTree') return { frameTree: {
          frame: { id: 'root-' + t.label, loaderId: t.loaderId, url: t.url },
          childFrames: t.children,
        } };
        if (method === 'Runtime.evaluate') return { result: { objectId: 'object-' + t.label } };
        if (!params.arguments) return {};
        if (t === one) {
          log.push('read');
          f.onRead?.();
          return { result: { value: t.verdict ?? 'OK' } };
        }
        const [action, state] = params.arguments.map(a => a.value);
        log.push(action === 'submit' ? 'locate' : action);
        let value = { status: 'OK' };
        if (action === 'verify' && !f.inline) {
          if (!state.oneCheckedAt) f.onNeedProof?.();
          value = state.oneCheckedAt ? { status: 'OK', oneVerified: true } : { status: 'ONE_REQUIRED' };
        }
        if (action === 'check') value = { status: 'OK', credits: 0, quote: '0 credits' };
        if (action === 'submit') {
          value = { status: 'OK', x: 1, y: 2 };
          f.onLocate?.();
        }
        return { result: { value } };
      },
    };
  }
  const main = page(flow);
  const task = {
    name: request.name, spaceId: 7, ownership: 'agent',
    page: () => main, tabs: () => tabs.map(t => ({ ...t })),
    newPage() {
      log.push('create');
      tabs.push(one);
      const handle = page(one);
      f.onCreate?.();
      return handle;
    },
    finish: () => log.push('finish'),
  };
  f.task = task;
  let created = false;
  f.api = {
    listTaskSpaces: () => created ? [{ name: task.name, id: 7, ownership: task.ownership }] : [],
    createTaskSpace() { created = true; return task; },
    useTaskSpace() { log.push('use'); return task; },
  };
  f.runtime = async () => flowRuntime(await ownSpace(f.api, request));
  return f;
}

test('Flow pending redirect after signed-in status blocks before One and cannot be reclaimed on retry', async t => {
  const f = fixture();
  const call = (action = request.action) => execute(f.api, { ...request, action,
    args: action === request.action ? request.args : {} });
  for (const action of ['open', 'status']) {
    const { result, idle } = await call(action);
    assert.ok(result.ok && result.identityMatched && idle && existsSync(marker));
  }
  f.log.length = 0;
  f.onStatus = () => f.flow.events.push({ method: 'Page.frameScheduledNavigation',
    params: { frameId: 'root-p1', url: 'https://one.google.com/' } });
  const first = (await call()).result;
  assert.deepEqual([first.stage, first.status, first.submission, first.submitted],
    ['status', 'PAGE_CHANGED', 'not_sent', false]);
  assert.ok(!existsSync(marker) && !existsSync(lock));
  const retry = (await call()).result;
  assert.deepEqual([retry.status, retry.submitted], ['EGO_SPACE_UNVERIFIED', false]);
  assert.deepEqual(f.log, ['use', 'goto:p1', 'status']);
  t.diagnostic(JSON.stringify({ stage: first.stage, first: first.status, retry: retry.status, trace: f.log }));
});

const read = ['create', 'goto:p2', 'read'];
for (const [name, change, status = 'PAGE_CHANGED'] of [
  ['unreachable placeholder', (one, child) => { child.unreachableUrl = 'https://one.google.com/'; }],
  ['fragment on placeholder', (one, child) => { child.urlFragment = '#x'; }],
  ['nested foreign child', one => { one.children[0].childFrames = [
    { frame: { id: 'nested', parentId: 'slot', url: 'https://cdn.gstatic.com.invalid/' } },
  ]; }],
  ['empty request', one => one.events.push({ method: 'Page.frameRequestedNavigation', params: { frameId: 'slot', url: '' } })],
  ['visible child', one => { one.visible = true; }],
  ['different identity', one => { one.verdict = 'ACCOUNT_MISMATCH'; }, 'ACCOUNT_MISMATCH'],
  ['unverified plan', one => { one.verdict = 'PLAN_UNCONFIRMED'; }, 'ULTRA_UNCONFIRMED'],
]) test('One placeholder does not authorize ' + name, async t => {
  const f = fixture();
  const child = { id: 'slot', parentId: 'root-p2', url: '' };
  f.one.children = [{ frame: child }];
  change(f.one, child);
  const result = await runOnce(request.action, request.args, {
    ...await f.runtime(), delay: async () => {}, output: () => home,
  });
  t.diagnostic(JSON.stringify({ oneCase: name, status: result.status, stage: result.stage,
    diagnostic: result.diagnostic, submission: result.submission, trace: f.log }));
  assert.equal(result.stage, 'verify');
  assert.equal(result.status, status);
  if (name === 'visible child') assert.equal(result.diagnostic.idle, 'VISIBLE_FRAME');
  if (name === 'nested foreign child') assert.equal(result.diagnostic.frameKind, 'other_origin');
  if (name === 'empty request') assert.equal(result.diagnostic.event, 'Page.frameRequestedNavigation');
  assert.deepEqual([result.submitted, result.submission, existsSync(lock)], [false, 'not_sent', false]);
  assert.ok(!f.log.some(x => ['click', 'move', 'locate', 'new'].includes(x)));
});

for (const [name, inject, expected] of [
  ['pre-existing agent One tab', f => {
    f.onNeedProof = () => f.tabs.push({ ...f.one, url: 'https://one.google.com/' });
  }, []],
  ['mismatched One handle and tab target', f => {
    f.onCreate = () => { f.one.targetId = 'impostor'; };
  }, ['create']],
  ['One handle and tab both aliasing the Flow target', f => { f.one.targetId = f.flow.targetId; }, ['create']],
  ['extra agent One tab concurrent with newPage', f => {
    f.onCreate = () => f.tabs.push({ ...f.one, label: 'p3', targetId: 'other', url: 'https://one.google.com/' });
  }, ['create']],
  ['nonblank same-origin page returned by newPage', f => {
    f.onCreate = () => { f.one.url = 'https://one.google.com/'; };
  }, ['create']],
  ['Flow redirect pending during proof read', f => {
    f.onRead = () => f.flow.events.push({ method: 'Page.frameScheduledNavigation',
      params: { frameId: 'root-p1', url: 'https://one.google.com/' } });
  }, read],
  ['One redirected during proof read', f => {
    f.onRead = () => { f.one.url = 'https://other.test/'; };
  }, read],
  ['Flow home replaced during proof read', f => {
    f.onRead = () => { f.flow.loaderId = 'other'; };
  }, read],
  ['One reloaded while activating Flow', f => {
    f.onActivate = () => { f.one.loaderId = 'other'; };
  }, read],
  ['unknown tab during proof read', f => {
    f.onRead = () => f.tabs.push({ label: 'p3', targetId: 'other', openedBy: 'unknown' });
  }, read],
  ['Flow target replaced during proof read', f => {
    f.onRead = () => { f.flow.targetId = 'impostor'; };
  }, read],
  ['same URL One document reloaded during proof read', f => {
    f.inline = true;
    f.onRead = () => { f.one.loaderId = 'other'; };
  }, read],
  ['same URL Flow project reloaded during proof read', f => {
    f.inline = true;
    f.onRead = () => { f.flow.loaderId = 'other'; };
  }, read],
  ['project switched during proof read', f => {
    f.inline = true;
    f.onRead = () => { f.flow.url = 'https://flow.google.com/project/other'; };
  }, read],
]) {
  test('Flow refuses ' + name, async t => {
    const f = fixture();
    inject(f);
    const result = await runOnce(request.action, request.args, {
      ...await f.runtime(), delay: async () => {}, output: () => home,
    });
    assert.ok(['EGO_PAGE_CHANGED', 'PAGE_CHANGED', 'PROJECT_CHANGED'].includes(result.status), JSON.stringify(result));
    assert.deepEqual([result.submitted, result.submission, existsSync(lock)], [false, 'not_sent', false]);
    const trace = f.log.filter(x => read.includes(x));
    assert.deepEqual(trace.slice(0, 3), expected);
    assert.ok(trace.slice(3).every(x => x === 'read'));
    if (!f.inline) {
      assert.equal(f.log.filter(x => x === 'verify').length, 1);
      assert.ok(!f.log.includes('new'));
    }
    assert.ok(!f.log.some(x => x.startsWith('close:') || ['click', 'finish'].includes(x)), f.log.join(' '));
    t.diagnostic(JSON.stringify({ status: result.status, submission: result.submission, trace: f.log }));
  });
}

// Exercise cleanup directly, without issuing a submit gesture to get there.
for (const [name, change, status] of [
  ['One changed origin', f => { f.one.url = 'https://other.test/'; }, 'PAGE_CHANGED'],
  ['One changed to settings', f => { f.one.url = 'https://one.google.com/settings'; }, 'PAGE_CHANGED'],
  ['One reloaded', f => { f.one.loaderId = 'other'; }, 'PAGE_CHANGED'],
  ['Flow reloaded during close', f => {
    f.onClose = () => { f.tabs.pop(); f.flow.loaderId = 'other'; };
  }, 'PAGE_CHANGED'],
  ['unexpected tab during close', f => {
    f.onClose = () => { f.tabs.pop(); f.tabs.push({ ...f.one, label: 'p3', targetId: 'other' }); };
  }, 'EGO_PAGE_CHANGED'],
  ['user takeover', f => { f.task.ownership = 'agentDelegatedToUser'; }, 'EGO_USER_CONTROL'],
  ['replaced One target', f => { f.one.targetId = 'replacement'; }, 'EGO_PAGE_CHANGED'],
  ['lost One ownership', f => { f.one.openedBy = 'unknown'; }, 'EGO_PAGE_CHANGED'],
  ['failed close', f => { f.onClose = () => { throw Object.assign(Error(), { status: 'CLOSE_FAILED' }); }; }, 'CLOSE_FAILED'],
  ['unconfirmed close', f => { f.onClose = () => {}; }, 'EGO_PAGE_CHANGED'],
  ['Flow target replaced during close', f => {
    f.onClose = () => { f.tabs.pop(); f.flow.targetId = 'replacement'; };
  }, 'EGO_PAGE_CHANGED'],
  ['external One tab replacing the closed tab', f => {
    f.onClose = () => { f.tabs[1] = { ...f.one, targetId: 'other' }; };
  }, 'EGO_PAGE_CHANGED'],
]) {
  test('Flow stops at proof cleanup on ' + name, async t => {
    const f = fixture();
    const session = await (await f.runtime()).connect();
    await session.ui('new', {});
    const proof = await session.openProof(session, account);
    await proof.verify();
    await proof.finalCheck();
    change(f);
    f.log.length = 0;
    await assert.rejects(async () => {
      await proof.close();
      const operation = await session.operation(flowUI);
      await operation(['result', { project: 'new' }]);
    }, { status });
    assert.deepEqual(f.log, f.onClose ? ['close:p2'] : []);
    t.diagnostic(JSON.stringify({ status, trace: f.log }));
  });
}

test('a trusted One child becoming visible at the second locate stops before the gesture', async t => {
  const f = fixture();
  f.inline = true;
  f.one.children = [{ frame: { id: 'bar', parentId: 'root-p2', url: 'https://ogs.google.com/widget' } }];
  let locations = 0;
  f.onLocate = () => { if (++locations === 2) f.one.visible = true; };
  const result = await runOnce(request.action, request.args, {
    ...await f.runtime(), delay: async () => {}, output: () => home,
  });
  t.diagnostic(JSON.stringify({ oneCase: 'late visible', locations, status: result.status, diagnostic: result.diagnostic,
    submission: result.submission, trace: f.log }));
  assert.equal(locations, 2);
  assert.equal(result.status, 'PAGE_CHANGED');
  assert.equal(result.diagnostic.idle, 'VISIBLE_FRAME');
  assert.deepEqual([result.submitted, result.submission, existsSync(lock)], [false, 'not_sent', false]);
  assert.ok(!f.log.includes('click') && !f.log.includes('move'));
});
