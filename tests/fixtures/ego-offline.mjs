import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { submitDom } from './flow-submit-dom.mjs';
import { png } from './png.mjs';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
import { FLOW_HOME } from '../../mcp/flow-browser.mjs';
import { routeGemini } from '../../mcp/desktop.mjs';
import { runFlow } from '../../mcp/flow.mjs';
import { execute } from '../../mcp/ego-round.mjs';

const home = process.argv[2];
assert.equal(FLOW_HOME, join(home, '.gemini-web-studio', 'flow'));
const lock = join(FLOW_HOME, 'generation.lock');
mkdirSync(FLOW_HOME, { recursive: true });
writeFileSync(join(FLOW_HOME, 'mu-ultra.sha256'), createHash('sha256').update('mu@example.test').digest('hex'), { flag: 'wx' });
globalThis.fetch = globalThis.WebSocket = () => assert.fail('network forbidden');
timers.setTimeout = async () => {};
syncBuiltinESMExports();
const sleep = globalThis.setTimeout;
globalThis.setTimeout = fn => sleep(fn, 1);

const prompt = '中文"); throw Error("injection"); // $env:SECRET';
const log = [];
const spaces = new Map();
let scenario = '', sent = false;

// Keep the page's root frame distinct from the tab target and the other page.
const rootId = tab => 'root-' + tab.label;
const ogsFrame = tab => ({ id: 'child-' + tab.label, parentId: rootId(tab), url: 'https://ogs.google.com/widget/app' });

function navigateWidget(tab) {
  const frame = ogsFrame(tab);
  tab.events.push(
    { method: 'Page.frameStartedNavigating', params: { frameId: frame.id, url: frame.url } },
    { method: 'Page.frameStartedLoading', params: { frameId: frame.id } },
    { method: 'Page.frameNavigated', params: { frame } },
  );
}

function makeSpace(name) {
  const spaceId = spaces.size + 1;
  const tabs = [];
  let locations = 0, injected = false;
  const late = () => injected && scenario.startsWith('late-guard-') && scenario.slice('late-guard-'.length);
  const button = { ariaLabel: 'Start generation', isConnected: true, getClientRects: () => [{}], checkVisibility: () => true, closest: () => null,
    contains: hit => hit === button, getBoundingClientRect: () => ({ x: late() === 'moved' ? 5 : 4, y: 9, width: 2, height: 2 }) };
  const document = {
    body: {}, hasFocus: () => late() !== 'blur', visibilityState: 'visible',
    elementFromPoint: () => late() === 'covered' ? {} : button,
    querySelectorAll: q => (q === 'iframe' && late() === 'ogs') ||
      (q.includes('[role=alert]') && late() === 'alert') ? [button] : [],
  };
  const dom = submitDom({ button, header: { ...button, ariaLabel: 'Google Account: mu (mu@example.test)' },
    prompt, href: 'https://flow.google.com/project/new', document });
  // Inject at the first guard after either locate has returned coordinates
  // and drained its own event queue, but before the mouse gesture.
  function inspectTabs() {
    if (locations === (scenario.startsWith('late-') ? 2 : 1) && !injected) {
      injected = true;
      log.push('injected');
      if (scenario === 'project-switch' || scenario === 'late-project-switch') tabs[0].url = 'https://flow.google.com/project/other';
      if (scenario === 'flow-challenge' || scenario === 'late-flow-challenge') tabs[0].url = 'https://accounts.google.com/challenge';
      if (scenario === 'flow-pending' || scenario === 'late-flow-pending') tabs[0].events.push({ method: 'Page.frameStartedNavigating' });
      if (scenario === 'root-pending' || scenario === 'late-root-pending') tabs[0].events.push({ method: 'Page.frameScheduledNavigation', params: { frameId: rootId(tabs[0]), url: tabs[0].url } });
      const event = scenario.replace(/^late-/, '');
      if (event.startsWith('ogs')) tabs.forEach(navigateWidget);
      // A root event in the same batch must still block, even with an OGS URL.
      if (event === 'ogs-flow-root') tabs[0].events.push({
        method: 'Page.frameStartedNavigating', params: { frameId: rootId(tabs[0]), url: ogsFrame(tabs[0]).url },
      });
      if (event === 'ogs-root-commit') tabs[0].events.push({
        method: 'Page.frameNavigated', params: { frame: { id: rootId(tabs[0]), url: tabs[0].url } },
      });
      if (event === 'ogs-missing-id') tabs[0].events.push({
        method: 'Page.frameScheduledNavigation', params: { url: ogsFrame(tabs[0]).url },
      });
      if (scenario === 'extra-page') tabs.push({ label: 'p2', openedBy: 'agent', targetId: 'unknown' });
      if (scenario === 'tab-replaced') tabs[0].targetId = 'other';
    }
    return tabs;
  }
  function page(label) {
    const tab = { label, openedBy: 'agent', targetId: spaceId + ':' + label, url: 'about:blank', events: [] };
    tabs.push(tab);
    return {
      label, spaceId, targetId: tab.targetId, url: () => tab.url,
      goto(target) { tab.url = new URL(target).href; },
      snapshot: () => '',
      events() {
        if (!injected && ((scenario === 'history-chat' && label === 'p1') ||
            (scenario === 'history-proof' && label === 'p2') ||
            (scenario === 'history-project' && tab.url?.endsWith('/project/new')))) {
          injected = true;
          const frameId = rootId(tab);
          log.push('history');
          tab.events.push(
            { method: 'Page.frameNavigated', params: { frame: { id: frameId, url: tab.url, loaderId: 'loader' } } },
            { method: 'Page.frameScheduledNavigation', params: { frameId, url: 'https://accounts.google.com/challenge' } },
            { method: 'Page.navigatedWithinDocument', params: { frameId, url: tab.url, navigationType: 'historyApi' } },
          );
        }
        if (label === 'p1' && log.at(-1) === 'submit') {
          locations++;
          log.push('located');
        }
        return tab.events.splice(0);
      },
      close() { assert.equal(label, 'p2'); tabs.pop(); },
      keyboard: {
        press: key => log.push(key),
        insertText(text) { assert.ok(text.includes(prompt)); log.push('insert'); },
      },
      mouse: {
        click() {
          log.push('click');
          if (scenario === 'disconnect') throw Error('lost');
        },
        move() { log.push('move'); },
      },
      async waitForEvent(type) {
        log.push(type);
        return { saveAs(path) { log.push('saveAs'); writeFileSync(path, png()); } };
      },
      evaluate(fn, data) {
        if (fn.name === 'flowIdle' && data[1]) return runInNewContext('(' + fn + ')(data)', { document, data });
        if (fn.name === 'flowIdle') return scenario !== 'login';
        if (fn.name === 'flowUI') {
          const [action] = data;
          log.push(action);
          if (action === 'status') return { status: scenario === 'login' ? 'AUTH_REQUIRED' : 'SIGNED_IN',
            bound: true, identityMatched: true };
          if (action === 'new') {
            tab.url = 'https://flow.google.com/project/new';
            return { status: 'OK', existing: [] };
          }
          if (action === 'project') return { status: 'OK', project: 'new' };
          assert.fail(action);
        }
        if (fn.name === 'geminiIdentity') return 'OK';
        if (typeof fn === 'function') return data.includes(prompt);
        assert.ok(!fn.includes(prompt));
        if (fn.includes('return { status, href, title')) return { status: 'READY', href: tab.url, hasInput: true, currentModel: 'Neon High' };
        if (fn.includes('UNSENT_DRAFT')) return null;
        if (fn.includes('function toMd')) return sent ?
          { count: 1, text: '| A | B |\n|---|---|\n| 1 | 2 |', isGenerating: false } : { count: 0, text: '' };
        if (fn.includes('el.focus()')) return true;
        if (fn.includes('sendBtn.click()')) { sent = true; log.push('send'); return true; }
        if (fn.includes("return 'continued'")) return 'none';
        if (fn === 'location.href') return tab.url;
        assert.fail('unexpected evaluation');
      },
      cdp(method, params) {
        if (method === 'Page.getFrameTree') {
          const frameTree = { frame: { id: rootId(tab), loaderId: late() === 'reload' ? 'new' : 'loader', url: tab.url } };
          if (scenario.includes('ogs') && (!scenario.startsWith('late-guard-') || (late() && label === 'p1'))) {
            frameTree.childFrames = [{ frame: ogsFrame(tab) }];
          }
          return { frameTree };
        }
        if (method === 'DOM.setFileInputFiles') {
          assert.equal(label, 'p1');
          assert.equal(params.objectId, 'pinned');
          assert.equal(params.files.length, 3);
          assert.ok(params.files.every(f => existsSync(f) && !f.includes('private-name')));
          log.push('upload');
          return {};
        }
        if (params.functionDeclaration?.includes('this.reference?.ready')) {
          return { result: { objectId: 'pinned', subtype: 'node' } };
        }
        if (method === 'Runtime.evaluate') return { result: { objectId: 'test' } };
        if (!params.arguments) return {};
        assert.ok(!params.functionDeclaration.includes(prompt));
        // Inject during the last Gemini proof check, after text entry but before send.
        if (label === 'p2' && scenario.startsWith('ask-') && log.includes('insert') && !injected) {
          injected = true;
          log.push('injected');
          const other = 'https://gemini.google.com/app/other';
          if (scenario === 'ask-ogs') {
            navigateWidget(tab);
            navigateWidget(tabs[0]);
          }
          if (scenario === 'ask-one-root') tab.events.push({
            method: 'Page.frameScheduledNavigation', params: { frameId: rootId(tab), url: tab.url },
          });
          if (scenario === 'ask-chat-switch') tabs[0].url = other;
          if (scenario === 'ask-chat-pending') tabs[0].events.push({
            method: 'Page.frameStartedNavigating', params: { frameId: rootId(tabs[0]), url: other },
          });
        }
        if (label === 'p2') return { result: { value: scenario === 'badplan' ? 'ULTRA_UNCONFIRMED' : 'OK' } };
        const [action, state] = params.arguments.map(a => a.value);
        if (action === 'confirmSubmit' && !state.references) {
          const value = runInNewContext('(' + params.functionDeclaration + ').call(object,action,state)', {
            ...dom, action, state, crypto, TextEncoder, location: new URL(tab.url),
            getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
          });
          return Promise.resolve(value).then(value => ({ result: { value } }));
        }
        if (action === 'account' && scenario === 'account-ogs') {
          navigateWidget(tab);
          log.push('account-widget');
        }
        if (state.references) assert.ok(!JSON.stringify(state).includes(home) && !JSON.stringify(state).includes('private-name'));
        log.push(action);
        let value = { status: 'OK' };
        if (action === 'verify' && scenario === 'mismatch') value.status = 'ACCOUNT_MISMATCH';
        if (action === 'submit') {
          const changed = { 'account-replaced': 'ACCOUNT_UNCONFIRMED', 'settings-replaced': 'SETTINGS_UNVERIFIED',
            'prompt-change': 'INPUT_INCOMPLETE' }[scenario];
          if (injected && changed) return { result: { value: { status: changed } } };
          assert.equal(state.prompt, prompt);
          value = scenario === 'changed' ? { status: 'INPUT_INCOMPLETE' } : { ...value, x: 5, y: 10 };
        }
        if (action === 'submit' && injected && scenario === 'moved') value.x++;
        if (action === 'result') value = { ...value, asset: 'image', needsDetails: true, x: 2, y: 3 };
        return { result: { value } };
      },
    };
  }
  const p = page('p1');
  const task = {
    name, spaceId, ownership: 'agent', tabs: inspectTabs, page: () => p, newPage: () => { assert.notEqual(name, 'GWS-flow'); return page('p2'); },
    finish({ keep }) { assert.deepEqual(keep, []); log.push('finish'); spaces.delete(name); },
  };
  spaces.set(name, task);
  return task;
}
const api = {
  listTaskSpaces: () => [...spaces.values()].map(t => ({ name: t.name, id: t.spaceId, ownership: 'agent' })),
  createTaskSpace: makeSpace, useTaskSpace: key => spaces.get(key),
};
const backend = { connect: () => assert.fail('Chrome forbidden'), ego: { cli: () => 'fake', invoke: (_, request) => execute(api, structuredClone(request)) } };
const cfg = { chrome: { defaultModel: 'Neon High' }, localNotesDir: join(home, 'notes') };
const ask = () => routeGemini('ask', { target: 'ego', prompt, returnMode: 'full' }, cfg, backend);
scenario = 'badplan';
assert.equal((await ask()).status, 'ULTRA_UNCONFIRMED');
assert.deepEqual(log, []);
scenario = 'ask';
const reply = await ask();
assert.equal(reply.status, 'COMPLETED', JSON.stringify(reply));
assert.equal(reply.finished, true);
assert.match(readFileSync(reply.savedNotePath, 'utf8'), /\| 1 \| 2 \|/);
assert.deepEqual(log, ['insert', 'send', 'finish']);
for (const key of ['ask-ogs', 'ask-one-root', 'ask-chat-switch', 'ask-chat-pending']) {
  scenario = key;
  sent = false;
  log.length = 0;
  const result = await ask();
  if (key === 'ask-ogs') {
    assert.equal(result.status, 'COMPLETED', JSON.stringify(result));
    assert.ok(result.finished && result.submitted);
    assert.deepEqual(log, ['insert', 'injected', 'send', 'finish']);
  } else {
    assert.equal(result.status, 'PAGE_CHANGED', JSON.stringify(result));
    assert.equal(result.submission, 'not_sent', key);
    assert.equal(result.submitted, false, key);
    assert.deepEqual(log, ['insert', 'injected'], key);
  }
  console.log(JSON.stringify({ key, status: result.status, sent, submitted: result.submitted }));
}
const generate = (opId, target = 'ego') => runFlow('generate_image', { target, prompt, opId, outputDir: home }, backend);
if (process.platform === 'win32') {
  const historyCases = [];
  for (const key of ['history-chat', 'history-proof', 'history-project']) {
    scenario = key;
    spaces.delete('GWS-flow');
    log.length = 0;
    sent = false;
    const result = key === 'history-project' ? await generate(key) : await ask();
    historyCases.push([key, log.includes('history'), result.status, result.submitted,
      result.submission, log.filter(x => x === 'send' || x === 'click').length, existsSync(lock)]);
  }
  console.log(JSON.stringify({ historyCases }));
  for (const [key, ...actual] of historyCases)
    assert.deepEqual(actual, [true, 'PAGE_CHANGED', false, 'not_sent', 0, false], key);
  spaces.delete('GWS-flow');
  for (const [key, status] of [['login', 'AUTH_REQUIRED'], ['mismatch', 'ACCOUNT_MISMATCH'], ['changed', 'INPUT_INCOMPLETE']]) {
    spaces.delete('GWS-flow'); // Independent simulated desktop after a guarded refusal.
    scenario = key;
    log.length = 0;
    const result = await generate(key);
    assert.equal(result.status, status, JSON.stringify(result));
    assert.equal(result.submitted, false);
    assert.ok(!log.includes('click') && !log.includes('finish') && !existsSync(lock));
    if (key === 'changed') assert.equal(log.filter(x => x === 'check').length, 2);
  }
  const cases = [];
  for (const key of ['project-switch', 'flow-challenge', 'flow-pending', 'root-pending',
    'tab-replaced', 'extra-page', 'account-replaced', 'settings-replaced', 'prompt-change', 'moved',
    'late-project-switch', 'late-flow-challenge', 'late-flow-pending', 'late-root-pending',
    'ogs-flow-root', 'ogs-root-commit', 'ogs-missing-id',
    'late-ogs-flow-root', 'late-ogs-root-commit', 'late-ogs-missing-id']) {
    spaces.delete('GWS-flow'); // Independent simulated desktop after a guarded refusal.
    scenario = key;
    log.length = 0;
    const result = await generate(key);
    const sample = { key, injected: log.includes('injected'), status: result.status,
      locations: log.slice(0, log.indexOf('injected')).filter(x => x === 'located').length,
      mouse: log.filter(x => ['click', 'move'].includes(x)).length, submitted: result.submitted,
      submission: result.submission, lock: existsSync(lock) };
    cases.push(sample);
    console.log(JSON.stringify(sample));
  }
  for (const sample of cases) {
    assert.equal(sample.injected, true, sample.key);
    assert.equal(sample.locations, sample.key.startsWith('late-') ? 2 : 1, sample.key);
    assert.equal(sample.mouse, 0, sample.key);
    assert.notEqual(sample.status, 'FLOW_ERROR', sample.key);
    if (sample.key.includes('ogs')) assert.equal(sample.status, 'PAGE_CHANGED', sample.key);
    assert.equal(sample.submitted, false, sample.key);
    assert.equal(sample.submission, 'not_sent', sample.key);
    assert.equal(sample.lock, false, sample.key);
  }
  const guards = [];
  for (const guard of ['ogs', 'alert', 'reload', 'covered', 'moved', 'blur']) {
    spaces.delete('GWS-flow');
    scenario = 'late-guard-' + guard;
    log.length = 0;
    const result = await generate(scenario);
    const sample = { guard, locations: log.slice(0, log.indexOf('injected')).filter(x => x === 'located').length,
      gestures: log.filter(x => ['click', 'move'].includes(x)).length, status: result.status,
      submitted: result.submitted, submission: result.submission, lock: existsSync(lock) };
    guards.push(sample);
    console.log(JSON.stringify(sample));
  }
  for (const sample of guards) {
    assert.deepEqual([sample.locations, sample.gestures, sample.submitted, sample.submission, sample.lock],
      [2, 0, false, 'not_sent', false], sample.guard);
    assert.equal(sample.status, ['ogs', 'alert', 'reload'].includes(sample.guard) ? 'PAGE_CHANGED' : 'SUBMIT_CHANGED');
  }
  for (const key of ['ogs', 'late-ogs']) {
    spaces.delete('GWS-flow');
    scenario = key;
    log.length = 0;
    const result = await generate(key);
    assert.equal(result.status, 'COMPLETED', JSON.stringify(result));
    assert.equal(result.submission, 'confirmed');
    assert.ok(result.finished && result.submitted && !existsSync(lock));
    const order = log.filter(x => ['located', 'injected', 'click'].includes(x));
    assert.deepEqual(order, key === 'ogs' ? ['located', 'injected', 'located', 'click'] :
      ['located', 'located', 'injected', 'click']);
    console.log(JSON.stringify({ key, order, status: result.status, submitted: result.submitted }));
  }
  spaces.delete('GWS-flow');
  scenario = 'account-ogs';
  log.length = 0;
  const accountWidget = await generate('account-ogs');
  assert.equal(accountWidget.status, 'COMPLETED', JSON.stringify(accountWidget));
  assert.ok(accountWidget.finished && accountWidget.submitted && !existsSync(lock));
  assert.deepEqual(log.filter(x => ['account-widget', 'click'].includes(x)), ['account-widget', 'account-widget', 'click']);
  console.log(JSON.stringify({ key: scenario, accountChecks: 2, click: 1, status: accountWidget.status }));
  scenario = 'success';
  log.length = 0;
  const success = await generate('once');
  assert.equal(success.status, 'COMPLETED', JSON.stringify(success));
  assert.ok(success.finished && success.submitted && !existsSync(lock));
  assert.equal(log.filter(x => x === 'submit').length, 2);
  assert.equal(success.width, 512);
  assert.deepEqual(readFileSync(success.path), png());
  assert.deepEqual(await generate('once'), success);
  assert.equal(log.filter(x => x === 'click').length, 1);
  console.log(JSON.stringify({ key: 'normal', click: 1, submitted: success.submitted, status: success.status }));
  assert.ok(log.indexOf('details') < log.indexOf('original'));
  assert.deepEqual(log.slice(-4), ['download', 'original', 'saveAs', 'finish']);
  const referenceImages = [0,1,2].map(i => {
    const path = join(home, 'private-name-' + i + '.png');
    writeFileSync(path, png(i));
    return path;
  });
  const withImages = opId => runFlow('generate_image', { prompt, opId, outputDir: home, referenceImages }, backend);
  for (const key of ['late-root-pending', 'late-flow-pending', 'settings-replaced', 'account-replaced', 'success']) {
    spaces.delete('GWS-flow');
    scenario = key;
    log.length = 0;
    const result = await withImages('images-' + key);
    assert.equal(result.backend, 'ego-flow');
    assert.equal(result.submitted, key === 'success', JSON.stringify(result));
    assert.equal(log.filter(k => k === 'upload').length, 1, JSON.stringify(result));
    assert.ok(log.indexOf('upload') < log.indexOf('references') && log.indexOf('references') < log.lastIndexOf('verify'));
    assert.equal(log.filter(k => k === 'click').length, Number(key === 'success'));
    assert.equal(existsSync(lock), false);
    if (key === 'success') assert.equal(result.finished, true);
    console.log(JSON.stringify({ references: 3, key, status: result.status, submitted: result.submitted }));
  }
  scenario = 'disconnect';
  log.length = 0;
  const unknown = await generate('lost');
  assert.equal(unknown.submission, 'unknown');
  assert.equal(unknown.submitted, true);
  assert.deepEqual(await generate('lost'), unknown);
  assert.ok(existsSync(lock));
  assert.ok(!readFileSync(lock, 'utf8').includes(prompt));
  assert.equal((await generate('different', 'chrome')).status, 'PRIOR_ATTEMPT_UNRESOLVED');
  assert.equal((await generate('again')).status, 'PRIOR_ATTEMPT_UNRESOLVED');
  assert.equal(log.filter(x => x === 'click').length, 1);
  console.log(JSON.stringify({ key: 'lost', click: 1, submitted: unknown.submitted, submission: unknown.submission, lock: existsSync(lock) }));
}
console.log('offline passed', process.platform);
