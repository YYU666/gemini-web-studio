import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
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

test('R2 entitlement rejects marketing, ambiguous and unbound plan fields', async t => {
  const user = 'mu@example.test';
  const cases = [
    { plan: 'Upgrade to\nULTRA' }, { plan: '升級至\nULTRA' }, { plan: 'ULTRA' },
    { plan: 'ULTRA', field: 'Current plan: Ultra', promo: true },
    { plan: 'ULTRA', field: 'Current plan: Ultra', otherAccount: 'other@example.test' },
    { plan: 'ULTRA', field: 'Current plan: Ultra or Pro' }, { plan: 'ULTRA', field: 'Upgrade to\nULTRA' },
    { plan: 'ULTRA', field: 'Current plan: Pro' }, { plan: '' },
  ];
  const statuses = [];
  for (const fixture of cases) {
    statuses.push((await dom({ user, panel: 'mu\n' + user, ...fixture })('verify', { shared: true })).status);
  }
  t.diagnostic(JSON.stringify({ statuses, falseAccepts: statuses.filter(s => s === 'OK').length }));
  assert.ok(statuses.every(s => s !== 'OK'));
  for (const field of ['Current plan: Google AI Ultra', 'Subscribed plan\nULTRA', '目前方案：Google AI Ultra', '当前订阅：Ultra']) {
    assert.equal((await dom({ user, panel: 'mu\n' + user, plan: field, field })('verify', { shared: true })).status, 'OK');
  }
});

test('R2 final submit rechecks the live quote, source and account after both successful checks', async t => {
  const cases = [
    { quote: 'Generating will use 4 Google Flow credits' }, { missing: true },
    { quote: 'Generating will use 3 credits' }, { quote: 'Generating will use 9 Google Flow credits' },
    { quote: 'Buy AI credits' }, { detached: true }, { currentBalance: 2 }, { obscured: true },
    { field: 'Current plan: Pro' }, { otherAccount: 'mismatch@example.test' },
  ];
  const results = await finalSubmitSamples(cases);
  t.diagnostic(JSON.stringify(results));
  assert.ok(results.every(r => r.checks === 2 && r.stage === 'submit' && !r.coords && r.mouse === 0 && !r.submitted));
});

async function finalSubmitSamples(cases) {
  const results = [];
  for (const change of cases) {
    let now = 0, verifies = 0, checks = 0, mouse = 0, coords = false;
    const page = {
      async evalJs(expr) {
        const [step, state] = JSON.parse('[' + expr.split(')(').at(-1).slice(0, -1) + ']');
        if (step === 'status') return { status: 'SIGNED_IN' };
        if (step === 'new') return { status: 'OK', existing: [] };
        if (step === 'project') return { status: 'OK', project: 'fresh' };
        if (step === 'verify') {
          const reply = await dom({ url: state.project ? FLOW + '/project/fresh' : FLOW,
            user: 'mu@example.test', panel: 'mu\nmu@example.test',
            plan: '5 Google Flow credits', dd: {} })(step, state);
          if (reply.status === 'OK') verifies++;
          return reply;
        }
        if (step === 'check' || step === 'submit') {
          const changed = step === 'submit' ? change : {};
          const ui = dom({ user: 'mu@example.test', url: FLOW + '/project/fresh',
            body: 'Start creating or drop media', field: 'Current plan: Ultra', dd: change.dd && {}, ...changed,
            compose: { ratio: '16:9', count: 'x1', icon: 'crop_16_9', quote: 'Generating will use 3 Google Flow credits', ...changed } });
          const reply = await ui(step, state);
          if (step === 'check' && reply.status === 'OK') checks++;
          if (step === 'submit') coords = 'x' in reply || 'y' in reply;
          return reply;
        }
        return { status: 'OK' };
      }, send() { mouse++; throw Error('unexpected mouse'); }, close() {},
    };
    const reply = await runFlow('generate_image', { target: 'chrome', prompt, aspectRatio: '16:9', maxPlanCredits: 5 }, {
      connect: async () => ({ page }), readBinding: () => account, lock: () => () => {}, output: () => 'tmp',
      now: () => now, delay: async ms => { now += ms; },
    });
    results.push({ verifies, checks, stage: reply.stage, status: reply.status, coords, mouse, submitted: reply.submitted });
  }
  return results;
}

const excludedDDs = ['[data-promo]', '[role=button]', '[data-other-account]'];

test('R3 verify rejects a marked DD itself, its descendants and ancestors, but accepts the current plan', async t => {
  const verify = async dd => (await dom({ user: 'mu@example.test', panel: 'mu\nmu@example.test',
    plan: '5 Google Flow credits', dd })('verify', { shared: true })).status;
  assert.equal(await verify({}), 'OK');
  assert.equal(await verify({ descendant: '[role=button]' }), 'ULTRA_UNCONFIRMED');
  assert.equal(await verify({ ancestor: '[data-promo]' }), 'ULTRA_UNCONFIRMED');
  const statuses = await Promise.all(excludedDDs.map(self => verify({ self })));
  t.diagnostic(JSON.stringify(Object.fromEntries(excludedDDs.map((s, i) => [s, statuses[i]]))));
  assert.deepEqual(statuses, excludedDDs.map(() => 'ULTRA_UNCONFIRMED'));
});

test('R3 submit blocks each newly marked DD after valid preflight without coordinates or mouse events', async t => {
  const results = await finalSubmitSamples(excludedDDs.map(self => ({ dd: { self } })));
  t.diagnostic(JSON.stringify(Object.fromEntries(excludedDDs.map((s, i) => [s, results[i]]))));
  for (const result of results) assert.deepEqual(result, { verifies: 2, checks: 2, stage: 'submit',
    status: 'ULTRA_UNCONFIRMED', coords: false, mouse: 0, submitted: false });
});

test('a visible, associated and unchanged plan quote is accepted through final submit', async () => {
  const quote = '生成內容會使用 3 點 Google Flow 點數';
  const ui = dom({ user: 'mu@example.test', url: FLOW + '/project/fresh', body: '開始建立或將媒體拖曳到這裡',
    field: '目前訂閱：Google AI Ultra', currentBalance: 3,
    compose: { count: 'x1', ratio: '16:9', icon: 'crop_16_9', quote } });
  const state = { project: 'fresh', aspectRatio: '16:9', planBalance: 3, maxPlanCredits: 3 };
  const first = await ui('check', state);
  Object.assign(state, { cost: first.credits, expectedQuote: first.quote, prompt });
  assert.equal((await ui('check', state)).status, 'OK');
  assert.equal((await ui('submit', state)).status, 'OK');
});

test('operation admission normalizes defaults, rejects conflicts and never evicts pending keys', async () => {
  const { prepareGeneration } = await import('../mcp/flow.mjs');
  const backend = { readBinding: () => '' };
  const held = prepareGeneration({ target: 'chrome', prompt, opId: ' A ' }, backend);
  const replay = prepareGeneration({ target: 'chrome', prompt, requestId: 'A', timeoutSeconds: 120, aspectRatio: '1:1' }, backend);
  assert.equal(replay.immediate.status, 'OPERATION_IN_PROGRESS');
  for (const change of [{ prompt: 'New' }, { timeoutSeconds: 60 }, { maxPlanCredits: 2 }, { outputDir: 'D:\\other' }]) {
    const conflict = prepareGeneration({ target: 'chrome', prompt, requestId: 'A', ...change }, backend);
    assert.equal(conflict.immediate.status, 'OPERATION_CONFLICT');
  }
  for (let i = 1; i < 4096; i++) assert.ok(prepareGeneration({ target: 'chrome', prompt, opId: String(i) }, backend).run);
  assert.equal(prepareGeneration({ target: 'chrome', prompt, opId: 'B' }, backend).immediate.status, 'OPERATION_CACHE_FULL');
  assert.equal(prepareGeneration({ target: 'chrome', prompt, opId: 'A' }, backend).immediate.status, 'OPERATION_IN_PROGRESS');
  assert.equal((await held.run()).status, 'ACCOUNT_UNCONFIRMED');
  assert.ok(prepareGeneration({ target: 'chrome', prompt, opId: 'A' }, backend).run);
  assert.ok(prepareGeneration({ target: 'chrome', prompt, opId: 'B' }, {}).run);
});


test('9333 mode requires explicit local selection and the exact installed profile and port', t => {
  const home = temporary(t);
  const modeDir = join(home, '.gemini-web-studio', 'flow');
  const root = join(home, '.gemini', 'config', 'plugins', 'gemini-web-studio');
  const profileDir = join(root, 'chrome-profile');
  mkdirSync(modeDir, { recursive: true });
  mkdirSync(join(profileDir, 'Default'), { recursive: true });
  const choose = () => spawnSync(process.execPath, ['--input-type=module', '-e',
    'import {flowProfile} from "./mcp/flow-browser.mjs";try{console.log(flowProfile().debugPort)}catch{console.log("blocked")}'],
  { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } }).stdout.trim();
  const set = (dir, port) => writeFileSync(join(root, 'storage.config.json'),
    JSON.stringify({ chrome: { profileDir: dir, debugPort: port } }));
  assert.equal(choose(), '9435');
  writeFileSync(join(modeDir, 'browser-mode'), 'gemini-studio-9333');
  set(profileDir, 9333);
  assert.equal(choose(), '9333');
  set(profileDir, 9334);
  assert.equal(choose(), 'blocked');
  set(join(home, 'Google', 'Chrome', 'User Data'), 9333);
  assert.equal(choose(), 'blocked');
  writeFileSync(join(modeDir, 'browser-mode'), 'unknown');
  assert.equal(choose(), 'blocked');
});

test('9333 refuses an unverified or changed owner and foreign debugger', async t => {
  let endpoint = 'ws://127.0.0.1:9333/devtools/browser/ab-cd';
  const http = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'http://127.0.0.1:9333/json/version');
    return { json: async () => ({ webSocketDebuggerUrl: endpoint }) };
  });
  await assert.rejects(verifiedEndpoint(7, () => 8, 9333), /ISOLATION_UNVERIFIED/);
  assert.equal(http.mock.callCount(), 0);
  assert.equal(await verifiedEndpoint(7, () => 7, 9333), endpoint);
  endpoint = 'ws://127.0.0.1:9435/devtools/browser/ab-cd';
  await assert.rejects(verifiedEndpoint(7, () => 7, 9333), /ISOLATION_UNVERIFIED/);
});

test('9333 requires a matching account, separate mu name and Ultra entitlement', async () => {
  const user = 'mu@example.test';
  const verify = (name, plan, header = user) => dom({ user: header, panel: name + '\n' + user, plan,
    field: 'Current plan: ' + plan.split('\n')[0] })('verify', { shared: true });
  assert.equal((await verify('Z', 'ULTRA')).status, 'ACCOUNT_UNCONFIRMED');
  assert.equal((await verify('mu', 'ULTRA', 'wrong@example.test')).status, 'ACCOUNT_MISMATCH');
  assert.equal((await verify('mu', 'PRO')).status, 'ULTRA_UNCONFIRMED');
  const valid = await verify('mu', 'ULTRA\n1,000 點 Google Flow 點數\n500 AI credits');
  assert.equal(valid.status, 'OK');
  assert.equal(valid.planBalance, 1000);
});

test('only explicit bounded Flow plan quotes, never ambiguous costs, extra AI credits or price changes', async () => {
  const read = async (quote, extra) => (await dom({ user: 'mu@example.test', url: FLOW + '/project/fresh',
    compose: { ratio: '16:9', icon: 'crop_16_9', count: 'x1', quote } })('check',
    { project: 'fresh', aspectRatio: '16:9', ...extra })).status;
  const cap = { maxPlanCredits: 3, planBalance: 5 };
  const quote = 'Generating will use 3 Google Flow credits';
  assert.equal(await read('生成內容會使用 0 點'), 'OK');
  assert.equal(await read(quote), 'CREDIT_LIMIT_EXCEEDED');
  assert.equal(await read(quote, cap), 'OK');
  assert.equal(await read('生成內容會使用 3 點 Google Flow 點數', cap), 'OK');
  assert.equal(await read(quote, { ...cap, planBalance: 2 }), 'PLAN_CREDITS_UNVERIFIED');
  assert.equal(await read(quote, { ...cap, cost: 0 }), 'COST_CHANGED');
  assert.equal(await read('Generating will use 3 credits', cap), 'PLAN_CREDITS_UNVERIFIED');
  for (const value of ['Buy 3 credits', 'Generating will use 1 AI credit', '$1', '', 'Generating will use 0 credits plus tax']) {
    assert.equal(await read(value, cap), 'SETTINGS_UNVERIFIED');
  }
});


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
    ['generate_image', { prompt, maxPlanCredits: -1 }, 'INVALID_ARGUMENT'],
    ['generate_image', { prompt, maxPlanCredits: 1.5 }, 'INVALID_ARGUMENT'],
    ['generate_image', { prompt, maxPlanCredits: '1' }, 'INVALID_ARGUMENT'],
    ['generate_image', { target: 'chrome', prompt }, 'ACCOUNT_UNCONFIRMED'],
    ['open', { profileDir: 'Default' }, 'INVALID_ARGUMENT'],
    ['status', { debugPort: 9333 }, 'INVALID_ARGUMENT'],
  ]) {
    const result = await runFlow(action, args, deps);
    assert.equal(result.status, expected);
    assert.equal(result.submitted, false);
  }
  assert.equal(calls, 0);
});

function dom({ url = FLOW, body = '', signIn, user, panel, plan, manual, media = [], compose, dd,
  field, promo = false, otherAccount, currentBalance = 5 } = {}) {
  const element = (innerText, ariaLabel) => ({
    innerText, ariaLabel, isConnected: true, getClientRects: () => [{}], closest: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 1, height: 1 }), contains: () => true,
    click() {}, querySelectorAll: () => [], children: [],
  });
  const avatar = user && element('', 'Google Account: Test (' + user + ')');
  const dialog = panel && element('Switch account\n' + panel + '\n' + plan);
  const current = element((otherAccount || panel || user) + '\n' + (dd ? 'Current plan\nULTRA' : field || '') + '\n' +
    (compose ? currentBalance + ' Google Flow credits' : plan));
  let planNode = field && { ...element(field), closest: () => promo ? element('promo') : null };
  if (dd) {
    const matches = (selector, mark) => mark && selector.split(',').includes(mark);
    const ancestor = selector => matches(selector, dd.ancestor) ? current : null;
    const value = { ...element('ULTRA'), tagName: 'DD',
      closest: selector => matches(selector, dd.self) ? value : ancestor(selector),
      querySelector: selector => matches(selector, dd.descendant) ? element('ULTRA') : null };
    planNode = { ...element('Current plan'), tagName: 'DT', nextElementSibling: value, closest: ancestor };
  }
  current.querySelectorAll = selector => {
    if (selector.includes('data-current-plan') && planNode) return [planNode];
    if (selector.includes('data-flow-credit-balance')) {
      const amount = compose ? currentBalance + ' Google Flow credits' : plan.split('\n').find(line => /Google Flow/.test(line));
      return amount ? [element(amount)] : [];
    }
    return [];
  };
  const accountSelector = '[data-current-account],flow-current-account,.current-account';
  if (dialog) dialog.querySelectorAll = selector => selector === 'button' ? [element('close')] :
    selector === accountSelector ? [current] : [];
  const selectors = {
    [accountSelector]: [current],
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
    const composer = { contains: el => !compose.detached || !selectors['flow-credit-cost-label'].includes(el) };
    selectors['[role=textbox][contenteditable=true]'] = [{ ...element(prompt), querySelector: () => null,
      closest: selector => selector === 'flow-prompt-box' ? composer : null }];
    selectors['[role=radio]'] = ['Image', count, '1k'].map(name => ({ ...element(name), ariaChecked: 'true' }));
    selectors['flow-credit-cost-label'] = compose.missing ? [] : [{
      ...element(compose.quote ?? ('Generating will use ' + cost + ' credits')), contains: () => !compose.obscured,
    }];
  }
  return (action, params = {}) => runInNewContext('(' + flowUI.toString() + ')(action, params)', {
    action, params: { account, ...params }, crypto, TextEncoder, location: new URL(url),
    document: { readyState: 'complete', body: { innerText: body },
      querySelectorAll: key => selectors[key] || [], elementFromPoint: () => ({}) },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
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
    const state = { project: 'fresh', prompt, aspectRatio: ratio, cost: 0, expectedQuote: 'Generating will use 0 credits' };
    const fixture = overrides => dom({
      body: 'Start creating or drop media', user: 'mu@example.test', url: FLOW + '/project/fresh', field: 'Current plan: Ultra',
      compose: { cost: 0, count: 'x1', ratio, icon: 'crop_' + ratio.replace(':', '_'), click: () => clicks++, ...overrides },
    });
    assert.equal((await fixture({ cost: 1 })('check', state)).status, 'CREDIT_LIMIT_EXCEEDED');
    assert.equal((await fixture({ count: 'x2' })('submit', state)).status, 'SETTINGS_UNVERIFIED');
    assert.equal((await fixture({ icon: 'crop_4_3' })('submit', state)).status, 'SETTINGS_UNVERIFIED');
    assert.equal((await fixture()('check', state)).status, 'OK');
    const position = await fixture()('submit', state);
    assert.equal(position.status, 'OK');
    assert.equal(position.x, 0.5);
    assert.equal(position.y, 0.5);
    assert.equal(clicks, 0);
  }
});

test('account identity, visible account panel and Ultra proof must all agree', async () => {
  const user = 'mu@example.test';
  for (const [header, panel, plan, status] of [
    ['other@example.test', user, 'ULTRA', 'ACCOUNT_MISMATCH'],
    [undefined, user, 'ULTRA', 'ACCOUNT_UNCONFIRMED'],
    [user, 'other@example.test', 'ULTRA', 'ACCOUNT_MISMATCH'],
    [user, undefined, 'ULTRA', 'ACCOUNT_LOADING'],
    [user, user, 'PRO', 'ULTRA_UNCONFIRMED'],
    [user, user, 'Upgrade to Ultra', 'ULTRA_UNCONFIRMED'],
    [user, user, 'ULTRA', 'OK'],
  ]) assert.equal((await dom({ user: header, panel, plan, field: 'Current plan: ' + plan })('verify')).status, status);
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
    submit: { status: 'OK', x: 1, y: 1 }, result: { status: 'OK', asset: 'tile', x: 1, y: 1 } };
  const page = {
    async evalJs(expression) {
      const step = JSON.parse(expression.split(')(').at(-1).split(',')[0]);
      log.push(step);
      const reply = overrides[step] || defaults[step] || 'OK';
      if (reply instanceof Error) throw reply;
      return typeof reply === 'string' ? { status: reply } : reply;
    },
    send(method, event) {
      assert.equal(method, 'Input.dispatchMouseEvent');
      log.push(event.type);
      if (overrides[event.type]) throw overrides[event.type];
    }, close() { log.push('close'); },
  };
  const deps = {
    connect: async () => ({ page }), readBinding: () => account, lock: () => () => log.push('release'),
    output: dir => dir, now: () => now, delay: async ms => { now += ms; },
    download: async (_, dir, ratio, click) => { await click(); return { dir, ratio }; },
  };
  return { log, run: (args = {}) => runFlow('generate_image', { target: 'chrome', prompt, ...args }, deps) };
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
    assert.deepEqual(tx.log.filter(s => s.startsWith('mouse')), ['mousePressed', 'mouseReleased', 'mouseMoved']);
    assert.equal(tx.log.filter(s => s === 'verify').length, 2);
    assert.ok(tx.log.includes('release'));
  }
});

test('lost click reply, timeout, failed generation and unavailable original keep the lock without retry', async () => {
  for (const [failure, expected] of [[{ mousePressed: new Error('private text') }, 'FLOW_ERROR'],
    [{ mouseReleased: new Error('private text') }, 'FLOW_ERROR'],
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

function downloadFixture(t, shared = false) {
  const dir = temporary(t);
  const browser = new EventEmitter();
  const calls = [];
  browser.send = (_, params) => calls.push(params);
  const page = { send: () => ({ frameTree: { frame: { id: 'current' } } }) };
  const guid = randomUUID();
  const start = (frameId = 'current') => browser.emit('Browser.downloadWillBegin', { guid, frameId });
  const end = (state, receivedBytes, filePath) => browser.emit('Browser.downloadProgress', { guid, state, receivedBytes, filePath });
  return { dir, calls, guid, start, end, run: click => downloadOriginal({ page, browser, shared }, dir, '1:1', click, Date.now() + 200) };
}

test('shared browser keeps its download destination and original file', { skip: process.platform !== 'win32' }, async t => {
  const f = downloadFixture(t, true);
  const source = join(f.dir, 'download.png');
  const bytes = png();
  const image = await f.run(() => {
    f.start();
    writeFileSync(source, bytes);
    f.end('completed', bytes.length, source);
  });
  assert.deepEqual(f.calls, [{ behavior: 'default', eventsEnabled: true }, { behavior: 'default', eventsEnabled: false }]);
  assert.deepEqual(readFileSync(source), readFileSync(image.path));
  const missing = downloadFixture(t, true);
  await assert.rejects(missing.run(() => {
    missing.start();
    missing.end('completed', bytes.length);
  }), /DOWNLOAD_PATH_UNKNOWN/);
});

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
