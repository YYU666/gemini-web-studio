import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import timers from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { FLOW_HOME } from '../../mcp/flow-browser.mjs';
import { execute } from '../../mcp/ego-round.mjs';
import { runFlow } from '../../mcp/flow.mjs';
import { png } from './png.mjs';

const home = process.argv[2];
assert.equal(FLOW_HOME, join(home, '.gemini-web-studio', 'flow'));
const marker = join(FLOW_HOME, 'ego-space.sha256'), lock = join(FLOW_HOME, 'generation.lock');
const email = 'mu@example.test', hash = createHash('sha256').update(email).digest('hex');
mkdirSync(FLOW_HOME, { recursive: true });
writeFileSync(join(FLOW_HOME, 'mu-ultra.sha256'), hash, { flag: 'wx' });
globalThis.fetch = globalThis.WebSocket = () => assert.fail('offline');
timers.setTimeout = async () => {};
syncBuiltinESMExports();

const node = (innerText = '', ariaLabel) => ({
  innerText, ariaLabel, isConnected: true, getClientRects: () => [{}], checkVisibility: () => true,
  closest: () => null, querySelector: () => null, querySelectorAll: () => [], contains: () => true,
  getBoundingClientRect: () => ({ x: 0, y: 0, width: 1, height: 1 }), click() {},
});

async function scenario(key) {
  let space, current, active, panel, creates = 0, uses = 0, visits = 0;
  const log = [], tabs = [];
  const count = action => log.filter(item => item === action).length;
  const header = node('', 'Google Account: mu (' + email + ')');
  header.click = () => { panel = true; log.push('panel'); };
  const close = { ...node('Close'), click() { panel = false; log.push('dismiss'); } };
  const info = { ...node('mu\n' + email + '\nUltra'), querySelectorAll: q =>
    ({ '.user-name': [node('mu')], '.user-email': [node(email)], '.account-badge': [node('Ultra')] })[q] || [] };
  const link = { ...node('Manage subscription'), href: 'https://accounts.google.com/AccountChooser?Email=' +
    email + '&continue=https%3A%2F%2Fone.google.com%2Fsettings' };
  const dialog = { ...node('Switch account\n' + email), closest: q => q === 'flow-account-panel' ? node() : null,
    querySelectorAll: q => ({ '.user-info-container': [info], a: [link], button: [close] })[q] || [] };
  const buttons = [header, node('add\nNew Project')];
  const flow = { readyState: 'complete', visibilityState: 'visible', body: { innerText: 'New project' }, elementFromPoint: () => ({}),
    hasFocus: () => active === 'p1', querySelector: () => null, querySelectorAll: q => {
      if (q === '[role=textbox][contenteditable=true]') return [{ ...node(), textContent: '' }];
      if (q.startsWith('[role=dialog]')) return panel ? [dialog] : [];
      if (q.startsWith('button,[role=button]')) return buttons;
      return q === 'flow-prompt-box' ? [node()] : [];
    } };
  const label = { ...node('Current plan'), childElementCount: 0 };
  const plan = key === 'bad-plan' ? 'Google AI Pro' : 'Google AI Ultra';
  label.parentElement = { ...node('Current plan\n' + plan), firstElementChild: label,
    lastElementChild: node(plan), childElementCount: 2 };
  const oneHeader = node('', header.ariaLabel);
  const hidden = { ...node(), getClientRects: () => [], checkVisibility: () => false };
  const one = { readyState: 'complete', querySelectorAll: q =>
    q === 'main div' ? [label] : q === 'iframe' ? [hidden] : q.startsWith('header ') ? [oneHeader] : [] };
  const env = { crypto, TextEncoder, Date, URL, MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }) };

  function page(label) {
    const proof = label !== 'p1';
    const tab = { label, openedBy: 'agent', targetId: 'target-' + label };
    tabs.push(tab);
    active = label;
    if (proof) log.push('open');
    const background = !proof && key.startsWith('ntp-');
    // Synthetic empty snapshot. The isolated R8 probe only saw about:blank.
    const slot = key === 'ntp-slot';
    const spa = !proof && ['ntp-spa', 'ntp-spa-labs'].includes(key);
    const proofFrames = proof && ['ntp-spa', 'ntp-spa-labs'].includes(key);
    const labs = !proof && ['ntp-labs', 'ntp-spa-labs'].includes(key);
    const newTab = !proof && (key === 'newtab' || background);
    let href = newTab ? 'chrome://new-tab-page/' : 'about:blank', loader = 'blank', enabled = false, navigatedIn, deferred;
    const queue = [], handles = new Map();
    const frame = () => ({ id: 'frame-' + label, url: newTab && !navigatedIn ? 'chrome://newtab/' : href, loaderId: loader });
    const home = labs ? 'https://labs.google/fx/tools/flow/' : 'https://flow.google.com/';
    const child = { id: 'backgroundImage', parentId: frame().id, loaderId: 'child', url: 'about:blank' };
    const childURL = ['ntp-other', 'ntp-labs'].includes(key) ? 'https://widget.invalid/hidden' :
      'chrome-untrusted://new-tab-page/custom_background_image?url=fixture';
    const context = () => ({ ...env, document: proof ? one : flow, location: new URL(href) });
    // First Page.enable can deliver the already committed, tool-initiated
    // navigation. Queue it at goto if Page events were enabled beforehand.
    function commit() {
      queue.push({ method: 'Page.frameStartedLoading', params: { frameId: frame().id } },
        { method: 'Page.frameNavigated', params: { frame: frame() } });
    }
    return {
      ...tab, spaceId: 42, url: () =>
        spa && href === home && current === 'status' ? home.slice(0, -1) : href, snapshot() {},
      events() {
        const events = queue.splice(0);
        if (deferred) { deferred(); deferred = undefined; }
        return events;
      },
      goto(url) {
        const fromNtp = background && !navigatedIn;
        navigatedIn = current;
        const initial = !proof && visits === 0;
        if (initial && key === 'redirect') commit(); // Delayed blank initialization.
        href = labs ? home : new URL(url).href;
        if (spa && current === 'generate_image') href = home.slice(0, -1);
        loader = 'loader-' + ++visits;
        if (proofFrames) {
          if (key === 'ntp-spa-labs') href += '?g1_landing_page=1';
          commit();
          queue.push({ method: 'Page.frameRequestedNavigation',
            params: { frameId: 'slot', url: 'https://accounts.google.com/widget' } });
        }
        if (enabled && key === 'startup') commit();
        if (initial && background) {
          log.push('goto');
          queue.push({ method: 'Page.frameStartedNavigating', params: { frameId: frame().id, url: href, loaderId: loader } },
            { method: 'Page.frameNavigated', params: { frame: { ...child, url: childURL } } });
          // Synthetic only. No reason sequence was observed in the field.
          const detach = reason => ({ method: 'Page.frameDetached', sessionId: 'fixture-session',
            params: { frameId: child.id, reason } });
          if (key === 'ntp-repeat') queue.push(detach('swap'));
          deferred = () => {
            commit();
            if (spa) {
              queue.push({ method: 'Page.navigatedWithinDocument', params: {
                frameId: frame().id, url: home, navigationType: 'historyApi' } });
            }
            log.push('land');
            if (key === 'ntp-detach' || slot || key === 'ntp-repeat') queue.push(detach('remove'));
            if (key === 'ntp-repeat') queue.push(detach('remove'));
          };
        } else if (fromNtp) {
          // Post-replay status creates another Space. Its placeholder also
          // needs an independent home commit, even on a direct landing.
          commit();
        } else if (initial && ['redirect', 'split', 'blank', 'newtab'].includes(key)) {
          const home = href;
          if (key === 'blank') { href = 'about:blank'; loader = 'blank'; }
          else loader = 'landing';
          queue.push({ method: 'Page.frameStartedNavigating', params: {
            frameId: frame().id, url: home, loaderId: 'landing' } });
          const land = () => {
            href = home;
            loader = 'landing';
            commit();
            log.push('land');
          };
          if (key === 'redirect') land();
          else deferred = land;
        }
      },
      close() {
        assert.ok(proof && tabs.at(-1) === tab);
        log.push('close');
        tabs.pop();
      },
      evaluate(fn, data) {
        if (fn.name === 'flowIdle') {
          if (key === 'switched') {
            if (count('idle')) header.ariaLabel = 'Google Account: other (other@example.test)';
            log.push('idle');
          }
          if (key === 'split' && current === 'open') {
            flow.readyState = count('idle') ? 'complete' : 'interactive';
            log.push('idle');
          }
          return runInNewContext('(' + fn + ')(data)', { ...context(), data });
        }
        const [action] = data;
        if (action === 'status') return runInNewContext('(' + fn + ')(data)', { ...context(), data });
        if (action === 'new') {
          assert.equal(active, 'p1');
          if (labs) assert.equal(href, spa ? home.slice(0, -1) : home);
          buttons[1].click = () => {
            href = 'https://flow.google.com/project/test';
            flow.body.innerText = 'Start creating or drop media';
            log.push('project');
          };
          return runInNewContext('(' + fn + ')(data)', { ...context(), data });
        }
        assert.equal(action, 'project');
        return runInNewContext('(' + fn + ')(data)', { ...context(), data });
      },
      async cdp(method, data) {
        if (method === 'Page.enable') {
          if (background && !enabled) {
            if (slot) queue.push({ method: 'Page.frameAttached', params: { frameId: child.id, parentFrameId: child.parentId } },
              { method: 'Page.frameStartedLoading', params: { frameId: child.id } });
            queue.push({ method: 'Page.frameRequestedNavigation', params: { frameId: child.id, url: childURL } });
            log.push('background');
          }
          if (!enabled && navigatedIn === current && key === 'startup') commit();
          enabled = true;
          return {};
        }
        if (method === 'Page.bringToFront') {
          assert.equal(label, 'p1');
          active = label;
          log.push('activate');
          return {};
        }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: frame(),
          ...(proofFrames && { childFrames: [
            { frame: { ...child, id: 'slot', url: '' }, childFrames: [
              { frame: { id: 'fonts', parentId: 'slot', url: 'https://fonts.gstatic.com/widget' } },
            ] },
            { frame: { ...child, id: 'bar', url: 'https://ogs.google.com/widget' } },
            { frame: { ...child, id: 'embedded', url: 'about:srcdoc' } },
          ] }),
          ...(spa && navigatedIn && { childFrames: [{ frame: { ...child, id: 'placeholder', url: '' } }] }),
          ...(background && !navigatedIn && { childFrames: [
            { frame: slot ? { ...child, url: '', loaderId: '9fe5c928-39e1-4ba0-9086-bfd090b0a15e' } :
              key === 'ntp-empty' ? { ...child, url: '', loaderId: '' } : child },
          ] }) } };
        if (method === 'Runtime.evaluate') {
          const objectId = label + '-handle';
          handles.set(objectId, {});
          return { result: { objectId } };
        }
        if (method === 'Runtime.releaseObject') { handles.delete(data.objectId); return {}; }
        assert.equal(method, 'Runtime.callFunctionOn');
        const object = handles.get(data.objectId);
        assert.ok(object);
        const args = data.arguments?.map(a => a.value) || [];
        const [action] = args;
        if (proof && args.length) {
          one.readyState = key === 'loading' && !count('read') ? 'interactive' : 'complete';
          log.push('read');
        }
        if (!proof && args.length && active !== label) return { result: { value: { status: 'MANUAL_REQUIRED' } } };
        if (!args.length || proof || ['account', 'verify', 'dismissAccount', 'confirmSubmit'].includes(action)) {
          if (action === 'confirmSubmit') log.push('hit');
          const value = await runInNewContext('(' + data.functionDeclaration + ').apply(object,args)',
            { ...context(), object, args });
          return { result: { value } };
        }
        if (action === 'submit') {
          log.push('locate');
          object.settings ??= { target: { ...node(), getBoundingClientRect: () => ({ x: 2, y: 3, width: 2, height: 2 }) },
            avatar: header, editor: node(), price: node(), href };
        }
        return { result: { value: { status: 'OK', credits: 0, quote: '0 credits', x: 3, y: 4, asset: 'fixture' } } };
      },
      mouse: { click() { assert.equal(active, 'p1'); log.push('click'); }, move() {} },
      async waitForEvent() { return { saveAs(file) { writeFileSync(file, png()); } }; },
    };
  }
  const api = {
    listTaskSpaces: () => space ? [{ name: space.name, ownership: 'agent', id: 42 }] : [],
    createTaskSpace(name) {
      creates++;
      const homePage = page('p1');
      return space = { name, ownership: 'agent', spaceId: 42, tabs: () => tabs, page: () => homePage,
        newPage: () => page('p2'), finish() { space = undefined; tabs.length = 0; log.push('finish'); } };
    },
    useTaskSpace() { uses++; return space; },
  };
  const backend = { ego: { cli: () => 'fixture', invoke(_, req) {
    // Lost finish transport leaves a real verified checkpoint for the next call.
    if (req.action === 'finish' && ['open', 'status'].includes(current) && !count('close')) throw Error('lost finish');
    return execute(api, structuredClone(req));
  } } };
  const call = action => {
    current = action;
    return runFlow(action, action === 'generate_image' ? { prompt: 'fixture', opId: key, outputDir: home } : {}, backend);
  };
  for (const action of ['open', 'status']) {
    const reply = await call(action);
    if (!reply.ok) {
      const retry = await call(action);
      console.log(JSON.stringify({ key, action, first: reply.status, stage: reply.stage, retry: retry.status,
        marker: existsSync(marker), lock: existsSync(lock), clicks: count('click'), diagnostic: reply.diagnostic }));
      if (key === 'switched') {
        assert.equal(reply.status, 'ACCOUNT_MISMATCH');
        assert.equal(retry.status, 'EGO_SPACE_UNVERIFIED');
        assert.ok(!existsSync(marker) && !existsSync(lock));
        assert.deepEqual(log, ['idle', 'idle']);
      }
      return { key, result: reply };
    }
    assert.ok(reply.ok && reply.identityMatched && !reply.planVerified && !reply.finished, JSON.stringify(reply));
    assert.match(readFileSync(marker, 'utf8'), /^[a-f0-9]{64}:[a-f0-9]{64}$/);
    if (action === 'open') log.push('checkpoint');
    assert.equal(count('open'), 0);
  }
  const result = await call('generate_image');
  const before = { creates, uses, tabs: tabs.length, panel: !!panel, checkpoint: existsSync(marker), lock: existsSync(lock) };
  const next = await call(key === 'bad-plan' ? 'status' : 'generate_image');
  const follow = result.ok ? await call('status') : next;
  console.log(JSON.stringify({ key, first: result.status, stage: result.stage, diagnostic: result.diagnostic, next: next.status,
    follow: follow.status, before, log }));
  return { key, result, next, follow, before, count, log };
}

const cases = [];
for (const key of ['ntp-spa', 'ntp-spa-labs', 'ntp-other', 'ntp-labs', 'ntp-repeat', 'ntp-slot', 'ntp-detach', 'ntp-empty', 'ntp-child', 'newtab', 'redirect', 'split', 'blank', 'startup', 'focus', 'loading', 'bad-plan']) cases.push(await scenario(key));
for (const { key, result, next, follow, before, count, log } of cases) {
  const bad = key === 'bad-plan';
  assert.equal(result.status, bad ? 'ULTRA_UNCONFIRMED' : 'COMPLETED');
  if (key.startsWith('ntp-')) assert.deepEqual(log.slice(0, 4), ['background', 'goto', 'land', 'checkpoint']);
  if (['redirect', 'split', 'blank', 'newtab'].includes(key) || key.startsWith('ntp-')) {
    assert.equal(count('land'), 1);
    assert.ok(log.indexOf('land') < log.indexOf('checkpoint') && log.indexOf('checkpoint') < log.indexOf('open'));
  }
  assert.equal(result.submitted, !bad);
  assert.equal(next.status, bad ? 'SIGNED_IN' : 'COMPLETED');
  assert.ok(follow.finished && follow.identityMatched && follow.status === 'SIGNED_IN');
  assert.deepEqual(before, { creates: 1, uses: bad ? 2 : 3, tabs: Number(bad), panel: false, checkpoint: bad, lock: false });
  assert.equal(count('click'), Number(!bad));
  assert.equal(count('project'), Number(!bad));
  assert.equal(count('hit'), Number(!bad));
  assert.equal(count('locate'), bad ? 0 : 2);
  assert.equal(count('read'), bad ? 1 : key === 'loading' ? 5 : 4);
  assert.equal(count('open'), 1);
  assert.equal(count('close'), 1);
  assert.ok(log.indexOf('read') < log.indexOf('activate') && log.indexOf('activate') < log.indexOf('dismiss'));
  assert.ok(log.lastIndexOf('activate') > log.indexOf('close'));
  assert.equal(count('dismiss'), bad ? 1 : 2);
}
assert.equal((await scenario('switched')).result.status, 'ACCOUNT_MISMATCH');
