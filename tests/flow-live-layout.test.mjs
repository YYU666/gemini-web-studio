import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import { pageOperation } from '../mcp/flow-browser.mjs';
import { flowUI, onePlan } from '../mcp/flow-ui.mjs';

const user = 'mu@example.test';
const account = createHash('sha256').update(user).digest('hex');
test('operation handle is invalid after a navigation even if the same URL returns', async () => {
  for (const event of ['Page.frameNavigated', 'Page.navigatedWithinDocument']) {
    const page = new EventEmitter();
    page.send = async () => ({ result: { objectId: 'fixture', value: 'OK' } });
    const read = await pageOperation(page, onePlan);
    assert.equal(await read([account]), 'OK');
    page.emit(event, { frame: {} });
    await assert.rejects(read([account]), { status: 'PAGE_CHANGED' });
    await read.dispose();
    assert.equal(page.listenerCount(event), 0);
  }
});

const node = (innerText = '', ariaLabel) => ({
  innerText, ariaLabel, isConnected: true, getClientRects: () => [{}], checkVisibility: () => true,
  closest: () => null, querySelector: () => null, querySelectorAll: () => [], contains: () => true,
  getBoundingClientRect: () => ({ x: 0, y: 0, width: 1, height: 1 }), click() {},
});
const env = { crypto, TextEncoder, Date, URL, MutationObserver: class {
  constructor(fn) { this.notify = fn; }
  observe() {}
}, getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }) };

function googleOne() {
  const header = node('', 'Google Account: mu (' + user + ')');
  const label = { ...node('目前方案'), childElementCount: 0 };
  const group = label.parentElement = { ...node('目前方案\nGoogle AI Ultra'), firstElementChild: label,
    lastElementChild: node('Google AI Ultra'), childElementCount: 2 };
  const state = { headers: [header], labels: [label], proof: {}, group, header,
    location: new URL('https://one.google.com/?g1_landing_page=1') };
  const document = { readyState: 'complete', querySelectorAll: q => q === 'main div' ? state.labels : state.headers };
  state.verify = () => runInNewContext('(' + onePlan + ')(account,proof)', { ...env, ...state, document, account });
  return state;
}

test('Google One current-plan pair for exactly one bound identity, invalidated on navigation and changes', async () => {
  for (const mutate of [
    s => { s.location = new URL('https://one.google.com.evil.test/'); },
    s => { s.location = new URL('https://one.google.com/settings'); },
    s => { s.location = new URL('https://one.google.com/?expand=upgrade'); },
    s => { s.header.ariaLabel = 'Google Account: other (other@example.test)'; },
    s => s.headers.push(s.header), s => s.labels.push(s.labels[0]),
    s => { s.labels[0].innerText = 'Upgrade to'; }, s => { s.group.lastElementChild.innerText = 'Ultra'; },
    s => { s.group.innerText = '目前方案\nGoogle AI Ultra\nPro'; },
    s => { s.group.closest = q => q.includes('[data-promo]') ? node() : null; },
    s => { s.group.querySelector = q => q.includes('[data-other-account]') ? node() : null; },
    s => { s.group.lastElementChild.checkVisibility = () => false; },
    s => s.proof.observer.notify(), s => { s.headers[0] = { ...s.header }; },
  ]) {
    const s = googleOne();
    assert.equal(await s.verify(), 'OK');
    mutate(s);
    assert.notEqual(await s.verify(), 'OK');
  }
});

// Sanitized Flow DOM. The trigger owns no aria-controls. Each toggle attaches
// or detaches a different CDK pane outside the single editor.
function studio() {
  const header = node('', 'Google Account: mu (' + user + ')');
  const trigger = { ...node('Nano Banana 3 crop_16_9 x 1', '設定觸發條件'), matches: () => true };
  const submit = node('', '開始生成');
  const radio = ['image 圖片', '1k', 'x 1'].map(t => ({ ...node(t), ariaChecked: 'true' }));
  const ratio = node('16:9', '顯示比例：16:9');
  const composer = { ...node(), contains: e => e === trigger || e === s.submit };
  const editor = { ...node('A quiet lake'), closest: q => q === 'flow-prompt-box' ? composer : null };
  const price = node('生成內容會使用 0 點');
  const content = { ...node(), contains: e => [s.price, ratio, ...radio].includes(e) };
  const badge = node('ULTRA');
  const info = { ...node('mu\n' + user + '\nULTRA'), querySelectorAll: q =>
    ({ '.user-email': [node(user)], '.user-name': [node('mu')], '.account-badge': [badge],
      '.user-name,.user-email,.account-badge': [badge] })[q] || [] };
  const link = { ...node('管理訂閱項目'), href: 'https://accounts.google.com/AccountChooser?Email=' + user +
    '&continue=https%3A%2F%2Fone.google.com%2Fsettings' };
  const dialog = { ...node('切換帳戶\n' + user), closest: q => q === 'flow-account-panel' ? node() : null,
    querySelectorAll: q => ({ '.user-info-container': [info], a: [link], button: [node('close')] })[q] || [] };
  const params = { account, shared: true, aspectRatio: '16:9', project: 'fresh' };
  const s = { header, editor, price, submit, link, badge, content, radio, params, dialog, editors: [editor], panes: [],
    operation: {}, location: new URL('https://flow.google.com/project/fresh') };
  trigger.click = () => {
    if (s.panes.length) s.panes.pop().isConnected = false;
    else s.panes.push({ ...node(), querySelectorAll: q => q === '.settings-content' ? [content] : [] });
  };
  const document = { hasFocus: () => true, visibilityState: 'visible', body: { innerText: '開始建立或將媒體拖曳到這裡' }, elementFromPoint: () => ({}),
    querySelectorAll: q => ({
      'button,[role=button],a': [s.header, trigger, s.submit, ratio, node('spark_off', 'Flow 代理')],
      '[role=dialog],[role=alertdialog]': s.panel ? [dialog] : [],
      '[role=textbox][contenteditable=true]': s.editors, 'flow-prompt-box': [composer],
      '.cdk-overlay-pane > flow-prompt-box-settings.settings-content-overlay': s.panes,
      'flow-credit-cost-label': s.panes.length ? [s.price] : [], '[role=radio]': radio,
    })[q] || [] };
  Object.assign(s, { composer, document });
  s.run = action => runInNewContext('(' + flowUI + ')(action,params,operation)', { ...env, ...s, action, document });
  s.first = async () => {
    assert.equal((await s.run('settings')).status, 'OK');
    const first = await s.run('check');
    assert.equal(first.status, 'OK');
    assert.equal(s.panes.length, 0);
    s.panel = true;
    assert.equal((await s.run('verify')).status, 'OK');
    s.panel = false;
    params.prompt = editor.innerText;
  };
  return s;
}

async function referenceStudio(count) {
  const s = studio();
  await s.first();
  const { composer, editor, params, document } = s;
  editor.contains = e => e === editor;
  editor.textContent = '';
  const items = [], images = [];
  const root = { ...node(), closest: q => q === 'flow-prompt-box' ? composer : null,
    contains: el => [...items,...images].includes(el) };
  const input = { ...node(), type: 'file', files: [], accept: 'image/*', multiple: true,
    closest: q => q.startsWith('flow-reference-images') ? root : null,
    matches: () => false, hasAttribute: () => false,
    addEventListener(type, cb) { this.cb = cb; }, removeEventListener() {} };
  const inputs = [input];
  composer.querySelectorAll = q => q === 'img' ? images : [];
  const query = document.querySelectorAll;
  document.querySelector = () => null;
  document.querySelectorAll = q => q === 'input[type=file]' ? inputs :
    q.startsWith('flow-reference-images') ? [root] : q.startsWith('flow-reference-image,') ? items :
    q === 'img' ? images : query(q);
  const bytes = Buffer.from('fixture');
  params.references = Array.from({ length: count }, (_, i) => ({
    name: 'opaque-' + i + '.png', hash: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
  }));
  s.createImageBitmap = async file => ({ width: 512, height: 512, pixel: file.pixel, close() {} });
  s.OffscreenCanvas = class {
    getContext() {
      return { clearRect() {}, drawImage(v) { this.pixel = v.pixel; }, getImageData() { return { data: [this.pixel] }; } };
    }
  };
  s.mount = () => {
    input.files = params.references.map(({ name }, pixel) => ({
      name, pixel, size: bytes.length, type: 'image/png', arrayBuffer: async () => bytes,
    }));
    input.cb({ isTrusted: true });
    for (const [pixel, { name }] of input.files.entries()) {
      const item = { ...node(), dataset: { fileName: name, uploadState: 'ready' } };
      items.push(item);
      images.push({ ...node(), dataset: {}, pixel, naturalWidth: 512, naturalHeight: 512, complete: true,
        currentSrc: 'blob:' + pixel, closest: q => q.startsWith('flow-reference-image,') ? item : null });
    }
  };
  return Object.assign(s, { input, inputs, root, images, items });
}

test('reference entry requires the single original composer, an image input and no old previews', async () => {
  for (const change of [
    s => s.inputs.push(s.input), s => { s.input.closest = () => null; }, s => { s.input.disabled = true; },
    s => { s.input.form = {}; }, s => { s.input.accept = 'image/*,application/pdf'; },
    s => { s.input.multiple = false; }, s => s.images.push(node()), s => s.items.push(node()),
    s => { s.location.search = '?other'; }, s => { s.input.files = [{}]; },
    s => { s.root.closest = () => null; }, s => { s.input.webkitdirectory = true; },
  ]) {
    const s = await referenceStudio(3);
    change(s);
    assert.notEqual((await s.run('referenceInput')).status, 'OK');
    assert.equal(s.operation.reference, undefined);
  }
});

test('thumbnails require completed, loaded, correctly placed and byte- and pixel-matched files', async () => {
  for (const change of [
    s => s.images.pop(), s => { s.items[1].dataset.uploadState = 'failed'; },
    s => { s.items[0].dataset.fileName = 'old'; }, s => { s.images[1].complete = false; },
    s => { s.images[2].pixel = 0; }, s => { s.root.contains = () => false; },
    s => { s.images[0].closest = () => s.items[1]; }, s => { s.input.files[0].name = 'other'; },
    s => { s.input.files[0].arrayBuffer = () => Buffer.from('wrong'); },
    s => s.items.push(node()), s => { s.input.cb({ isTrusted: true }); },
  ]) {
    const s = await referenceStudio(3);
    assert.equal((await s.run('referenceInput')).status,'OK');
    s.mount();
    change(s);
    assert.notEqual((await s.run('references')).status,'OK');
  }
});

test('pending previews cannot be silently replaced between upload observations', async () => {
  const s = await referenceStudio(3);
  assert.equal((await s.run('referenceInput')).status, 'OK');
  s.mount();
  s.images[0].complete = false;
  assert.equal((await s.run('references')).status, 'REFERENCE_PENDING');
  s.images[0] = { ...s.images[0], complete: true };
  assert.equal((await s.run('references')).status, 'REFERENCE_UNVERIFIED');
});

test('one or three verified references survive settings reopen, changes after locate veto the final click', async () => {
  for (const count of [1,3]) for (const change of [
    null, s => { s.images[0] = { ...s.images[0] }; }, s => { s.images[0].currentSrc += '-changed'; },
    s => { s.items[0].dataset.uploadState = 'pending'; }, s => { s.inputs[0] = { ...s.input }; },
    s => { s.items.reverse(); s.images.reverse(); s.items[0].dataset.fileName = 'changed'; }, s => s.operation.reference.observer.notify(),
  ]) {
    const s = await referenceStudio(count);
    assert.equal((await s.run('referenceInput')).status, 'OK');
    assert.ok(s.operation.reference.ready());
    s.mount();
    for (const action of ['references','settings','check','submit']) assert.equal((await s.run(action)).status, 'OK', action);
    change?.(s);
    assert.equal((await s.run('submit')).status === 'OK', !change);
  }
});

test('Flow panel verifies identity without following links or trusting a plan badge', async () => {
  for (const change of [
    s => { s.badge.innerText = 'Free'; }, s => { s.link.href = 'https://other.invalid/'; },
    s => { s.params.shared = false; },
  ]) {
    const s = studio();
    s.panel = true;
    change(s);
    const result = await s.run('verify');
    assert.equal(result.status, 'OK');
    assert.equal(result.oneVerified, undefined);
  }
});

test('CDK rejects preexisting, stale, mismatched and ambiguous panes before recheck', async () => {
  const stale = studio();
  stale.panes.push(node());
  assert.equal((await stale.run('settings')).status, 'SETTINGS_UNVERIFIED');
  for (const change of [
    s => s.editors.push(s.editor), s => { s.editors[0] = { ...s.editor }; },
    s => { s.operation.settings.overlay.isConnected = true; },
    s => { s.location.hash = '#elsewhere'; },
  ]) {
    const s = studio();
    await s.first();
    change(s);
    assert.notEqual((await s.run('settings')).status, 'OK');
  }
});

test('CDK fresh pane reopens, binds parameters, stops on last-step change without coordinates', async () => {
  for (const change of [
    null, s => { s.content.contains = e => e !== s.radio[1]; },
    s => s.panes.push(node()), s => { s.panes[0] = { ...s.panes[0] }; },
    s => { s.editors[0] = { ...s.editor }; }, s => { s.radio[2].ariaChecked = 'false'; },
    s => { s.header.ariaLabel = 'Google Account: other@example.test'; },
    s => s.operation.observer.notify(), s => { s.location.pathname = '/project/other'; },
  ]) {
    const s = studio();
    await s.first();
    assert.equal((await s.run('settings')).status, 'OK');
    assert.equal((await s.run('check')).status, 'OK');
    change?.(s);
    const reply = await s.run('submit');
    assert.equal('x' in reply || 'y' in reply, !change);
    assert.equal(reply.status === 'OK', !change);
  }
});

test('ego re-locates the same live submit target and rejects post-location DOM changes', async () => {
  for (const change of [
    null, s => { s.header = { ...s.header }; }, s => { s.submit = { ...s.submit }; },
    s => { s.submit.disabled = true; }, s => { s.editors[0] = { ...s.editor }; },
    s => { s.radio[2].ariaChecked = 'false'; }, s => { s.submit.contains = () => false; },
  ]) {
    const s = studio();
    s.params.ego = true;
    await s.first();
    assert.equal((await s.run('settings')).status, 'OK');
    assert.equal((await s.run('check')).status, 'OK');
    const located = await s.run('submit');
    assert.ok(Number.isFinite(located.x) && Number.isFinite(located.y));
    change?.(s);
    const fresh = await s.run('submit');
    assert.equal(fresh.status === 'OK', !change);
    assert.equal('x' in fresh || 'y' in fresh, !change);
  }
});

test('final DOM confirmation rechecks the pinned prompt, references, settings and target', async () => {
  for (const change of ['quote','prompt','account','reference','count','ratio','button','lost-focus','subscription']) {
    const s = await referenceStudio(3);
    s.params.ego = true;
    assert.equal((await s.run('referenceInput')).status, 'OK');
    s.mount();
    for (const action of ['references','settings','check','submit','submit']) assert.equal((await s.run(action)).status, 'OK');
    Object.assign(s.params, { x: 0.5, y: 0.5 });
    if (change === 'quote') s.price.innerText = '生成內容會使用 3 點';
    if (change === 'prompt') s.editor.innerText = 'different';
    if (change === 'account') s.header.ariaLabel = 'Google Account: other@example.test';
    if (change === 'reference') s.images.reverse();
    if (change === 'count') s.radio[2].ariaChecked = 'false';
    if (change === 'ratio') s.params.aspectRatio = '9:16';
    if (change === 'button') s.submit = { ...s.submit };
    if (change === 'lost-focus') s.document.hasFocus = () => false;
    if (change === 'subscription') s.submit.innerText = 'Subscribe';
    const hit = await s.run('confirmSubmit');
    assert.equal(hit.status === 'OK', change === 'quote', change);
    if (change === 'quote') assert.equal(hit.credits, 3);
  }
});

function gallery(base = 'https://flow.google.com/') {
  const prompt = 'An original mountain lake';
  const header = node('', 'Google Account: mu (' + user + ')');
  const info = { ...node(), ariaExpanded: 'false' };
  const field = node(prompt);
  const panel = { ...node(), querySelectorAll: q => q === 'flow-expandable-prompt .prompt-text' ? [field] : [] };
  const more = node('more_vert', '更多選項');
  const tile = { ...node(), querySelectorAll: q => q === 'button' ? [more] :
    q === 'button.footer-left[aria-haspopup]' ? [info] : [] };
  const image = { ...node(), naturalWidth: 1344, naturalHeight: 756, complete: true,
    dataset: { mediaId: 'test-media' }, closest: q => q === 'flow-grid-tile-container' ? tile : null };
  const options = [node('download 下載'), node('1K 原始大小 (1K)'), node('2K 已提升畫質'), node('4K 已提升畫質')];
  const s = { image, field, options, tiles: [tile], panels: [], operation: {}, clicks: [],
    params: { account, project: 'fresh', prompt } };
  info.click = () => { s.panels.push(panel); info.ariaExpanded = 'true'; };
  for (const option of options) option.click = () => s.clicks.push(option.innerText);
  const document = { body: { innerText: '' }, elementFromPoint: () => ({}),
    querySelectorAll: q => ({
      'button,[role=button],a': [header], img: [image], 'flow-grid-tile-container': s.tiles,
      'flow-info-panel': s.panels, '[role=menuitem],[role=menuitemradio],[role=menu] button': options,
    })[q] || [] };
  s.run = action => runInNewContext('(' + flowUI + ')(action,params,operation)', {
    ...env, ...s, action, document, location: new URL(base + 'project/fresh'),
  });
  return s;
}

test('grid tile requires exact newly opened prompt proof and stable media ID before original-only download', async () => {
  for (const base of ['https://flow.google.com/', 'https://labs.google/fx/tools/flow/']) for (const change of ['valid', 'missing-id', 'multiple', 'stale', 'different', 'changed', 'upscale', 'duplicate']) {
    const s = gallery(base);
    if (change === 'missing-id') s.image.dataset.mediaId = '';
    if (change === 'multiple') s.tiles.push(node());
    if (change === 'stale') s.panels.push(node());
    const result = await s.run('result');
    if (['missing-id', 'multiple', 'stale'].includes(change)) {
      assert.notEqual(result.status, 'OK');
      continue;
    }
    assert.ok(result.needsDetails && result.asset);
    s.params.asset = result.asset;
    assert.notEqual((await s.run('more')).status, 'OK');
    assert.equal((await s.run('info')).status, 'OK');
    if (change === 'different') s.field.innerText += ' extra';
    const details = await s.run('details');
    s.panels.length = 0;
    if (change === 'different') {
      assert.equal(details.status, 'RESULT_UNVERIFIED');
      assert.notEqual((await s.run('more')).status, 'OK');
      continue;
    }
    assert.equal(details.status, 'OK');
    assert.equal((await s.run('more')).status, 'OK');
    const pending = s.options.splice(0);
    assert.equal((await s.run('download')).status, 'MENU_LOADING');
    assert.deepEqual(s.clicks, []);
    s.options.push(...pending);
    assert.equal((await s.run('download')).status, 'OK');
    if (change === 'changed') s.image.dataset.mediaId = 'other-media';
    if (change === 'upscale') s.options[1].innerText = '2K 已提升畫質';
    if (change === 'duplicate') s.options.push(node('原始大小 (1K)'));
    assert.equal((await s.run('original')).status === 'OK', change === 'valid');
    assert.deepEqual(s.clicks, change === 'valid' ? ['download 下載', '1K 原始大小 (1K)'] : ['download 下載']);
  }
});
