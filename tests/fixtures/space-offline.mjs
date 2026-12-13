import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { runFlow } from '../../mcp/flow.mjs';
import { execute } from '../../mcp/ego-round.mjs';
import { flowLease } from '../../mcp/ego-space.mjs';
import { FLOW_HOME } from '../../mcp/flow-browser.mjs';

assert.equal(FLOW_HOME, join(process.argv[2], '.gemini-web-studio', 'flow'));
const lock = join(FLOW_HOME, 'generation.lock');
const spaces = new Map();
const historical = Array.from({ length: 8 }, (_, i) => ({ name: 'GWS-flow-old-' + i, id: 101+i, ownership: 'agent' }));
let creates = 0, uses = 0, peak = 0, finishes = 0, scenario = '', loader, idle = true, tabs;
const name = 'GWS-flow';
const api = {
  listTaskSpaces: () => [...historical, ...spaces.values()].map(s => ({ name: s.name, id: s.id, ownership: s.ownership })),
  useTaskSpace(n) { assert.equal(n, name); uses++; return spaces.get(n); },
  createTaskSpace(n) {
    assert.equal(n, name);
    assert.ok(!spaces.size);
    const id = ++creates;
    let url;
    loader = 'doc' + id;
    tabs = [{ label: 'p1', targetId: 'p1-test', openedBy: 'agent' }];
    const page = {
      label: 'p1', targetId: 'p1-test', spaceId: id,
      goto(s) { url = new URL(s).href; }, url: () => url, events: () => [], snapshot() {},
      cdp: method => {
        assert.equal(method, 'Page.getFrameTree');
        return { frameTree: { frame: { url, loaderId: loader } } };
      },
      evaluate(fn) {
        if (fn.name === 'flowIdle') return idle;
        if (scenario === 'cancel') throw Object.assign(Error('private'), { status: 'EGO_DISCONNECTED' });
        if (scenario === 'timeout') throw Object.assign(Error('private'), { status: 'TIMEOUT' });
        if (scenario === 'login') return { status: 'AUTH_REQUIRED' };
        return { status: 'SIGNED_IN' };
      },
    };
    const task = {
      name, spaceId: id, id, ownership: 'agent', page: () => page, tabs: () => tabs,
      async finish(options) {
        assert.deepEqual(options, { keep: [] });
        if (scenario === 'throw') throw Error('private');
        if (scenario !== 'linger') spaces.delete(name);
        finishes++;
      },
    };
    spaces.set(name, task);
    peak = Math.max(peak, spaces.size);
    return task;
  },
};
const backend = { ego: { cli: () => 'offline', invoke: async (_, req) => {
  if (scenario === 'lost-host' && req.action === 'finish') throw Error('transport unavailable');
  return execute(api, req);
} } };
const call = (s, action = 'status') => { scenario = s; return runFlow(action, {}, backend); };
for (let i = 0; i < 25; i++) {
  const r = await call('', i % 2 ? 'open' : 'status');
  assert.equal(r.finished, true, JSON.stringify(r));
  assert.equal(spaces.size, 0);
}
for (const s of ['throw', 'linger', 'lost-host', 'cancel', 'timeout']) {
  const r = await call(s);
  assert.equal(r.submitted, false);
  if (['timeout','cancel'].includes(s)) assert.equal(r.status, s === 'timeout' ? 'TIMEOUT' : 'EGO_DISCONNECTED');
  else {
    assert.equal(r.status, 'SIGNED_IN');
    assert.equal(r.finished, false);
    if (s === 'linger') assert.equal(r.finishStatus, 'EGO_FINISH_UNCONFIRMED');
  }
  assert.equal(spaces.size, 1);
  const before = creates;
  const recovered = await call('');
  assert.equal(recovered.finished, true, JSON.stringify(recovered));
  assert.equal(creates, before);
  assert.equal(spaces.size, 0);
}
console.log(JSON.stringify({ sequential: 25, recovery: 5, peak, idleRemaining: spaces.size, historicalTouched: 0 }));

await call('throw');
const current = spaces.get(name);
const before = creates, closed = finishes;
for (const issue of ['new-document','user-tab','user','manual','lock','foreign']) {
  const id = current.id, original = loader;
  if (issue === 'new-document') loader = 'changed';
  if (issue === 'user-tab') tabs.push({ openedBy: 'unknown' });
  if (issue === 'user') current.ownership = 'agentDelegatedToUser';
  if (issue === 'manual') idle = false;
  if (issue === 'lock') writeFileSync(lock,'fixture');
  if (issue === 'foreign') current.id++;
  const count = uses;
  const r = await call('');
  assert.equal(r.ok, false, issue);
  assert.equal(r.submitted, false);
  assert.equal(creates, before);
  assert.equal(finishes, closed);
  if (['foreign','user','lock'].includes(issue)) assert.equal(uses, count);
  if (issue === 'lock') { assert.ok(existsSync(lock)); unlinkSync(lock); }
  idle = true;
  loader = original;
  current.ownership = 'agent';
  current.id = id;
  tabs.length = 1;
}
assert.equal((await call('')).finished, true);
assert.equal((await call('login')).status, 'AUTH_REQUIRED');
assert.equal((await call('')).status, 'EGO_SPACE_UNVERIFIED');
assert.equal(spaces.size, 1);

// A second host cannot enter during either the main or cleanup round.
for (const kind of ['host','round']) {
  const release = await flowLease(kind);
  try {
    const child = spawnSync(process.execPath, ['--input-type=module','-e',
      "import {flowLease} from './mcp/ego-space.mjs'; try { (await flowLease('" + kind +
      "'))(); process.exitCode=1 } catch(e) { console.log(e.status) }"], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), 'EGO_SPACE_BUSY');
  } finally { release(); }
  (await flowLease(kind))();
}
console.log('cross-process host and round exclusion passed');
