import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  ContextError,
  assertNoOutboundSecrets,
  buildPromptWithContext,
  scanOutboundSecrets,
} from '../mcp/context.mjs';
import { askGeminiWeb, readGeminiWebActive } from '../mcp/chrome-cdp.mjs';
import { routeGemini } from '../mcp/desktop.mjs';
import { runEgo } from '../mcp/ego.mjs';
import {
  ensureInteractionModeSelected,
  execute,
  normalizeInteractionMode,
} from '../mcp/ego-round.mjs';
import { readArchiveNote } from '../mcp/archive.mjs';

function makeTempDir(t, prefix = 'gws-v11-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Assemble all fake secret fixtures dynamically at runtime so static repo scans have zero hits.
const mkOpenAiKey = () => ['sk', 'fakeLiveKey9876543210abcd'].join('-');
const mkOpenAiProjKey = () => ['sk', 'proj', 'fakeProjKey1234567890efgh'].join('-');
const mkGoogleApiKey = () => 'AI' + 'za' + 'SyFakeGoogleKey1234567890';
const mkGithubGhp = () => 'gh' + 'p_' + 'AbCdEfGhIjKlMnOpQrStUvWx1234';
const mkGithubPat = () => 'github_' + 'pat_' + '11ABCDEFG_0123456789abcdef';
const mkBearerHeader = () => 'Authorization: ' + 'Bear' + 'er ' + 'eyFakeJwtToken9876543210abcdef';
const mkPemKey = () => '-----BEGIN RSA ' + 'PRIVATE KEY-----\nMIIEfakeBodyLine1\n-----END RSA ' + 'PRIVATE KEY-----';
const mkWebhookSecret = () => 'wh' + 'sec_' + 'FakeWebhookSecret1234567890';
const mkEnvApiKey = () => 'OPENAI_' + 'API_KEY=realSecretVal987654';
const mkEnvPassword = () => 'DB_' + 'PASSWORD=hunter2ProdPass99!';

// ---------------------------------------------------------------------------
// 1. Outbound 7-Class Secret Blocker (mcp/context.mjs + askGeminiWeb + runEgo)
// ---------------------------------------------------------------------------

test('scanOutboundSecrets & buildPromptWithContext block all 7 secret classes without echoing plaintext', (t) => {
  const cases = [
    { name: 'openai_sk', sample: mkOpenAiKey(), rule: 'openai_api_key', rawSecret: mkOpenAiKey() },
    { name: 'openai_proj', sample: mkOpenAiProjKey(), rule: 'openai_api_key', rawSecret: mkOpenAiProjKey() },
    { name: 'google_api_key', sample: mkGoogleApiKey(), rule: 'google_api_key', rawSecret: mkGoogleApiKey() },
    { name: 'github_ghp', sample: mkGithubGhp(), rule: 'github_pat', rawSecret: mkGithubGhp() },
    { name: 'github_pat', sample: mkGithubPat(), rule: 'github_pat', rawSecret: mkGithubPat() },
    { name: 'bearer_token', sample: mkBearerHeader(), rule: 'bearer_token', rawSecret: 'eyFakeJwtToken9876543210abcdef' },
    { name: 'pem_private_key', sample: mkPemKey(), rule: 'pem_private_key', rawSecret: 'MIIEfakeBodyLine1' },
    { name: 'env_api_key', sample: mkEnvApiKey(), rule: 'env_sensitive_assignment', rawSecret: 'realSecretVal987654' },
    { name: 'env_password', sample: mkEnvPassword(), rule: 'env_sensitive_assignment', rawSecret: 'hunter2ProdPass99!' },
    { name: 'webhook_secret', sample: mkWebhookSecret(), rule: 'webhook_secret', rawSecret: mkWebhookSecret() },
  ];

  for (const c of cases) {
    const findings = scanOutboundSecrets(`line1\n${c.sample}\nline3`, 'unit');
    assert.ok(findings.some((f) => f.rule === c.rule && f.lineNumber === 2 && f.source === 'unit'), c.name);
    assert.equal(JSON.stringify(findings).includes(c.rawSecret), false, `${c.name} leaked in findings`);

    assert.throws(
      () => buildPromptWithContext({ prompt: `请检查这段配置：\n${c.sample}` }),
      (err) => {
        assert.ok(err instanceof ContextError);
        assert.equal(err.status, 'SECRET_LEAK_BLOCKED');
        assert.equal(err.details.submitted, false);
        assert.ok(err.details.findings.some((f) => f.rule === c.rule && f.source === 'prompt'));
        assert.equal(err.message.includes(c.rawSecret), false, `${c.name} leaked in error message`);
        assert.equal(JSON.stringify(err.details).includes(c.rawSecret), false, `${c.name} leaked in error details`);
        return true;
      },
      c.name,
    );
  }

  // Test contextFiles entrypoint
  const dir = makeTempDir(t);
  const leakFile = join(dir, 'config.env');
  const fileSecret = mkGoogleApiKey();
  writeFileSync(leakFile, `# test\nKEY=${fileSecret}\n`, 'utf8');
  assert.throws(
    () => buildPromptWithContext({ prompt: '请评审此配置文件', contextFiles: [leakFile] }),
    (err) => {
      assert.equal(err.status, 'SECRET_LEAK_BLOCKED');
      assert.ok(err.details.findings.some((f) => f.rule === 'google_api_key' && f.source === leakFile));
      assert.equal(err.message.includes(fileSecret), false);
      return true;
    },
  );

  // Test gitDiff entrypoint with a real local temporary Git repo
  const repoDir = makeTempDir(t, 'gws-v11-git-');
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['init'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'app.env'), 'APP_ENV=dev\n', 'utf8');
  execFileSync('git', ['add', 'app.env'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  const diffSecret = mkWebhookSecret();
  writeFileSync(join(repoDir, 'app.env'), `APP_ENV=dev\nSTRIPE_HOOK=${diffSecret}\n`, 'utf8');

  assert.throws(
    () => buildPromptWithContext({ prompt: '审查 diff', gitDiff: { cwd: repoDir } }),
    (err) => {
      assert.equal(err.status, 'SECRET_LEAK_BLOCKED');
      assert.ok(err.details.findings.some((f) => f.rule === 'webhook_secret' && f.source === 'gitDiff'));
      assert.equal(err.message.includes(diffSecret), false);
      return true;
    },
  );
});

test('outbound secret gate allows safe placeholders and non-secret token counters', () => {
  const safeDoc = [
    '# Safe Documentation Example',
    'OPENAI_API_KEY=YOUR_API_KEY',
    'GEMINI_KEY=sk-placeholder',
    'API_KEY=example',
    'AUTH_TOKEN=<token>',
    'DB_PASSWORD=<REDACTED>',
    'CLIENT_SECRET=[REDACTED]',
    'WEBHOOK_SECRET=${STRIPE_WEBHOOK_SECRET}',
    'ACCESS_KEY={{MY_KEY}}',
    'Authorization: Bearer <REDACTED>',
    'max_tokens=4096',
    'prompt_tokens=1024',
    'has_secrets=false',
    'API_KEY=***',
  ].join('\n');

  assert.deepEqual(scanOutboundSecrets(safeDoc, 'safe'), []);
  assert.doesNotThrow(() => assertNoOutboundSecrets(safeDoc, 'safe'));
  const built = buildPromptWithContext({ prompt: safeDoc });
  assert.ok(built.fullPrompt.includes('YOUR_API_KEY'));

  // Normal JS/TS code expressions should not trigger false positives, while quoted hardcoded secrets still block
  const safeCode = [
    'const token = randomUUID();',
    'let token = value.trim();',
    'const ' + 'token = code || link;',
    'const tokenVal = m[1];',
    'const SAFE_NON_SECRET_ENV_KEYS = new Set(["max_tokens"]);',
    'const apiKey = process.env.OPENAI_API_KEY;',
  ].join('\n');
  assert.deepEqual(scanOutboundSecrets(safeCode, 'code.mjs'), []);

  const hardcodedJs = 'const OPENAI_' + 'API_KEY = "realHardcodedSecret123";';
  assert.ok(scanOutboundSecrets(hardcodedJs, 'leak.mjs').some((f) => f.rule === 'env_sensitive_assignment'));
});

test('secret leak blocks before touching ego CLI or Chrome fetch', async (t) => {
  const secret = mkOpenAiKey();
  const chromeFetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('should not contact chrome');
  });
  let cliCalled = 0;

  const egoRes = await runEgo(
    'gemini',
    'ask',
    { prompt: `Review this key: ${secret}` },
    { chrome: {} },
    {
      cli: async () => {
        cliCalled += 1;
        return 'mock';
      },
      invoke: async () => {
        throw new Error('should not invoke ego');
      },
    },
  );
  assert.equal(egoRes.ok, false);
  assert.equal(egoRes.status, 'SECRET_LEAK_BLOCKED');
  assert.equal(egoRes.submitted, false);
  assert.equal(cliCalled, 0);
  assert.equal(JSON.stringify(egoRes).includes(secret), false);

  const webRes = await askGeminiWeb({ prompt: `Review this key: ${secret}` });
  assert.equal(webRes.ok, false);
  assert.equal(webRes.status, 'SECRET_LEAK_BLOCKED');
  assert.equal(webRes.submitted, false);
  assert.equal(chromeFetch.mock.callCount(), 0);
  assert.equal(JSON.stringify(webRes).includes(secret), false);
});

// ---------------------------------------------------------------------------
// 2. MCP Schema & Route Validation (interactionMode + ego waitForCompletion + read_active)
// ---------------------------------------------------------------------------

test('MCP tools/list exposes interactionMode enum and ego read_active schema', () => {
  const child = spawnSync(process.execPath, ['mcp/server.mjs'], {
    input: JSON.stringify({ id: 1, method: 'tools/list' }) + '\n',
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  const { result } = JSON.parse(child.stdout.trim());
  const askTool = result.tools.find((t) => t.name === 'gemini_web_ask');
  const readTool = result.tools.find((t) => t.name === 'gemini_web_read_active');

  assert.deepEqual(askTool.inputSchema.properties.interactionMode.enum, ['chat', 'task']);
  assert.equal(askTool.inputSchema.properties.interactionMode.type, 'string');
  assert.equal(askTool.inputSchema.properties.waitForCompletion.default, true);

  assert.deepEqual(readTool.inputSchema.properties.target.enum, ['desktop', 'ego']);
  assert.equal(readTool.inputSchema.properties.target.default, 'desktop');
  assert.equal(readTool.inputSchema.properties.chatUrl.type, 'string');
  assert.equal(readTool.inputSchema.properties.timeoutSeconds.maximum, 135);
});

test('routeGemini validates interactionMode, ego waitForCompletion, and ego read_active inputs', async () => {
  const noCall = {
    ego: {
      cli: async () => {
        throw new Error('should not call cli');
      },
    },
  };

  // Invalid interactionMode rejected upfront
  const badMode = await routeGemini('ask', { target: 'ego', prompt: 'hi', interactionMode: 'agent' }, {}, noCall);
  assert.equal(badMode.ok, false);
  assert.equal(badMode.status, 'INVALID_INTERACTION_MODE');
  assert.equal(badMode.submitted, false);

  // interactionMode on chrome rejected fail-closed
  const chromeMode = await routeGemini('ask', { target: 'chrome', prompt: 'hi', interactionMode: 'task' }, {}, noCall);
  assert.equal(chromeMode.ok, false);
  assert.equal(chromeMode.status, 'INTERACTION_MODE_EGO_ONLY');
  assert.equal(chromeMode.submitted, false);

  // waitForCompletion: false on chrome still rejected
  const chromeAsync = await routeGemini('ask', { target: 'chrome', prompt: 'hi', waitForCompletion: false }, {}, noCall);
  assert.equal(chromeAsync.ok, false);
  assert.equal(chromeAsync.status, 'DESKTOP_ONLY');
  assert.equal(chromeAsync.submitted, false);

  // read_active on ego requires valid Gemini chatUrl
  for (const badUrl of [undefined, '', 'https://gemini.google.com/app', 'https://example.com/app/123']) {
    const r = await routeGemini('read_active', { target: 'ego', chatUrl: badUrl }, {}, noCall);
    assert.equal(r.ok, false);
    assert.equal(r.status, 'INVALID_CHAT_URL');
    assert.equal(r.submitted, false);
    assert.equal(r.submission, 'read_only');
  }

  // read_active on ego rejects write-only parameters
  const writeAttempt = await routeGemini(
    'read_active',
    { target: 'ego', chatUrl: 'https://gemini.google.com/app/abc123', prompt: 'resend!' },
    {},
    noCall,
  );
  assert.equal(writeAttempt.ok, false);
  assert.equal(writeAttempt.status, 'INVALID_ARGUMENT');
  assert.equal(writeAttempt.submitted, false);
});

// ---------------------------------------------------------------------------
// 3. ensureInteractionModeSelected (Chat / Task Toggle, Live DOM Structure)
// ---------------------------------------------------------------------------

function createSyntheticToggleCdp({
  present = true,
  labels = { chat: '對話', task: '任務' },
  initialMode = 'chat',
  allowSwitch = true,
  disabledMode = null,
} = {}) {
  const state = { activeMode: initialMode, clicks: [] };

  function makeToggleDom() {
    const visibleRect = () => ({ width: 54, height: 36 });
    const makeBtn = (mode, label, dataValue) => {
      const btn = {
        innerText: label,
        textContent: label,
        disabled: disabledMode === mode,
        getBoundingClientRect: visibleRect,
        getAttribute(name) {
          if (name === 'aria-pressed') return String(state.activeMode === mode);
          if (name === 'aria-disabled') return disabledMode === mode ? 'true' : null;
          if (name === 'aria-label') return '';
          if (name === 'data-value') return null;
          return null;
        },
        click() {
          state.clicks.push(mode);
          if (allowSwitch && disabledMode !== mode) {
            state.activeMode = mode;
          }
        },
      };
      const host = {
        getBoundingClientRect: visibleRect,
        classList: {
          contains: (cls) => cls === 'gem-segmented-button-selected' && state.activeMode === mode,
        },
        getAttribute: (name) => (name === 'data-value' ? dataValue : null),
        querySelector: (sel) => (sel.includes('button') ? btn : null),
      };
      btn.closest = (sel) => (sel === 'gem-segmented-button' ? host : null);
      return host;
    };

    const segs = [];
    if (labels.chat) segs.push(makeBtn('chat', labels.chat, '0'));
    if (labels.task) segs.push(makeBtn('task', labels.task, '40'));

    const container = {
      getBoundingClientRect: () => ({ width: 120, height: 40 }),
      querySelectorAll: (sel) => (sel === 'gem-segmented-button' ? segs : []),
    };

    return {
      document: {
        querySelector: (sel) => (present && sel === 'chat-spark-toggle' ? container : null),
      },
      getComputedStyle: () => ({ visibility: 'visible', display: 'flex' }),
    };
  }

  return {
    state,
    cdp: {
      async evaluateValue(fn, value) {
        const env = makeToggleDom();
        return runInNewContext(`(${fn.toString()})(arg)`, { ...env, arg: value });
      },
    },
  };
}

test('ensureInteractionModeSelected handles already-active, zh-TW/en/zh-CN switches, and fail-closed errors', async () => {
  assert.equal(normalizeInteractionMode('chat').mode, 'chat');
  assert.equal(normalizeInteractionMode('task').mode, 'task');
  assert.equal(normalizeInteractionMode('other').invalid, true);

  // Already in chat mode -> 0 clicks
  const already = createSyntheticToggleCdp({ initialMode: 'chat' });
  const r0 = await ensureInteractionModeSelected(already.cdp, 'chat', { retryWaitMs: 5, maxVerifyAttempts: 2 });
  assert.equal(r0.ok, true);
  assert.equal(r0.actualMode, 'chat');
  assert.equal(r0.switched, false);
  assert.equal(r0.verified, true);
  assert.deepEqual(already.state.clicks, []);

  // Switch chat -> task on zh-TW UI (對話 -> 任務)
  const zhTw = createSyntheticToggleCdp({ initialMode: 'chat', labels: { chat: '對話', task: '任務' } });
  const r1 = await ensureInteractionModeSelected(zhTw.cdp, 'task', { retryWaitMs: 5, maxVerifyAttempts: 3 });
  assert.equal(r1.ok, true);
  assert.equal(r1.actualMode, 'task');
  assert.equal(r1.switched, true);
  assert.equal(r1.verified, true);
  assert.deepEqual(zhTw.state.clicks, ['task']);

  // Switch task -> chat on English UI (Task -> Chat)
  const enUi = createSyntheticToggleCdp({ initialMode: 'task', labels: { chat: 'Chat', task: 'Task' } });
  const r2 = await ensureInteractionModeSelected(enUi.cdp, 'chat', { retryWaitMs: 5, maxVerifyAttempts: 3 });
  assert.equal(r2.ok, true);
  assert.equal(r2.actualMode, 'chat');
  assert.equal(r2.switched, true);

  // Switch chat -> task on Simplified Chinese UI (对话 -> 任务)
  const zhCn = createSyntheticToggleCdp({ initialMode: 'chat', labels: { chat: '对话', task: '任务' } });
  const r3 = await ensureInteractionModeSelected(zhCn.cdp, 'task', { retryWaitMs: 5, maxVerifyAttempts: 3 });
  assert.equal(r3.ok, true);
  assert.equal(r3.actualMode, 'task');
  assert.equal(r3.switched, true);

  // Fail closed when toggle control is absent on current account UI
  const missing = createSyntheticToggleCdp({ present: false });
  await assert.rejects(
    ensureInteractionModeSelected(missing.cdp, 'task', { retryWaitMs: 5, maxVerifyAttempts: 2 }),
    (err) => {
      assert.equal(err.status, 'INTERACTION_MODE_NOT_FOUND');
      assert.equal(err.submitted, false);
      assert.equal(err.requestedMode, 'task');
      return true;
    },
  );

  // Fail closed when target button is disabled
  const disabled = createSyntheticToggleCdp({ initialMode: 'chat', disabledMode: 'task' });
  await assert.rejects(
    ensureInteractionModeSelected(disabled.cdp, 'task', { retryWaitMs: 5, maxVerifyAttempts: 2 }),
    (err) => {
      assert.equal(err.status, 'INTERACTION_MODE_MISMATCH');
      assert.equal(err.submitted, false);
      assert.deepEqual(disabled.state.clicks, []);
      return true;
    },
  );

  // Fail closed when click fails post-verification (mode stays chat)
  const stuck = createSyntheticToggleCdp({ initialMode: 'chat', allowSwitch: false });
  await assert.rejects(
    ensureInteractionModeSelected(stuck.cdp, 'task', { retryWaitMs: 5, maxVerifyAttempts: 2 }),
    (err) => {
      assert.equal(err.status, 'INTERACTION_MODE_MISMATCH');
      assert.equal(err.submitted, false);
      assert.equal(err.actualMode, 'chat');
      assert.equal(err.requestedMode, 'task');
      assert.deepEqual(stuck.state.clicks, ['task']);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 4. target: "ego" waitForCompletion: false + gemini_web_read_active Non-Blocking Polling
// ---------------------------------------------------------------------------

function createMockWebCdp({
  initialUrl = 'https://gemini.google.com/app',
  afterSendUrl = 'https://gemini.google.com/app/conv_async_01',
  confirmActivity = true,
  responses = [],
  userTurnPresent = false,
  hasContinueButton = false,
  modelLabel = 'Neon High',
} = {}) {
  let currentUrl = initialUrl;
  let sendCalls = 0;
  let insertCalls = 0;
  let extractIdx = 0;
  let editorText = '';

  const cdp = {
    ego: true,
    close() {},
    async verify() {
      return Date.now();
    },
    async send(method, event) {
      if (method === 'Input.insertText') {
        insertCalls += 1;
        editorText = event.text;
        return {};
      }
      return {};
    },
    async sendPrompt(expected) {
      sendCalls += 1;
      assert.equal(editorText.trim(), expected.trim());
      if (confirmActivity && afterSendUrl) {
        currentUrl = afterSendUrl;
      }
      return true;
    },
    async evaluateValue(fn, value) {
      const src = fn.toString();
      // Input verification check
      if (src.includes('document.activeElement')) {
        return editorText.trim() === String(value).trim();
      }
      // ensureModelSelected helper
      if (src.includes('findPickerBtn')) {
        return { ok: true, found: true, currentModel: modelLabel, label: modelLabel };
      }
      return null;
    },
    async evalJs(code) {
      if (code === 'location.href') return currentUrl;
      // inspectGeminiState
      if (code.includes('hasCaptcha') && code.includes('currentModel')) {
        return {
          status: 'READY',
          href: currentUrl,
          title: 'Google Gemini',
          hasInput: true,
          currentModel: modelLabel,
        };
      }
      // reserveComposer / releaseComposer
      if (code.includes('__gwsComposerLock')) {
        if (code.includes('delete window.__gwsComposerLock')) return true;
        return { ok: true, owner: 'mock-owner' };
      }
      // ensureModelSelected picker probe
      if (code.includes('openModePickerIfNeeded') || code.includes('bard-mode-menu-button')) {
        return { found: true, currentModel: modelLabel, label: modelLabel, clicked: false, options: [] };
      }
      // focus composer
      if (code.includes('execCommand')) return true;
      // break reminder
      if (code.includes('Try a short break') && !code.includes('hasCaptcha')) {
        return false;
      }
      // continue generating button check
      if (code.includes('continue generating') || code.includes('继续生成')) {
        return hasContinueButton;
      }
      // pending user turn check in readGeminiWebActive
      if (code.includes('hasPendingUserTurn') || code.includes('user-query')) {
        return userTurnPresent;
      }
      // EXTRACT_RESPONSE_JS
      if (code.includes('model-response') && code.includes('mediaLoading')) {
        if (responses.length === 0) {
          return {
            count: sendCalls > 0 && confirmActivity ? 1 : 0,
            isGenerating: sendCalls > 0 && confirmActivity,
            text: '',
            mediaCount: 0,
            mediaLoading: false,
          };
        }
        const snap = responses[Math.min(extractIdx, responses.length - 1)];
        extractIdx += 1;
        return snap;
      }
      return null;
    },
    async media() {
      return [];
    },
  };

  return {
    cdp,
    stats: () => ({ sendCalls, insertCalls, currentUrl }),
  };
}

test('target="ego" ask with waitForCompletion=false returns PENDING + chatUrl once confirmed and finishes space', async (t) => {
  const notesDir = makeTempDir(t);
  const cfg = { localNotesDir: notesDir, mediaArchiveDir: join(notesDir, 'media'), chrome: { defaultModel: 'Neon High' } };

  const mock = createMockWebCdp({
    initialUrl: 'https://gemini.google.com/app',
    afterSendUrl: 'https://gemini.google.com/app/conv_async_985',
    confirmActivity: true,
    responses: [
      // beforeState
      { count: 0, isGenerating: false, text: '', mediaCount: 0, mediaLoading: false },
      // after send poll
      { count: 1, isGenerating: true, text: '', mediaCount: 0, mediaLoading: false },
    ],
  });

  const askRes = await askGeminiWeb(
    { prompt: '请执行异步任务', waitForCompletion: false, interactionMode: 'task' },
    {
      cfg,
      cdp: mock.cdp,
      interactionMode: 'task',
      confirmTimeoutMs: 1000,
      pollIntervalMs: 15,
    },
  );

  assert.equal(askRes.ok, true);
  assert.equal(askRes.status, 'PENDING');
  assert.equal(askRes.submitted, true);
  assert.equal(askRes.submission, 'confirmed');
  assert.equal(askRes.complete, false);
  assert.equal(askRes.chatUrl, 'https://gemini.google.com/app/conv_async_985');
  assert.equal(askRes.url, 'https://gemini.google.com/app/conv_async_985');
  assert.equal(askRes.interactionMode, 'task');
  assert.equal(mock.stats().sendCalls, 1);

  // Verify runEgo cleans up ephemeral task space on confirmed PENDING + chatUrl
  const invokedActions = [];
  const egoReply = await runEgo(
    'gemini',
    'ask',
    { prompt: '请执行异步任务', waitForCompletion: false, interactionMode: 'task' },
    cfg,
    {
      cli: async () => 'mock-ego-cli',
      invoke: async (_file, req) => {
        invokedActions.push(req.action);
        if (req.action === 'finish') return { finished: true };
        return { spaceId: 99, result: askRes };
      },
    },
  );
  assert.equal(egoReply.ok, true);
  assert.equal(egoReply.status, 'PENDING');
  assert.equal(egoReply.submission, 'confirmed');
  assert.equal(egoReply.chatUrl, 'https://gemini.google.com/app/conv_async_985');
  assert.equal(egoReply.finished, true);
  assert.deepEqual(invokedActions, ['ask', 'finish']);
});

test('target="ego" ask with waitForCompletion=false fails closed with SUBMISSION_UNCONFIRMED when no activity appears', async (t) => {
  const notesDir = makeTempDir(t);
  const cfg = { localNotesDir: notesDir, mediaArchiveDir: join(notesDir, 'media'), chrome: { defaultModel: 'Neon High' } };

  const mock = createMockWebCdp({
    initialUrl: 'https://gemini.google.com/app',
    afterSendUrl: 'https://gemini.google.com/app',
    confirmActivity: false,
    responses: [{ count: 0, isGenerating: false, text: '', mediaCount: 0, mediaLoading: false }],
  });

  const askRes = await askGeminiWeb(
    { prompt: '测试未确认发送', waitForCompletion: false },
    { cfg, cdp: mock.cdp, confirmTimeoutMs: 120, pollIntervalMs: 20 },
  );

  assert.equal(askRes.ok, false);
  assert.equal(askRes.status, 'SUBMISSION_UNCONFIRMED');
  assert.equal(askRes.submitted, false);
  assert.equal(askRes.submission, 'unknown');
  assert.equal(mock.stats().sendCalls, 1);
});

test('gemini_web_read_active(target="ego", chatUrl) returns GENERATING while active and archives summary on completion with zero resends', async (t) => {
  const notesDir = makeTempDir(t);
  const cfg = { localNotesDir: notesDir, mediaArchiveDir: join(notesDir, 'media'), chrome: { defaultModel: 'Neon High' } };
  const chatUrl = 'https://gemini.google.com/app/conv_poll_777';

  // Case A: Still generating -> returns GENERATING, writes no archive, 0 sends
  const genMock = createMockWebCdp({
    initialUrl: chatUrl,
    responses: [{ count: 1, isGenerating: true, text: '正在分析...', mediaCount: 0, mediaLoading: false }],
  });
  const genRes = await readGeminiWebActive(
    { target: 'ego', chatUrl, title: '异步巡检' },
    { cfg, cdp: genMock.cdp, url: chatUrl, hydrationWaitMs: 50, stabilityWaitMs: 20, pollIntervalMs: 10 },
  );
  assert.equal(genRes.ok, true);
  assert.equal(genRes.status, 'GENERATING');
  assert.equal(genRes.complete, false);
  assert.equal(genRes.chatUrl, chatUrl);
  assert.equal(genRes.submitted, false);
  assert.equal(genRes.submission, 'read_only');
  assert.equal(genRes.savedNotePath, undefined);
  assert.equal(genMock.stats().sendCalls, 0);
  assert.equal(genMock.stats().insertCalls, 0);

  // Case B: Completed response -> archives via archive.mjs and returns summary receipt with 0 sends
  const fullMarkdown = '# 任务完成结论\n\n## 摘要\n\n全部 3 项指标核验通过。\n\n## 详情\n\n- 无阻塞缺陷\n';
  const doneMock = createMockWebCdp({
    initialUrl: chatUrl,
    responses: [
      { count: 1, isGenerating: false, text: fullMarkdown, mediaCount: 0, mediaLoading: false },
      { count: 1, isGenerating: false, text: fullMarkdown, mediaCount: 0, mediaLoading: false },
    ],
  });
  const doneRes = await readGeminiWebActive(
    { target: 'ego', chatUrl, title: '异步巡检回执', project: 'refmuse', returnMode: 'summary' },
    { cfg, cdp: doneMock.cdp, url: chatUrl, hydrationWaitMs: 50, stabilityWaitMs: 20, pollIntervalMs: 10 },
  );
  assert.equal(doneRes.ok, true);
  assert.equal(doneRes.status, 'COMPLETED');
  assert.equal(doneRes.complete, true);
  assert.equal(doneRes.chatUrl, chatUrl);
  assert.equal(doneRes.submitted, false);
  assert.equal(doneRes.submission, 'read_only');
  assert.equal(doneRes.archive.status, 'saved');
  assert.ok(doneRes.savedNotePath && existsSync(doneRes.savedNotePath));
  assert.ok(readFileSync(doneRes.savedNotePath, 'utf8').includes('全部 3 项指标核验通过'));
  assert.ok(readArchiveNote(cfg, { notePath: doneRes.savedNotePath }).ok);
  assert.equal(doneMock.stats().sendCalls, 0);
  assert.equal(doneMock.stats().insertCalls, 0);

  // Case C: Empty conversation with no user turn -> NO_ACTIVE_TURN
  const emptyMock = createMockWebCdp({
    initialUrl: chatUrl,
    responses: [{ count: 0, isGenerating: false, text: '', mediaCount: 0, mediaLoading: false }],
    userTurnPresent: false,
  });
  const emptyRes = await readGeminiWebActive(
    { target: 'ego', chatUrl },
    { cfg, cdp: emptyMock.cdp, url: chatUrl, hydrationWaitMs: 20, stabilityWaitMs: 10, pollIntervalMs: 10 },
  );
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.status, 'NO_ACTIVE_TURN');
  assert.equal(emptyRes.submitted, false);
  assert.equal(emptyRes.submission, 'read_only');
  assert.equal(emptyMock.stats().sendCalls, 0);

  // Case D: routeGemini + runEgo finishes ephemeral space cleanly on both GENERATING and COMPLETED
  for (const mockResult of [genRes, doneRes]) {
    const actions = [];
    const routed = await routeGemini(
      'read_active',
      { target: 'ego', chatUrl, title: '异步巡检' },
      cfg,
      {
        ego: {
          cli: async () => 'mock-ego-cli',
          invoke: async (_file, req) => {
            actions.push(req.action);
            if (req.action === 'finish') return { finished: true };
            assert.equal(req.url, chatUrl);
            return { spaceId: 101, result: mockResult };
          },
        },
      },
    );
    assert.equal(routed.ok, true);
    assert.equal(routed.status, mockResult.status);
    assert.equal(routed.submitted, false);
    assert.equal(routed.finished, true);
    assert.deepEqual(actions, ['read_active', 'finish']);
  }
});

test('ego-round execute() for read_active blocks all write methods and never sends prompts', async (t) => {
  const dir = makeTempDir(t);
  const chatUrl = 'https://gemini.google.com/app/conv_readonly_88';
  const name = 'GWS-gemini-' + randomUUID();
  const list = [];
  let insertCalled = 0;
  let gotoUrl = null;

  const page = {
    label: 'p1',
    spaceId: 55,
    async url() {
      return chatUrl;
    },
    async goto(u) {
      gotoUrl = u;
    },
    async snapshot() {},
    keyboard: {
      async insertText() {
        insertCalled += 1;
      },
      async press() {},
    },
    async evaluate(fnOrCode) {
      if (typeof fnOrCode === 'function') {
        // geminiIdentity check -> simulate bound mu mismatch or OK; here test identity fail-closed
        return 'ACCOUNT_UNCONFIRMED';
      }
      const code = String(fnOrCode);
      if (code.includes('hasCaptcha')) {
        return { status: 'READY', href: chatUrl, title: 'Google Gemini', hasInput: true, currentModel: 'Neon High' };
      }
      return null;
    },
  };
  const task = {
    name,
    spaceId: 55,
    ownership: 'agent',
    tabs: async () => [{ label: 'p1', openedBy: 'agent' }],
    page: () => page,
    finish: async () => {},
  };
  const api = {
    async createTaskSpace() {
      list.push({ name, id: 55, ownership: 'agent' });
      return task;
    },
    async listTaskSpaces() {
      return list;
    },
    async useTaskSpace() {
      return task;
    },
  };

  const reply = await execute(api, {
    site: 'gemini',
    name,
    action: 'read_active',
    url: chatUrl,
    args: { target: 'ego', chatUrl },
    cfg: { localNotesDir: dir, mediaArchiveDir: join(dir, 'media'), chrome: { defaultModel: 'Neon High' } },
  });

  assert.equal(gotoUrl, chatUrl);
  assert.equal(insertCalled, 0);
  assert.equal(reply.result.submitted, false);
  assert.equal(reply.result.submission, 'read_only');
});

test('outbound secret gate covers all GitHub PAT prefixes, export .env lines, and scope fields', () => {
  const prefixes = ['gh' + 'p_', 'gh' + 'o_', 'gh' + 'u_', 'gh' + 's_', 'gh' + 'r_', 'github_' + 'pat_'];
  for (const prefix of prefixes) {
    const token = prefix + 'AbCdEf1234567890XyZ';
    const findings = scanOutboundSecrets(`token: ${token}`, 'pat-check');
    assert.ok(findings.some((f) => f.rule === 'github_pat'), prefix);
    assert.equal(JSON.stringify(findings).includes(token), false);
  }

  const exported = 'export CLIENT_' + 'SECRET="superSecretClient999"';
  const envFindings = scanOutboundSecrets(exported, 'env-check');
  assert.ok(envFindings.some((f) => f.rule === 'env_sensitive_assignment'));
  assert.equal(JSON.stringify(envFindings).includes('superSecretClient999'), false);

  const scopeSecret = mkGoogleApiKey();
  assert.throws(
    () => buildPromptWithContext({ prompt: '审查目标', scope: { goal: `Use key ${scopeSecret}` } }),
    (err) => {
      assert.equal(err.status, 'SECRET_LEAK_BLOCKED');
      assert.ok(err.details.findings.some((f) => f.rule === 'google_api_key' && f.source === 'scope'));
      assert.equal(err.message.includes(scopeSecret), false);
      return true;
    },
  );
});

test('readGeminiWebActive returns GENERATING on changing stream or pending user turn, and runEgo finishes space on interactionMode abort', async (t) => {
  const notesDir = makeTempDir(t);
  const cfg = { localNotesDir: notesDir, mediaArchiveDir: join(notesDir, 'media'), chrome: { defaultModel: 'Neon High' } };
  const chatUrl = 'https://gemini.google.com/app/conv_stream_99';

  // Stream still changing between stability reads -> GENERATING
  const streamingMock = createMockWebCdp({
    initialUrl: chatUrl,
    responses: [
      { count: 1, isGenerating: false, text: '部分回复...', mediaCount: 0, mediaLoading: false },
      { count: 1, isGenerating: false, text: '部分回复...继续输出中', mediaCount: 0, mediaLoading: false },
    ],
  });
  const streamRes = await readGeminiWebActive(
    { target: 'ego', chatUrl },
    { cfg, cdp: streamingMock.cdp, url: chatUrl, hydrationWaitMs: 20, stabilityWaitMs: 15, pollIntervalMs: 10 },
  );
  assert.equal(streamRes.ok, true);
  assert.equal(streamRes.status, 'GENERATING');
  assert.equal(streamRes.submitted, false);
  assert.equal(streamingMock.stats().sendCalls, 0);

  // User turn present, model response not mounted yet -> GENERATING
  const thinkingMock = createMockWebCdp({
    initialUrl: chatUrl,
    responses: [{ count: 0, isGenerating: false, text: '', mediaCount: 0, mediaLoading: false }],
    userTurnPresent: true,
  });
  const thinkingRes = await readGeminiWebActive(
    { target: 'ego', chatUrl },
    { cfg, cdp: thinkingMock.cdp, url: chatUrl, hydrationWaitMs: 20, stabilityWaitMs: 10, pollIntervalMs: 10 },
  );
  assert.equal(thinkingRes.ok, true);
  assert.equal(thinkingRes.status, 'GENERATING');
  assert.equal(thinkingRes.submitted, false);

  // Desktop rejects interactionMode fail-closed
  const desktopMode = await routeGemini(
    'ask',
    { target: 'desktop', prompt: 'hi', interactionMode: 'task' },
    cfg,
    { connect: () => { throw new Error('should not connect UIA'); } },
  );
  assert.equal(desktopMode.ok, false);
  assert.equal(desktopMode.status, 'DESKTOP_UNSUPPORTED_OPTION');
  assert.equal(desktopMode.submitted, false);

  // runEgo finishes ephemeral space cleanly on INTERACTION_MODE_NOT_FOUND / INTERACTION_MODE_MISMATCH
  for (const status of ['INTERACTION_MODE_NOT_FOUND', 'INTERACTION_MODE_MISMATCH']) {
    const actions = [];
    const aborted = await runEgo(
      'gemini',
      'ask',
      { prompt: 'test', interactionMode: 'task' },
      cfg,
      {
        cli: async () => 'mock-ego-cli',
        invoke: async (_file, req) => {
          actions.push(req.action);
          if (req.action === 'finish') return { finished: true };
          return {
            spaceId: 88,
            result: { ok: false, status, submitted: false, submission: 'not_sent', requestedInteractionMode: 'task' },
          };
        },
      },
    );
    assert.equal(aborted.ok, false);
    assert.equal(aborted.status, status);
    assert.equal(aborted.submitted, false);
    assert.equal(aborted.finished, true);
    assert.deepEqual(actions, ['ask', 'finish']);
  }
});

test('P1-2 regression: async confirm rejects pre-existing mediaCount without delta and confirms genuine afterMediaCount > beforeMediaCount', async (t) => {
  const notesDir = makeTempDir(t);
  const cfg = { localNotesDir: notesDir, mediaArchiveDir: join(notesDir, 'media'), chrome: { defaultModel: 'Neon High' } };
  const existingUrl = 'https://gemini.google.com/app/conv_existing_media_p12';

  // Case A: Old conversation with pre-existing count=1, same text, same URL, mediaCount=1, no generating activity -> MUST reject
  const staleMock = createMockWebCdp({
    initialUrl: existingUrl,
    afterSendUrl: existingUrl,
    confirmActivity: false,
    responses: [
      { count: 1, isGenerating: false, text: '上一轮已完成的图文回复', mediaCount: 1, mediaLoading: false },
      { count: 1, isGenerating: false, text: '上一轮已完成的图文回复', mediaCount: 1, mediaLoading: false },
    ],
  });

  const staleRes = await askGeminiWeb(
    { prompt: '旧会话无新增增量测试', chatUrl: existingUrl, waitForCompletion: false },
    { cfg, cdp: staleMock.cdp, confirmTimeoutMs: 120, pollIntervalMs: 20 },
  );

  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.status, 'SUBMISSION_UNCONFIRMED');
  assert.equal(staleRes.submitted, false);
  assert.equal(staleRes.submission, 'unknown');
  assert.equal(staleMock.stats().sendCalls, 1);

  const staleActions = [];
  const staleEgo = await runEgo(
    'gemini',
    'ask',
    { prompt: '旧会话无新增增量测试', chatUrl: existingUrl, waitForCompletion: false },
    cfg,
    {
      cli: async () => 'mock-ego-cli',
      invoke: async (_file, req) => {
        staleActions.push(req.action);
        if (req.action === 'finish') return { finished: true };
        return { spaceId: 120, result: staleRes };
      },
    },
  );
  assert.equal(staleEgo.ok, false);
  assert.equal(staleEgo.status, 'SUBMISSION_UNCONFIRMED');
  assert.equal(staleEgo.submitted, false);
  assert.equal(staleEgo.finished, true);
  assert.deepEqual(staleActions, ['ask', 'finish']);

  // Case B: Genuine media increment (afterMediaCount=2 > beforeMediaCount=1) MUST confirm normally
  const deltaMock = createMockWebCdp({
    initialUrl: existingUrl,
    afterSendUrl: existingUrl,
    confirmActivity: true,
    responses: [
      { count: 1, isGenerating: false, text: '上一轮已完成的图文回复', mediaCount: 1, mediaLoading: false },
      { count: 1, isGenerating: false, text: '上一轮已完成的图文回复', mediaCount: 2, mediaLoading: false },
    ],
  });

  const deltaRes = await askGeminiWeb(
    { prompt: '旧会话新增媒体增量测试', chatUrl: existingUrl, waitForCompletion: false },
    { cfg, cdp: deltaMock.cdp, confirmTimeoutMs: 500, pollIntervalMs: 15 },
  );

  assert.equal(deltaRes.ok, true);
  assert.equal(deltaRes.status, 'PENDING');
  assert.equal(deltaRes.submitted, true);
  assert.equal(deltaRes.submission, 'confirmed');
  assert.equal(deltaRes.chatUrl, existingUrl);
  assert.equal(deltaMock.stats().sendCalls, 1);

  const deltaActions = [];
  const deltaEgo = await runEgo(
    'gemini',
    'ask',
    { prompt: '旧会话新增媒体增量测试', chatUrl: existingUrl, waitForCompletion: false },
    cfg,
    {
      cli: async () => 'mock-ego-cli',
      invoke: async (_file, req) => {
        deltaActions.push(req.action);
        if (req.action === 'finish') return { finished: true };
        return { spaceId: 121, result: deltaRes };
      },
    },
  );
  assert.equal(deltaEgo.ok, true);
  assert.equal(deltaEgo.status, 'PENDING');
  assert.equal(deltaEgo.submitted, true);
  assert.equal(deltaEgo.chatUrl, existingUrl);
  assert.equal(deltaEgo.finished, true);
  assert.deepEqual(deltaActions, ['ask', 'finish']);
});

test('P1-3 regression: bare /app with generation activity refuses PENDING, sets doNotResend, and releases TaskSpace', async (t) => {
  const notesDir = makeTempDir(t);
  const cfg = { localNotesDir: notesDir, mediaArchiveDir: join(notesDir, 'media'), chrome: { defaultModel: 'Neon High' } };
  const bareUrl = 'https://gemini.google.com/app';

  // Case A: Generating activity detected, but URL stays bare /app throughout the confirmation window
  const bareMock = createMockWebCdp({
    initialUrl: bareUrl,
    afterSendUrl: bareUrl,
    confirmActivity: true,
    responses: [
      { count: 0, isGenerating: false, text: '', mediaCount: 0, mediaLoading: false },
      { count: 1, isGenerating: true, text: '正在生成中...', mediaCount: 0, mediaLoading: false },
    ],
  });

  const bareRes = await askGeminiWeb(
    { prompt: '裸 /app 不可续查回归测试', waitForCompletion: false },
    { cfg, cdp: bareMock.cdp, confirmTimeoutMs: 120, pollIntervalMs: 20 },
  );

  assert.equal(bareRes.ok, false);
  assert.notEqual(bareRes.status, 'PENDING');
  assert.equal(bareRes.status, 'CHAT_URL_UNAVAILABLE');
  assert.equal(bareRes.submitted, true);
  assert.equal(bareRes.doNotResend, true);
  assert.equal(bareRes.chatUrl, null);
  assert.equal(bareMock.stats().sendCalls, 1);

  // Case B: runEgo releases TaskSpace via finish so subsequent request does NOT hit EGO_SPACE_BUSY
  const activeSpaces = new Set();
  const actions = [];
  const invokeWithSingleSpaceLimit = async (_file, req) => {
    actions.push(req.action);
    if (req.action === 'finish') {
      assert.ok(activeSpaces.delete(req.spaceId), 'expected active space to be finished');
      return { finished: true };
    }
    if (activeSpaces.size > 0) {
      throw Object.assign(new Error('EGO_SPACE_BUSY'), { status: 'EGO_SPACE_BUSY' });
    }
    const id = actions.length + 200;
    activeSpaces.add(id);
    if (req.args.prompt === '裸 /app 不可续查回归测试') {
      return { spaceId: id, result: bareRes };
    }
    return {
      spaceId: id,
      result: {
        ok: true,
        status: 'PENDING',
        submitted: true,
        submission: 'confirmed',
        chatUrl: 'https://gemini.google.com/app/conv_next_ok',
        url: 'https://gemini.google.com/app/conv_next_ok',
      },
    };
  };

  const firstReply = await runEgo(
    'gemini',
    'ask',
    { prompt: '裸 /app 不可续查回归测试', waitForCompletion: false },
    cfg,
    { cli: async () => 'mock-ego-cli', invoke: invokeWithSingleSpaceLimit },
  );
  assert.equal(firstReply.ok, false);
  assert.equal(firstReply.status, 'CHAT_URL_UNAVAILABLE');
  assert.equal(firstReply.submitted, true);
  assert.equal(firstReply.doNotResend, true);
  assert.equal(firstReply.chatUrl, null);
  assert.equal(firstReply.finished, true);
  assert.equal(activeSpaces.size, 0);

  const nextReply = await runEgo(
    'gemini',
    'ask',
    { prompt: '后续正常任务', waitForCompletion: false },
    cfg,
    { cli: async () => 'mock-ego-cli', invoke: invokeWithSingleSpaceLimit },
  );
  assert.equal(nextReply.ok, true);
  assert.equal(nextReply.status, 'PENDING');
  assert.equal(nextReply.chatUrl, 'https://gemini.google.com/app/conv_next_ok');
  assert.equal(nextReply.finished, true);
  assert.equal(activeSpaces.size, 0);
  assert.deepEqual(actions, ['ask', 'finish', 'ask', 'finish']);

  // Case C: Defense-in-depth in runEgo if raw round ever returns PENDING with bare /app or null chatUrl
  for (const invalidChatUrl of [null, bareUrl]) {
    const defActions = [];
    const defReply = await runEgo(
      'gemini',
      'ask',
      { prompt: 'runEgo 防御纵深测试', waitForCompletion: false },
      cfg,
      {
        cli: async () => 'mock-ego-cli',
        invoke: async (_file, req) => {
          defActions.push(req.action);
          if (req.action === 'finish') return { finished: true };
          return {
            spaceId: 301,
            result: {
              ok: true,
              status: 'PENDING',
              submitted: true,
              submission: 'confirmed',
              url: bareUrl,
              chatUrl: invalidChatUrl,
            },
          };
        },
      },
    );
    assert.equal(defReply.ok, false);
    assert.equal(defReply.status, 'CHAT_URL_UNAVAILABLE');
    assert.equal(defReply.submitted, true);
    assert.equal(defReply.doNotResend, true);
    assert.equal(defReply.chatUrl, null);
    assert.equal(defReply.finished, true);
    assert.deepEqual(defActions, ['ask', 'finish']);
  }
});
