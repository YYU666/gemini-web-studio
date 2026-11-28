import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPromptWithContext,
  formatReturnPayload,
  loadConfig,
} from '../mcp/chrome-cdp.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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
  });
  assert.equal(built.contextMeta.filesAttached.length, 1);
  assert.match(built.fullPrompt, /"name": "gemini-web-studio"/);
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
});

test('formatReturnPayload supports path_only, summary, and full return modes', () => {
  const longMd = '# 标题一\n\n## 第二节\n\n' + 'X'.repeat(1200);

  const pathOnly = formatReturnPayload({
    returnMode: 'path_only',
    savedNotePath: '/tmp/note.md',
    url: 'https://gemini.google.com/app',
    actualModel: 'Neon High',
    requestedModel: 'Neon High',
    responseText: longMd,
  });
  assert.equal(pathOnly.responseText, null);
  assert.equal(pathOnly.savedNotePath, '/tmp/note.md');
  assert.ok(pathOnly.preview.length > 0 && pathOnly.preview.length <= 180);

  const summary = formatReturnPayload({
    returnMode: 'summary',
    maxReturnChars: 150,
    savedNotePath: '/tmp/note.md',
    url: 'https://gemini.google.com/app',
    actualModel: 'Neon High',
    requestedModel: 'Neon High',
    responseText: longMd,
  });
  assert.equal(summary.truncated, true);
  assert.deepEqual(summary.headings, ['# 标题一', '## 第二节']);
  assert.ok(summary.responseText.includes('摘要模式已截断'));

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

test('MCP stdio handshake exposes all 4 tools and gemini_web_status', async () => {
  const serverPath = join(REPO_ROOT, 'mcp', 'server.mjs');
  await new Promise((resolveDone, rejectDone) => {
    const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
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
        assert.equal(lines[0].result.serverInfo.version, '1.2.0');
        const toolNames = lines[1].result.tools.map((t) => t.name);
        assert.deepEqual(toolNames, [
          'gemini_web_open',
          'gemini_web_status',
          'gemini_web_ask',
          'gemini_web_close',
        ]);
        const askProps = lines[1].result.tools[2].inputSchema.properties;
        assert.ok(askProps.contextFiles && askProps.gitDiff && askProps.returnMode);
        const statusObj = JSON.parse(lines[2].result.content[0].text);
        assert.equal(statusObj.debugPort, 9333);
        resolveDone();
      } catch (e) {
        rejectDone(e);
      }
    });
  });
});
