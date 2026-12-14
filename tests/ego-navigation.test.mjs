import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { flowIdle, navigationFence } from '../mcp/ego-space.mjs';

const href = 'https://flow.google.com/project/new';
const root = { id: 'main', url: href, loaderId: 'first' };
const widget = { id: 'child', parentId: root.id, url: 'https://ogs.google.com/widget' };
const event = (name, params) => ({ method: 'Page.' + name, params });
const reject = fn => assert.throws(fn, { status: 'PAGE_CHANGED' });
function watch() {
  const fence = navigationFence(href);
  fence.observe({ frame: root, childFrames: [{ frame: widget }] });
  return fence;
}

for (const name of ['frameScheduledNavigation', 'frameRequestedNavigation', 'frameStartedNavigating',
  'frameStartedLoading', 'navigatedWithinDocument', 'frameDetached', 'frameNavigated', 'documentOpened']) {
  test('ego binds ' + name + ' to a verified child, never to a destination alone', () => {
    const make = frame => event(name, ['frameNavigated', 'documentOpened'].includes(name)
      ? { frame } : { frameId: frame.id, url: frame.url });
    watch().drain([make(widget)]);
    reject(() => watch().drain([make(widget), make({ ...widget, id: root.id })]));
    reject(() => watch().drain([event(name, {})]));
    reject(() => watch().drain([make({ ...widget, url: 'https://ogs.google.com.invalid/' })]));
  });
}

test('ego tracks late children, nested widgets and detachment without trusting unknown IDs', () => {
  const fence = watch();
  const start = event('frameStartedLoading', { frameId: 'nested' });
  reject(() => fence.drain([start]));
  fence.drain([event('frameAttached', { frameId: 'nested', parentFrameId: widget.id }), start]);
  fence.drain([event('frameDetached', { frameId: widget.id, reason: 'remove' })]);
  reject(() => fence.drain([start]));
  reject(() => watch().drain([event('frameNavigated', { frame: { ...widget, parentId: undefined } })]));
  reject(() => watch().drain([event('documentOpened', { frame: widget, frameId: root.id })]));
  reject(() => watch().drain([event('frameStartedLoading', { frameId: 'foreign' })]));
});

test('ego refuses a new root or loader, path changes and incomplete navigation before the first read', () => {
  for (const patch of [{ id: 'replacement' }, { loaderId: 'reload' }, { parentId: 'outer' },
    { url: href + '/other' }, { url: 'https://accounts.google.com/challenge' }]) {
    reject(() => watch().observe({ frame: { ...root, ...patch } }));
  }
  const start = event('frameStartedNavigating', { frameId: root.id, url: href });
  const commit = event('frameNavigated', { frame: root });
  watch().begin([start, commit]);
  reject(() => watch().begin([commit, start]));
  reject(() => watch().begin([start]));
  const scheduled = event('frameScheduledNavigation', { frameId: root.id, url: 'https://accounts.google.com/challenge' });
  const history = event('navigatedWithinDocument', { frameId: root.id, url: href, navigationType: 'historyApi' });
  const clear = event('frameClearedScheduledNavigation', { frameId: root.id });
  reject(() => watch().begin([commit, scheduled, history]));
  reject(() => watch().begin([scheduled, event('frameClearedScheduledNavigation', { frameId: widget.id }), history]));
  reject(() => watch().begin([start, clear, history]));
  reject(() => watch().begin([scheduled, clear, scheduled, history]));
  reject(() => watch().begin([commit, scheduled, history, clear]));
  reject(() => watch().begin([scheduled, commit, history]));
});

test('ego idle retains the root pending barrier and checks newly attached child origins', () => {
  const fence = navigationFence(href, 'EGO_SPACE_UNVERIFIED');
  fence.observe({ frame: root });
  fence.drain([event('frameAttached', { frameId: widget.id, parentFrameId: root.id }),
    event('frameRequestedNavigation', { frameId: widget.id, url: widget.url })], true);
  for (const frameId of [root.id, 'unknown', undefined]) {
    assert.throws(() => fence.drain([event('frameStartedLoading', { frameId })], true),
      { status: 'EGO_SPACE_UNVERIFIED' });
  }
});

test('owned startup admits one exact commit, not another root load or mixed history', () => {
  const start = event('frameStartedNavigating', { frameId: root.id, loaderId: root.loaderId, url: href });
  const commit = event('frameNavigated', { frame: root });
  const history = event('navigatedWithinDocument', { frameId: root.id, url: href, navigationType: 'historyApi' });
  watch().begin([start, commit], [href]);
  for (const batch of [
    [start, commit, history],
    [start, history], [commit, start, history], [commit, start, commit],
    [event('frameNavigated', { frame: { ...root, loaderId: 'old' } }), commit],
    [event('frameStartedNavigating', { ...start.params, loaderId: 'other' }), commit],
    [event('frameRequestedNavigation', { frameId: root.id, url: 'https://one.google.com/' }), commit],
    [event('navigatedWithinDocument', { ...history.params, url: href + '/other' }), history],
    [event('frameNavigated', { frame: { ...root, url: href + '/other' } })],
  ]) reject(() => watch().begin(batch, [href]));
});

for (const home of ['https://flow.google.com/', 'https://labs.google/fx/tools/flow/']) {
  test('operation child policies apply to trees, initial batches and ongoing events on ' + home, () => {
    const make = url => ({ frame: { ...root, url: home }, childFrames: [{ frame: { ...widget, url } }] });
    const request = url => event('frameRequestedNavigation', { frameId: widget.id, url });
    const fence = navigationFence(home);
    for (const url of [home, 'https://fonts.gstatic.com/resource', 'https://a.b.google.com/',
      'about:srcdoc', 'about:blank']) {
      fence.observe(make(url));
      fence.begin([request(url)], [home]);
      fence.drain([request(url)]);
    }
    for (const url of [undefined, '', 'about:srcdoc#x', 'http://a.google.com/', 'https://google.com/',
      'https://x..google.com/', 'https://@a.google.com/', 'https://a.google.com.invalid/',
      'https://a.gstatic.com@www.google.com/', 'https://a.gstatic.com:9443/', 'https://untrusted.invalid/']) {
      if (url === '') fence.observe(make(url));
      else reject(() => fence.observe(make(url)));
      reject(() => fence.begin([request(url)], [home]));
      reject(() => fence.drain([request(url)]));
    }
    reject(() => fence.drain([{ ...request(widget.url), frameId: root.id }]));
    reject(() => fence.observe({ frame: { ...root, url: home, parentFrameId: widget.id } }));
    reject(() => fence.observe({ frame: { ...root, url: home, frameId: widget.id } }));
    reject(() => fence.drain([event('frameNavigated', { frame: { ...widget, url: 'about:blank', urlFragment: '#x' } })]));
  });
}

for (const status of ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED']) {
  test('empty Flow snapshots grant no navigation or descendant exemption under ' + status, () => {
    const fence = navigationFence(href, status);
    const blank = { ...widget, url: '' };
    const nested = { ...blank, parentId: blank.id, id: 'nested' };
    const tree = (frame = blank, child = nested) => ({ frame: root, childFrames: [{ frame, childFrames: [{ frame: child }] }] });
    fence.observe(tree());
    fence.observe(tree(blank, { ...nested, url: widget.url }));
    const deny = fn => assert.throws(fn, { status });
    for (const change of [{ url: undefined }, { url: null }, { url: ' ' }, { unreachableUrl: href },
      { urlFragment: '#x' }, { urlFragment: false }, { parentId: 'invalid' }, { id: root.id }, { frameId: root.id }]) {
      deny(() => fence.observe(tree({ ...blank, ...change })));
    }
    deny(() => fence.observe(tree(blank, { ...nested, url: 'https://outside.invalid/' })));
    deny(() => fence.observe(tree(blank, { ...nested, parentId: root.id })));
    for (const change of [{ url: '' }, { id: 'changed' }, { loaderId: 'changed' }]) {
      deny(() => fence.observe({ frame: { ...root, ...change } }));
    }
    for (const url of ['', undefined, 'https://outside.invalid/']) {
      deny(() => fence.drain([event('frameNavigated', { frame: { ...blank, url } })]));
      deny(() => fence.drain([event('frameRequestedNavigation', { frameId: nested.id, url })]));
    }
  });
}

test('the Flow extension does not expand the One or Gemini child policy', () => {
  for (const url of ['https://one.google.com/', 'https://gemini.google.com/app']) {
    const fence = navigationFence(url);
    reject(() => fence.observe({ frame: { ...root, url }, childFrames: [{ frame: { ...widget, url: '' } }] }));
    fence.observe({ frame: { ...root, url }, childFrames: [{ frame: widget }] });
    for (const target of ['about:srcdoc', 'https://other.google.com/', 'https://fonts.gstatic.com/']) {
      reject(() => fence.drain([event('frameRequestedNavigation', { frameId: widget.id, url: target })]));
    }
  }
});

test('idle verifies unique visible identity, a ready control and a clear home', async () => {
  const account = createHash('sha256').update('offline@example.test').digest('hex');
  const node = { getClientRects: () => [{}], checkVisibility: () => true, isConnected: true };
  const header = { ...node, ariaLabel: 'Google Account: offline@example.test' };
  const active = { 'button,[role=button],a': [header], 'flow-prompt-box': [node] };
  const document = { readyState: 'complete', body: { innerText: '' }, hasFocus: () => false,
    querySelectorAll: q => active[q] || q.split(',').flatMap(s => active[s] ?? []) };
  const checkIdle = () => runInNewContext('(' + flowIdle + ')([account])', {
    crypto, TextEncoder, document, account, location: new URL('https://labs.google/fx/tools/flow/'),
  });
  assert.equal(await checkIdle(), true);
  for (const [selector, condition] of [['[role=alert]', 'BUSY'], ['[role=dialog]', 'BUSY'],
    ['iframe', 'VISIBLE_FRAME'], ['input[type=file]', 'FILE_SELECTED'], ['textarea', 'DRAFT']]) {
    active[selector] = [{ ...node, value: 'test' }];
    assert.equal(await checkIdle(), condition);
    delete active[selector];
  }
  active['button,[role=button],a'].push(header);
  assert.equal(await checkIdle(), 'ACCOUNT_HEADER');
  active['button,[role=button],a'].pop();
  delete active['flow-prompt-box'];
  assert.equal(await checkIdle(), 'NEW_PROJECT');
  active['button,[role=button]'] = [{ ...node, innerText: 'New project' }];
  assert.equal(await checkIdle(), true);
});
