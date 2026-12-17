import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

test('global auto-routing rule is optional by default', () => {
  const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  assert.equal(existsSync(join(pluginDir, 'rules', 'AGENTS.md')), false);
  assert.equal(existsSync(join(pluginDir, 'examples', 'AGENTS.auto.md')), true);
});
import {
  FIND_BREAK_REMINDER_JS,
  askGeminiWeb,
  buildPromptWithContext,
  chooseGeminiTarget,
  formatReturnPayload,
  loadConfig,
} from '../mcp/chrome-cdp.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('detects the visible Gemini break reminder without clicking or matching other dialogs', () => {
  function detected(text, buttonText, visible = true) {
    return runInNewContext(FIND_BREAK_REMINDER_JS, {
      document: { querySelectorAll: () => [{
        innerText: text,
        getClientRects: () => visible ? [{}] : [],
        querySelectorAll: () => [{ innerText: buttonText }],
      }] },
      getComputedStyle: () => ({ visibility: 'visible' }),
    });
  }

  assert.equal(detected('Try a short break. You’ve been chatting with Gemini for a while.', 'Got it'), true);
  assert.equal(detected('試著休息一下。', '知道了'), true);
  assert.equal(detected('Try a short break', 'Got it', false), false);
  assert.equal(detected('Please verify that you are human', 'Got it'), false);
  assert.equal(detected('Try a short break', 'Cancel'), false);
});

test('only binds the default Gemini tab and keeps it after the conversation changes', () => {
  const home = 'https://gemini.google.com/app';
  const first = { type: 'page', id: 'first', url: home, webSocketDebuggerUrl: 'ws://localhost/first' };
  const second = { type: 'page', id: 'second', url: home + '/second?hl=en', webSocketDebuggerUrl: 'ws://localhost/second' };
  assert.deepEqual(chooseGeminiTarget([second, first], { defaultUrl: home }), { target: first });
  assert.deepEqual(chooseGeminiTarget([second, { ...first, url: home + '/first' }], {
    defaultUrl: home, boundId: 'first',
  }).target.id, 'first');
  assert.deepEqual(chooseGeminiTarget([first, { ...second, url: home }], { defaultUrl: home }), {
    status: 'DEFAULT_TAB_AMBIGUOUS',
  });
  assert.deepEqual(chooseGeminiTarget([second], { defaultUrl: home, boundId: 'closed' }), {
    status: 'DEFAULT_TAB_UNAVAILABLE',
  });
  assert.deepEqual(chooseGeminiTarget([second], { defaultUrl: home }), { status: 'DEFAULT_TAB_UNAVAILABLE' });
  assert.deepEqual(chooseGeminiTarget([{ ...first, url: 'https://gemini.google.com.example.org/app' }], {
    defaultUrl: home,
  }), { status: 'DEFAULT_TAB_UNAVAILABLE' });
});

test('loadConfig falls back cleanly when storage.config.json is absent', () => {
  const cfg = loadConfig();
  assert.equal(cfg.target, 'ego');
  assert.ok(cfg.localNotesDir.endsWith('notes'));
  assert.ok(cfg.mediaArchiveDir.endsWith('media'));
  assert.equal(cfg.chrome.debugPort, 9333);
  assert.equal(cfg.chrome.defaultModel, 'Neon High');
});

test('default uses Markdown attachments and requests a complete review in each return mode', () => {
  const prompt = '请详细审查此配置';
  const args = { prompt, contextFiles: [join(REPO_ROOT, 'plugin.json')], taskType: 'review' };
  const built = buildPromptWithContext({ ...args, returnMode: 'summary' });
  const full = buildPromptWithContext({ ...args, returnMode: 'full' });
  assert.equal(built.fullPrompt, full.fullPrompt);
  assert.match(built.fullPrompt, new RegExp(prompt));
  assert.match(built.fullPrompt, /完整评审/);
  assert.equal(built.contextMeta.deliveryMode, 'file');
  assert.equal(built.contextMeta.filesAttached.length, 1);
  assert.match(built.contextBundleMarkdown, /"name": "gemini-web-studio"/);
  assert.doesNotMatch(built.fullPrompt, /"name": "gemini-web-studio"/);
  assert.equal(buildPromptWithContext({ prompt, contextMode: 'file' }).contextMeta.deliveryMode, 'file');
  assert.equal(buildPromptWithContext({ prompt }).contextMeta.deliveryMode, 'inline');
  assert.throws(() => buildPromptWithContext({
    prompt, gitDiff: { cwd: REPO_ROOT, range: '--output=evil' },
  }), /非法的 gitDiff\.range/);
  assert.throws(() => buildPromptWithContext({
    prompt, gitDiff: { cwd: REPO_ROOT, paths: ['--ext-diff'] },
  }), /非法的 gitDiff\.paths/);
});

test('blocks agent-added output caps before accessing the browser', async (t) => {
  const chromeFetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unexpected browser access');
  });
  for (const prompt of [
    '请指出可复现的问题，若无请简述，180字内。',
    '請檢查頁面。最多 300 字。',
    '請檢查頁面。只列 3 條問題。',
    '请在180字内回答。',
    'Review this diff. List only 3 findings.',
  ]) {
    const blocked = await askGeminiWeb({ prompt, returnMode: 'path_only' });
    assert.equal(blocked.status, 'PROMPT_OUTPUT_LIMIT', prompt);
    assert.equal(blocked.submitted, false);
  }
  assert.equal(chromeFetch.mock.callCount(), 0);

  const prompt = '请指出可复现的问题，若无请简述，180字内。';
  const explicit = buildPromptWithContext({ prompt, taskType: 'review', allowOutputLimits: true });
  assert.equal(explicit.fullPrompt, prompt);
  const longReview = buildPromptWithContext({ prompt: '目标'.repeat(3000), taskType: 'review' });
  assert.match(longReview.contextBundleMarkdown, /完整评审/);
  const report = '审计这里的 180 字符输入校验。判断库存 under 3 items 时的行为。';
  assert.ok(buildPromptWithContext({ prompt: report, taskType: 'review' }).fullPrompt.startsWith(report));
});

test('over-budget and missing context abort before opening Chrome', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'gws-context-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'sample.js');
  writeFileSync(path, 'testData();\n'.repeat(1000) + 'END MARKER');
  const chromeFetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unexpected browser access');
  });
  const args = { prompt: 'Read the attached source.', contextFiles: [path] };
  const rejected = await askGeminiWeb({ ...args, maxContextChars: 2000 });
  assert.equal(rejected.status, 'CONTEXT_BUDGET_EXCEEDED');
  assert.equal(rejected.source, path);
  assert.ok(rejected.requiredCharsAtLeast > rejected.limit);
  assert.equal((await askGeminiWeb({ ...args, contextFiles: [path + '.missing'] })).status, 'CONTEXT_UNAVAILABLE');
  assert.equal((await askGeminiWeb({ ...args, uploadFiles: [path + '.missing'] })).status, 'CONTEXT_UNAVAILABLE');
  assert.equal(chromeFetch.mock.callCount(), 0);
  assert.match(buildPromptWithContext(args).contextBundleMarkdown, /END MARKER/);
});

test('formatReturnPayload supports structured summary, compact gitStatSummary, and path_only', () => {
  const longMd =
    '# 最终结论：需修复\n\n整体逻辑正确，但有 1 处 P0 阻断。\n\n## 详细分析\n\n' +
    '普通说明文字。'.repeat(80) +
    '\n\n## 发现的问题\n\n- P0 阻断：未校验空指针导致崩溃\n- P1 建议修改：增加超时保护\n';

  const multiLineStat =
    ' mcp/chrome-cdp.mjs | 120 +++++++++++-----\n plugin.json | 2 +-\n 2 files changed, 90 insertions(+), 32 deletions(-)';

  const pathOnly = formatReturnPayload({
    returnMode: 'path_only',
    savedNotePath: '/tmp/note.md',
    url: 'https://gemini.google.com/app',
    actualModel: 'Neon High',
    requestedModel: 'Neon High',
    responseText: longMd,
    contextMeta: { filesAttached: [], gitDiffChars: 500, gitStatSummary: multiLineStat },
  });
  assert.equal(pathOnly.responseText, null);
  assert.equal(pathOnly.savedNotePath, '/tmp/note.md');
  assert.equal(pathOnly.contextMeta.gitStatSummary, '2 files changed, 90 insertions(+), 32 deletions(-)');
  assert.ok(pathOnly.preview.length > 0 && pathOnly.preview.length <= 180);

  const summary = formatReturnPayload({
    returnMode: 'summary',
    maxReturnChars: 420,
    savedNotePath: '/tmp/note.md',
    url: 'https://gemini.google.com/app',
    actualModel: 'Neon High',
    requestedModel: 'Neon High',
    responseText: longMd,
    contextMeta: { filesAttached: [], gitDiffChars: 500, gitStatSummary: multiLineStat },
  });
  assert.equal(summary.truncated, true);
  assert.deepEqual(summary.headings, ['# 最终结论：需修复', '## 详细分析', '## 发现的问题']);
  assert.equal(summary.contextMeta.gitStatSummary, '2 files changed, 90 insertions(+), 32 deletions(-)');
  assert.ok(summary.responseText.includes('最终结论：需修复'));
  assert.ok(summary.responseText.includes('P0 阻断：未校验空指针'));
  assert.ok(summary.responseText.length <= 420);

  const full = formatReturnPayload({
    returnMode: 'full',
    savedNotePath: '/tmp/note.md',
    url: 'https://gemini.google.com/app',
    actualModel: 'Neon High',
    requestedModel: 'Neon High',
    responseText: '短回复',
  });
  assert.equal(full.truncated, false);
  assert.equal(full.responseText, '短回复');
});

test('auto routes long standalone prompts and combined messages to Markdown', () => {
  const prompt = '任务'.repeat(6100);
  const long = buildPromptWithContext({ prompt });
  assert.equal(long.contextMeta.deliveryMode, 'file');
  assert.ok(long.contextBundleMarkdown.includes(prompt));
  assert.ok(long.fullPrompt.length < 12000);
  assert.throws(() => buildPromptWithContext({ prompt, contextMode: 'inline' }), /12,000/);

  const mixed = buildPromptWithContext({
    prompt: '目标'.repeat(5990),
    contextFiles: [join(REPO_ROOT, 'plugin.json')],
  });
  assert.equal(mixed.contextMeta.deliveryMode, 'file');
  assert.ok(mixed.contextBundleMarkdown.includes('gemini-web-studio'));
  assert.ok(mixed.fullPrompt.length <= 12000);
});

test('oversize and interrupted replies report separate return and generation status', () => {
  const longLine = '内容'.repeat(3000);
  const summary = formatReturnPayload({ returnMode: 'summary', responseText: longLine, maxReturnChars: 120, complete: false });
  assert.equal(summary.status, 'PARTIAL');
  assert.equal(summary.truncated, true);
  assert.equal(summary.savedNotePath, null);
  assert.ok(summary.responseText.length <= 120);

  const full = formatReturnPayload({ returnMode: 'full', responseText: longLine, maxReturnChars: 500, savedNotePath: '/tmp/full.md' });
  assert.equal(full.status, 'COMPLETED');
  assert.equal(full.truncated, true);
  assert.equal(full.savedNotePath, '/tmp/full.md');
  assert.equal(full.responseText.length, 500);
  assert.equal(full.responseLength, longLine.length);
});

test('MCP stdio handshake exposes 8 existing tools plus Flow and gemini_web_status', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'gws-mcp-config-test-'));
  const configPath = join(folder, 'storage.config.json');
  writeFileSync(configPath, '{}');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const { mcpServers } = JSON.parse(readFileSync(join(REPO_ROOT, '.mcp.json'), 'utf8'));
  const server = mcpServers['gemini-web-studio'];
  await new Promise((resolveDone, rejectDone) => {
    const stub = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = async () => { throw Error("Fixture: no Chrome"); };');
    const child = spawn(server.command, ['--import', stub, ...server.args], {
      cwd: resolve(REPO_ROOT, server.cwd),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...server.env, GEMINI_WEB_STUDIO_CONFIG: configPath },
    });
    child.on('error', rejectDone);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      err += d.toString('utf8');
    });
    const reqs = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'smoke-test', version: '1.0.0' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gemini_web_status', arguments: { target: 'chrome' } } },
    ];
    for (const r of reqs) child.stdin.write(`${JSON.stringify(r)}\n`);
    setTimeout(() => child.stdin.end(), 800);

    child.on('exit', (code) => {
      try {
        assert.equal(code, 0, `stderr=${err}`);
        const lines = out
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        assert.equal(lines.length, 3);
        assert.equal(lines[0].result.serverInfo.version, '1.5.0');
        const toolNames = lines[1].result.tools.map((t) => t.name);
        assert.deepEqual(toolNames, [
          'gemini_web_open',
          'gemini_web_status',
          'gemini_web_ask',
          'gemini_web_read_active',
          'gemini_web_search_notes',
          'gemini_web_read_note',
          'gemini_web_cleanup_tabs',
          'gemini_web_close',
          'gemini_flow_status',
          'gemini_flow_open',
          'gemini_flow_generate_image',
        ]);
        const askProps = lines[1].result.tools[2].inputSchema.properties;
        assert.equal(askProps.scope.properties.strict.default, true);
        assert.deepEqual(askProps.responseFormat.enum, ['markdown', 'bot_brief']);
        assert.ok(
          askProps.contextFiles &&
            askProps.uploadFiles &&
            askProps.contextMode &&
            askProps.gitDiff &&
            askProps.returnMode &&
            askProps.autoContinue &&
            askProps.chatUrl &&
            askProps.tool,
        );
        const statusObj = JSON.parse(lines[2].result.content[0].text);
        assert.equal(statusObj.debugPort, 9334);
        assert.equal(statusObj.notesDir, join(homedir(), 'GeminiWebAssets', 'notes'));
        resolveDone();
      } catch (e) {
        rejectDone(e);
      }
    });
  });
});
