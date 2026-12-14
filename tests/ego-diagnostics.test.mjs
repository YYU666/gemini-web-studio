import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { navigationFence } from '../mcp/ego-space.mjs';
import { publicPageResult } from '../mcp/flow-browser.mjs';

const secret = 'cookie=private; token=secret; tester@example.invalid https://private.invalid/';
const clean = value => assert.doesNotMatch(JSON.stringify(value), /private|secret|cookie|token|@|https?:|exception/i);

test('guard diagnostics reject injected fields and expose only fixed enumerations', () => {
  const taint = { reason: secret, event: secret, idle: secret, frame: secret, phase: secret, error: secret };
  for (const status of ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED', 'EGO_PAGE_CHANGED']) {
    const safe = publicPageResult({ status, ok: true, stage: secret, url: secret, target: secret, message: secret,
      diagnostic: taint, cleanupStatus: 'PAGE_CHANGED', cleanupDiagnostic: taint, submission: secret, submitted: false });
    clean(safe);
    assert.equal(safe.ok, false);
    assert.deepEqual(Object.keys(safe.diagnostic), ['reason']);
    assert.deepEqual(safe.cleanupDiagnostic, { reason: 'OPERATION_INVALID' });
  }
  const signedIn = publicPageResult({ ok: true, status: 'SIGNED_IN', identityMatched: true, diagnostic: taint,
    url: secret, debug: taint, finishStatus: secret, cleanupStatus: secret, note: secret }, true);
  clean(signedIn);
  assert.ok(signedIn.ok && signedIn.identityMatched);
  for (const entryKind of [secret, { secret }, ['chrome_newtab'], 'flow_home' + secret]) {
    const safe = publicPageResult({ status: 'PAGE_CHANGED', diagnostic: { reason: 'INITIAL_PAGE', entryKind },
      cleanupStatus: 'PAGE_CHANGED', cleanupDiagnostic: { reason: 'INITIAL_PAGE', entryKind } }, true);
    clean(safe);
    assert.deepEqual(safe.diagnostic, { reason: 'INITIAL_PAGE', entryKind: 'unknown' });
    assert.deepEqual(safe.cleanupDiagnostic, safe.diagnostic);
  }
  for (const frameKind of [secret, { secret }, ['ntp_background'], 'other_origin' + secret]) {
    const diagnostic = { reason: 'FRAME_DESTINATION', frameKind, query: secret };
    const safe = publicPageResult({ status: 'PAGE_CHANGED', diagnostic, cleanupStatus: 'PAGE_CHANGED',
      cleanupDiagnostic: diagnostic });
    clean(safe);
    assert.deepEqual(safe.diagnostic, { reason: 'FRAME_DESTINATION', frameKind: 'unknown' });
    assert.deepEqual(safe.cleanupDiagnostic, safe.diagnostic);
  }
  const root = { id: secret, loaderId: secret, url: 'https://flow.google.com/' };
  const fence = navigationFence(root.url);
  fence.observe({ frame: root, childFrames: [{ frame: { id: 'widget', parentId: root.id, url: 'about:blank' } }] });
  for (const [frameId, frame, reason] of [[secret, 'root', 'NAVIGATION_PENDING'],
    ['widget', 'child', 'FRAME_DESTINATION'], ['private', 'unknown', 'FRAME_UNKNOWN']]) {
    const event = 'Page.frameRequestedNavigation';
    assert.throws(() => fence.drain([{ method: event, params: { frameId, url: secret } }]), error => {
      assert.deepEqual(error.diagnostic, { reason, event, frame, phase: 'operation',
        ...(frame === 'child' && { frameKind: 'other_scheme' }) });
      clean(error);
      return true;
    });
  }
});

// Use the real JSON formatter, admission queue, runEgo and execute with
// a private home. Replace only the CLI and its transport in a temporary copy.
test('offline JSON responses carry bootstrap, marker, idle and finish diagnostics without page data', t => {
  const home = mkdtempSync(join(tmpdir(), 'gws-wire-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini-web-studio', 'flow');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'mu-ultra.sha256'), 'a'.repeat(64), { flag: 'wx' });
  cpSync(new URL('../mcp/', import.meta.url), join(home, 'mcp'), { recursive: true });
  const path = join(home, 'mcp', 'ego.mjs');
  const original = readFileSync(path, 'utf8');
  const source = original.replace('cli = trustedCLI, invoke = round', 'cli = () => "offline", invoke = invokeFixture');
  assert.notEqual(source, original);
  function fixture(secret) {
    let task, call = 0;
    function make(name) {
      let url = call >= 7 ? 'chrome://newtab/' : call === 6 ? 'https://private.invalid/?token=' + secret : 'about:blank';
      const queue = [];
      const child = { id: secret + '-child', parentId: secret, url: 'about:blank', loaderId: secret };
      const p = { label: 'p1', targetId: secret, spaceId: 2,
        url: () => url, events: () => queue.splice(0), snapshot() {},
        goto(s) {
          url = new URL(s).href;
          if (call === 1) queue.push({ method: 'Page.frameScheduledNavigation',
            params: { frameId: secret, url: secret } });
        },
        cdp(method) {
          if (method === 'Page.enable') return {};
          return { frameTree: { frame: { id: secret, url, loaderId: secret },
            ...(call >= 7 && { childFrames: [{ frame: child }] }) } };
        },
        evaluate(fn) {
          if (fn.name === 'flowIdle') return call === 3 ? 'DRAFT' : true;
          if (call === 7) Object.assign(child, { url: 'chrome-untrusted://new-tab-page/background_image',
            loaderId: secret, unreachableUrl: secret });
          if (call === 8) queue.push({ method: 'Page.frameRequestedNavigation',
            params: { frameId: child.id, url: 'https://private.invalid/?token=' + secret } });
          if (call === 5) throw Object.assign(Error(secret), { status: 'PAGE_CHANGED', diagnostic: {
            reason: secret, phase: secret, event: secret, idle: secret, frame: secret, detail: secret } });
          return { status: 'SIGNED_IN', bound: true, identityMatched: true };
        },
      };
      return task = { name, spaceId: 2, ownership: 'agent', page: () => p,
        tabs: () => [{ label: p.label, targetId: p.targetId, openedBy: 'agent' }] };
    }
    const api = {
      listTaskSpaces: () => task ? [{ id: 2, name: task.name, ownership: 'agent' }] : [],
      createTaskSpace: make, useTaskSpace: () => task,
    };
    return async (_, request) => {
      if (request.action === 'finish') return { result: { status: 'PAGE_CHANGED',
        diagnostic: { reason: 'LOADER_CHANGED', frame: 'root', event: secret, url: secret } } };
      call++;
      if (call >= 3) task = undefined; // Independent simulated Space.
      const { execute } = await import('./ego-round.mjs');
      return execute(api, request);
    };
  }
  writeFileSync(path, source + '\nconst invokeFixture = (' + fixture + ')(' + JSON.stringify(secret) + ');\n');
  const input = ['open', 'generate_image', 'open', 'status', 'open', 'open', 'open', 'open', 'unknown-' + secret].map((action, id) =>
    JSON.stringify({ id, method: 'tools/call', params: { name: 'gemini_flow_' + action,
      arguments: action === 'generate_image' ? { prompt: secret, outputDir: home } : {} } })).join('\n') + '\n';
  const run = spawnSync(process.execPath, ['mcp/server.mjs'], { cwd: home, input, encoding: 'utf8', windowsHide: true,
    timeout: 20000, env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.equal(run.status, 0, run.stderr);
  const responses = run.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line).result);
  assert.deepEqual(responses.map(r => r.isError), [true, true, false, false, true, true, true, true, true]);
  const results = responses.map(r => JSON.parse(r.content[0].text));
  for (const result of results) clean(result);
  clean(run.stderr);
  assert.deepEqual(results.map(r => r.status), ['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED', 'SIGNED_IN', 'SIGNED_IN',
    'PAGE_CHANGED', 'PAGE_CHANGED', 'PAGE_CHANGED', 'PAGE_CHANGED', 'FLOW_ERROR']);
  assert.deepEqual(results[0].diagnostic, { reason: 'INITIAL_DESTINATION', phase: 'bootstrap',
    event: 'Page.frameScheduledNavigation', frame: 'root' });
  assert.deepEqual(results[1].diagnostic, { reason: 'MARKER_MISSING', phase: 'resume' });
  assert.deepEqual(results[2].finishDiagnostic, { reason: 'IDLE_CONDITION', phase: 'bootstrap', idle: 'DRAFT' });
  assert.deepEqual(results[3].finishDiagnostic, { reason: 'LOADER_CHANGED', frame: 'root' });
  assert.deepEqual(results[4].diagnostic, { reason: 'OPERATION_INVALID' });
  assert.deepEqual(results[5].diagnostic, { reason: 'INITIAL_PAGE', entryKind: 'other_origin', phase: 'bootstrap', frame: 'root' });
  assert.deepEqual(results[6].diagnostic, { reason: 'FRAME_DESTINATION', frameKind: 'unreachable', phase: 'operation', frame: 'child' });
  assert.deepEqual(results[7].diagnostic, { reason: 'FRAME_DESTINATION', frameKind: 'other_origin', phase: 'operation',
    frame: 'child', event: 'Page.frameRequestedNavigation' });
  assert.ok(!existsSync(join(dir, 'generation.lock')));
  t.diagnostic(JSON.stringify(results.map(r => [r.status, r.finishStatus, r.diagnostic ?? r.finishDiagnostic])));
});
