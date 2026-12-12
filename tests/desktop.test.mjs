import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { routeGemini } from '../mcp/desktop.mjs';
import { readArchiveNote } from '../mcp/archive.mjs';

const markdown = '# FIRST\n\n- **pine**\n\n' + '~~~js\nlet x = 1;\n~~~\n\n' + '枝'.repeat(6100) + '\n\nLAST';
const example = { prompt: 'test', model: 'Gemini 4 Carbon', skill: 'refmuse-智囊', returnMode: 'full' };
const ready = { status: 'READY', running: true, focused: true, connected: true, currentModel: 'Carbon 高' };
const turnId = 'a'.repeat(64);
const digest = (value) => createHash('sha256').update(value).digest('hex');
const snapshot = { turnId, turn: 'new-turn', signature: 'finished', finished: true, sourceSha256: digest(markdown) };

test('native turn recognition matches synthetic UIA controls, excludes duplicates, pause and stale output',
  { skip: process.platform !== 'win32' }, () => {
    const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', 'tests/windows-turn.ps1'],
      { encoding: 'utf8', windowsHide: true });
    assert.equal(child.status, 0, child.stderr);
  });

function fixture(t, responses = {}) {
  const localNotesDir = mkdtempSync(join(tmpdir(), 'gws-desktop-'));
  t.after(() => rmSync(localNotesDir, { recursive: true, force: true }));
  const cfg = { localNotesDir, target: 'desktop', desktop: {} };
  const calls = [];
  let files = 0, closed = false;
  const bridge = {
    async call(action, data = {}) {
      calls.push({ action, ...data });
      if (responses[action]) return responses[action](data);
      switch (action) {
        case 'connect': return ready;
        case 'prepare': return { currentModel: 'Carbon 高', modelVerified: true, fresh: true, skill: data.skill };
        case 'attach': files++; return { ready: true, file: basename(data.file) };
        case 'compose': return { verified: true, model: 'Carbon 高', files, skill: calls.find((x) => x.action === 'prepare').skill };
        case 'submit': return { invoked: true };
        case 'observe': return snapshot;
        case 'copy': return { ...snapshot, fragments: markdown.split('\n'), markdown: markdown.replaceAll('\n', '\r\n') };
        default: assert.fail('Unexpected operation');
      }
    },
    close() { closed = true; },
  };
  const options = { platform: 'win32', connect: () => bridge, pause: async () => {} };
  const run = (args = example, op = 'ask') => routeGemini(op, args, cfg, options);
  return { cfg, calls, run, options, closed: () => closed };
}

test('legacy routing remains Chrome and explicit target overrides config both ways', async (t) => {
  const { cfg, options, calls } = fixture(t);
  const chromeCalls = [];
  options.chrome = Object.fromEntries(['ask', 'status', 'open'].map((op) => [op, async (args) => {
    chromeCalls.push([op, args]); return { status: 'READY', chromeRunning: true, hasInput: true, legacy: true };
  }]));
  for (const op of ['status', 'open', 'ask']) {
    assert.equal((await routeGemini(op, {}, {}, options)).legacy, true);
    assert.equal((await routeGemini(op, { target: 'chrome' }, cfg, options)).backend, 'chrome-cdp');
  }
  assert.equal((await routeGemini('status', { target: 'desktop' }, { target: 'chrome' }, options)).backend, 'windows-uia');
  assert.equal((await routeGemini('ask', { target: 'desk' }, cfg, options)).status, 'INVALID_TARGET');
  assert.equal((await routeGemini('ask', { skill: example.skill }, {}, options)).status, 'DESKTOP_SKILL_ONLY');
  assert.equal((await routeGemini('ask', example, cfg, { ...options, platform: 'linux' })).status, 'DESKTOP_WINDOWS_ONLY');
  assert.equal(chromeCalls.length, 6);
  assert.equal(calls.length, 1);
});

test('stdio advertises target on all three tools and rejects malformed desktop options before any UI', () => {
  const requests = [
    { id: 1, method: 'tools/list' },
    { id: 2, method: 'tools/call', params: { name: 'gemini_web_ask', arguments: { target: 'desktop', chatUrl: 'x' } } },
  ];
  const child = spawnSync(process.execPath, ['mcp/server.mjs'], {
    input: requests.map((v) => JSON.stringify(v)).join('\n') + '\n', encoding: 'utf8',
  });
  assert.equal(child.status, 0);
  const [list, rejected] = child.stdout.trim().split('\n').map((line) => JSON.parse(line).result);
  for (const tool of list.tools.slice(0, 3)) assert.deepEqual(tool.inputSchema.properties.target.enum, ['chrome', 'desktop']);
  assert.equal(list.tools[2].inputSchema.properties.skill.type, 'string');
  assert.equal(list.tools[2].inputSchema.properties.waitForCompletion.default, true);
  assert.equal(list.tools[3].name, 'gemini_web_read_active');
  assert.equal(list.tools[3].inputSchema.properties.timeoutSeconds.maximum, 135);
  assert.equal(rejected.isError, true);
  assert.equal(JSON.parse(rejected.content[0].text).submitted, false);
});

test('desktop status is read only, open may launch and focus without touching a draft', async (t) => {
  const { run, cfg, calls } = fixture(t, {
    connect: ({ readOnly }) => readOnly ? { status: 'NOT_RUNNING', running: false, connected: false } : { ...ready, launched: true },
  });
  cfg.desktop.executablePath = 'pinned';
  const status = await run({}, 'status');
  assert.equal(status.running, false);
  assert.equal(status.notesDir, cfg.localNotesDir);
  const open = await run({}, 'open');
  assert.ok(open.launched && open.focused && open.connected);
  assert.deepEqual(calls, [true, false].map((readOnly) => ({ action: 'connect', executable: 'pinned', readOnly })));
});

test('desktop sends once, waits past unstable output, archives all Markdown before truncation', async (t) => {
  const observations = [{}, snapshot, { turnId, finished: false }, { ...snapshot, signature: 'earlier' }, snapshot, snapshot, snapshot];
  const { run, cfg, calls, closed } = fixture(t, { observe: () => observations.shift() });
  const result = await run();
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.actualModel, 'Carbon 高');
  assert.equal(result.skill, example.skill);
  assert.equal(result.responseLength, markdown.length);
  assert.equal(result.truncated, true);
  assert.equal(observations.length, 0);
  assert.ok(readFileSync(result.savedNotePath, 'utf8').endsWith(markdown + '\n'));
  assert.ok(readArchiveNote(cfg, { notePath: result.savedNotePath }).ok);
  assert.deepEqual(calls[1], { action: 'prepare', model: example.model, skill: example.skill, newChat: true });
  assert.equal(calls.filter((x) => x.action === 'submit').length, 1);
  assert.ok(closed());
});

test('native attachments and context bundle require positive acknowledgements and temporary cleanup', async (t) => {
  const { run, cfg, calls } = fixture(t);
  const file = join(cfg.localNotesDir, 'mini.txt');
  writeFileSync(file, 'small');
  const result = await run({ prompt: 'read', contextFiles: [file], uploadFiles: [file] });
  assert.equal(result.ok, true);
  const uploads = calls.filter(({ action }) => action === 'attach');
  assert.equal(uploads[0].file, file);
  assert.equal(existsSync(uploads[1].file), false);
  assert.deepEqual(result.contextMeta.uploadedFiles, [file, 'context-bundle.md']);
  assert.equal(calls.find(({ action }) => action === 'compose').prompt.includes('small'), false);
});

test('missing attachment, output caps and unsupported options stop before any connection', async (t) => {
  const { run, cfg, calls } = fixture(t);
  for (const [args, status] of [
    [{ uploadFiles: [join(cfg.localNotesDir, 'missing')] }, 'CONTEXT_UNAVAILABLE'],
    [{ prompt: 'Review this diff. List only 3 findings.' }, 'PROMPT_OUTPUT_LIMIT'],
    [{ newChat: false }, 'DESKTOP_UNSUPPORTED_OPTION'],
    [{ skill: 'invalid@alias' }, 'SKILL_NOT_FOUND'],
  ]) {
    assert.equal((await run({ ...example, ...args })).status, status);
  }
  assert.equal(calls.length, 0);
});

for (const [action, reply, status] of [
  ['connect', { ...ready, focused: false }, 'FOCUS_FAILED'],
  ['prepare', { draft: true }, 'UNSENT_DRAFT'],
  ['prepare', { fresh: false }, 'NEW_CHAT_UNCONFIRMED'],
  ['prepare', { fresh: true, currentModel: 'Neon' }, 'MODEL_NOT_FOUND'],
  ['prepare', { fresh: true, currentModel: 'Carbon', modelVerified: true, skill: 'other' }, 'SKILL_NOT_FOUND'],
  ['attach', { ready: true, file: 'different' }, 'ATTACHMENT_NOT_READY'],
  ['compose', { verified: false }, 'INPUT_INCOMPLETE'],
  ['compose', { verified: true, files: 0, model: 'Neon' }, 'MODEL_MISMATCH'],
  ['compose', { verified: true, files: 0, model: 'Carbon 高', skill: '' }, 'SKILL_MISMATCH'],
  ['submit', { invoked: false }, 'SUBMISSION_UNCONFIRMED'],
  ['observe', { interrupted: true }, 'GENERATION_INCOMPLETE'],
  ['observe', { changed: true }, 'TURN_CHANGED'],
  ['copy', { ...snapshot, turn: 'old', markdown: 'stale' }, 'TURN_CHANGED'],
  ['copy', { ...snapshot, markdown: '' }, 'MARKDOWN_UNAVAILABLE'],
]) {
  test('fail closed on ' + status + ' at ' + action, async (t) => {
    const { run, calls, closed } = fixture(t, { [action]: () => reply });
    const result = await run({ ...example, ...(action === 'attach' && { contextMode: 'file' }) });
    assert.equal(result.status, status);
    assert.equal(result.savedNotePath, undefined);
    const submitted = ['submit', 'observe', 'copy'].includes(action);
    assert.equal(result.submitted, submitted && reply.invoked !== false);
    assert.equal(calls.filter((call) => call.action === 'submit').length, Number(submitted));
    assert.equal(closed(), true);
    if (action === 'attach') assert.equal(existsSync(calls.at(-1).file), false);
  });
}

test('generation deadline never returns a partial reply or resends', async (t) => {
  const { calls, run, options } = fixture(t, { observe: () => ({ finished: false }) });
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  options.pause = async () => { now += 16000; };
  const result = await run({ ...example, timeoutSeconds: 15 });
  assert.equal(result.status, 'GENERATION_TIMEOUT');
  assert.equal(result.submitted, true);
  assert.equal(calls.filter(({ action }) => action === 'submit').length, 1);
  assert.equal(calls.some(({ action }) => action === 'copy'), false);
});

test('UIA disconnect after submit is terminal and does not expose native errors', async (t) => {
  const { run, calls } = fixture(t, { submit: () => { throw new Error('private native error'); } });
  const result = await run();
  assert.equal(result.submitted, true);
  assert.equal(result.status, 'DESKTOP_BRIDGE_FAILED');
  assert.doesNotMatch(JSON.stringify(result), /private native error/);
  assert.equal(calls.filter((call) => call.action === 'submit').length, 1);
});

test('a verified pre-invoke rejection reports no send, and does not retry', async (t) => {
  const { run, calls } = fixture(t, {
    submit: () => { throw Object.assign(new Error(), { status: 'SEND_NOT_FOUND', invoked: false }); },
  });
  const result = await run();
  assert.equal(result.status, 'SEND_NOT_FOUND');
  assert.equal(result.submitted, false);
  assert.equal(calls.filter((call) => call.action === 'submit').length, 1);
});

test('desktop default model is isolated from Chrome and explicit full mode may disable saving', async (t) => {
  const { cfg, run, calls } = fixture(t);
  cfg.chrome = { defaultModel: 'Neon High' };
  cfg.desktop.defaultModel = 'Gemini 4 Carbon';
  const result = await run({ prompt: 'plain question', returnMode: 'full', saveNote: false, maxReturnChars: 10000 });
  assert.equal(calls[1].model, cfg.desktop.defaultModel);
  assert.equal(calls[1].skill, '');
  assert.equal(result.responseText, markdown);
  assert.equal(result.savedNotePath, null);
  assert.equal(result.archive.status, 'disabled');
});

test('nonblocking ask confirms a new query before PENDING and never copies or resends', async (t) => {
  const observations = [{ finished: false }, { turnId, finished: false }];
  const { run, calls, closed } = fixture(t, { observe: () => observations.shift() });
  const result = await run({ ...example, waitForCompletion: false });
  assert.equal(result.status, 'PENDING');
  assert.equal(result.submission, 'confirmed');
  assert.equal(result.turnId, turnId);
  assert.equal(result.complete, false);
  assert.equal(result.savedNotePath, undefined);
  assert.ok(closed());
  assert.deepEqual(calls.map((x) => x.action), ['connect', 'prepare', 'compose', 'submit', 'observe', 'observe']);
  assert.ok(!JSON.stringify(result.diagnostics).includes(example.skill));
});

test('reconnecting without state and subsequent pinned reads preserve the entire file once', async (t) => {
  const initial = fixture(t);
  const submitted = await initial.run({ ...example, waitForCompletion: false });
  const body = '首段\n\n' + '甲乙丙\n'.repeat(15000) + '尾段🌲\n';
  const results = [];
  for (const args of [{}, { turnId: submitted.turnId, title: 'different', target: 'desktop' }]) {
    const { options, calls } = fixture(t, {
      connect: () => ({ ...ready, focused: false }),
      copy: () => ({ ...snapshot, sourceSha256: digest(body), fragments: body.split('\n'), markdown: body.replaceAll('\n', '\r\n') }),
    });
    const cfg = { localNotesDir: initial.cfg.localNotesDir };
    const result = await routeGemini('read_active', args, cfg, options);
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.submission, 'read_only');
    assert.equal(result.truncated, false);
    assert.equal(result.responseText, body);
    assert.ok(readFileSync(result.savedNotePath, 'utf8').endsWith(body + '\n'));
    assert.equal(calls[0].readOnly, true);
    assert.equal(calls[0].recover, true);
    assert.deepEqual(calls.slice(1).map((x) => x.action), ['observe', 'observe', 'observe', 'copy']);
    results.push(result);
  }
  assert.equal(results[1].savedNotePath, results[0].savedNotePath);
  assert.equal(results[1].archive.reused, true);
});

test('pinned read rejects a replaced window or changed latest turn before copying', async (t) => {
  for (const observe of [() => snapshot, () => ({ changed: true }), () => ({ finished: false })]) {
    const { run, calls } = fixture(t, { observe });
    const result = await run({ turnId: 'b'.repeat(64) }, 'read_active');
    assert.equal(result.status, 'TURN_CHANGED');
    assert.equal(calls.length, 2);
    assert.equal(result.responseText, undefined);
  }
});

test('read fails safely on an empty conversation or invalid input and never selects Chrome', async (t) => {
  const { run, calls } = fixture(t, { observe: () => ({}) });
  for (const args of [{ turnId: 'not-valid' }, { target: 'chrome' }, { skill: example.skill }, { prompt: 'x' }]) {
    assert.equal((await run(args, 'read_active')).ok, false);
  }
  assert.equal(calls.length, 0);
  assert.equal((await run({}, 'read_active')).status, 'NO_ACTIVE_TURN');
});

test('one budget includes queueing, context, setup and waiting and never exceeds 135 seconds', async (t) => {
  let now = 5000;
  t.mock.method(Date, 'now', () => now);
  const { run, calls, options } = fixture(t, {
    connect: () => { now += 25000; return ready; },
    observe: () => ({ turnId, finished: false }),
  });
  options.started = 0;
  options.pause = async (ms) => { now += ms; };
  const result = await run({ ...example, timeoutSeconds: 600 });
  assert.equal(result.status, 'PENDING');
  assert.equal(result.diagnostics.elapsedMs, 135000);
  assert.equal(result.diagnostics.stagesMs.connect, 25000);
  assert.equal(calls.filter((x) => x.action === 'submit').length, 1);
  const expired = await run({ ...example, timeoutSeconds: 30 });
  assert.equal(expired.submission, 'not_sent');
  assert.equal(calls.filter((x) => x.action === 'connect').length, 1);
});

test('read while generating can resume after a bounded wait without archiving a stale answer', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const { run, calls, options } = fixture(t, { observe: () => ({ turnId, finished: false }) });
  options.pause = async (ms) => { now += ms; };
  const result = await run({ timeoutSeconds: 3 }, 'read_active');
  assert.equal(result.status, 'PENDING');
  assert.equal(result.turnId, turnId);
  assert.equal(result.diagnostics.elapsedMs, 3000);
  assert.equal(result.responseText, undefined);
  assert.ok(calls.every((x) => ['connect', 'observe'].includes(x.action)));
});

test('hung UIA is bounded, aborted and closed without any operation on Gemini', async (t) => {
  const { options, run, closed } = fixture(t, { connect: () => new Promise(() => {}) });
  let aborted = false;
  options.connect().abort = () => { aborted = true; };
  const result = await run({ timeoutSeconds: 0.06 }, 'read_active');
  assert.equal(result.status, 'UIA_TIMEOUT');
  assert.ok(aborted && closed());
});

test('transport loss on invoke is uncertain while an explicit pre-invoke failure is not sent', async (t) => {
  for (const invoked of [undefined, false]) {
    const { run, calls } = fixture(t, { submit: () => { throw Object.assign(new Error('secret'), { invoked }); } });
    const result = await run({ ...example, waitForCompletion: false });
    assert.equal(result.submission, invoked === false ? 'not_sent' : 'unknown');
    assert.equal(result.ok, false);
    assert.equal(calls.filter((x) => x.action === 'submit').length, 1);
  }
});

test('refuse wrong, truncated and blank Markdown even after a stable footer', async (t) => {
  for (const bad of ['stale', markdown.slice(0, -7), ' \n']) {
    const { run } = fixture(t, { copy: () => ({ ...snapshot, sourceSha256: digest(bad), markdown: bad, fragments: markdown.split('\n') }) });
    const result = await run({}, 'read_active');
    assert.equal(result.ok, false);
    assert.equal(result.savedNotePath, undefined);
    assert.equal(result.responseText, undefined);
  }
});

test('user edits to a same-turn archive are never overwritten', async (t) => {
  const { run } = fixture(t);
  const first = await run();
  const replacement = readFileSync(first.savedNotePath, 'utf8').replace('FIRST', 'OTHER');
  writeFileSync(first.savedNotePath, replacement);
  const second = await run({ turnId }, 'read_active');
  assert.equal(second.status, 'ARCHIVE_FAILED');
  assert.equal(readFileSync(first.savedNotePath, 'utf8'), replacement);
});

test('MCP stdio can resume across processes with a synthetic UIA pipe and read back the same Markdown', (t) => {
  const { cfg } = fixture(t);
  const config = join(cfg.localNotesDir, 'storage.config.json');
  writeFileSync(config, JSON.stringify(cfg));
  // No real processes or controls inside the test server. Exercise the production JSON-lines adapter.
  const preload = join(cfg.localNotesDir, 'fake-uia.mjs');
  writeFileSync(preload, [
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "import { PassThrough } from 'node:stream';",
    "import { EventEmitter } from 'node:events';",
    'const snapshot = ' + JSON.stringify(snapshot) + ';',
    'const markdown = ' + JSON.stringify(markdown) + ';',
    'const ready = ' + JSON.stringify(ready) + ';',
    function fakeSpawn() {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), kill() { throw Error('unexpected kill'); },
        });
        child.stdin.on('data', (line) => {
          const { action, recover, readOnly } = JSON.parse(line.toString());
          let response;
          if (action === 'connect' && recover && readOnly) response = ready;
          else if (action === 'observe') response = snapshot;
          else if (action === 'copy') response = { ...snapshot, fragments: markdown.split('\n'), markdown };
          else throw Error('unexpected operation');
          child.stdout.write(JSON.stringify(response) + '\n');
        });
        child.stdin.on('end', () => { child.stdout.end(); child.emit('exit'); });
        return child;
    }.toString(),
    "Object.defineProperty(process, 'platform', { value: 'win32' }); process.env.SystemRoot ||= '/fake';",
    'cp.spawn = fakeSpawn; syncBuiltinESMExports();',
  ].join('\n'));
  const invoke = (name, args, fake) => {
    const child = spawnSync(process.execPath, [
      ...(fake ? ['--import', pathToFileURL(preload).href] : []), 'mcp/server.mjs', '--config', config,
    ], {
      input: JSON.stringify({ id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n',
      windowsHide: true, encoding: 'utf8', timeout: 12000,
    });
    assert.equal(child.status, 0, child.stderr);
    const response = JSON.parse(child.stdout).result;
    assert.equal(response.isError, false);
    return JSON.parse(response.content[0].text);
  };
  const receipt = invoke('gemini_web_read_active', { turnId }, true);
  assert.equal(receipt.responseText, markdown);
  let body = '';
  const notePath = receipt.savedNotePath;
  const index = invoke('gemini_web_read_note', { notePath });
  for (const { id: section } of index.sections) {
    let offset = 0;
    do {
      const page = invoke('gemini_web_read_note', { notePath, section, offset, maxChars: 6000 });
      body += page.text;
      offset = page.nextOffset;
    } while (offset !== null);
  }
  assert.equal(body, markdown);
});

test('deadline racing extraction returns the verified turn without partial text', async (t) => {
  const { run } = fixture(t, {
    copy: () => { throw Object.assign(new Error(), { status: 'UIA_TIMEOUT' }); },
  });
  const result = await run();
  assert.equal(result.status, 'PENDING');
  assert.equal(result.turnId, turnId);
  assert.equal(result.reason, 'UIA_TIMEOUT');
  assert.equal(result.responseText, undefined);
});

test('desktop never enters submit with an exhausted preparation budget', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const { run, calls } = fixture(t, { compose: () => {
    now += 12000;
    return { verified: true, files: 0, model: ready.currentModel, skill: example.skill };
  } });
  const result = await run({ ...example, timeoutSeconds: 15, waitForCompletion: false });
  assert.equal(result.status, 'INSUFFICIENT_SUBMIT_TIME');
  assert.equal(result.submission, 'not_sent');
  assert.ok(!calls.some((call) => call.action === 'submit'));
});

test('refuse a changed native digest before writing the recovered note', async (t) => {
  const { run } = fixture(t, {
    copy: () => ({ ...snapshot, sourceSha256: digest(markdown + '\n'), markdown, fragments: [markdown] }),
  });
  const result = await run({}, 'read_active');
  assert.equal(result.status, 'MARKDOWN_MISMATCH');
  assert.equal(result.savedNotePath, undefined);
});
