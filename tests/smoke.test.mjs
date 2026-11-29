import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

test('global auto-routing rule is optional by default', () => {
  const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  assert.equal(existsSync(join(pluginDir, 'rules', 'AGENTS.md')), false);
  assert.equal(existsSync(join(pluginDir, 'examples', 'AGENTS.auto.md')), true);
});
import {
  buildPromptWithContext,
  chooseGeminiTarget,
  formatReturnPayload,
  loadConfig,
} from '../mcp/chrome-cdp.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('new requests open a separate tab and follow-ups select the exact chat', () => {
  const home = 'https://gemini.google.com/app';
  const first = { type: 'page', url: home + '/first', webSocketDebuggerUrl: 'ws://localhost/first' };
  const second = { type: 'page', url: home + '/second?hl=en', webSocketDebuggerUrl: 'ws://localhost/second' };
  const pages = [first, second];
  assert.deepEqual(chooseGeminiTarget(pages, { targetUrl: home, newChat: true }), { create: home });
  assert.deepEqual(chooseGeminiTarget(pages, { targetUrl: home, mustSelect: true }), { status: 'CHAT_SELECTION_REQUIRED' });
  assert.deepEqual(chooseGeminiTarget(pages, { chatUrl: home + '/second' }), { target: second });
  assert.deepEqual(chooseGeminiTarget(pages, { targetUrl: home + '/closed', chatUrl: home + '/closed' }), {
    create: home + '/closed',
  });
  assert.deepEqual(chooseGeminiTarget([{ ...first, url: 'https://gemini.google.com.example.org/app' }], {
    targetUrl: home,
    allowCreate: false,
  }), { status: 'NO_GEMINI_TAB' });
});

test('loadConfig falls back cleanly when storage.config.json is absent', () => {
  const cfg = loadConfig();
  assert.ok(cfg.localNotesDir.endsWith('notes'));
  assert.ok(cfg.mediaArchiveDir.endsWith('media'));
  assert.equal(cfg.chrome.debugPort, 9333);
  assert.equal(cfg.chrome.defaultModel, 'Neon High');
});

test('buildPromptWithContext attaches local files, respects budget, and rejects git flag injection', () => {
  const built = buildPromptWithContext({
    prompt: '请帮我审查此配置',
    contextFiles: [join(REPO_ROOT, 'plugin.json'), join(REPO_ROOT, 'missing-file-xyz.txt')],
    maxContextChars: 8000,
    taskType: 'review',
    returnMode: 'summary',
  });
  assert.equal(built.contextMeta.filesAttached.length, 1);
  assert.match(built.fullPrompt, /"name": "gemini-web-studio"/);
  assert.match(built.fullPrompt, /\[输出格式约定：请在前 300 字内先给出【最终结论/);
  assert.ok(built.contextMeta.warnings.some((w) => w.includes('文件不存在')));

  assert.throws(
    () =>
      buildPromptWithContext({
        prompt: 'diff',
        gitDiff: { cwd: REPO_ROOT, range: '--output=evil' },
      }),
    /非法的 gitDiff\.range/,
  );

  assert.throws(
    () =>
      buildPromptWithContext({
        prompt: 'diff',
        gitDiff: { cwd: REPO_ROOT, paths: ['--ext-diff'] },
      }),
    /非法的 gitDiff\.paths/,
  );

  // Small inline stays inline; large or contextMode:'file' switches to .md attachment bundle without truncation
  assert.equal(built.contextMeta.deliveryMode, 'inline');
  assert.equal(built.contextBundleMarkdown, null);

  const fileModeBuilt = buildPromptWithContext({
    prompt: '请审查完整附件',
    contextFiles: [join(REPO_ROOT, 'mcp', 'chrome-cdp.mjs')],
    contextMode: 'auto',
    fileThresholdChars: 1000,
    taskType: 'review',
    returnMode: 'summary',
  });
  assert.equal(fileModeBuilt.contextMeta.deliveryMode, 'file');
  assert.ok(fileModeBuilt.contextBundleMarkdown.includes('askGeminiWeb'));
  assert.ok(fileModeBuilt.fullPrompt.includes('已通过 Markdown 附件上传'));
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

  const full = formatReturnPayload({ responseText: longLine, maxReturnChars: 500, savedNotePath: '/tmp/full.md' });
  assert.equal(full.status, 'COMPLETED');
  assert.equal(full.truncated, true);
  assert.equal(full.savedNotePath, '/tmp/full.md');
  assert.equal(full.responseText.length, 500);
  assert.equal(full.responseLength, longLine.length);
});

test('MCP stdio handshake exposes all 4 tools and gemini_web_status', async () => {
  const { mcpServers } = JSON.parse(readFileSync(join(REPO_ROOT, '.mcp.json'), 'utf8'));
  const server = mcpServers['gemini-web-studio'];
  await new Promise((resolveDone, rejectDone) => {
    const child = spawn(server.command, server.args, {
      cwd: resolve(REPO_ROOT, server.cwd),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...server.env },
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
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gemini_web_status', arguments: {} } },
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
        assert.equal(lines[0].result.serverInfo.version, '1.3.4');
        const toolNames = lines[1].result.tools.map((t) => t.name);
        assert.deepEqual(toolNames, [
          'gemini_web_open',
          'gemini_web_status',
          'gemini_web_ask',
          'gemini_web_close',
        ]);
        const askProps = lines[1].result.tools[2].inputSchema.properties;
        assert.ok(
          askProps.contextFiles &&
            askProps.uploadFiles &&
            askProps.contextMode &&
            askProps.gitDiff &&
            askProps.returnMode &&
            askProps.autoContinue &&
            askProps.chatUrl,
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
