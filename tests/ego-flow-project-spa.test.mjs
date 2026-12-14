import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, afterEach } from 'node:test';
import timers from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { submitDom } from './fixtures/flow-submit-dom.mjs';
import { png } from './fixtures/png.mjs';

const home = fs.mkdtempSync(join(tmpdir(), 'gws-project-spa-'));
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

const flow = 'https://flow.google.com/', labs = 'https://labs.google/fx/tools/flow/';
const user = 'fixture@example.test', prompt = 'A quiet lake';

const root = 'root', loader = 'home-loader', original = png(13);
const event = (method, params) => ({ method: 'Page.' + method, params });
const spa = (url, attrs) => event('navigatedWithinDocument', { frameId: root, url, ...attrs });
const history = url => spa(url, { navigationType: 'historyApi' });
const loading = event('frameStartedLoading', { frameId: root });
const commit = frame => event('frameNavigated', { frame: { ...frame } });
const child = event('frameAttached', { frameId: 'widget', parentFrameId: root });
const node = (innerText = '', ariaLabel) => ({
  innerText, ariaLabel, isConnected: true, closest: () => null, contains: () => true,
  checkVisibility: () => true, getClientRects: () => [{}],
  getBoundingClientRect: () => ({ x: 4, y: 9, width: 2, height: 2 }),
});

// The reported failure identified only the event and phase. All URLs,
// navigation types, loader fields and delivery boundaries here are synthetic.
function fixture(t, { base = flow, short, slash, transition, late, retain } = {}) {
  t.mock.method(timers, 'setTimeout', async () => {});
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  fs.writeFileSync(binding, createHash('sha256').update(user).digest('hex'), { flag: 'wx' });
  const trace = [], batches = [];
  const frame = { id: root, loaderId: 'initial', url: 'about:blank' };
  const target = base + 'project/fresh' + (slash ? '/' : '');
  const header = node('', 'Google Account: test (' + user + ')');
  const button = node('', 'Start generation');
  const create = { ...node('New project'), click() {
    trace.push('new');
    frame.url = target;
    batches.push(...(transition ? transition(frame) : [[history(target)]]));
  } };
  const editor = { ...node(), textContent: '' };
  const document = {
    readyState: 'complete', hasFocus: () => true, visibilityState: 'visible',
    elementFromPoint: () => button, body: node('Start creating or drop media'),
    querySelectorAll(q) {
      const project = frame.url.includes('/project/');
      if (q.startsWith('button,')) return project ? [header] : [header, create];
      if (project && (q === '[role=textbox][contenteditable=true]' || q === 'flow-prompt-box')) return [editor];
      return [];
    },
  };
  const dom = submitDom({ header, button, document, prompt, href: target });
  dom.object.settings.project = 'fresh'; // The shared fixture splits on the final slash.
  const env = () => ({ crypto, TextEncoder, URL, location: new URL(frame.url),
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }) });
  let exists = false, lost = false;
  const tab = { label: 'p1', targetId: 'target', openedBy: 'agent' };
  const page = {
    ...tab, spaceId: 42, url: () => frame.url, snapshot() {},
    goto(href) {
      trace.push(new URL(href).href === flow ? 'goto' : 'foreign');
      frame.url = short ? base.slice(0, -1) : base;
      frame.loaderId = lost ? 'return-loader' : loader;
      batches.push([commit(frame)]);
    },
    events() { return batches.shift() ?? []; },
    evaluate(fn, data) { return runInNewContext('(' + fn + ')(data)', { ...env(), document, data }); },
    async cdp(method, params) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
      if (method === 'Runtime.evaluate') return { result: { objectId: 'operation' } };
      if (method !== 'Runtime.callFunctionOn' || !params.arguments?.length) return {};
      const args = params.arguments.map(a => a.value);
      const [action] = args;
      // Keep project creation, reads and final coordinate checks real. Stub
      // unrelated toolbar actions and the gallery's response after submission.
      if (action === 'submit' || action === 'confirmSubmit') {
        const value = await runInNewContext('(' + params.functionDeclaration + ').apply(object,args)',
          { ...env(), ...dom, args });
        if (value.status === 'OK' && !trace.includes('located')) {
          trace.push('located');
          if (late) { batches.push(late(frame)); trace.push('injected'); }
        }
        return { result: { value } };
      }
      return { result: { value: action === 'result' ? { status: 'OK', x: 2, y: 3, asset: 'fixture' } : { status: 'OK' } } };
    },
    mouse: { click() { trace.push('click'); }, move() { trace.push('move'); } },
    async waitForEvent() { return { saveAs(path) { fs.writeFileSync(path, original); trace.push('saved'); } }; },
  };
  const task = { name: 'GWS-flow', spaceId: 42, ownership: 'agent', page: () => page, tabs: () => [tab],
    newPage() { trace.push('extra'); throw Error('single page'); }, finish() { trace.push('finish'); exists = false; } };
  const api = { listTaskSpaces: () => exists ? [{ name: task.name, id: 42, ownership: 'agent' }] : [],
    createTaskSpace() { exists = true; return task; }, useTaskSpace: () => task };
  const backend = { ego: { cli: () => 'offline', invoke(_, req) {
    if (retain && req.action === 'finish' && !lost) { lost = true; throw Error('simulated lost finish'); }
    return execute(api, structuredClone(req));
  } } };
  const call = async (action = 'generate_image') => {
    const result = await runFlow(action, action === 'open' ? {} : { opId: 'offline', prompt, outputDir: home }, backend);
    t.diagnostic(JSON.stringify({ status: result.status, stage: result.stage, diagnostic: result.diagnostic, trace }));
    assert.ok(!trace.includes('foreign') && !trace.includes('extra') && !fs.existsSync(lock));
    return result;
  };
  return { call, trace, batches };
}

async function generated(t, options) {
  const { call, trace } = fixture(t, options);
  const result = await call();
  assert.equal(result.status, 'COMPLETED');
  assert.ok(result.ok && result.submitted && result.submission === 'confirmed');
  assert.deepEqual(fs.readFileSync(result.path), original);
  for (const step of ['new', 'click', 'saved']) assert.equal(trace.filter(x => x === step).length, 1);
  const first = [...trace];
  assert.deepEqual(await call(), result);
  assert.deepEqual(trace, first);
  if (!options.retain) assert.ok(result.finished);
  return { call, trace };
}

const windows = { skip: process.platform !== 'win32' };
for (const base of [flow, labs]) {
  for (const [name, input] of [
    ['historyApi', {}],
    ['slashless home and trailing project slash', { short: true, slash: true,
      transition: f => [[spa(f.url, { navigationType: 'other', loaderId: loader })]] }],
    ['navigation interleaved with a child', { transition: f => [[child, spa(f.url, { navigationType: 'navigation' })]] }],
    ['later batch without a type', { transition: f => [[child], [spa(f.url)]] }],
    ['a load followed by the exact SPA target', { transition: f => [[loading, history(f.url)]] }],
    ['a load split from the target and a late restatement', { transition: f => [[loading], [child, history(f.url)]],
      late: f => [history(f.url)] }],
    ['a normalized source and adjacent loading batches', { transition: f => [[history(base)], [loading], [history(f.url)]] }],
  ]) test(base + ' opens a new SPA project via ' + name, windows, t => generated(t, { base, ...input }));
}

test('a new open request may return a retained project to home', windows, async t => {
  const { call, trace } = await generated(t, { retain: true, transition: () => [] });
  assert.ok(fs.existsSync(marker));
  const opened = await call('open');
  assert.ok(opened.ok && opened.finished);
  assert.deepEqual(trace.slice(-2), ['goto', 'finish']);
});

async function refused(t, input) {
  const { call, trace, batches } = fixture(t, input);
  const result = await call();
  assert.ok(!result.ok && !result.submitted && result.submission === 'not_sent');
  assert.ok(['PAGE_CHANGED', 'PROJECT_CHANGED', 'EGO_SPACE_UNVERIFIED'].includes(result.status));
  assert.ok(!fs.existsSync(marker));
  assert.deepEqual(trace, input.late ? ['goto', 'new', 'located', 'injected'] : ['goto', 'new']);
  if (input.requireLastBatch) assert.equal(batches.length, 0, 'rejected before the invalid batch');
}

for (const [name, transition] of [
  ['another Flow origin', f => { f.url = labs + 'project/fresh'; return [[history(f.url)]]; }],
  ['lookalike origin', f => [[history('https://flow.google.com.invalid/project/fresh'), history(f.url)]]],
  ['another project before the target', f => [[history(flow + 'project/other'), history(f.url)]]],
  ['query', f => [[history(f.url + '?private')]]],
  ['fragment', f => [[spa(f.url, { urlFragment: '#private' })]]],
  ['conflicting URL alias', f => [[{ ...history(f.url), url: flow }]]],
  ['conflicting root alias', f => [[{ ...history(f.url), frameId: 'widget' }]]],
  ['changed loader in tree', f => { f.loaderId = 'replacement'; return [[history(f.url)]]; }],
  ['changed loader in event', f => [[spa(f.url, { loaderId: 'replacement' })]]],
  ['changed root', f => { f.id = 'replacement'; return [[spa(f.url, { frameId: f.id })]]; }],
  ['history traversal', f => [[spa(f.url, { navigationType: 'historySameDocument' })]]],
  ['an unmatched load', () => [[loading]]],
  ['a request hidden by a load and history', f => [[event('frameRequestedNavigation', { frameId: root, url: f.url }),
    loading, history(f.url)]]],
  ['two loads for one history event', f => [[loading, loading, history(f.url)]]],
  ['a contradictory load', f => [[event('frameStartedLoading', { frameId: root, url: flow }), history(f.url)]]],
]) test('new-project SPA rejects ' + name, t => refused(t, { transition }));

test('a valid SPA event cannot hide a later trip home and back', t => refused(t, {
  transition: f => [[history(f.url)], [history(flow), history(f.url)]], requireLastBatch: true,
}));

for (const [name, late] of [
  ['unrequested home return', () => [history(flow)]],
  ['same project history traversal', f => [spa(f.url, { navigationType: 'historySameDocument' })]],
  ['pending load after same project history', f => [history(f.url), loading]],
  ['a reload hidden by history', f => [event('frameStartedNavigating', { frameId: root, url: f.url }), history(f.url)]],
  ['a paired load with a new document', f => [loading, spa(f.url, { loaderId: 'other' })]],
  ['back and forward', f => [history(flow), history(f.url)]],
]) test('after locating, reject ' + name, t => refused(t, { transition: () => [], late }));

test('a Labs project with a trailing slash can finish without a queued root event', windows,
  t => generated(t, { base: labs, short: true, slash: true, transition: () => [] }));

test('SPA permission expires before the first locate', t => refused(t, {
  base: labs, late: () => [history(labs)],
}));
