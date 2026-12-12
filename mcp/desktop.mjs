import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolveNotesDir, saveMarkdownNote } from './archive.mjs';
import { askGeminiWeb, formatReturnPayload, getGeminiWebStatus, loadConfig, openGeminiWeb } from './chrome-cdp.mjs';
import { buildPromptWithContext } from './context.mjs';

const chrome = { ask: askGeminiWeb, open: openGeminiWeb, status: getGeminiWebStatus };
const script = fileURLToPath(new URL('./windows-uia.ps1', import.meta.url));

function check(valid, status) {
  if (!valid) throw Object.assign(new Error(status), { status });
}

// Each operation owns one STA and one Windows mutex until the pipe closes.
// Neither prompts nor file names are passed in command-line arguments.
function startUIA() {
  const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-File', script], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let failed = false;
  const onError = () => { failed = true; };
  child.on('error', onError);
  child.stdin.on('error', onError);
  return {
    async call(action, data = {}, timeout = 30000) {
      check(!failed && child.stdin.writable, 'UIA_UNAVAILABLE');
      child.stdin.write(JSON.stringify({ action, ...data }) + '\n');
      let timer;
      try {
        const line = await Promise.race([lines.next(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error(), { status: 'UIA_TIMEOUT' })), timeout);
        })]);
        check(!line.done, 'UIA_UNAVAILABLE');
        const reply = JSON.parse(line.value);
        if (reply.error) {
          throw Object.assign(new Error(reply.error), { status: reply.error, invoked: reply.invoked });
        }
        return reply;
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      child.stdin.end();
      const guard = setTimeout(() => child.kill(), 2000);
      guard.unref();
      child.once('exit', () => clearTimeout(guard));
    },
  };
}

export async function routeGemini(operation, args = {}, cfg = loadConfig(), options = {}) {
  const { target = 'chrome' } = cfg;
  const selected = args.target === undefined ? target : args.target;
  if (!['desktop', 'chrome'].includes(selected)) return { ok: false, status: 'INVALID_TARGET', submitted: false };
  if (selected === 'chrome') {
    if (args.skill !== undefined) return { ok: false, status: 'DESKTOP_SKILL_ONLY', submitted: false };
    const result = await (options.chrome || chrome)[operation](args);
    return {
      ...result, target: selected, backend: 'chrome-cdp',
      ...(operation === 'status' && { running: result.chromeRunning, connected: Boolean(result.href || result.hasInput) }),
    };
  }
  return runDesktop(operation, args, cfg, options);
}

function validateFiles(files) {
  check(Array.isArray(files), 'CONTEXT_UNAVAILABLE');
  const names = new Set();
  return files.map((path) => {
    check(typeof path === 'string' && path.trim() && !/["\0\r\n]/.test(path), 'CONTEXT_UNAVAILABLE');
    const file = resolve(path);
    const name = basename(file).toLowerCase();
    check(!names.has(name), 'ATTACHMENT_AMBIGUOUS');
    names.add(name);
    try {
      accessSync(file, constants.R_OK);
      check(statSync(file).isFile(), 'CONTEXT_UNAVAILABLE');
    } catch {
      check(false, 'CONTEXT_UNAVAILABLE');
    }
    return file;
  });
}

function saveAnswer(cfg, args, prepared, actualModel, requestedModel, responseText) {
  const { contextMeta, scope } = prepared;
  const url = 'gemini://desktop';
  let savedNotePath = null;
  let archive = { status: 'disabled' };
  if (args.returnMode !== 'full' || args.saveNote !== false) {
    try {
      const { notePath, ...destination } = saveMarkdownNote(cfg, {
        title: args.title || args.prompt.slice(0, 36), project: args.project || args.gitDiff?.cwd,
        taskType: args.taskType || '问答/调研', url, model: actualModel,
        prompt: args.prompt, responseText, contextMeta, scope, complete: true,
      });
      savedNotePath = notePath;
      archive = { status: 'saved', ...destination };
    } catch (error) {
      archive = { status: 'failed', reason: error.code || 'WRITE_FAILED', complete: true };
    }
  }
  return formatReturnPayload({
    returnMode: args.returnMode, maxReturnChars: args.maxReturnChars, savedNotePath, archive,
    url, actualModel, requestedModel, responseText, contextMeta, scope,
    responseFormat: args.responseFormat, taskType: args.taskType,
  });
}

// Require three identical, finished observations of the *same* new turn.
// A paused stream or a previous answer is never archived as complete.
async function waitForAnswer(bridge, timeout, pause) {
  const deadline = Date.now() + timeout;
  let last, stable = 0;
  while (Date.now() < deadline) {
    const state = await bridge.call('observe', {}, Math.min(10000, deadline - Date.now())).catch((error) => {
      if (error.status === 'UIA_TIMEOUT' && Date.now() >= deadline) check(false, 'GENERATION_TIMEOUT');
      throw error;
    });
    check(!state.changed, 'TURN_CHANGED');
    check(!state.interrupted, 'GENERATION_INCOMPLETE');
    if (state.finished && state.turn && state.signature) {
      stable = last?.turn === state.turn && last.signature === state.signature ? stable + 1 : 1;
      last = state;
      if (stable >= 3 && Date.now() < deadline) {
        const result = await bridge.call('copy', { turn: state.turn, signature: state.signature });
        check(result.turn === state.turn && result.signature === state.signature, 'TURN_CHANGED');
        check(typeof result.markdown === 'string' && result.markdown.trim(), 'MARKDOWN_UNAVAILABLE');
        return result.markdown.replace(/\r\n/g, '\n');
      }
    } else {
      stable = 0;
    }
    await pause(800);
  }
  check(false, 'GENERATION_TIMEOUT');
}

async function runDesktop(operation, args, cfg, { platform = process.platform, connect = startUIA, pause = sleep }) {
  const base = {
    target: 'desktop', backend: 'windows-uia', running: false, connected: false,
    notesDir: resolveNotesDir(cfg), submitted: false,
  };
  let bridge, bundle;
  try {
    check(platform === 'win32', 'DESKTOP_WINDOWS_ONLY');
    const ask = operation === 'ask';
    check(args.chatUrl === undefined && args.url === undefined && !(ask && args.newChat === false)
      && !args.downloadMedia && args.taskType !== 'media' && (ask || args.skill === undefined), 'DESKTOP_UNSUPPORTED_OPTION');
    const model = args.model ?? cfg.desktop?.defaultModel ?? '';
    const skill = args.skill ?? '';
    check(typeof model === 'string' && (args.model === undefined || model.trim()), 'MODEL_NOT_FOUND');
    check(typeof skill === 'string' && (args.skill === undefined || /^[\p{L}\p{N}_.-]{2,80}$/u.test(skill)), 'SKILL_NOT_FOUND');
    check(args.newChat === undefined || typeof args.newChat === 'boolean', 'DESKTOP_UNSUPPORTED_OPTION');
    const timeout = Math.max(15, Math.min(600, Number(args.timeoutSeconds ?? 600))) * 1000;
    check(Number.isFinite(timeout), 'INVALID_TIMEOUT');
    let prepared, files;
    if (ask) {
      check(typeof args.prompt === 'string' && args.prompt.trim(), 'PROMPT_REQUIRED');
      prepared = buildPromptWithContext(args);
      files = validateFiles(args.uploadFiles ?? []);
      if (prepared.contextBundleMarkdown) {
        const path = join(tmpdir(), 'gemini-context-' + randomUUID() + '.md');
        writeFileSync(path, prepared.contextBundleMarkdown, { flag: 'wx', mode: 0o600 });
        bundle = path;
        files.push(path);
      }
    }

    bridge = connect();
    const info = await bridge.call('connect', {
      executable: cfg.desktop?.executablePath || '', readOnly: operation === 'status',
    });
    Object.assign(base, info);
    if (operation === 'status') return base;
    check(info.connected && info.running && info.focused, info.status === 'READY' ? 'FOCUS_FAILED' : info.status);
    if (ask || args.newChat || model) {
      const ready = await bridge.call('prepare', { newChat: ask || Boolean(args.newChat), model, skill });
      check(!ready.draft, 'UNSENT_DRAFT');
      check(!(ask || args.newChat) || ready.fresh, 'NEW_CHAT_UNCONFIRMED');
      check(ready.currentModel && (!model || ready.modelVerified), 'MODEL_NOT_FOUND');
      check(!skill || ready.skill === skill, 'SKILL_NOT_FOUND');
      Object.assign(base, { currentModel: ready.currentModel, newChat: ready.fresh });
    }
    if (!ask) return { ...base, ok: true };

    for (const file of files) {
      const ack = await bridge.call('attach', { file }, 45000);
      check(ack.ready && ack.file === basename(file), 'ATTACHMENT_NOT_READY');
    }
    if (files.length) prepared.contextMeta.uploadedFiles = files.map((file) => file === bundle ? 'context-bundle.md' : file);
    const composed = await bridge.call('compose', { prompt: prepared.fullPrompt });
    check(composed.verified && composed.files === files.length, 'INPUT_INCOMPLETE');
    check(composed.model === base.currentModel, 'MODEL_MISMATCH');
    check(composed.skill === skill, 'SKILL_MISMATCH');
    base.skill = skill || null;
    // Once invoke is requested even transport failure must never trigger a resend.
    base.submitted = true;
    const sent = await bridge.call('submit');
    check(sent.invoked, 'SUBMISSION_UNCONFIRMED');
    const markdown = await waitForAnswer(bridge, timeout, pause);
    return { ...base, ...saveAnswer(cfg, args, prepared, base.currentModel, model, markdown) };
  } catch (error) {
    if (error.invoked === false) base.submitted = false;
    return {
      ...base, ok: false, status: error.status || 'DESKTOP_BRIDGE_FAILED',
      message: error.details ? error.message : base.submitted
        ? '可能已提交，请在原窗口核对，勿重发。' : '桌面操作已停止，未提交。请检查 Gemini 窗口和输入框。',
      ...error.details,
    };
  } finally {
    bridge?.close();
    if (bundle) {
      try { unlinkSync(bundle); } catch { /* Best effort after the picker releases the file. */ }
    }
  }
}
