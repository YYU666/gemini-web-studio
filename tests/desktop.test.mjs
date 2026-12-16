import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createWarmUiaPool, routeGemini } from '../mcp/desktop.mjs';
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
        case 'prepare': return { currentModel: 'Carbon 高', modelVerified: true, fresh: true, skillVerified: !!data.skill, skill: data.skill };
        case 'attach': files++; return { ready: true, file: basename(data.file) };
        case 'compose': return { verified: true, model: 'Carbon 高', files, skillVerified: true, skill: calls.find((x) => x.action === 'prepare').skill };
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

test('missing targets and legacy Chrome defaults stay on ego, explicit targets override config', async (t) => {
  const { cfg, options, calls } = fixture(t);
  const chromeCalls = [];
  options.chrome = Object.fromEntries(['ask', 'status', 'open'].map((op) => [op, async (args) => {
    chromeCalls.push([op, args]); return { status: 'READY', chromeRunning: true, hasInput: true, legacy: true };
  }]));
  for (const op of ['status', 'open', 'ask']) {
    options.ego = { cli: () => { throw Object.assign(Error(), { status: 'EGO_NOT_RUNNING' }); } };
    for (const config of [{}, { target: 'chrome' }]) {
      const result = await routeGemini(op, {}, config, options);
      assert.equal(result.backend, 'ego-gemini');
      assert.equal(result.status, 'EGO_NOT_RUNNING');
    }
    assert.equal((await routeGemini(op, { target: 'chrome' }, cfg, options)).backend, 'chrome-cdp');
  }
  assert.equal((await routeGemini('status', { target: 'desktop' }, { target: 'chrome' }, options)).backend, 'windows-uia');
  assert.equal((await routeGemini('ask', { target: 'desk' }, cfg, options)).status, 'INVALID_TARGET');
  assert.equal((await routeGemini('ask', { skill: example.skill }, {}, options)).status, 'DESKTOP_SKILL_ONLY');
  assert.equal((await routeGemini('ask', example, cfg, { ...options, platform: 'linux' })).status, 'DESKTOP_WINDOWS_ONLY');
  assert.equal(chromeCalls.length, 3);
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
  for (const tool of list.tools.slice(0, 3)) assert.deepEqual(tool.inputSchema.properties.target.enum, ['chrome', 'desktop', 'ego']);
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
    return { verified: true, files: 0, model: ready.currentModel, skillVerified: true, skill: example.skill };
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

test('skill requires UIA selection evidence at prepare and compose, not the echoed request', async (t) => {
  for (const action of ['prepare', 'compose']) {
    const { run, calls } = fixture(t, { [action]: () => ({
      fresh: true, currentModel: ready.currentModel, modelVerified: true,
      verified: true, files: 0, model: ready.currentModel, skill: example.skill,
    }) });
    const result = await run({ ...example, newChat: true });
    assert.equal(result.status, 'SKILL_UNCONFIRMED');
    assert.equal(result.submitted, false);
    assert.equal(calls.at(-1).action, action);
  }
});

test('Windows UIA selects a visible skill on the new editor before writing and rechecks before sending',
  { skip: process.platform !== 'win32' }, () => {
    const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', 'tests/windows-skill.ps1'],
      { encoding: 'utf8', windowsHide: true });
    assert.equal(child.status, 0, child.stdout + child.stderr);
  });

// Synthetic Carbon 高 response. Build UIA independently of the bridge's Markdown parser.
function carbonReport() {
  const source = [], ui = [];
  const line = (raw, ...visible) => { source.push(raw); ui.push(...visible); };
  line('# 河岸监测周报', '河岸监测周报');
  const stations = ['北桥', '东堤', '石滩', '芦苇湾', '入海口'];
  for (let i = 1; i <= 36; i++) {
    const name = stations[i % stations.length];
    const location = `第 ${i} 组 · ${name}`;
    line('\n## ' + location, location);
    const assessment = `下游第 ${i * 7} 号断面与上月相比，流量变化 ${i + 2}%。现场记录显示岸边水草覆盖率为 ${i + 33}%，需复查采样时刻与风向。`;
    line(assessment, assessment.slice(0, 14), assessment.slice(14));
    line('| 站点 | 样本数 | 复核 |');
    line('| :--- | ---: | :---: |');
    line(`| **${name}** | ${i * 31} | 已完成 |`);
    ui.push({ rows: 2, columns: 3, cells: [['站点'], ['样本数'], ['复核'], [name], [String(i * 31)], ['已', '完成']] });
    line('请参阅[本组台账](https://example.invalid/' + i + ')并核实记录。', '请参阅本组台账并核实记录。');
    if (i % 6 === 0) {
      line('```js', 'JavaScript', '复制代码');
      const code = `const ok${i} = (n) => n >= ${i} && n < ${i * 4};`;
      line(code, code);
      line('```');
    }
  }
  const end = '复核结束，下一轮以雨季前的数据为准。';
  const room = 7644 - source.join('\n').length - end.length - 2;
  const note = '备注：请逐一核对校准日期、断面编号和样本容量。'.repeat(100).slice(0, room);
  line(note, note);
  line(end, end);
  const raw = source.join('\n');
  assert.equal(raw.length, 7644);
  assert.ok(Buffer.byteLength(raw) >= 7 * 1024);
  return { raw, ui };
}

test('7644-character Carbon 高 table, code controls and split UIA text preserve Markdown and hash', async t => {
  const { raw, ui } = carbonReport();
  for (const op of ['ask', 'read_active']) {
    const { run } = fixture(t, { copy: () => ({
      ...snapshot, sourceSha256: digest(raw), fragments: ui, markdown: raw.replaceAll('\n', '\r\n'),
    }) });
    const result = await run(op === 'ask' ? { ...example, newChat: true, maxReturnChars: 10000 } : { turnId }, op);
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.responseText, raw);
    assert.equal(result.markdownSha256, digest(raw));
    assert.ok(readFileSync(result.savedNotePath, 'utf8').endsWith(raw + '\n'));
  }
});

test('reject matching ends, common templates, reordered body, gaps, truncation and altered code', async t => {
  const { raw, ui } = carbonReport();
  const sections = raw.split('\n## ');
  for (const [bad, fragments] of [
    [raw, [ui[0], ui.at(-1)]],
    [raw, ui.filter(x => typeof x !== 'string' || (!x.includes('断面') && !x.includes('采样')))],
    [raw, ui.flatMap(x => typeof x === 'string' ? x : x.cells.flat())],
    [raw.replace('| 31 | 已完成 |', '| 31已完成 | |'), ui],
    [raw.replace('第 126 号', '第 127 号'), ui],
    [raw.replace(sections[16], sections[17]), ui],
    [[...sections.slice(0, 9), sections[10], sections[9], ...sections.slice(11)].join('\n## '), ui],
    [raw.replace(sections[22], ''), ui],
    [raw.slice(0, -6), ui],
    [raw.replace('>= 18', '<= 18'), ui],
    [raw.replace('ok12', 'OK12'), ui],
    [raw.replace('>= 18', '<= 18'), raw.split('\n')],
    [raw.replace('ok12', 'OK12'), raw.split('\n')],
    [raw + 'extra', raw.split('\n')],
    [raw.replace('>= 18', '>= 18 + 5'), raw.split('\n')],
  ]) {
    const { run } = fixture(t, { copy: () => ({ ...snapshot, sourceSha256: digest(bad), fragments, markdown: bad }) });
    const result = await run({ turnId }, 'read_active');
    assert.equal(result.status, 'MARKDOWN_MISMATCH');
    assert.equal(result.savedNotePath, undefined);
    assert.equal(result.responseText, undefined);
  }
});

test('keep table cell boundaries and literal code even with highlighted token fragments', async t => {
  const raw = '## Survey\n| A | B |\n| --- | --- |\n| 1 | 23 |\n~~~python\nif x != 3:\n    print("A B")\n~~~\nEnd';
  const grid = { rows: 2, columns: 2, cells: [['A'], ['B'], ['1'], ['23']] };
  const ui = ['Survey', grid, 'Python', 'Copy code', 'if ', 'x', ' != 3:', '    print("A B")', 'End'];
  for (const [text, status] of [
    [raw, 'COMPLETED'],
    [raw.replace('1 | 23', '12 | 3'), 'MARKDOWN_MISMATCH'],
    [raw.replace('!=', '=='), 'MARKDOWN_MISMATCH'],
    [raw.replace('A B', 'AB'), 'MARKDOWN_MISMATCH'],
    [raw.replace('    print', '  print'), 'MARKDOWN_MISMATCH'],
    [raw.replace('~~~\nEnd', 'End'), 'MARKDOWN_MISMATCH'],
  ]) {
    const { run } = fixture(t, { copy: () => ({ ...snapshot, sourceSha256: digest(text), fragments: ui, markdown: text }) });
    const result = await run({ turnId }, 'read_active');
    assert.equal(result.status, status);
  }
});

const tableReport = (north = '北桥 | 15 |', south = '南桥 | 31 | 已完成') =>
  `前文\n| 站点 | 数量 | 结果 |\n| --- | --- | --- |\n| ${north} |\n| ${south} |\n后文`;

async function checkTable(t, state, text, valid) {
  const { run, cfg } = fixture(t, {
    observe: () => {
      if (state.error) throw Object.assign(new Error(), { status: state.error });
      return state;
    },
    copy: () => ({ ...state, sourceSha256: digest(text), markdown: text }),
  });
  const result = await run({}, 'read_active');
  assert.equal(result.status, valid ? 'COMPLETED' : 'MARKDOWN_MISMATCH');
  if (valid) {
    assert.equal(result.responseText, text);
    assert.ok(readFileSync(result.savedNotePath, 'utf8').endsWith(text + '\n'));
  } else {
    assert.equal(result.responseText, undefined);
    assert.equal(result.savedNotePath, undefined);
    assert.deepEqual(readdirSync(cfg.localNotesDir), []);
  }
}

test('native paired breaks in a grid cell preserve the original Markdown and reject ambiguous copies', async t => {
  const gap = '<br>\n\n<br>';
  const text = ['Overview', '| Stop | Route | Time |', '| --- | --- | --- |',
    '| A | red' + gap + 'blue' + gap + 'green | 18 |', '| B | north | 21 |', 'End'].join('\n');
  const grid = { rows: 3, columns: 3, cells: [
    ['Stop'], ['Route'], ['Time'], ['A'], ['red blue green'], ['18'], ['B'], ['north'], ['21'],
  ] };
  const ui = ['Overview', grid, 'End'];
  for (const [label, source, fragments, valid] of [
    ['full matching grid', text, ui, true],
    ['only a single paired break', text.replace('blue' + gap, 'blue '), ui, true],
    ['missing piece', text.replace('blue' + gap, ''), ui, false],
    ['truncated row', text.slice(0, text.indexOf('green')), ui, false],
    ['wrong order', text.replace('blue' + gap + 'green', 'green' + gap + 'blue'), ui, false],
    ['borrow from next column', text.replace('green | 18', 'green 1 | 8'), ui, false],
    ['wrong internal spacing', text.replace('green', 'gr een'), ui, false],
    ['missing break space', text.replace(gap, ''), ui, false],
    ['no grid', text, [text], false],
    ['no reliable cells', text, ['Overview', { ...grid, cells: grid.cells.flat() }, 'End'], false],
    ['extra UI text after matching end', text, [...ui, 'additional paragraph'], false],
    ['extra source text', text + '\nextra', ui, false],
    ['orphan break', text.replace(gap, '<br>\n\n'), ui, false],
    ['unmarked line wrapping', text.replace(gap, '\n\n'), ui, false],
    ['misplaced pipe', text.replace('blue', 'bl|ue'), ui, false],
    ['extra row', text.replace('End', '| A | red blue green | 18 |\nEnd'), ui, false],
    ['unclosed last column', text.replace('18 |', '18'), ui, false],
    ['literal code is not a break', text.replace('red', '`red').replace('green', 'green`'), ui, false],
  ]) await t.test(label, st => checkTable(st, { ...snapshot, fragments }, source, valid));
});

test('native math requires same-copy HTML, ordered UIA coverage and grid coordinates', async t => {
  const math = s => '<span class="math-inline" data-math="' + s + '">$' + s + '$</span>';
  const raw = ['### Day', '', 'First $x_1$ value', '', '* **Last** $y$ value', '',
    '| Key | Count |', '| --- | --- |', '| A $z$ B | 12 |', '', '---', '', '### Notes', '',
    '```js', 'a  = "$x$";', '```', '', 'Done'].join('\n');
  const html = '<div class="markdown-main-panel"><h3>Day</h3><div>First ' + math('x_1') +
    ' value</div><ul><li><p><b>Last</b> ' + math('y') + ' value</p></li></ul>' +
    '<table><thead><tr><td>Key</td><td>Count</td></tr></thead><tbody><tr><td>A ' + math('z') +
    ' B</td><td>12</td></tr></tbody></table><h3>Notes</h3>' +
    '<response-element><code-block><div class="code-block"><div class="code-block-decoration">' +
    '<span>Example</span><div><button></button></div></div><pre><code>a  = "$x$";</code></pre></div>' +
    '</code-block></response-element><div>Done</div></div>';
  const grid = { rows: 2, columns: 2, cells: [['Key'], ['Count'], ['A B'], ['12']], ranges: ['Key', 'Count', 'A \n B', '12'] };
  const fragments = ['Day', 'First 𝑥1 value', 'Last 𝑦 value', grid, 'Notes', 'Example', 'a  = ', '"$x$";', 'Done'];
  const change = (i, value) => fragments.with(i, value);
  const payload = { fragments, html, codeRanges: [{ start: 5, count: 2 }] };
  for (const [label, source, changes, valid] of [
    ['complete source', raw, {}, true],
    ['missing HTML', raw, { html: undefined }],
    ['missing formula', raw.replace('$z$', ''), {}],
    ['extra formula in HTML', raw, { html: html.replace('Done', 'Done' + math('q')) }],
    ['formula moved in native source', raw.replace('A $z$ B', '$z$ A B'), {}],
    ['formula in different row', raw, { html: html.replace(math('z'), '').replace('Key', 'Key' + math('z')) }],
    ['missing surrounding word', raw, { fragments: change(1, '𝑥1 value') }],
    ['missing UIA math glyph', raw, { fragments: change(1, 'First  value') }],
    ['wrong hidden item', raw, { fragments: change(3, { ...grid, ranges: grid.ranges.with(2, 'A 𝑏 B') }) }],
    ['missing UIA text range', raw, { fragments: change(3, { ...grid, ranges: undefined }) }],
    ['shifted placeholder', raw, { fragments: change(3, { ...grid, ranges: grid.ranges.with(2, '\nA  B') }) }],
    ['missing grid name', raw, { fragments: change(3, { ...grid, cells: grid.cells.with(2, []) }) }],
    ['mislabeled role', raw, { html: html.replace('<span>Example', '<span class="math-inline" data-math="x">Example') }],
    ['missing code run', raw, { codeRanges: [{ start: 5, count: 1 }] }],
    ['unknown tag', raw, { html: html.replace('Done', 'Done<script></script>') }],
    ['duplicated attribute', raw, { html: html.replace('data-math="y"', 'data-math="y" data-math="y"') }],
    ['truncated HTML and Markdown', raw.slice(0, -6), { html: html.replace('<div>Done</div>', '') }],
    ['changed formula', raw.replace('$x_1$', '$x_2$'), {}],
    ['different rendered symbol', raw, { fragments: change(1, 'First 𝑎1 value') }],
    ['different HTML source', raw, { html: html.replace('data-math="y"', 'data-math="b"') }],
    ['cross paragraph', raw, { html: html.replace(math('y'), math('x_1')).replace(math('x_1'), math('y')) }],
    ['cross column', raw, { html: html.replace(math('z'), '').replace('12', math('z') + '12') }],
    ['wrong location', raw, { html: html.replace('A ' + math('z'), math('z') + ' A') }],
    ['no placeholder', raw, { fragments: change(3, { ...grid, ranges: grid.ranges.with(2, 'A B') }) }],
    ['formula in code', raw, { html: html.replace('$x$', math('x')) }],
    ['fake marker', raw, { html: html.replace('math-inline', 'math-inline-other') }],
    ['wrong heading', raw, { html: html.replaceAll('h3', 'h2') }],
    ['hidden extra content', raw, { html: html.replace('Done', 'Done<span hidden>extra</span>') }],
    ['unclosed tag', raw, { html: html.slice(0, -6) }],
    ['no grid', raw, { fragments: change(3, 'Key Count A B 12') }],
    ['shifted grid', raw, { fragments: change(3, { ...grid, columns: 1 }) }],
    ['code decoration is ordinary prose', raw, { codeRanges: [] }],
    ['code space', raw, { fragments: change(6, 'a = ') }],
    ['truncated UIA', raw, { fragments: fragments.slice(0, -1) }],
    ['truncated Markdown', raw.slice(0, -4), {}],
    ['extra source', raw + '\nExtra', {}],
    ['extra text', raw, { fragments: [...fragments, 'Example'] }],
  ]) await t.test(label, async st => {
    const { run, cfg } = fixture(st, {
      copy: () => ({ ...snapshot, ...payload, ...changes, sourceSha256: digest(source), markdown: source }),
    });
    const r = await run({ turnId }, 'read_active');
    assert.equal(r.status, valid ? 'COMPLETED' : 'MARKDOWN_MISMATCH');
    if (!valid) return assert.deepEqual(readdirSync(cfg.localNotesDir), []);
    assert.equal(r.responseText, raw);
    assert.equal(r.markdownSha256, digest(raw));
    assert.equal(r.formulaVerification.count, 3);
    assert.equal(r.formulaVerification.source, 'native-markdown+same-copy-html');
    assert.ok(readFileSync(r.savedNotePath, 'utf8').endsWith(raw + '\n'));
    assert.ok(!JSON.stringify(r).includes('data-math'));
  });
});

test('math syntax and literal dollars preserve legacy calls without HTML', async t => {
  for (const text of ['Pay $2 or $3 today', '`$x$`', '```txt\n$k$\n```']) {
    await checkTable(t, { ...snapshot, fragments: [text] }, text, true);
  }
  await checkTable(t, { ...snapshot, fragments: ['Formula $x$'] }, 'Formula $x$', false);
  for (const [src, visible, valid] of [
    ['\\frac{1}{2}', '12', true],
    ['\\frac{1}{2}', '21', false],
    ['v_{\\text{new}}', '𝑣new', true],
    ['\\unknown{a}', '𝑎', false],
    ['\\frac{1}', '1', false],
    ['\\vert{}b\\vert{}', '∣𝑏∣', true],
    ['\\nabla b \\approx 2', '∇𝑏≈2', true],
    ['\\in [2,4]', '∈[2,4]', true],
  ]) {
    const text = '1. *See* $' + src + '$ now';
    const html = '<div class="markdown-main-panel"><ol start="1"><li><p><i>See</i> ' +
      '<span class="math-inline" data-math="' + src + '">$' + src + '$</span> now</p></li></ol></div>';
    await checkTable(t, { ...snapshot, fragments: ['See ' + visible + ' now'], html }, text, valid);
  }
});

test('table code spacing needs the exact item range and the matching accessible name', async t => {
  const text = '| A | B |\n| - | - |\n| **x`a b`y**`z` | 12 |';
  const cells = [['A'], ['B'], ['x a b y z'], ['12']];
  const ranges = ['A', 'B', 'xa byz', '12'];
  const grid = { rows: 2, columns: 2, cells, ranges };
  const change = (name, range) => ({
    ...grid, cells: [['A'], ['B'], [name], ['12']], ranges: ['A', 'B', range, '12'],
  });
  for (const [label, source, fragments, valid] of [
    ['nested and adjacent runs', text, [grid], true],
    ['no added spaces', text, [change('xa byz', 'xa byz')], true],
    ['native closing order', text.replace('**x`a b`y**`z`', '**label `xy**`.'), [change('label xy .', 'label xy.')], true],
    ['closing order without range', text.replace('**x`a b`y**`z`', '**label `xy**`.'),
      [{ ...change('label xy.', 'label xy.'), ranges: undefined }], false],
    ['literal stars in the range', text.replace('**x`a b`y**`z`', '**label `xy**`.'), [change('label xy .', 'label xy**.')], false],
    ['unclosed code', text.replace('**x`a b`y**`z`', '**label `xy**.'), [change('label xy .', 'label xy.')], false],
    ['literal bold inside code', text.replace('**x`a b`y**', '`**x**`'), [change('**x** z', '**x**z')], true],
    ['missing range', text, [{ ...grid, ranges: undefined }], false],
    ['incomplete ranges', text, [{ ...grid, ranges: ranges.slice(0, 3) }], false],
    ['unrelated name', text, [change('x ab y z', 'xa byz')], false],
    ['shifted range', text, [change('x a b y z', 'x a byz')], false],
    ['extra space inside literal code', text.replace('a b', 'a  b'), [grid], false],
    ['dropped space in the excerpt', text, [change('x a b y z', 'xa  byz')], false],
    ['missing accessible name hides body text', text.replace('12', ''), [{
      ...grid, cells: [...cells.slice(0, 3), []],
    }], false],
    ['spaces in source match only padded name', text.replace('x`a b`y**`z`', 'x `a b` y** `z`'), [grid], false],
    ['missing formula in both UI sources', text.replace('y**', 'y$k$**'), [grid], false],
    ['wrong code order', text.replace('a b', 'b a'), [grid], false],
    ['wrong column', text.replace('`z` | 12', '| `z`12'), [grid], false],
    ['extra trailing prose', text, [grid, 'x'.repeat(51)], false],
    ['flat data', text, [text], false],
  ]) await t.test(label, st => checkTable(st, { ...snapshot, fragments }, source, valid));
});

test('PowerShell grid extraction through Node verifies the same cells and refuses ambiguous layouts',
  { skip: process.platform !== 'win32' }, async t => {
    const child = spawnSync('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-File', 'tests/windows-turn.ps1', '-TableFixtures'],
      { encoding: 'utf8', windowsHide: true });
    assert.equal(child.status, 0, child.stderr);
    const states = Object.fromEntries(child.stdout.trim().split(/\r?\n/).map(line => {
      const state = JSON.parse(line);
      return [state.case, state];
    }));
    const left = tableReport(), right = tableReport('北桥 | | 15'), merged = tableReport(undefined, '南桥 | 31已完成 |');
    for (const [label, key, text, valid] of [
      ['legitimate empty last cell', 'left', left, true],
      ['legitimate empty middle cell', 'right', right, true],
      ['ordered fragments inside one cell', 'split', left, true],
      ['name padding with a cell range', 'range', left.replace('北桥', '北`桥`'), true],
      ['range contradicts padded name', 'range', left.replace('北桥', '北 `桥`'), false],
      ['empty name but range has text', 'silent', left, false],
      ['multi-fragment cell next to empty cell', 'merged', merged, true],
      ['cell contains different spacing', 'left', left.replace('15', '1 5'), false],
      ['missing trailing cell', 'left', tableReport('北桥 | 15'), false],
      ['changed text order inside one cell', 'split', left.replace('已完成', '完成已'), false],
      ['empty moved left', 'left', right, false],
      ['empty moved right', 'right', left, false],
      ['merge two cells', 'left', merged, false],
      ['split one cell', 'merged', left, false],
      ['borrow across rows', 'left', tableReport('北桥 | 15 | 南桥', ' | 31 | 已完成'), false],
      ['span cannot prove boundaries', 'span', left, false],
      ['missing grid item', 'missing', left, false],
      ['unstructured empty cell', 'flat', left, false],
    ]) await t.test(label, st => checkTable(st, states[key], text, valid));
    await t.test('the wire keeps every cell including empty and multi-fragment ones', () => {
      assert.deepEqual(states.split.fragments, ['前文', {
        rows: 3, columns: 3,
        cells: [['站点'], ['数量'], ['结果'], ['北', '桥'], ['15'], [], ['南桥'], ['31'], ['已', '完', '成']],
      }, '后文']);
    });
    await t.test('different column positions change the turn signature', () => {
      assert.notEqual(states.left.signature, states.right.signature);
      assert.notEqual(states.left.signature, states.merged.signature);
    });
  });

test('unstructured UIA text cannot justify empty or merged cells', async t => {
  const fragments = ['前文', '站点', '数量', '结果', '北桥', '15', '正常', '南桥', '31', '已完成', '后文'];
  for (const [ui, text] of [
    [fragments, tableReport('北桥 | 15 | 正常')],
    [fragments, tableReport('北桥 | 15 | 正常', '南桥 | 31已完成 |')],
    [fragments, tableReport('北桥 | 15 | 正常南桥', ' | 31 | 已完成')],
    [fragments.flatMap(s => s === '北桥' ? ['北', '桥'] : [s]), tableReport('北桥 | 15 | 正常')],
    [['前文', '站点 数量 结果', '北桥 15', '南桥 31 已完成', '后文'], tableReport()],
  ]) await checkTable(t, { ...snapshot, fragments: ui }, text, false);
});

for (const [kind, raw, grid] of [
  ['single column', '| 数量 |\n| --- |\n| 15 |',
    { rows: 2, columns: 1, cells: [['数量'], ['15']] }],
  ['short delimiter', '| 数量 | 备注 |\n| -- | -- |\n| 15 | 完成 |',
    { rows: 2, columns: 2, cells: [['数量'], ['备注'], ['15'], ['完成']] }],
]) {
  test(`Markdown table detection: ${kind}`, async t => {
    for (const [label, fragments, valid] of [
      ['verified grid', [grid], true],
      ['raw Markdown without a grid', raw.split('\n'), false],
      ['missing UIA fragments', [], false],
      ['flat text would hide changed spacing', raw.replace('15', '1 5').split('\n'), false],
      ['grid with changed spacing', [{ ...grid, cells: grid.cells.map(c => c[0] === '15' ? ['1 ', '5'] : c) }], false],
      ['grid with wrong width', [{ ...grid, columns: grid.columns + 1 }], false],
    ]) await t.test(label, st => checkTable(st, { ...snapshot, fragments }, raw, valid));
  });
}

test('Markdown table detection rejects inconsistent widths before a flat equality shortcut', async t => {
  for (const raw of [
    '| 数量 |\n| -- | -- |\n| 15 |',
    '| 数量 | 备注 |\n| --- |\n| 15 | 完成 |',
    '| 数量 | 备注 |\n| - | - |\n| 15 |',
    '| 数量 | 备注 |\n| -- | |\n| 15 | 完成 |',
  ]) await checkTable(t, { ...snapshot, fragments: [raw] }, raw, false);
});

test('Markdown table detection respects fences, ordinary prose, alignment and escaped pipes', async t => {
  const code = '| 数量 |\n| -- |\n| 15 |';
  const grid = { rows: 2, columns: 2, cells: [['项目|别名'], ['数量'], ['北|桥'], ['15']] };
  for (const [raw, fragments] of [
    ['~~~text\n' + code + '\n~~~', [code]],
    ['```\n' + code + '\n```', [code]],
    ['一段普通文字\n甲 | - | 乙', ['一段普通文字', '甲 | - | 乙']],
    ['第一段 A | B\n这是普通正文。\n---', ['第一段 A | B', '这是普通正文。', '---']],
    ['A \\| B\n-- \\| --', ['A | B', '-- | --']],
    ['项目\\|别名 | 数量\n:- | -:\n北\\|桥 | 15', [grid]],
    ['| 项目\\|别名 | 数量 |\n| :--: | --: |\n| 北\\|桥 | 15 |', [grid]],
    ['| 项目 |\n| - |\n| ' + String.raw`北\\\|桥` + ' |',
      [{ rows: 2, columns: 1, cells: [['项目'], ['北\\|桥']] }]],
  ]) await checkTable(t, { ...snapshot, fragments }, raw, true);
});

test('direct ask succeeds in background mode without FOCUS_FAILED while open still requires focus', async (t) => {
  const { run, calls } = fixture(t, {
    connect: ({ background }) => background
      ? { ...ready, focused: false, backgroundReady: true }
      : { ...ready, focused: false, backgroundReady: true },
  });
  const askResult = await run({ prompt: 'background review', returnMode: 'full' }, 'ask');
  assert.equal(askResult.status, 'COMPLETED');
  assert.equal(askResult.diagnostics.backgroundMode, true);
  assert.equal(calls[0].background, true);
  const openResult = await run({}, 'open');
  assert.equal(openResult.status, 'FOCUS_FAILED');
  assert.equal(calls.at(-1).background, undefined);
});

test('context bundle uses short non-truncating ctx filename and cleans up temp file', async (t) => {
  const { run, cfg, calls } = fixture(t);
  const src = join(cfg.localNotesDir, 'sample.py');
  writeFileSync(src, 'def ok():\n    return True\n');
  const result = await run({ prompt: 'audit', contextFiles: [src], contextMode: 'auto' }, 'ask');
  assert.equal(result.ok, true);
  const attachCall = calls.find((c) => c.action === 'attach');
  assert.ok(attachCall);
  assert.match(basename(attachCall.file), /^ctx-[0-9a-f]{12}\.md$/);
  assert.equal(existsSync(attachCall.file), false);
});

test('long code review Markdown with nested lists, ordered lists, italic, hr and code verifies without partial/mismatch', async (t) => {
  const review = [
    '# 安全与支付审查结论',
    '',
    '## P0 阻塞项',
    '',
    '1. **签名校验绕过** (`creem_webhook.py`)',
    '    - 必须使用 `hmac.compare_digest` 防止 *时序攻击*。',
    '    - 检查时间戳窗口防重放。',
    '',
    '---',
    '',
    '```python',
    'def verify_sig(secret: bytes, body: bytes, sig: str) -> bool:',
    '    return hmac.compare_digest(expected, sig)',
    '```',
    '',
    '> 结论：修复后即可放行。',
  ].join('\n');
  const fragments = [
    '安全与支付审查结论',
    'P0 阻塞项',
    '签名校验绕过 (creem_webhook.py)',
    '必须使用 hmac.compare_digest 防止 时序攻击。',
    '检查时间戳窗口防重放。',
    'Python',
    '复制代码',
    'def verify_sig(secret: bytes, body: bytes, sig: str) -> bool:',
    '    return hmac.compare_digest(expected, sig)',
    '结论：修复后即可放行。',
  ];
  const { run } = fixture(t, {
    copy: () => ({ ...snapshot, sourceSha256: digest(review), fragments, markdown: review }),
  });
  const result = await run({ turnId }, 'read_active');
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.complete, true);
  assert.equal(result.truncated, false);
  assert.equal(result.responseText, review);
  assert.ok(readFileSync(result.savedNotePath, 'utf8').endsWith(review + '\n'));
});

test('warm UIA pool reuses warm worker, serializes leases, and auto-recovers after crash or timeout', async () => {
  let spawns = 0;
  let aborted = 0;
  let closed = 0;
  const actions = [];
  let failNext = false;

  const pool = createWarmUiaPool(() => {
    const id = ++spawns;
    let alive = true;
    return {
      isAlive: () => alive,
      async call(action) {
        actions.push(`${id}:${action}`);
        if (failNext && action !== 'end') {
          failNext = false;
          alive = false;
          throw Object.assign(new Error('boom'), { status: 'UIA_UNAVAILABLE' });
        }
        if (action === 'connect') return { ...ready, warm: true };
        if (action === 'end') return { ok: true };
        return { ok: true };
      },
      abort() { alive = false; aborted++; },
      close() { alive = false; closed++; },
    };
  });

  // 1. First call spawns cold worker; second call reuses warm worker.
  const l1 = await pool.acquire();
  assert.equal(l1.warm, false);
  await l1.call('connect');
  await l1.close();
  assert.equal(pool.hasWarmWorker(), true);

  const l2 = await pool.acquire();
  assert.equal(l2.warm, true);
  await l2.call('connect');
  await l2.close();
  assert.equal(spawns, 1);
  assert.deepEqual(actions, ['1:connect', '1:end', '1:connect', '1:end']);

  // 2. Transport crash discards broken worker and next acquire self-heals with a new worker.
  failNext = true;
  const l3 = await pool.acquire();
  await assert.rejects(() => l3.call('connect'), { status: 'UIA_UNAVAILABLE' });
  await l3.close();
  assert.equal(aborted, 1);
  assert.equal(pool.hasWarmWorker(), false);

  const l4 = await pool.acquire();
  assert.equal(l4.warm, false);
  await l4.call('connect');
  await l4.close();
  assert.equal(spawns, 2);

  // 3. Explicit abort (e.g. UIA_TIMEOUT) triggers self-heal on next call.
  const l5 = await pool.acquire();
  l5.abort();
  await l5.close();
  assert.equal(pool.hasWarmWorker(), false);

  const l6 = await pool.acquire();
  assert.equal(l6.warm, false);
  await l6.call('connect');
  await l6.close();
  assert.equal(spawns, 3);

  // 4. closeIdle shuts down warm worker cleanly with zero leaks.
  pool.closeIdle();
  assert.equal(closed, 1);
  assert.equal(pool.hasWarmWorker(), false);
});

test('warm UIA pool keeps legacy non-warm bridges single-use without sending end', async () => {
  let spawns = 0;
  let closed = 0;
  const actions = [];
  const pool = createWarmUiaPool(() => {
    spawns++;
    return {
      isAlive: () => true,
      async call(action) {
        actions.push(action);
        if (action === 'connect') return ready; // No warm: true flag
        throw new Error('unexpected ' + action);
      },
      abort() {},
      close() { closed++; },
    };
  });
  const l1 = await pool.acquire();
  await l1.call('connect');
  await l1.close();
  assert.equal(closed, 1);
  assert.equal(pool.hasWarmWorker(), false);
  assert.deepEqual(actions, ['connect']);
  assert.equal(spawns, 1);
});

test('Carbon attachment review with superscript math, inline citations, heading code padding and spaced bold-code closure verifies completely', async (t) => {
  const raw = [
    '审查完成。',
    '',
    '#### [P0] F-01：未比对 `sku_detail`、`custom_order_id` 字段',
    '',
    '* **风险**：',
    '1. 查单时 **未校验 `AND user_ref = ?**`，最大值为 $2^{63}-1$ 与 $10^{15}$。',
  ].join('\n');
  const html = [
    '<div class="markdown-main-panel">',
    '<div><span>审查完成</span><span><response-element class="no-md"><source-footnote><sup class="superscript"></sup></source-footnote></response-element></span><span>。</span><sources-carousel-inline>   <source-inline-chip></source-inline-chip></sources-carousel-inline></div>',
    '<h4>[P0] F-01：未比对 <code>sku_detail</code>、<code>custom_order_id</code> 字段</h4>',
    '<ul><li><p><b>风险</b>：</p><ol start="1"><li><p>查单时 <b>未校验 <code>AND user_ref = ?</code></b>，最大值为 <span class="math-inline" data-math="2^{63}-1">$2^{63}-1$</span> 与 <span class="math-inline" data-math="10^{15}">$10^{15}$</span>。</p></li><sources-carousel-inline>   <source-inline-chip></source-inline-chip></sources-carousel-inline></ol></li></ul>',
    '</div>',
  ].join('');
  const fragments = [
    '审查完成',
    '。',
    '   ',
    '[P0] F-01：未比对 sku_detail 、 custom_order_id 字段',
    '风险',
    '：',
    '查单时 ',
    '未校验 ',
    'AND user_ref = ?',
    '，最大值为 ',
    '2', '63', '−', '1',
    ' 与 ',
    '10', '15',
    '。',
    '   ',
  ];
  const { run } = fixture(t, {
    copy: () => ({ ...snapshot, sourceSha256: digest(raw), fragments, html, markdown: raw }),
  });
  const result = await run({ turnId }, 'read_active');
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.complete, true);
  assert.equal(result.responseText, raw);
  assert.equal(result.formulaVerification.count, 2);
  assert.ok(readFileSync(result.savedNotePath, 'utf8').endsWith(raw + '\n'));

  // Tampering superscript exponent must still be rejected.
  const bad = raw.replace('2^{63}-1', '2^{64}-1');
  const badRes = await fixture(t, {
    copy: () => ({ ...snapshot, sourceSha256: digest(bad), fragments, html, markdown: bad }),
  }).run({ turnId }, 'read_active');
  assert.equal(badRes.status, 'MARKDOWN_MISMATCH');
});
