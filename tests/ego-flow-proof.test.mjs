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
const account = 'a'.repeat(64);
mkdirSync(FLOW_HOME, { recursive: true });
writeFileSync(join(FLOW_HOME, 'mu-ultra.sha256'), account, { flag: 'wx' });
const marker = join(FLOW_HOME, 'ego-space.sha256');
const lock = join(FLOW_HOME, 'generation.lock');
const request = { name: 'GWS-flow', site: 'flow', action: 'generate_image',
  args: { prompt: 'offline', aspectRatio: '1:1', timeoutSeconds: 60, outputDir: home } };

// Keep handles separate from tab snapshots. A label can survive target replacement.
function fixture() {
  const tab = label => ({ label, openedBy: 'agent', targetId: 'id-' + label, url: 'about:blank', events: [], loaderId: 'doc-' + label });
  const flow = tab('p1');
  const tabs = [flow], log = [];
  const f = { flow, tabs, log, project: 'https://flow.google.com/project/new' };
  function page(t) {
    return {
      label: t.label, targetId: t.targetId, spaceId: 7,
      url: () => t.url, snapshot() {}, events: () => t.events.splice(0),
      goto(url) { log.push('goto:' + t.label); t.url = new URL(url).href; },
      mouse: { click: () => log.push('click'), move: () => log.push('move') },
      close() {},
      evaluate(fn, [action] = []) {
        if (fn.name === 'flowIdle') {
          if (action !== null) return true;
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
          if (new URL(t.url).origin !== new URL(f.project).origin) {
            t.loaderId = 'migrated-project';
            t.events.push({ method: 'Page.frameNavigated', params: {
              frame: { id: 'root-' + t.label, url: f.project, loaderId: t.loaderId } } });
          }
          t.url = f.project;
        }
        return { status: 'OK', existing: [], project: 'new' };
      },
      cdp(method, params) {
        if (method === 'Page.getFrameTree') return { frameTree: {
          frame: { id: 'root-' + t.label, loaderId: t.loaderId, url: t.url },
          childFrames: t.children,
        } };
        if (method === 'Runtime.evaluate') return { result: { objectId: 'object-' + t.label } };
        if (!params.arguments) return {};
        const [action] = params.arguments.map(a => a.value);
        log.push(action === 'submit' ? 'locate' : action);
        let value = { status: 'OK' };
        if (action === 'verify') f.onVerify?.();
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
    newPage() { log.push('create'); assert.fail('Flow must stay on p1'); },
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

test('Flow pending redirect after signed-in status blocks before account verification and cannot be reclaimed on retry', async t => {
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

// Exercise the original ownership, loader and cleanup boundaries against the
// one remaining Flow document, including a late mutation after both locations.
const legacy = 'https://flow.google.com/project/new', labs = 'https://labs.google/fx/tools/flow/project/new';
const slot = { id: 'slot', parentId: 'root-p1', url: '' };
const child = change => f => { f.flow.children = [{ frame: { ...slot, ...change } }]; };
const requestURL = (frameId, url) => f => f.flow.events.push({ method: 'Page.frameRequestedNavigation', params: { frameId, url } });
for (const [name, change] of [
  ['external tab', f => f.tabs.push({ ...f.flow, label: 'p2', targetId: 'unknown' })],
  ['duplicate target', f => f.tabs.push({ ...f.flow, label: 'p2' })],
  ['replaced target', f => { f.flow.targetId = 'replaced'; }],
  ['lost ownership', f => { f.flow.openedBy = 'user'; }],
  ['lost Space', f => { f.task.spaceId++; }],
  ['same URL reload', f => { f.flow.loaderId = 'replacement'; }],
  ['pending root', requestURL('root-p1', 'https://accounts.google.com/')],
  ['unreachable child', child({ unreachableUrl: legacy })],
  ['fragment on empty child', child({ urlFragment: '#x' })],
  ['unknown child', requestURL('unknown', 'https://ogs.google.com/widget')],
  ['visible iframe', f => { f.flow.visible = true; }],
  ['child alias', child({ frameId: 'root-p1' })],
  ['spoofed origin', f => { f.flow.url = 'https://flow.google.com.invalid/project/new'; }],
  ['unrelated One page', f => { f.flow.url = 'https://one.google.com/'; }],
  ['project changed', f => { f.flow.url = f.project + '-replacement'; }],
  ['same project different host', f => { f.flow.url = f.project === labs ? legacy : labs; }],
  ['query', f => { f.flow.url += '?x'; }],
  ['nested foreign widget', f => { f.flow.children = [{ frame: slot, childFrames: [
    { frame: { id: 'sub', parentId: 'slot', url: 'https://cdn.gstatic.com.invalid/' } },
  ] }]; }],
]) for (const stage of ['verify', 'late']) {
  test('single-page Flow refuses ' + name + ' at ' + stage, async t => {
    const f = fixture();
    f.project = stage === 'late' ? labs : legacy;
    let injected = false, locations = 0;
    const inject = () => { if (!injected) { change(f); injected = true; } };
    if (stage === 'verify') f.onVerify = inject;
    else f.onLocate = () => { if (++locations === 2) inject(); };
    const result = await runOnce(request.action, request.args, {
      ...await f.runtime(), delay: async () => {}, output: () => home,
    });
    t.diagnostic(JSON.stringify({ mutation: name, stage, injected, locations, status: result.status,
      submission: result.submission, trace: f.log }));
    assert.equal(injected, true);
    assert.ok(['PAGE_CHANGED','EGO_PAGE_CHANGED','EGO_SPACE_MISMATCH','EGO_USER_CONTROL','PROJECT_CHANGED'].includes(result.status), JSON.stringify(result));
    assert.deepEqual([result.submitted, result.submission, existsSync(lock)], [false, 'not_sent', false]);
    assert.ok(!f.log.some(x => ['click','move','create','finish'].includes(x)));
    if (stage === 'verify') assert.ok(!f.log.includes('new'));
    else assert.equal(locations, 2);
  });
}
