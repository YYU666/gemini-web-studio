import assert from 'node:assert/strict';
import test from 'node:test';
import { navigationFence } from '../mcp/ego-space.mjs';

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
  watch().begin([commit, scheduled, history, clear]);
  watch().begin([scheduled, commit, history]);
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
  watch().begin([start, commit, history], [href]);
  for (const batch of [
    [start, history], [commit, start, history], [commit, start, commit],
    [event('frameNavigated', { frame: { ...root, loaderId: 'old' } }), commit],
    [event('frameStartedNavigating', { ...start.params, loaderId: 'other' }), commit],
    [event('frameRequestedNavigation', { frameId: root.id, url: 'https://one.google.com/' }), commit],
    [event('navigatedWithinDocument', { ...history.params, url: href + '/other' }), history],
    [event('frameNavigated', { frame: { ...root, url: href + '/other' } })],
  ]) reject(() => watch().begin(batch, [href]));
});
