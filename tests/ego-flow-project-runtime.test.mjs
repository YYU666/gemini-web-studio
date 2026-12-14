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

const home = fs.mkdtempSync(join(tmpdir(), 'gws-runtime-'));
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
const commit = frame => event('frameNavigated', { frame: { ...frame } });
const loading = event('frameStartedLoading', { frameId: root });
const simple = frame => [[history(frame.url)]];
const together = frame => [[loading, history(frame.url)]];
const split = frame => [[loading], [spa(frame.url, { navigationType: 'navigation' })]];
const node = (innerText = '', ariaLabel) => ({
  innerText, ariaLabel, isConnected: true, closest: () => null, contains: () => true,
  checkVisibility: () => true, getClientRects: () => [{}],
  getBoundingClientRect: () => ({ x: 4, y: 9, width: 2, height: 2 }),
});

// The reported failure identified only the event and phase. All URLs,
// navigation types, loader fields and delivery boundaries here are synthetic.
function runtime(t, { base = flow, transition = simple, back, update, late }) {
  t.mock.method(timers, 'setTimeout', async () => {});
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  fs.writeFileSync(binding, createHash('sha256').update(user).digest('hex'), { flag: 'wx' });
  const trace = [], batches = [];
  const frame = { id: root, loaderId: 'initial', url: 'about:blank' };
  const target = base + 'project/fresh';
  const header = node('', 'Google Account: test (' + user + ')');
  const button = node('', 'Start generation');
  const create = { ...node('New project'), click() {
    trace.push('new');
    frame.url = target;
    batches.push(...transition(frame));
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
  const env = () => ({ crypto, TextEncoder, URL, location: new URL(frame.url),
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }) });
  let exists = false, lost = false;
  const tab = { label: 'p1', targetId: 'target', openedBy: 'agent' };
  const page = {
    ...tab, spaceId: 42, url: () => frame.url, snapshot() {},
    goto(href) {
      trace.push(new URL(href).href === flow ? 'goto' : 'foreign');
      frame.url = base;
      if (lost) batches.push(...back(frame));
      else {
        frame.loaderId = loader;
        batches.push([commit(frame)]);
      }
    },
    events() {
      const batch = batches.shift() ?? [];
      if (batch.length) trace.push(batch.map(e => e.method.slice(5)).join('+'));
      return batch;
    },
    evaluate(fn, data) { return runInNewContext('(' + fn + ')(data)', { ...env(), document, data }); },
    async cdp(method, params) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
      if (method === 'Runtime.evaluate') return { result: { objectId: 'operation' } };
      if (method !== 'Runtime.callFunctionOn' || !params.arguments?.length) return {};
      const args = params.arguments.map(a => a.value);
      const [action] = args;
      if (update && trace.includes('new') && !trace.includes('update')) {
        trace.push('update');
        frame.url += update.suffix;
        batches.push([history(frame.url)]);
      }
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
    // Simulate a lost cleanup round so the next explicit open must use the saved project.
    if (back && req.action === 'finish' && !lost) { lost = true; throw Error('simulated lost finish'); }
    return execute(api, structuredClone(req));
  } } };
  const call = async (action = 'generate_image') => {
    const result = await runFlow(action, action === 'open' ? {} : { opId: 'offline', prompt, outputDir: home }, backend);
    t.diagnostic(JSON.stringify({ action, status: result.status, stage: result.stage,
      diagnostic: result.diagnostic, submission: result.submission, trace }));
    assert.ok(!trace.includes('foreign') && !trace.includes('extra') && !fs.existsSync(lock));
    return result;
  };
  return { call, trace, batches };
}

const windows = { skip: process.platform !== 'win32' };
async function completed(t, options) {
  const { call, trace, batches } = runtime(t, options);
  const result = await call();
  assert.equal(result.status, 'COMPLETED');
  assert.ok(result.ok && result.submitted && result.submission === 'confirmed');
  assert.deepEqual(fs.readFileSync(result.path), original);
  if (options.update) assert.ok(trace.includes('update'));
  const first = [...trace];
  assert.deepEqual(await call(), result);
  assert.deepEqual(trace, first);
  if (options.back) {
    assert.ok(fs.existsSync(marker));
    const opened = await call('open');
    assert.ok(opened.ok && opened.finished);
    assert.equal(trace.filter(x => x === 'goto').length, 2);
  } else assert.ok(result.finished);
  for (const step of ['new', 'click', 'saved', 'finish']) assert.equal(trace.filter(x => x === step).length, 1);
  assert.equal(batches.length, 0);
  assert.ok(!fs.existsSync(marker));
}

for (const base of [flow, labs]) {
  for (const [name, options] of [
    ['same-loader creation and explicit SPA return without loading', { back: simple }],
    ['loading and historyApi together on creation', { transition: together }],
    ['loading then navigation across creation batches', { transition: split }],
    ['other with a second canonical project spelling', {
      transition: f => [[loading, spa(f.url, { navigationType: 'other', loaderId: loader })], [history(f.url + '/')]],
    }],
    ['loading and historyApi together on explicit return', { back: together }],
    ['loading then navigation across explicit return batches', { back: split }],
  ]) test(base + ' runtime accepts ' + name, windows, t => completed(t, { base, ...options }));
}

for (const suffix of ['', '/']) test('pinned project state update ' + (suffix || 'unchanged'), windows,
  t => completed(t, { update: { suffix } }));

async function refused(t, options) {
  const { call, trace } = runtime(t, options);
  const result = await call();
  assert.ok(!result.ok && !result.submitted && result.submission === 'not_sent');
  assert.ok(['PAGE_CHANGED', 'PROJECT_CHANGED', 'EGO_SPACE_UNVERIFIED'].includes(result.status));
  assert.ok(trace.includes('new'));
  assert.equal(trace.includes('located'), !!options.late);
  assert.equal(trace.includes('injected'), !!options.late);
  assert.deepEqual(trace.filter(x => ['click', 'move', 'saved'].includes(x)), []);
  assert.ok(!fs.existsSync(marker));
}

for (const [name, transition] of [
  ['loading alone despite a project snapshot', () => [[loading]]],
  ['unresolved request masked by loading', f => [[event('frameRequestedNavigation', { frameId: root, url: f.url }),
    loading, history(f.url)]]],
  ['loading followed by a scheduled navigation', f => [[loading],
    [event('frameScheduledNavigation', { frameId: root, url: f.url }), history(f.url)]]],
  ['loading with a conflicting loader', f => [[{ ...loading, loaderId: 'replacement' }, history(f.url)]]],
  ['pending navigation after landing', f => [[history(f.url)], [loading]]],
  ['replacement root', f => { f.id = 'replacement'; return [[spa(f.url, { frameId: f.id })]]; }],
  ['replacement loader', f => { f.loaderId = 'replacement'; return simple(f); }],
  ['other origin with the same project ID', f => { f.url = labs + 'project/fresh'; return simple(f); }],
  ['a second project', f => [[history(f.url)], [history(flow + 'project/other')]]],
  ['return to home without open', f => [[history(f.url), history(flow)]]],
  ['history traversal during load', f => [[loading, spa(f.url, { navigationType: 'historySameDocument' })]]],
]) test('runtime rejects ' + name, t => refused(t, { transition }));

for (const [name, late] of [
  ['loading', () => [loading]],
  ['home and back', f => [history(flow), history(f.url)]],
  ['another project', () => [history(flow + 'project/other')]],
  ['same ID at another origin', () => [history(labs + 'project/fresh')]],
  ['conflicting loader', f => [spa(f.url + '/', { loaderId: 'replacement' })]],
]) test('no click after locating and observing ' + name, t => refused(t, { late }));
