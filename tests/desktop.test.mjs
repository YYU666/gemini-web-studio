import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { routeGemini } from '../mcp/desktop.mjs';
import { readArchiveNote } from '../mcp/archive.mjs';

const markdown = '# FIRST\n\n- **pine**\n\n' + '~~~js\nlet x = 1;\n~~~\n\n' + '枝'.repeat(6100) + '\n\nLAST';
const example = { prompt: 'test', model: 'Gemini 4 Carbon', skill: 'refmuse-智囊', returnMode: 'full' };
const ready = { status: 'READY', running: true, focused: true, connected: true, currentModel: 'Carbon 高' };
const snapshot = { turn: 'new-turn', signature: 'finished', finished: true };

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
        case 'copy': return { ...snapshot, markdown: markdown.replaceAll('\n', '\r\n') };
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
  const observations = [{}, snapshot, { finished: false }, { ...snapshot, signature: 'earlier' }, snapshot, snapshot, snapshot];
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
    assert.equal(result.submitted, submitted);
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
