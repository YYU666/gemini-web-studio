import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { after, afterEach } from 'node:test';
import timers from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { png } from './fixtures/png.mjs';

const home = fs.mkdtempSync(join(tmpdir(), 'gws-direct-'));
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
const sha = data => createHash('sha256').update(data).digest('hex');
const source = join(home, 'source.png'), original = png(37);
fs.writeFileSync(source, png());
const element = (innerText = '', ariaLabel) => ({
  innerText, ariaLabel, isConnected: true, getClientRects: () => [{}], checkVisibility: () => true,
  closest: () => null, querySelector: () => null, querySelectorAll: () => [], contains: () => true,
  getBoundingClientRect: () => ({ x: 2, y: 3, width: 2, height: 2 }), click() {},
});

// No membership badge or plan, no second tab. Retain the same DOM objects
// across calls so the real Flow callbacks can detect changes after locating.
function fixture(t, { base = flow, price, fault, reference } = {}) {
  t.mock.method(timers, 'setTimeout', async () => {});
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  if (fault !== 'unbound') fs.writeFileSync(binding, sha(user), { flag: 'wx' });
  if (fault === 'locked') fs.writeFileSync(lock, 'unresolved', { flag: 'wx' });
  let href = 'about:blank', loader = 'initial', exists = false, panel = false, overlay, covered = false;
  const trace = [], handles = new Map(), items = [], images = [];
  const header = element('', 'Google Account: test (' + user + ')');
  const close = { ...element('Close'), click() { panel = false; } };
  const dialog = { ...element('Switch account\n' + user), querySelectorAll: q => q === 'button' ? [close] : [] };
  header.click = () => { panel = true; };
  const create = { ...element('New project'), click() {
    trace.push('project');
    href = base + 'project/fresh';
    loader = 'project';
  } };
  const trigger = { ...element('Nano Banana 3 crop_square x 1', 'Settings trigger'), matches: () => true };
  const submit = { ...element('', 'Start generation'), click: () => trace.push('dom-submit') };
  const ratio = element('1:1', 'Aspect ratio: 1:1');
  const radios = ['Image', '1k', 'x 1'].map(text => ({ ...element(text), ariaChecked: 'true' }));
  const prices = price === undefined ? [] : [element('Generating will use ' + price + ' credits')];
  const content = { ...element(), contains: e => [...prices, ratio, ...radios].includes(e) };
  trigger.click = () => {
    if (overlay) { overlay.isConnected = false; overlay = undefined; }
    else overlay = { ...element(), querySelectorAll: q => q === '.settings-content' ? [content] : [] };
  };
  const composer = { ...element(), querySelectorAll: q => q === 'img' ? images : [] };
  const inComposer = q => q === 'flow-prompt-box' ? composer : null;
  const editor = { ...element(), textContent: '', closest: inComposer, contains: e => e === editor,
    focus() { document.activeElement = editor; } };
  const root = { ...element(), closest: inComposer };
  const input = { ...element(), type: 'file', accept: 'image/*', files: [], hasAttribute: () => false,
    matches: () => false, closest: q => q.startsWith('flow-reference-images') ? root : null,
    addEventListener(_, cb) { this.capture = cb; }, removeEventListener() {} };
  function upload(file) {
    const data = fs.readFileSync(file), name = basename(file);
    input.files = [{ name, type: 'image/png', size: data.length, arrayBuffer: async () => data }];
    input.capture({ isTrusted: true });
    items.push({ ...element(), dataset: { fileName: name, uploadState: 'ready' } });
    images.push({ ...element(), currentSrc: 'blob:preview', naturalWidth: 512, naturalHeight: 512,
      complete: true, dataset: {}, closest: q => q.startsWith('flow-reference-image,') ? items[0] : null });
    trace.push('upload');
  }
  const document = {
    readyState: 'complete', visibilityState: 'visible', hasFocus: () => true, elementFromPoint: () => ({}),
    get body() { return element(loader === 'initial' ? 'New project' : 'Start creating or drop media'); },
    execCommand(_, __, value) { editor.innerText = editor.textContent = value; return true; },
    querySelector: () => null,
    querySelectorAll(q) {
      if (q.startsWith('button,[role=button]')) return loader === 'initial' ? [header, create] : [header, trigger, submit, ratio];
      if (q.startsWith('[role=dialog]')) return panel ? [dialog] : [];
      if (q.startsWith('flow-reference-images')) return reference ? [root] : [];
      if (q.startsWith('flow-reference-image,')) return items;
      if (q.startsWith('.cdk-overlay-pane')) return overlay ? [overlay] : [];
      return ({
        'flow-prompt-box': loader === 'project' ? [composer] : [],
        '[role=textbox][contenteditable=true]': loader === 'project' ? [editor] : [],
        '[role=radio]': radios, 'flow-credit-cost-label': overlay ? prices : [],
        'input[type=file]': reference && loader === 'project' && !trace.includes('click') ? [input] : [],
        img: images, iframe: covered ? [element()] : [],
      })[q] ?? [];
    },
  };
  const context = () => ({
    document, location: new URL(href), URL, TextEncoder, crypto, MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    createImageBitmap: async () => ({ width: 512, height: 512, close() {} }),
    OffscreenCanvas: class {
      getContext() { return { clearRect() {}, drawImage() {}, getImageData: () => ({ data: [0] }) }; }
    },
  });
  const mutations = {
    project() { href = base + 'project/replaced'; },
    lookalike() { href = 'https://flow.google.com.invalid/project/fresh'; },
    wrongPath() { href = 'https://labs.google/fx/other/project/fresh'; },
    reload() { loader = 'replacement'; },
    account() { header.ariaLabel = 'Google Account: test (other@example.test)'; },
    binding() { fs.writeFileSync(binding, sha('other@example.test')); },
    cover() { covered = true; },
    prompt() { editor.innerText = editor.textContent = 'Another prompt'; },
    settings() { radios[2].ariaChecked = 'false'; },
    reference() { images[0].currentSrc = 'blob:replaced'; },
  };
  const tab = { label: 'p1', targetId: 'target', openedBy: 'agent' };
  const page = {
    ...tab, spaceId: 42, url: () => href, snapshot() {}, events: () => [],
    goto(url) {
      if (![flow, labs].includes(new URL(url).href)) { trace.push('foreign'); throw Error('foreign goto'); }
      href = base;
    },
    evaluate: (fn, data) => runInNewContext('(' + fn + ')(data)', { ...context(), data }),
    async cdp(method, data) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root', loaderId: loader, url: href } } };
      if (method === 'Runtime.evaluate') { handles.set('operation', {}); return { result: { objectId: 'operation' } }; }
      if (method === 'Runtime.releaseObject') { handles.delete(data.objectId); return {}; }
      if (method === 'DOM.setFileInputFiles') { upload(data.files[0]); return {}; }
      if (method !== 'Runtime.callFunctionOn') return {};
      const args = data.arguments?.map(a => a.value) ?? [];
      // Model gallery delivery only after the simulated mouse gesture.
      if (trace.includes('click') && args.length) {
        trace.push(args[0]);
        return { result: { value: { status: 'OK', asset: 'fixture', x: 3, y: 4 } } };
      }
      const object = handles.get(data.objectId);
      const value = await runInNewContext('(' + data.functionDeclaration + ').apply(object,args)', { ...context(), object, args });
      if (value === input) return { result: { objectId: 'input', subtype: 'node' } };
      if (value?.status === 'OK' && Number.isFinite(value.x) && Number.isFinite(value.y)) {
        if (!trace.includes('located') && mutations[fault]) { mutations[fault](); trace.push('injected'); }
        trace.push('located');
      }
      return { result: { value } };
    },
    mouse: {
      click() {
        trace.push('click');
        if (fault === 'disconnect') throw Error('simulated loss after dispatch');
        editor.innerText = editor.textContent = '';
        input.files = [];
        items.length = images.length = 0;
        overlay = undefined;
      },
      move() { trace.push('move'); },
    },
    async waitForEvent() { return { saveAs(path) { trace.push('saved'); fs.writeFileSync(path, original); } }; },
  };
  const task = { name: 'GWS-flow', ownership: 'agent', spaceId: 42, tabs: () => [tab], page: () => page,
    newPage() { trace.push('new-page'); throw Error('single page only'); },
    finish() { trace.push('finish'); exists = false; } };
  const api = {
    listTaskSpaces: () => exists ? [{ id: 42, name: task.name, ownership: 'agent' }] : [],
    createTaskSpace() { exists = true; return task; }, useTaskSpace: () => task,
  };
  const backend = { ego: { cli: () => 'offline', invoke(_, req) {
    trace.push(req.action === 'finish' ? 'cleanup' : 'round');
    return execute(api, structuredClone(req));
  } } };
  const args = { opId: 'offline', prompt, outputDir: home, ...(reference && { referenceImages: [source] }) };
  const generate = async () => {
    const reply = await runFlow('generate_image', args, backend);
    t.diagnostic(JSON.stringify({ status: reply.status, stage: reply.stage, submission: reply.submission, trace }));
    assert.ok(!trace.some(x => ['new-page', 'foreign', 'dom-submit'].includes(x)));
    return reply;
  };
  return { generate, trace };
}

for (const [name, options] of [
  ['Flow without a quote', {}], ['Flow with nonzero credits', { price: 7 }],
  ['Labs without a quote', { base: labs }], ['Labs with zero credits', { base: labs, price: 0 }],
  ['a single reference without a quote', { reference: true }],
]) test('direct generation downloads and replays once on ' + name, { skip: process.platform !== 'win32' }, async t => {
  const { generate, trace } = fixture(t, options);
  const result = await generate();
  assert.equal(result.status, 'COMPLETED');
  assert.ok(result.ok && result.submitted && result.finished);
  assert.equal(result.submission, 'confirmed');
  assert.deepEqual(fs.readFileSync(result.path), original);
  assert.equal(result.sha256, sha(original));
  assert.ok(!fs.existsSync(lock));
  assert.equal(trace.filter(x => x === 'click').length, 1);
  assert.equal(trace.filter(x => x === 'saved').length, 1);
  if (options.reference) assert.ok(trace.includes('upload'));
  const first = [...trace];
  assert.deepEqual(await generate(), result);
  assert.deepEqual(trace, first);
});

test('uncertain dispatch keeps the lock and cannot be replayed', { skip: process.platform !== 'win32' }, async t => {
  const { generate, trace } = fixture(t, { fault: 'disconnect' });
  const result = await generate();
  assert.ok(!result.ok && result.submitted && fs.existsSync(lock));
  assert.equal(result.submission, 'unknown');
  const first = [...trace];
  assert.deepEqual(await generate(), result);
  assert.deepEqual(trace, first);
  assert.equal(trace.filter(x => x === 'click').length, 1);
});

for (const fault of ['project', 'lookalike', 'wrongPath', 'reload', 'account', 'binding', 'cover', 'prompt', 'settings', 'reference',
  'unbound', 'locked']) test('direct generation refuses ' + fault + ' without a gesture',
  { skip: process.platform !== 'win32' && fault === 'reference' }, async t => {
    const { generate, trace } = fixture(t, { fault, base: fault === 'wrongPath' ? labs : flow, reference: fault === 'reference' });
    const result = await generate();
    assert.ok(!result.ok && !result.submitted);
    assert.equal(result.submission, 'not_sent');
    assert.ok(!trace.some(x => ['click', 'move', 'saved'].includes(x)));
    if (fault === 'locked') {
      assert.equal(result.status, 'PRIOR_ATTEMPT_UNRESOLVED');
      assert.equal(fs.readFileSync(lock, 'utf8'), 'unresolved');
    } else {
      assert.ok(!fs.existsSync(lock));
      if (fault === 'unbound') assert.equal(result.status, 'ACCOUNT_UNCONFIRMED');
      else assert.ok(trace.includes('injected'), 'must reach the intended post-location fault');
    }
  });
