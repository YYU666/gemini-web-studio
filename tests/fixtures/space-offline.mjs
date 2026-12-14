import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { runFlow } from '../../mcp/flow.mjs';
import { execute } from '../../mcp/ego-round.mjs';
import { flowLease } from '../../mcp/ego-space.mjs';
import { FLOW_HOME } from '../../mcp/flow-browser.mjs';

assert.equal(FLOW_HOME, join(process.argv[2], '.gemini-web-studio', 'flow'));
mkdirSync(FLOW_HOME, { recursive: true });
writeFileSync(join(FLOW_HOME, 'mu-ultra.sha256'), createHash('sha256').update('mu@example.test').digest('hex'), { flag: 'wx' });
const lock = join(FLOW_HOME, 'generation.lock');
const marker = join(FLOW_HOME, 'ego-space.sha256');
const trace = [];
let checkpoint;
let projectButton = 'New project';
const spaces = new Map();
const historical = Array.from({ length: 8 }, (_, i) => ({ name: 'GWS-flow-old-' + i, id: 101+i, ownership: 'agent' }));
let creates = 0, uses = 0, peak = 0, finishes = 0, scenario = '', loader, idle = true, tabs;
const name = 'GWS-flow';
const api = {
  listTaskSpaces: () => [...historical, ...spaces.values()].map(s => ({ name: s.name, id: s.id, ownership: s.ownership })),
  useTaskSpace(n) { assert.equal(n, name); uses++; trace.push('use:' + spaces.get(n).id); return spaces.get(n); },
  createTaskSpace(n) {
    assert.equal(n, name);
    assert.ok(!spaces.size);
    const id = ++creates;
    let url = 'about:blank';
    loader = 'doc' + id;
    tabs = [{ label: 'p1', targetId: 'p1-test', openedBy: 'agent' }];
    const page = {
      label: 'p1', targetId: 'p1-test', spaceId: id,
      goto(s) { trace.push('goto:' + id); url = new URL(s).href; }, url: () => url,
      events() { trace.push('events'); return []; }, snapshot() {},
      cdp: method => {
        if (method === 'Page.enable') return {};
        assert.equal(method, 'Page.getFrameTree');
        trace.push('frame');
        return { frameTree: { frame: { id: 'root', url, loaderId: loader } } };
      },
      evaluate(fn, data) {
        if (fn.name === 'flowIdle') {
          trace.push('idle');
          const visible = { getClientRects: () => [{}], checkVisibility: () => true };
          const buttons = [{ ...visible, isConnected: true, ariaLabel: 'Google Account: mu@example.test', innerText: '' },
            { ...visible, innerText: projectButton }];
          const document = {
            readyState: 'complete', hasFocus: () => false, querySelector: () => null,
            body: { innerText: scenario === 'login-page' ? 'Sign in' : projectButton },
            querySelectorAll: q => q === 'button,[role=button],a' || q === 'button,[role=button]' ? buttons :
              q.startsWith('textarea') && scenario === 'draft' ? [{ ...visible, value: 'draft' }] : [],
          };
          return idle && runInNewContext('(' + fn + ')(data)', { data, document, crypto, TextEncoder, location: new URL(url) });
        }
        if (scenario === 'quota' || scenario === 'ambiguous') {
          checkpoint = existsSync(marker) && readFileSync(marker, 'utf8');
          return { status: 'QUOTA_EXCEEDED', ...(scenario === 'ambiguous' && { submission: 'unknown' }) };
        }
        if (scenario === 'cancel') throw Object.assign(Error('private'), { status: 'EGO_DISCONNECTED' });
        if (scenario === 'timeout') throw Object.assign(Error('private'), { status: 'TIMEOUT' });
        if (scenario === 'login') return { status: 'AUTH_REQUIRED' };
        return { status: 'SIGNED_IN', bound: true, identityMatched: true };
      },
    };
    const task = {
      name, spaceId: id, id, ownership: 'agent', page: () => page, tabs: () => tabs,
      async finish(options) {
        trace.push('finish:' + id);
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
  trace.push('round:' + req.action);
  if (scenario === 'lost-host' && req.action === 'finish') throw Error('transport unavailable');
  return execute(api, req);
} } };
const call = (s, action = 'status') => { scenario = s; return runFlow(action, {}, backend); };
const quota = await call('quota');
const originalId = spaces.get(name).id;
assert.equal(checkpoint, false);
const retained = existsSync(marker) && /^[a-f0-9]{64}:[a-f0-9]{64}$/.test(readFileSync(marker, 'utf8'));
assert.equal(quota.status, 'QUOTA_EXCEEDED');
assert.equal(quota.submitted, false);
assert.equal(finishes, 0);
trace.length = 0;
const retry = await call('');
console.log(JSON.stringify({ quota: quota.status, submitted: quota.submitted, originalId, priorCheckpoint: !!checkpoint, retained,
  recovered: retry.status, creates, finishes, remaining: spaces.size, trace }));
assert.ok(retained);
assert.equal(retry.finished, true);
assert.equal(retry.status, 'SIGNED_IN');
assert.equal(creates, 1);
assert.equal(finishes, 1);
assert.equal(spaces.size, 0);
assert.ok(!existsSync(marker));
const verification = ['use:' + originalId, 'frame', 'idle', 'frame', 'events', 'frame', 'events'];
assert.deepEqual(trace.slice(0, 9), ['round:status', ...verification, 'goto:' + originalId]);
assert.deepEqual(trace.slice(-9), ['round:finish', ...verification, 'finish:' + originalId]);

// Exercise the real flowIdle callback with the icon and title on separate lines.
const buttonCases = [
  ['add\nNew project', true], ['add\n新增專案', true],
  ['New Project', true], ['ADD New project', true],
  ['add\nNew Project', true], ['new project', true],
  ['addNew project', false], ['add\n新增專案說明', false],
];
const outcomes = [];
for (const [label] of buttonCases) {
  projectButton = label;
  const opened = await call('', 'open');
  const status = await call('');
  assert.equal(opened.submitted, false);
  assert.equal(status.submitted, false);
  outcomes.push([label, opened.finished, opened.finishStatus, status.status, status.finished, spaces.size]);
  spaces.clear(); // Isolate rejected cases without asking production code to close them.
}
projectButton = 'New project';
console.log(JSON.stringify({ buttonOutcomes: outcomes }));
assert.deepEqual(outcomes, buttonCases.map(([label, valid]) => valid
  ? [label, true, undefined, 'SIGNED_IN', true, 0]
  : [label, false, 'EGO_SPACE_UNVERIFIED', 'EGO_SPACE_UNVERIFIED', undefined, 1]));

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

for (const origin of ['throw', 'quota']) {
  const initial = await call(origin);
  if (origin === 'quota') assert.equal(initial.status, 'QUOTA_EXCEEDED');
  else assert.equal(initial.finished, false);
  const current = spaces.get(name);
  const before = creates, closed = finishes;
  for (const issue of ['new-document','user-tab','user','manual','lock','foreign','login-page','draft']) {
    const id = current.id, original = loader;
    if (issue === 'new-document') loader = 'changed';
    if (issue === 'user-tab') tabs.push({ openedBy: 'unknown' });
    if (issue === 'user') current.ownership = 'agentDelegatedToUser';
    if (issue === 'manual') idle = false;
    if (issue === 'lock') writeFileSync(lock,'fixture');
    if (issue === 'foreign') current.id++;
    const count = uses;
    trace.length = 0;
    const r = await call(issue);
    assert.ok(!trace.some(step => step.startsWith('goto:')));
    console.log(JSON.stringify({ origin, issue, status: r.status, submitted: r.submitted, created: creates - before,
      finished: finishes - closed, navigated: false }));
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
}
assert.equal((await call('login')).status, 'AUTH_REQUIRED');
assert.equal((await call('')).status, 'EGO_SPACE_UNVERIFIED');
assert.equal(spaces.size, 1);

// Simulate manual closure between independent scenarios. Neither a missing
// checkpoint nor a different action may gain trust from a quota error.
for (const [action, fault] of [['status', 'no-checkpoint'], ['status', 'ambiguous'], ['open'], ['generate_image']]) {
  spaces.clear();
  idle = fault !== 'no-checkpoint';
  scenario = fault === 'ambiguous' ? fault : 'quota';
  const args = action === 'generate_image' ? { prompt: 'fixture' } : {};
  const result = await runFlow(action, args, backend);
  assert.equal(result.status, 'QUOTA_EXCEEDED');
  assert.equal(result.submitted, false);
  assert.equal(checkpoint, false);
  assert.ok(!existsSync(marker) && !existsSync(lock));
  idle = true;
  assert.equal((await call('')).status, 'EGO_SPACE_UNVERIFIED');
  console.log(JSON.stringify({ action, fault, priorCheckpoint: !!checkpoint, retained: false, blocked: true }));
}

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
