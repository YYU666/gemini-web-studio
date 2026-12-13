import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

// Run the real parser, serial queue, request registry, lock and generation loop
// in a child process. Only the browser and download boundary are test doubles.
async function studio(t) {
  const root = mkdtempSync(join(tmpdir(), 'gws-flow-stdio-'));
  const mcp = join(root, 'mcp');
  cpSync(new URL('../mcp/', import.meta.url), mcp, { recursive: true });
  const home = join(root, '.gemini-web-studio', 'flow');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'mu-ultra.sha256'), 'a'.repeat(64));
  copyFileSync(join(mcp, 'flow-browser.mjs'), join(mcp, 'browser-helpers.mjs'));
  writeFileSync(join(mcp, 'flow-browser.mjs'), `
    export * from './browser-helpers.mjs';
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as wait } from 'node:timers/promises';
    const log = item => appendFileSync('actions', item + '\\n');
    export async function flowPage() {
      return { targetId: 'fixture', page: {
        async evalJs(expr) {
          const action = JSON.parse(expr.split(')(').at(-1).split(',')[0]);
          if (action === 'status') return { status: 'SIGNED_IN' };
          if (action === 'new') {
            log('new');
            writeFileSync('running', '');
            while (!existsSync('continue')) await wait(5);
          }
          return { status: 'OK', existing: [], project: 'fresh', x: 2, y: 3, credits: 0 };
        },
        send(method, event) {
          log(event.type);
          if (event.type === 'mousePressed' && existsSync('disconnect')) throw Error('lost');
        }, close() {},
      } };
    }
  `);
  writeFileSync(join(mcp, 'flow-download.mjs'), `
    export const DEFAULT_DIR = 'test-fixture';
    export const outputDirectory = () => 'fixture';
    let n = 0;
    export async function downloadOriginal() { return { path: 'fixture-' + ++n }; }
  `);
  // Keep the integration test fast without adding test switches to the server.
  writeFileSync(join(root, 'offline.mjs'), `
    import net from 'node:net';
    import timers from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';
    net.Socket.prototype.connect = globalThis.fetch = () => { throw Error('offline'); };
    globalThis.WebSocket = class { constructor() { throw Error('offline'); } };
    const wait = timers.setTimeout;
    timers.setTimeout = ms => wait(Math.min(5, ms));
    syncBuiltinESMExports();
  `);
  const child = spawn(process.execPath, ['--import', './offline.mjs', 'mcp/server.mjs'], {
    cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: root, USERPROFILE: root },
  });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
    rmSync(root, { recursive: true, force: true });
  });
  let id = 0;
  const request = args => ({ jsonrpc: '2.0', id: ++id, method: 'tools/call',
    params: { name: 'gemini_flow_generate_image', arguments: { target: 'chrome', prompt: 'Lake', ...args } } });
  const send = data => child.stdin.write(JSON.stringify(data) + '\n');
  const receive = async () => {
    const response = JSON.parse((await lines.next()).value);
    const payload = r => JSON.parse(r.result.content[0].text);
    return Array.isArray(response) ? response.map(payload) : payload(response);
  };
  const mark = file => writeFileSync(join(root, file), '');
  const counts = () => {
    const actions = readFileSync(join(root, 'actions'), 'utf8').split('\n');
    return ['new', 'mousePressed', 'mouseReleased'].map(k => actions.filter(a => a === k).length);
  };
  return { request, send, receive, mark, counts, async running() {
    for (let i = 0; i < 500; i++) {
      if (existsSync(join(root, 'running'))) return;
      await delay(10);
    }
    assert.fail('missing in-flight fixture');
  }, async close() {
    child.stdin.end();
    assert.equal((await exited)[0], 0);
  } };
}

test('R2 stdio rejects duplicates before queueing, during execution and after success replays receipts', { timeout: 20000 }, async t => {
  const s = await studio(t);
  const req = s.request;
  s.send([req({}), req({}), req({ opId: 'second', prompt: 'Pines' })]);
  await s.running();
  s.send(req({}));
  s.send(req({ requestId: 'second', prompt: 'Pines' }));
  // A server that queues the duplicate would deadlock here. The watchdog lets
  // us collect the old implementation's execution counts as well.
  let early = true;
  const watchdog = setTimeout(() => { early = false; s.mark('continue'); }, 2000);
  const responses = [await s.receive(), await s.receive()];
  clearTimeout(watchdog);
  s.mark('continue');
  responses.push(await s.receive());
  const [first, queued, second] = responses.find(Array.isArray);
  const [running, waiting] = responses.filter(r => !Array.isArray(r));
  const initial = s.counts();
  s.send([req({}), req({ requestId: 'second', prompt: 'Pines' })]);
  const [legacyReplay, aliasReplay] = await s.receive();
  const replay = s.counts();
  s.send([req({ opId: 'second', prompt: 'Changed' }), req({ opId: 'third', requestId: 'second' }),
    req({ opId: '  ' }), req({ requestId: 123 }), req({ opId: 'third', requestId: 'third', prompt: 'Pines' })]);
  const [conflict, aliases, blank, invalid, third] = await s.receive();
  const final = s.counts();
  await s.close();
  t.diagnostic(JSON.stringify({ early, initial, replay, final, statuses:
    [first, queued, second, running, waiting, legacyReplay, aliasReplay, conflict, aliases, blank, invalid, third].map(r => r.status) }));
  assert.equal(first.status, 'COMPLETED');
  assert.ok(early);
  for (const r of [queued, running, waiting]) assert.equal(r.status, 'OPERATION_IN_PROGRESS');
  assert.equal(second.status, 'COMPLETED');
  assert.deepEqual(legacyReplay, first);
  assert.deepEqual(aliasReplay, second);
  assert.equal(conflict.status, 'OPERATION_CONFLICT');
  assert.equal(aliases.status, 'OPERATION_CONFLICT');
  for (const r of [blank, invalid]) assert.equal(r.status, 'INVALID_ARGUMENT');
  assert.equal(third.status, 'COMPLETED');
  assert.deepEqual(initial, [2, 2, 2]);
  assert.deepEqual(replay, initial);
  assert.deepEqual(final, [3, 3, 3]);
});

test('R2 stdio never replays an unknown click or admits another request through its lock', { timeout: 15000 }, async t => {
  const s = await studio(t);
  s.mark('continue');
  s.mark('disconnect');
  s.send(s.request({ opId: 'unknown' }));
  const lost = await s.receive();
  s.send([s.request({ requestId: 'unknown' }), s.request({ opId: 'new' })]);
  const [replay, blocked] = await s.receive();
  await s.close();
  assert.equal(lost.submission, 'unknown');
  assert.deepEqual(replay, lost);
  assert.equal(blocked.status, 'PRIOR_ATTEMPT_UNRESOLVED');
  assert.deepEqual(s.counts(), [1, 1, 0]);
});
