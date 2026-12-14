import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

// As in the proof fixture, isolate FLOW_HOME before importing the real round.
const home = fs.mkdtempSync(join(tmpdir(), 'gws-landing-'));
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
const marker = join(FLOW_HOME, 'ego-space.sha256');
const lock = join(FLOW_HOME, 'generation.lock');
fs.mkdirSync(FLOW_HOME, { recursive: true });
fs.writeFileSync(join(FLOW_HOME, 'mu-ultra.sha256'), 'a'.repeat(64), { flag: 'wx' });
const url = 'https://flow.google.com/';
const external = 'https://private-origin.test/?token=private-token';
const frame = { id: 'private-root', loaderId: 'private-loader', url };
const event = (name, params) => ({ method: 'Page.' + name, params });
const commit = fields => event('frameNavigated', { frame: { ...frame, ...fields } });
const trip = () => [commit({ url: external, loaderId: 'private-away' }), commit()];
const pending = () => [
  event('frameScheduledNavigation', { frameId: frame.id, url: external }),
  event('navigatedWithinDocument', { frameId: frame.id, url, navigationType: 'historyApi' }),
];

// Model one task across rounds. A final clean frame tree must not erase the
// intervening root events. Log marker publication even if a later failure clears it.
function fixture(t) {
  const log = [], queue = [];
  const tab = { label: 'p1', targetId: 'private-target', openedBy: 'agent' };
  const f = { log, queue, tabs: [tab], frame: { ...frame, url: 'about:blank' } };
  const rename = fs.renameSync;
  const spy = t.mock.method(fs, 'renameSync', (src, dst) => {
    rename(src, dst);
    if (dst === marker) log.push('publish');
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(marker, { force: true });
  });
  const page = {
    ...tab, spaceId: 42,
    goto(href) {
      log.push('goto');
      f.frame.url = new URL(href).href;
      f.onGoto?.();
    },
    url: () => f.frame.url, snapshot() {},
    events() {
      const batch = queue.splice(0);
      f.onDrain?.();
      return batch;
    },
    cdp(method) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...f.frame } } };
      if (method !== 'Page.enable') log.push(method);
      return {};
    },
    evaluate(fn, [action] = []) {
      if (fn.name === 'flowIdle') {
        f.onIdle?.();
        return true;
      }
      log.push(action);
      f.onStatus?.();
      return { status: 'SIGNED_IN', bound: true, identityMatched: true };
    },
    mouse: { click: () => log.push('click') }, close: () => log.push('close'),
  };
  f.page = page;
  const task = { name: 'GWS-flow', ownership: 'agent', spaceId: 42, page: () => page,
    tabs: () => f.tabs.map(item => ({ ...item })), finish() { log.push('finish'); f.exists = false; },
    newPage: () => log.push('proof') };
  f.task = task;
  const api = {
    listTaskSpaces: () => f.exists ? [{ name: task.name, ownership: task.ownership, id: 42 }] : [],
    createTaskSpace() { log.push('create'); f.exists = true; return task; },
    useTaskSpace() { log.push('use'); return task; },
  };
  // Seed a verified home without the host's separate finish round.
  f.seed = async () => {
    const opened = await execute(api, { site: 'flow', name: task.name, action: 'open', args: {} });
    assert.ok(opened.result.ok && opened.idle && log.includes('publish'));
    log.length = 0;
    return fs.readFileSync(marker, 'utf8');
  };
  const backend = { ego: { cli: () => 'offline', invoke: (_, request) => execute(api, request) } };
  f.call = (action = 'open') => runFlow(action, action === 'generate_image' ?
    { prompt: 'private-prompt', outputDir: home } : {}, backend);
  return f;
}

function refused(reply, statuses) {
  assert.ok(statuses.includes(reply.status), reply.status);
  assert.equal(reply.ok, false);
  assert.equal(reply.submitted, false);
  assert.equal(reply.retryAutomatically, false);
  assert.doesNotMatch(JSON.stringify(reply), /private-|spaceId|targetId|loaderId|frameId|ego-space\.sha256|gws-landing-|a{64}/);
  assert.equal(fs.existsSync(lock), false);
}

const wallpaper = 'chrome-untrusted://new-tab-page/custom_background_image?url=private-wallpaper';
const background = { id: 'backgroundImage', parentId: frame.id, url: wallpaper, loaderId: 'paint' };
const requestBackground = event('frameRequestedNavigation', { frameId: background.id, url: wallpaper });
const commitBackground = event('frameNavigated', { frame: background });

function withBackground(t, initial = background, nested = []) {
  const f = fixture(t);
  f.frame.url = 'chrome://new-tab-page/';
  f.frame.loaderId = 'old';
  const cdp = f.page.cdp;
  let first = true;
  f.page.cdp = method => {
    const result = cdp(method);
    if (first && result.frameTree) {
      result.frameTree.childFrames = [{ frame: { ...initial }, childFrames: nested }];
      first = false;
    }
    return result;
  };
  return f;
}

const bar = 'chrome-untrusted://new-tab-page/one-google-bar?paramsencoded=';
for (const [name, initial, target] of [
  ['uncommitted child', '', wallpaper],
  ['blank document', 'about:blank', bar],
  ['native background', 'chrome-untrusted://new-tab-page/background_image?ts=123', wallpaper],
  ['One Google Bar', bar, bar],
]) test('R6 verifies the NTP tree and the subsequent child destination for ' + name, async t => {
  const f = withBackground(t, { ...background, url: initial, loaderId: initial ? 'paint' : '' });
  f.queue.push(event('frameRequestedNavigation', { frameId: background.id, url: target }));
  f.onGoto = () => {
    Object.assign(f.frame, frame);
    f.queue.push(event('frameNavigated', { frame: { ...background, url: target } }), commit());
  };
  const result = await f.call();
  assert.ok(result.ok && result.identityMatched && result.finished, JSON.stringify(result));
  assert.deepEqual(f.log, ['create', 'goto', 'status', 'publish', 'use', 'finish']);
});

for (const [name, change, frameKind, allowTree] of [
  ['unreachable background', { unreachableUrl: external }, 'unreachable'],
  ['unreachable placeholder', { url: '', unreachableUrl: external }, 'unreachable'],
  ['unreachable error document', { url: 'chrome-error://chromewebdata/' }, 'unreachable'],
  ['unknown native path', { url: 'chrome-untrusted://new-tab-page/private-probe' }, 'other_internal'],
  ['path traversal', { url: 'chrome-untrusted://new-tab-page/../background_image' }, 'other_internal'],
  ['lookalike suffix', { url: 'chrome-untrusted://new-tab-page/background_image.html' }, 'other_internal'],
  ['fragment', { urlFragment: '#private-probe' }, 'fragment'],
  ['another WebUI', { url: 'chrome-untrusted://ntp-microsoft-auth/' }, 'other_internal'],
  ['srcdoc', { url: 'about:srcdoc' }, 'about_srcdoc'],
  ['third-party', { url: external }, 'other_origin'],
  ['missing', { url: undefined }, 'missing'],
  ['empty on loaded child', { url: '' }, 'empty', true],
  ['empty without loader field', { url: '', loaderId: undefined }, 'empty'],
]) for (const via of ['tree', 'event']) test('R6 classifies ' + name + ' from the ' + via, async t => {
  const child = { ...background, ...change };
  const f = withBackground(t, via === 'tree' ? child : { ...background, url: '', loaderId: '' });
  // R8 permits the tree shape only. An actual empty commit still fails below.
  if (via === 'tree' && allowTree) {
    f.onGoto = () => { Object.assign(f.frame, frame); f.queue.push(commit()); };
    const result = await f.call();
    assert.ok(result.ok && result.identityMatched && result.finished, JSON.stringify(result));
    assert.deepEqual(f.log, ['create', 'goto', 'status', 'publish', 'use', 'finish']);
    return;
  }
  if (via === 'event') f.queue.push(event('frameNavigated', { frame: child }));
  const result = await f.call();
  refused(result, ['PAGE_CHANGED']);
  assert.deepEqual(result.diagnostic, { reason: 'FRAME_DESTINATION', phase: 'bootstrap', frame: 'child',
    frameKind, ...(via === 'event' && { event: 'Page.frameNavigated' }) });
  assert.deepEqual(f.log, ['create']);
  assert.ok(!fs.existsSync(marker));
});

// Only the about:blank control matches the five R8 isolated child samples.
// Empty URLs, event schedules, opaque loader values and landing are simulated.
const slot = { ...background, url: '' };
const attached = event('frameAttached', { frameId: slot.id, parentFrameId: frame.id });
const loading = event('frameStartedLoading', { frameId: slot.id });
const removed = event('frameDetached', { frameId: slot.id, reason: 'remove' });
for (const [name, initial, before, ok] of [
  ['ordinary blank leaf', { ...slot, url: 'about:blank' }, [], true],
  ['slot resolved by a native commit', slot, [requestBackground, commitBackground], true],
  ['slot removed without any commit', { ...slot, loaderId: '' }, [removed], false],
]) test('R8 stable home snapshots without a root event after ' + name, async t => {
  const f = withBackground(t, initial);
  f.queue.push(...before);
  f.onGoto = () => Object.assign(f.frame, frame);
  const result = await f.call();
  if (ok) {
    assert.ok(result.ok && result.identityMatched && result.finished, JSON.stringify(result));
    assert.deepEqual(f.log, ['create', 'goto', 'status', 'publish', 'use', 'finish']);
  } else {
    refused(result, ['PAGE_CHANGED']);
    assert.equal(result.diagnostic.reason, 'INITIAL_UNSTABLE');
    assert.deepEqual(f.log, ['create', 'goto']);
  }
});

for (const [name, initial, batches] of [
  ['about_blank control', { ...background, url: 'about:blank' }, [[commit()]]],
  ['opaque loader without child commit', slot, [[commit()]]],
  ['hex loader in one batch', { ...slot, loaderId: 'FE23'.repeat(8) },
    [[attached, loading, requestBackground, commitBackground, removed, commit()]]],
  ['UUID loader in separate batches', { ...slot, loaderId: '8a5e5aaf-3b53-4cb4-bd8f-e98f1c7c1a91' },
    [[attached, loading], [requestBackground], [commitBackground, commit()], [removed]]],
]) test('R8 outgoing leaf with ' + name, async t => {
  const f = withBackground(t, initial);
  f.onGoto = () => {
    Object.assign(f.frame, frame);
    f.queue.push(...batches.shift());
    f.onDrain = () => f.queue.push(...(batches.shift() ?? []));
  };
  const result = await f.call();
  assert.ok(result.ok && result.finished && result.identityMatched, JSON.stringify(result));
  assert.equal(batches.length, 0);
  assert.deepEqual(f.log, ['create', 'goto', 'status', 'publish', 'use', 'finish']);
});

for (const loaderId of [null, false, 1, [], {}, '  ']) test('R8 rejects malformed slot loader ' +
  JSON.stringify(loaderId), async t => {
  const f = withBackground(t, { ...slot, loaderId });
  const result = await f.call();
  refused(result, ['PAGE_CHANGED']);
  assert.equal(result.diagnostic.frameKind, 'empty');
  assert.deepEqual(f.log, ['create']);
});

for (const [name, events] of [
  ['empty commit with a loader', [commit(slot)]],
  ['foreign request', [event('frameRequestedNavigation', { frameId: slot.id, url: external })]],
  ['subtree before commit', [requestBackground, event('frameAttached', { frameId: 'nested', parentFrameId: slot.id })]],
  ['revived slot', [removed, attached]],
  ['revived after landing', [commit(), attached]],
]) test('R8 slot never authorizes ' + name, async t => {
  const f = withBackground(t, slot);
  f.onGoto = () => { Object.assign(f.frame, frame); f.queue.push(...events); };
  const result = await f.call();
  refused(result, ['PAGE_CHANGED']);
  assert.equal(result.diagnostic.event, events.at(-1).method);
  assert.deepEqual(f.log, ['create', 'goto']);
});

for (const [at, location] of ['non-NTP entry', 'first Flow tree', 'later Flow tree', 'pinned Flow tree'].entries()) {
  test('R8 refuses empty child outside outgoing NTP on ' + location, async t => {
    const f = at === 0 ? fixture(t) : withBackground(t);
    const cdp = f.page.cdp;
    let landing = 0;
    f.page.cdp = method => {
      const result = cdp(method);
      if (result.frameTree && (at === 0 || (f.frame.url === url && ++landing === at))) {
        result.frameTree.childFrames = [{ frame: { ...slot, id: 'fresh' } }];
      }
      return result;
    };
    f.onGoto = () => { Object.assign(f.frame, frame); f.queue.push(commit()); };
    const result = await f.call();
    refused(result, ['PAGE_CHANGED']);
    assert.equal(result.diagnostic.frameKind, 'empty');
    assert.deepEqual(f.log, at === 0 ? ['create'] : ['create', 'goto']);
  });
}

for (const method of ['frameRequestedNavigation', 'frameNavigated']) {
  test('R6 an empty snapshot cannot authorize an empty ' + method, async t => {
    const empty = { ...background, url: '', loaderId: '' };
    const f = withBackground(t, empty);
    f.queue.push(event(method, method === 'frameNavigated' ? { frame: empty } : { frameId: empty.id, url: '' }));
    const result = await f.call();
    refused(result, ['PAGE_CHANGED']);
    assert.deepEqual(result.diagnostic, { reason: 'FRAME_DESTINATION', phase: 'bootstrap', frame: 'child',
      frameKind: 'empty', event: 'Page.' + method });
    assert.deepEqual(f.log, ['create']);
  });
}

test('R6 rejects a nested foreign child even under the native One Google Bar', async t => {
  const f = withBackground(t, { ...background, url: bar }, [
    { frame: { id: 'private-nested', parentId: background.id, url: external } },
  ]);
  const result = await f.call();
  refused(result, ['PAGE_CHANGED']);
  assert.equal(result.diagnostic.frameKind, 'other_origin');
  assert.deepEqual(f.log, ['create']);
});

test('R6 an uncommitted slot cannot parent another frame before its own commit', async t => {
  const f = withBackground(t, { ...background, url: '', loaderId: '' });
  f.queue.push(requestBackground, event('frameAttached', { frameId: 'private-nested', parentFrameId: background.id }));
  refused(await f.call(), ['PAGE_CHANGED']);
  assert.deepEqual(f.log, ['create']);
});

for (const attached of [false, true]) test('R6 a later NTP tree and queued request, attached=' + attached, async t => {
  const f = withBackground(t);
  const cdp = f.page.cdp;
  f.onDrain = () => {
    f.onDrain = undefined;
    const late = { ...background, id: 'private-late', url: bar };
    f.page.cdp = method => {
      const result = cdp(method);
      if (result.frameTree && f.frame.url !== url) result.frameTree.childFrames = [{ frame: late }];
      return result;
    };
    if (attached) f.queue.push(event('frameAttached', { frameId: late.id, parentFrameId: frame.id }));
    f.queue.push(event('frameRequestedNavigation', { frameId: late.id, url: bar }));
  };
  f.onGoto = () => { Object.assign(f.frame, frame); f.queue.push(commit()); };
  const result = await f.call();
  if (attached) {
    assert.ok(result.ok && result.finished);
    assert.deepEqual(f.log, ['create', 'goto', 'status', 'publish', 'use', 'finish']);
  } else {
    refused(result, ['PAGE_CHANGED']);
    assert.equal(result.diagnostic.reason, 'FRAME_UNKNOWN');
    assert.deepEqual(f.log, ['create']);
  }
});

for (const timing of ['entry', 'same batch', 'split batches', 'outgoing snapshot']) {
  test('R5 preserves the first snapshot child until home commit, ' + timing, async t => {
    const f = withBackground(t);
    if (timing === 'entry') f.queue.push(requestBackground, commitBackground);
    f.onGoto = () => {
      const outgoing = timing === 'outgoing snapshot';
      Object.assign(f.frame, outgoing ? { url: 'chrome://newtab/' } : frame);
      f.queue.push(event('frameStartedNavigating', { frameId: frame.id, url, loaderId: frame.loaderId }));
      if (timing !== 'entry') f.queue.push(requestBackground);
      const land = () => {
        Object.assign(f.frame, frame);
        if (timing !== 'entry') f.queue.push(commitBackground);
        f.queue.push(commit(), event('frameAttached', { frameId: 'widget', parentFrameId: frame.id }),
          event('frameRequestedNavigation', { frameId: 'widget', url: 'https://ogs.google.com/widget' }));
      };
      if (outgoing || timing === 'split batches') f.onDrain = () => { f.onDrain = undefined; land(); };
      else land();
    };
    const result = await f.call();
    assert.ok(result.ok && result.identityMatched && result.finished, JSON.stringify(result));
    assert.deepEqual(f.log, ['create', 'goto', 'status', 'publish', 'use', 'finish']);
  });
}

for (const [name, events] of [
  ['same child after home', [commit(), requestBackground]],
  ['reused identifier after home', [commit(), event('frameAttached',
    { frameId: background.id, parentFrameId: frame.id }), requestBackground]],
  ['foreign root trip hidden by a valid background', [requestBackground, ...trip()]],
  ['scheduled root behind a completed background', [commit(), ...pending(), commitBackground]],
  ['conflicting parent', [event('frameRequestedNavigation', { ...requestBackground.params, parentFrameId: 'wrong' }), commit()]],
  ['detached background', [event('frameDetached', { frameId: background.id }), requestBackground, commit()]],
  ['lookalike new-tab destination', [event('frameRequestedNavigation',
    { frameId: background.id, url: 'chrome-untrusted://new-tab-page.private-host/' }), commit()]],
]) test('R5 rejects ' + name, async t => {
  const f = withBackground(t);
  f.onGoto = () => { Object.assign(f.frame, frame); f.queue.push(...events); };
  const result = await f.call();
  refused(result, ['PAGE_CHANGED']);
  assert.deepEqual(f.log, ['create', 'goto']);
  assert.ok(!fs.existsSync(marker));
});

for (const [name, afterCommit] of [
  ['a later Flow tree cannot authorize an earlier request', [event('frameRequestedNavigation',
    { frameId: background.id, url: 'https://ogs.google.com/widget' })]],
  ['a stale frame cannot reattach itself by navigating', [event('frameNavigated',
    { frame: { ...background, url: 'https://ogs.google.com/widget' } })]],
  ['a second home commit also retires the child', [event('frameAttached',
    { frameId: background.id, parentFrameId: frame.id }), commit(), event('frameRequestedNavigation',
    { frameId: background.id, url: 'https://ogs.google.com/widget' })]],
]) test('R5 ' + name, async t => {
  const f = withBackground(t);
  const cdp = f.page.cdp;
  f.onGoto = () => {
    Object.assign(f.frame, frame);
    f.queue.push(commit(), ...afterCommit);
    f.page.cdp = method => {
      const result = cdp(method);
      if (result.frameTree) result.frameTree.childFrames = [{ frame: { ...background, url: 'https://ogs.google.com/widget' } }];
      return result;
    };
  };
  refused(await f.call(), ['PAGE_CHANGED']);
  assert.deepEqual(f.log, ['create', 'goto']);
  assert.ok(!fs.existsSync(marker));
});

for (const [rootURL, pageURL] of [
  ['chrome://newtab/', 'chrome://new-tab-page/'], ['chrome://new-tab-page/', 'chrome://newtab/'],
  ['https://flow.google.com', url], [url, 'https://flow.google.com'],
]) test('R4 accepts stable literal aliases for ' + rootURL, async t => {
  const f = fixture(t);
  f.frame.url = rootURL;
  f.page.url = () => f.log.includes('goto') ? f.frame.url : pageURL;
  const result = await f.call();
  assert.ok(result.ok && result.finished && result.identityMatched);
  assert.deepEqual(f.log, ['create', 'goto', 'status', 'publish', 'use', 'finish']);
});

for (const [name, inject] of [
  ['unverified internal page', f => { f.frame.url = 'ego://newtab/'; }],
  ['unreachable document', f => { f.frame.unreachableUrl = external; }],
  ['same root without commit', f => { f.onDrain = () => { f.frame.url = 'chrome://newtab/'; }; }],
  ['same URL loader change', f => { f.onDrain = () => { f.frame.loaderId = 'replaced'; }; }],
  ['different root between reads', f => { f.onDrain = () => { f.frame.id = 'replacement'; }; }],
  ['foreign trip between reads', f => { f.onDrain = () => f.queue.push(...trip()); }],
  ['conflicting pending loader', f => {
    for (const loaderId of ['other', f.frame.loaderId]) f.queue.push(event('frameStartedNavigating',
      { frameId: f.frame.id, loaderId, url: f.frame.url }));
    f.queue.push(commit(f.frame));
  }],
  ['foreign document on a claimed child', f => {
    f.queue.push(event('frameStartedNavigating', { frameId: 'unknown', url: external }));
  }],
]) test('R4 refuses ' + name + ' before the initial goto', async t => {
  const f = fixture(t);
  inject(f);
  const result = await f.call();
  refused(result, ['PAGE_CHANGED']);
  assert.deepEqual(f.log, ['create']);
  assert.ok(!fs.existsSync(marker));
});

for (const [name, inject] of [
  ['foreign commit between blank and home', f => f.queue.push(commit({ url: 'about:blank', loaderId: 'blank' }), ...trip())],
  ['foreign navigation request before a clean home commit', f => f.queue.push(
    event('frameStartedNavigating', { frameId: frame.id, url: external }), commit())],
  ['project instead of home', f => { f.frame.url = url + 'project/private-project'; }],
  ['home with a query', f => { f.frame.url = url + '?email=private-user'; }],
  ['same label with a replaced target', f => { f.tabs[0].targetId = 'replacement'; }],
  ['unexpected second agent page', f => f.tabs.push({ ...f.tabs[0], label: 'p2', targetId: 'second' })],
  ['pending root redirect after home commit', f => f.queue.push(commit(), ...pending())],
]) {
  test('fresh Flow rejects ' + name + ' without publishing a checkpoint', async t => {
    const f = fixture(t);
    f.onGoto = () => inject(f);
    const first = await f.call();
    refused(first, ['PAGE_CHANGED', 'EGO_PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']);
    assert.equal(fs.existsSync(marker), false);
    // Simulate a subsequently clean, signed-in page in the same Space.
    f.frame = { ...frame };
    f.tabs.length = 1;
    f.tabs[0].targetId = 'private-target';
    f.queue.length = 0;
    f.onGoto = undefined;
    for (const action of ['open', 'status', 'open']) refused(await f.call(action), ['EGO_SPACE_UNVERIFIED']);
    assert.deepEqual(f.log, ['create', 'goto']);
    t.diagnostic(JSON.stringify({ first: first.status, stage: first.stage, retriesBlocked: 3, trace: f.log }));
  });
}

for (const [name, events] of [['foreign trip', trip], ['pending root redirect', pending]]) {
  for (const resume of [false, true]) {
    test('Flow rejects ' + name + ' during ' + (resume ? 'verifyIdle' : 'initial idle check'), async t => {
      const f = fixture(t);
      const checkpoint = resume && await f.seed();
      f.onIdle = () => { f.onIdle = undefined; f.log.push('inject'); f.queue.push(...events()); };
      const reply = await f.call();
      refused(reply, ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']);
      assert.deepEqual(f.log, [...(resume ? ['use'] : ['create', 'goto']), 'inject']);
      if (fs.existsSync(marker)) assert.equal(fs.readFileSync(marker, 'utf8'), checkpoint);
      t.diagnostic(JSON.stringify({ status: reply.status, trace: f.log }));
    });
  }
}

for (const [name, change] of [
  ['target replaced', f => { f.tabs[0].targetId = 'replacement'; }],
  ['user tab inserted', f => f.tabs.push({ targetId: 'extra', label: 'p2', openedBy: 'user' })],
]) {
  test('Flow rejects ' + name + ' after idle event drain before marker publication', async t => {
    const f = fixture(t);
    f.onIdle = () => {
      f.onDrain = () => { f.onDrain = undefined; f.log.push('inject'); change(f); };
    };
    const reply = await f.call();
    refused(reply, ['EGO_PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']);
    assert.deepEqual(f.log, ['create', 'goto', 'inject']);
    assert.equal(fs.existsSync(marker), false);
  });
}

test('Flow never claims an existing clean unmarked Space, even for a bound generation', async t => {
  const f = fixture(t);
  f.exists = true;
  f.frame = { ...frame };
  for (const action of ['open', 'status', 'generate_image']) refused(await f.call(action), ['EGO_SPACE_UNVERIFIED']);
  assert.deepEqual(f.log, []);
  assert.equal(fs.existsSync(marker), false);
});

for (const status of ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']) {
  test('Flow keeps exception details out of public ' + status + ' replies', async t => {
    const f = fixture(t);
    const fail = () => { throw Object.assign(Error('private-message'), {
      status, url: external, frame, targetId: 'private-target', path: home,
    }); };
    if (status === 'PAGE_CHANGED') f.page.goto = fail;
    else {
      await f.seed();
      f.onIdle = fail;
    }
    refused(await f.call(), [status]);
    assert.deepEqual(f.log, status === 'PAGE_CHANGED' ? ['create'] : ['use']);
  });
}

for (const action of ['open', 'generate_image']) {
  test('Flow invalidates trust on a foreign trip during the first status read of ' + action, async t => {
    const f = fixture(t);
    f.onStatus = () => f.queue.push(...trip());
    const reply = await f.call(action);
    refused(reply, ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']);
    assert.equal(fs.existsSync(marker), false);
    refused(await f.call(), ['EGO_SPACE_UNVERIFIED']);
    assert.deepEqual(f.log.filter(item => item !== 'publish'), ['create', 'goto', 'status']);
    assert.equal(f.log.at(-1), 'status');
    t.diagnostic(JSON.stringify({ status: reply.status, trace: f.log }));
  });
}

for (const [name, frameId, reason] of [
  ['unknown', 'unknown', 'FRAME_UNKNOWN'], ['missing', undefined, 'FRAME_INVALID'],
  ['conflicting', 'unknown', 'FRAME_CONFLICT'],
]) test('reject ' + name + ' frame before the matching home commit', async t => {
  const f = fixture(t);
  const request = event('frameStartedNavigating', { frameId, url: external });
  if (name === 'conflicting') request.frameId = frame.id;
  f.onGoto = () => f.queue.push(request, commit());
  const reply = await f.call();
  refused(reply, ['PAGE_CHANGED']);
  assert.equal(reply.diagnostic.reason, reason);
  assert.deepEqual(f.log, ['create', 'goto']);
  assert.ok(!fs.existsSync(marker));
});

for (const [name, inject] of [
  ['loader changed', f => { f.frame.loaderId = 'private-other'; }],
  ['root pending', f => f.queue.push(...pending())],
  ['foreign trip', f => f.queue.push(...trip())],
  ['root pending and read timeout', f => {
    f.queue.push(...pending());
    f.onStatus = () => { throw Object.assign(Error(), { status: 'TIMEOUT' }); };
  }],
]) for (const resume of [false, true]) {
  test('reject ' + name + ' after ' + (resume ? 'resume' : 'initial') + ' idle drain', async t => {
    const f = fixture(t);
    const previous = resume && await f.seed();
    f.onIdle = () => {
      f.onIdle = undefined;
      f.onDrain = () => { f.onDrain = undefined; f.log.push('inject'); inject(f); };
    };
    const reply = await f.call();
    refused(reply, ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']);
    assert.deepEqual(f.log, resume ? ['use', 'inject'] : ['create', 'goto', 'inject']);
    if (fs.existsSync(marker)) assert.equal(fs.readFileSync(marker, 'utf8'), previous);
  });
}

test('a known widget can load while the new owned home is committing', async t => {
  const f = fixture(t);
  f.onGoto = () => f.queue.push(event('frameAttached', { frameId: 'widget', parentFrameId: frame.id }),
    event('frameStartedNavigating', { frameId: 'widget', url: 'https://ogs.google.com/widget' }), commit());
  const reply = await f.call();
  assert.ok(reply.ok && reply.finished);
  assert.deepEqual(f.log, ['create', 'goto', 'status', 'publish', 'use', 'finish']);
});

test('pending navigation hidden by a first-read timeout invalidates the checkpoint', async t => {
  const f = fixture(t);
  f.onStatus = () => {
    f.queue.push(...pending());
    throw Object.assign(Error('private-details'), { status: 'TIMEOUT' });
  };
  const result = await f.call();
  refused(result, ['PAGE_CHANGED']);
  assert.equal(result.diagnostic.reason, 'NAVIGATION_PENDING');
  assert.ok(!fs.existsSync(marker));
  refused(await f.call(), ['EGO_SPACE_UNVERIFIED']);
});

test('recheck the root after publication before allowing finish', async t => {
  const f = fixture(t);
  const tabs = f.task.tabs;
  f.task.tabs = () => {
    if (f.log.at(-1) === 'publish') { f.log.push('inject'); f.queue.push(...trip()); }
    return tabs();
  };
  refused(await f.call(), ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']);
  assert.deepEqual(f.log, ['create', 'goto', 'status', 'publish', 'inject']);
  assert.ok(!fs.existsSync(marker));
});

for (const status of ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']) {
  test(status + ' rejects extra fields from the evaluated status and round result', async t => {
    const f = fixture(t);
    const evaluate = f.page.evaluate;
    const sensitive = { url: external, targetId: 'private-target', path: home, debug: { frame, note: 'private-note' } };
    f.page.evaluate = (fn, data) => fn.name === 'flowIdle' ? evaluate(fn, data) : { status, ...sensitive };
    refused(await f.call(), [status]);
    const backend = { ego: { cli: () => 'offline', invoke: () => ({ spaceId: 42,
      result: { ok: false, submitted: false, status, ...sensitive, cleanupStatus: 'private-cleanup' } }) } };
    const reply = await runFlow('open', {}, backend);
    refused(reply, [status]);
    assert.equal(reply.cleanupStatus, 'EGO_CLEANUP_FAILED');
  });
}

test('exceptions with concatenated or nested status and finish details cannot cross the boundary', async t => {
  const f = fixture(t);
  for (const status of ['PAGE_CHANGED private-detail', { code: 'EGO_SPACE_UNVERIFIED', url: external }]) {
    f.exists = false;
    f.frame = { ...frame, url: 'about:blank' };
    f.onGoto = () => { throw Object.assign(Error('private-message'), { status }); };
    refused(await f.call(), ['FLOW_ERROR']);
  }
  const backend = { ego: { cli: () => 'offline', invoke: (_, request) => request.action === 'finish'
    ? { result: { status: 'EGO_SPACE_UNVERIFIED private-finish' } }
    : { spaceId: 42, idle: true, result: { ok: true, status: 'SIGNED_IN', submitted: false, bound: true, identityMatched: true } } } };
  const result = await runFlow('open', {}, backend);
  assert.equal(result.finishStatus, 'EGO_FINISH_FAILED');
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

for (const flags of [{ bound: false }, { identityMatched: false }, { bound: undefined }, { identityMatched: 'true' }]) {
  test('Carbon blocks generation before any operation for ' + Object.keys(flags)[0] + '=' + JSON.stringify(Object.values(flags)[0]), async t => {
    const f = fixture(t);
    await f.seed();
    const evaluate = f.page.evaluate;
    f.page.evaluate = (fn, args) => fn.name === 'flowIdle' ? evaluate(fn, args) : { ...evaluate(fn, args), ...flags };
    const result = await f.call('generate_image');
    refused(result, ['ACCOUNT_UNCONFIRMED']);
    assert.deepEqual(f.log, ['use', 'goto', 'status']);
    assert.ok(!fs.existsSync(marker));
    refused(await f.call(), ['EGO_SPACE_UNVERIFIED']);
  });
}

test('Carbon rechecks the binding after staging the checkpoint and before atomic publication', async t => {
  const f = fixture(t);
  const path = join(FLOW_HOME, 'mu-ultra.sha256');
  const write = fs.writeFileSync;
  const spy = t.mock.method(fs, 'writeFileSync', (file, data, options) => {
    write(file, data, options);
    if (String(file).endsWith('.tmp')) {
      f.log.push('swap');
      write(path, 'b'.repeat(64));
    }
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
    write(path, 'a'.repeat(64));
  });
  const reply = await f.call();
  assert.ok(f.log.includes('swap') && !f.log.includes('publish') && !f.log.includes('finish'));
  refused(reply, ['EGO_SPACE_UNVERIFIED']);
  assert.equal(reply.diagnostic.reason, 'BINDING_CHANGED');
  assert.deepEqual(fs.readdirSync(FLOW_HOME), ['mu-ultra.sha256']);
});

test('Carbon rejects a quota checkpoint when identity is explicitly denied', async t => {
  const f = fixture(t);
  const evaluate = f.page.evaluate;
  f.page.evaluate = (fn, args) => fn.name === 'flowIdle' ? evaluate(fn, args) :
    { status: 'QUOTA_EXCEEDED', identityMatched: false };
  refused(await f.call('status'), ['QUOTA_EXCEEDED']);
  assert.deepEqual(f.log, ['create', 'goto']);
  assert.ok(!fs.existsSync(marker));
});

for (const [name, change, submission] of [
  ['no receipt', () => ({}), 'unknown'],
  ['wrong directory', image => ({ ...image, path: join(home, 'private-path', image.path.split(/[\\/]/).at(-1)) }), 'confirmed'],
  ['nested image metadata', image => ({ ...image, width: { token: 'private-width' } }), 'confirmed'],
  ['contradictory completion', image => ({ ...image, submitted: false, submission: 'not_sent' }), 'unknown'],
  ['confirmed with failed finish', image => image, 'confirmed'],
]) test('Carbon checks generation receipt and replay for ' + name, async t => {
  const sha = text => createHash('sha256').update(text).digest('hex');
  const text = 'offline';
  fs.writeFileSync(lock, text, { flag: 'wx' });
  t.after(() => fs.rmSync(lock, { force: true }));
  const calls = [];
  const result = change({ ok: true, status: 'COMPLETED', submitted: true, submission: 'confirmed',
    model: 'Nano Banana 3', outputs: 1, quotedCredits: 0, aspectRatio: '1:1',
    path: join(home, 'flow-00000000-0000-4000-8000-000000000000.jpg'), width: 512, height: 512,
    sha256: sha(text), bytes: 1234, stage: 'original', cleanupStatus: 'PAGE_CHANGED',
    cleanupDiagnostic: { reason: 'NAVIGATION_PENDING', frame: 'root', extra: 'private-token' } });
  const backend = { ego: { cli: () => 'offline', invoke: (_, request) => {
    calls.push(request.action);
    if (request.action === 'finish') throw Object.assign(Error('private-finish'), { status: 'PAGE_CHANGED',
      diagnostic: { reason: 'LOADER_CHANGED', frame: 'root', phase: 'finish', event: { token: 'private-event' } } });
    return { spaceId: 42, idle: true, result: { ...result, lockReceipt: sha(JSON.stringify(text)) } };
  } } };
  const run = () => runFlow('generate_image', { prompt: 'offline', opId: 'one', outputDir: home }, backend);
  const reply = await run();
  assert.deepEqual(await run(), reply);
  assert.doesNotMatch(JSON.stringify(reply), /private-|lockReceipt/);
  const valid = name === 'confirmed with failed finish';
  assert.deepEqual(calls, valid ? ['generate_image', 'finish'] : ['generate_image']);
  assert.deepEqual([reply.ok, reply.submitted, reply.submission, fs.existsSync(lock)], [valid, true, submission, !valid]);
  if (valid) {
    assert.equal(reply.stage, 'original');
    assert.deepEqual(reply.cleanupDiagnostic, { reason: 'NAVIGATION_PENDING', frame: 'root' });
    assert.deepEqual(reply.finishDiagnostic, { reason: 'LOADER_CHANGED', frame: 'root', phase: 'finish' });
  }
});
