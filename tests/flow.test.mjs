import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { crc32, deflateSync } from 'node:zlib';
import { FLOW, flowUrl, prepareProfile, verifiedEndpoint } from '../mcp/flow-browser.mjs';
import { DEFAULT_DIR, downloadOriginal, outputDirectory, saveOriginal } from '../mcp/flow-download.mjs';
import { flowUI } from '../mcp/flow-ui.mjs';
import { runFlow } from '../mcp/flow.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const account = hash('mu@example.test');
const prompt = 'A quiet mountain lake';
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flow-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('only the exact new Flow origin is a valid tab', () => {
  assert.equal(FLOW, 'https://flow.google.com');
  assert.equal(flowUrl(FLOW + '/project/new'), true);
  for (const address of ['https://labs.google/flow', 'https://gemini.google.com', 'http://flow.google.com',
    'https://flow.google.com.evil.test/', 'https://x@flow.google.com/', 'blob:https://flow.google.com/x', 'invalid']) {
    assert.equal(flowUrl(address), false);
  }
});

test('only a freshly initialized Flow directory is reusable, no adoption or junctions', t => {
  const root = temporary(t);
  const dir = join(root, 'chrome-profile');
  assert.equal(prepareProfile(dir, false), false);
  assert.equal(prepareProfile(dir, true), true);
  assert.equal(prepareProfile(dir, false), true);
  const other = join(root, 'other');
  mkdirSync(other);
  assert.throws(() => prepareProfile(other, true), /ISOLATION_UNVERIFIED/);
  symlinkSync(other, join(dir, 'Default'), 'junction');
  assert.throws(() => prepareProfile(dir, true), /UNSAFE_DIRECTORY/);
});

test('no HTTP for unverified owners, no redirected debugger or changed listener', async t => {
  let ws = 'ws://127.0.0.1:9435/devtools/browser/a-b';
  const http = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:9435/json/version');
    assert.equal(options.redirect, 'error');
    return { json: async () => ({ webSocketDebuggerUrl: ws }) };
  });
  await assert.rejects(verifiedEndpoint(5, () => 0), /ISOLATION_UNVERIFIED/);
  await assert.rejects(verifiedEndpoint(0, () => 0), /ISOLATION_UNVERIFIED/);
  assert.equal(http.mock.callCount(), 0);
  let pid = 5;
  await assert.rejects(verifiedEndpoint(5, () => pid++), /ISOLATION_UNVERIFIED/);
  assert.equal(await verifiedEndpoint(5, () => 5), ws);
  for (ws of ['ws://127.0.0.1:9333/devtools/browser/a', 'ws://external.test/devtools/browser/a',
    'ws://127.0.0.1:9435/devtools/browser/../a']) {
    await assert.rejects(verifiedEndpoint(5, () => 5), /ISOLATION_UNVERIFIED/);
  }
});

test('unsupported video, overrides, malformed inputs and no user binding never touch Chrome', async () => {
  let calls = 0;
  const deps = { connect() { calls++; }, readBinding: () => '' };
  for (const [action, args, expected] of [
    ['generate_image', { mode: 'video' }, 'VIDEO_UNSUPPORTED'],
    ['generate_image', { prompt, aspectRatio: '4:3' }, 'INVALID_ARGUMENT'],
    ['generate_image', { prompt: ' ' }, 'INVALID_ARGUMENT'],
    ['generate_image', { prompt, timeoutSeconds: Infinity }, 'INVALID_ARGUMENT'],
    ['generate_image', { prompt, account }, 'INVALID_ARGUMENT'],
    ['generate_image', { prompt }, 'ACCOUNT_UNCONFIRMED'],
    ['open', { profileDir: 'Default' }, 'INVALID_ARGUMENT'],
    ['status', { debugPort: 9333 }, 'INVALID_ARGUMENT'],
  ]) {
    const result = await runFlow(action, args, deps);
    assert.equal(result.status, expected);
    assert.equal(result.submitted, false);
  }
  assert.equal(calls, 0);
});

function dom({ url = FLOW, body = '', signIn, user, panel, plan, manual, media = [], compose } = {}) {
  const element = (innerText, ariaLabel) => ({
    innerText, ariaLabel, isConnected: true, getClientRects: () => [{}], closest: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 1, height: 1 }), contains: () => true,
    click() {}, querySelectorAll: () => [], children: [],
  });
  const avatar = user && element('', 'Google Account: Test (' + user + ')');
  const dialog = panel && element('Switch account\n' + panel + '\n' + plan);
  if (dialog) dialog.querySelectorAll = () => [element('close')];
  const selectors = {
    'button,[role=button],a': [avatar, signIn && element('Sign in')].filter(Boolean),
    '[role=dialog],[role=alertdialog]': [dialog, manual && element('Terms of Service')].filter(Boolean),
    img: media.map(alt => ({ ...element(''), alt, naturalWidth: 1024, naturalHeight: 1024, complete: true,
      closest: selector => selector.startsWith('[data-tile') ? { dataset: { tileId: 'tile' }, querySelectorAll: () => [] } : null })),
  };
  if (compose) {
    const { icon, count, click, cost, ratio } = compose;
    selectors['button,[role=button],a'].push(
      element('Nano Banana 3 ' + icon + ' ' + count, 'Settings trigger'),
      element('spark_off', 'Flow Agent'), element(ratio, 'Aspect ratio: ' + ratio),
      { ...element('', 'Start generation'), click });
    selectors['[role=textbox][contenteditable=true]'] = [{ ...element(prompt), querySelector: () => null }];
    selectors['[role=radio]'] = ['Image', count, '1k'].map(name => ({ ...element(name), ariaChecked: 'true' }));
    selectors['span,p,div'] = [element('Generating will use ' + cost + ' credits')];
  }
  return (action, params = {}) => runInNewContext('(' + flowUI.toString() + ')(action, params)', {
    action, params: { account, ...params }, crypto, TextEncoder, location: new URL(url),
    document: { readyState: 'complete', body: { innerText: body },
      querySelectorAll: key => selectors[key] || [], elementFromPoint: () => ({}) },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
  });
}

test('classifies reachable, signed-in, login, challenge, restricted and manual screens', async () => {
  for (const [fixture, status] of [
    [{ body: 'Google Flow' }, 'REACHABLE'], [{ user: 'mu@example.test' }, 'SIGNED_IN'],
    [{ signIn: true }, 'AUTH_REQUIRED'], [{ url: 'https://accounts.google.com/signin' }, 'AUTH_REQUIRED'],
    [{ url: 'https://accounts.google.com/challenge' }, 'VERIFICATION_REQUIRED'],
    [{ body: 'Verify you are human' }, 'VERIFICATION_REQUIRED'],
    [{ body: 'Not available in your country' }, 'UNAVAILABLE'],
    [{ body: 'Daily limit reached' }, 'QUOTA_EXCEEDED'], [{ manual: true }, 'MANUAL_REQUIRED'],
  ]) assert.equal((await dom(fixture)('status')).status, status);
});

test('actual composer requires image, zero credits, x1 and the requested ratio at the click', async () => {
  for (const ratio of ['1:1', '9:16', '16:9']) {
    let clicks = 0;
    const state = { project: 'fresh', prompt, aspectRatio: ratio };
    const fixture = overrides => dom({
      body: 'Start creating or drop media', user: 'mu@example.test', url: FLOW + '/project/fresh',
      compose: { cost: 0, count: 'x1', ratio, icon: 'crop_' + ratio.replace(':', '_'), click: () => clicks++, ...overrides },
    });
    assert.equal((await fixture({ cost: 1 })('check', state)).status, 'SETTINGS_UNVERIFIED');
    assert.equal((await fixture({ count: 'x2' })('submit', state)).status, 'SETTINGS_UNVERIFIED');
    assert.equal((await fixture({ icon: 'crop_4_3' })('submit', state)).status, 'SETTINGS_UNVERIFIED');
    assert.equal((await fixture()('check', state)).status, 'OK');
    assert.equal((await fixture()('submit', state)).status, 'OK');
    assert.equal(clicks, 1);
  }
});

test('account identity, visible account panel and Ultra proof must all agree', async () => {
  const user = 'mu@example.test';
  for (const [header, panel, plan, status] of [
    ['other@example.test', user, 'ULTRA', 'ACCOUNT_MISMATCH'],
    [undefined, user, 'ULTRA', 'ACCOUNT_UNCONFIRMED'],
    [user, 'other@example.test', 'ULTRA', 'ACCOUNT_MISMATCH'],
    [user, undefined, 'ULTRA', 'ACCOUNT_UNCONFIRMED'],
    [user, user, 'PRO', 'ULTRA_UNCONFIRMED'],
    [user, user, 'Upgrade to Ultra', 'ULTRA_UNCONFIRMED'],
    [user, user, 'ULTRA', 'OK'],
  ]) assert.equal((await dom({ user: header, panel, plan })('verify')).status, status);
  assert.equal((await dom({ user: 'other@example.test', url: FLOW + '/project/1' })('submit', { project: '1' })).status, 'ACCOUNT_MISMATCH');
});

test('result needs a unique matching prompt, unchanged project and stable asset', async () => {
  const p = { project: 'fresh', prompt };
  const read = (media, extra) => dom({ user: 'mu@example.test', url: FLOW + '/project/fresh', media })('result', { ...p, ...extra });
  assert.equal((await read([])).status, 'PENDING');
  assert.equal((await read(['stale'])).status, 'RESULT_UNVERIFIED');
  assert.equal((await read([prompt, prompt])).status, 'AMBIGUOUS_RESULT');
  assert.equal((await read([prompt], { project: 'old' })).status, 'PROJECT_CHANGED');
  assert.equal((await read([prompt], { asset: 'old' })).status, 'RESULT_CHANGED');
  assert.equal((await read([prompt])).asset, hash('tile'));
});

function transaction(overrides = {}) {
  const log = [];
  let now = 0;
  const defaults = { status: 'SIGNED_IN', new: { status: 'OK', existing: [] }, project: { status: 'OK', project: 'fresh' },
    result: { status: 'OK', asset: 'tile', x: 1, y: 1 } };
  const page = {
    async evalJs(expression) {
      const step = JSON.parse(expression.split(')(').at(-1).split(',')[0]);
      log.push(step);
      const reply = overrides[step] || defaults[step] || 'OK';
      if (reply instanceof Error) throw reply;
      return typeof reply === 'string' ? { status: reply } : reply;
    },
    send() {}, close() { log.push('close'); },
  };
  const deps = {
    connect: async () => ({ page }), readBinding: () => account, lock: () => () => log.push('release'),
    output: dir => dir, now: () => now, delay: async ms => { now += ms; },
    download: async (_, dir, ratio, click) => { await click(); return { dir, ratio }; },
  };
  return { log, run: (args = {}) => runFlow('generate_image', { prompt, ...args }, deps) };
}

test('mismatch, unconfirmed account, existing project or uncertain settings block before submission', async () => {
  for (const failure of [{ status: 'ACCOUNT_MISMATCH' }, { verify: 'ACCOUNT_UNCONFIRMED' },
    { verify: 'ULTRA_UNCONFIRMED' }, { new: { status: 'OK', existing: ['fresh'] } }, { check: 'SETTINGS_UNVERIFIED' }]) {
    const tx = transaction(failure);
    assert.equal((await tx.run()).submitted, false);
    assert.equal(tx.log.includes('submit'), false);
    assert.ok(tx.log.includes('release'));
  }
});

test('one click, three ratios, default and explicit destination', async () => {
  for (const aspectRatio of ['1:1', '9:16', '16:9']) {
    const tx = transaction();
    const outputDir = aspectRatio === '1:1' ? undefined : 'D:\\custom';
    const result = await tx.run({ aspectRatio, outputDir });
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.dir, outputDir || DEFAULT_DIR);
    assert.equal(result.ratio, aspectRatio);
    assert.equal(tx.log.filter(s => s === 'submit').length, 1);
    assert.equal(tx.log.filter(s => s === 'verify').length, 2);
    assert.ok(tx.log.includes('release'));
  }
});

test('lost click reply, timeout, failed generation and unavailable original keep the lock without retry', async () => {
  for (const [failure, expected] of [[{ submit: new Error('private text') }, 'FLOW_ERROR'],
    [{ result: 'PENDING' }, 'TIMEOUT'], [{ result: 'GENERATION_FAILED' }, 'GENERATION_FAILED'],
    [{ original: 'ORIGINAL_UNAVAILABLE' }, 'ORIGINAL_UNAVAILABLE']]) {
    const tx = transaction(failure);
    const result = await tx.run();
    assert.equal(result.status, expected);
    assert.equal(result.submitted, true);
    assert.equal(tx.log.filter(s => s === 'submit').length, 1);
    assert.equal(tx.log.includes('release'), false);
    assert.doesNotMatch(JSON.stringify(result), /private text|mountain lake/);
  }
});

function png() {
  function chunk(name, data) {
    const bytes = Buffer.concat([Buffer.from(name), data]);
    const block = Buffer.alloc(bytes.length + 8);
    block.writeUInt32BE(data.length);
    bytes.copy(block, 4);
    block.writeUInt32BE(crc32(bytes), bytes.length + 4);
    return block;
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000200000002000802000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.alloc(512 * (512 * 3 + 1)))), chunk('IEND', Buffer.alloc(0))]);
}

function downloadFixture(t) {
  const dir = temporary(t);
  const browser = new EventEmitter();
  const calls = [];
  browser.send = (_, params) => calls.push(params);
  const page = { send: () => ({ frameTree: { frame: { id: 'current' } } }) };
  const guid = randomUUID();
  const start = (frameId = 'current') => browser.emit('Browser.downloadWillBegin', { guid, frameId });
  const end = (state, receivedBytes) => browser.emit('Browser.downloadProgress', { guid, state, receivedBytes });
  return { dir, calls, guid, start, end, run: click => downloadOriginal({ page, browser }, dir, '1:1', click, Date.now() + 200) };
}

test('rejects unrelated or multiple downloads, cancellations and timeout and resets download behavior', async t => {
  for (const [action, status] of [
    [f => f.start('unrelated'), /AMBIGUOUS_DOWNLOAD/],
    [f => { f.start(); f.start(); }, /AMBIGUOUS_DOWNLOAD/],
    [f => { f.start(); f.end('canceled'); }, /DOWNLOAD_CANCELED/],
    [() => {}, /DOWNLOAD_TIMEOUT/],
  ]) {
    const f = downloadFixture(t);
    await assert.rejects(f.run(() => action(f)), status);
    assert.equal(f.calls.at(-1).behavior, 'default');
  }
});

test('Windows CPU decode, exact original bytes, dimensions, hash and unique output', { skip: process.platform !== 'win32' }, async t => {
  const f = downloadFixture(t);
  const bytes = png();
  const source = join(f.dir, 'input.png');
  writeFileSync(source, bytes);
  const image = await f.run(() => {
    f.start();
    writeFileSync(join(f.calls[0].downloadPath, f.guid), bytes);
    f.end('completed', bytes.length);
  });
  assert.equal(image.width, 512);
  assert.equal(image.height, 512);
  assert.equal(image.sha256, hash(bytes));
  assert.deepEqual(readFileSync(image.path), bytes);
  const copy = await saveOriginal(source, f.dir, '1:1');
  assert.notEqual(image.path, copy.path);
  await assert.rejects(saveOriginal(source, f.dir, '9:16'), /WRONG_ASPECT_RATIO/);
  writeFileSync(source, Buffer.concat([bytes.subarray(0, 25), bytes.subarray(-12)]));
  await assert.rejects(saveOriginal(source, f.dir, '1:1'), /INVALID_IMAGE/);
});

test('rejects invalid paths, linked destinations and HTML downloads', async t => {
  const root = temporary(t);
  const input = join(root, 'test.jpg');
  writeFileSync(input, '<html>'.repeat(20));
  await assert.rejects(saveOriginal(input, root, '1:1'), /INVALID_IMAGE/);
  for (const dir of ['.', 'D:relative', '\\\\host\\share', 'D:\\test\\..', 'D:\\CON', 'D:\\x:stream']) {
    assert.throws(() => outputDirectory(dir), /INVALID_DIRECTORY/);
  }
  if (process.platform === 'win32') {
    const target = join(root, 'images');
    symlinkSync(root, target, 'junction');
    assert.throws(() => outputDirectory(target), /UNSAFE_DIRECTORY/);
  }
});
