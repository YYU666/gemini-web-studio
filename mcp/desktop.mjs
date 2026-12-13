import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
    async call(action, data = {}) {
      check(!failed && child.stdin.writable, 'UIA_UNAVAILABLE');
      child.stdin.write(JSON.stringify({ action, ...data }) + '\n');
      const line = await lines.next();
      check(!line.done, 'UIA_UNAVAILABLE');
      const reply = JSON.parse(line.value);
      if (reply.error) {
        throw Object.assign(new Error(reply.error), { status: reply.error, invoked: reply.invoked });
      }
      return reply;
    },
    abort() { child.kill(); }, // The private PowerShell process only, never Gemini.
    close() {
      child.stdin.end();
      const guard = setTimeout(() => child.kill(), 2000);
      guard.unref();
      child.once('exit', () => clearTimeout(guard));
    },
  };
}

export async function routeGemini(operation, args = {}, cfg = loadConfig(), options = {}) {
  // An old storage template may still specify chrome. Require per-call opt-in.
  const target = !Object.hasOwn(cfg, 'target') || cfg.target === 'chrome' ? 'ego' : cfg.target;
  const selected = args.target === undefined ? (operation === 'read_active' ? 'desktop' : target) : args.target;
  if (operation === 'read_active' && selected !== 'desktop') return { ok: false, status: 'DESKTOP_ONLY', submitted: false };
  if (!['desktop', 'chrome', 'ego'].includes(selected)) return { ok: false, status: 'INVALID_TARGET', submitted: false };
  if (selected !== 'desktop') {
    if (args.skill !== undefined) return { ok: false, status: 'DESKTOP_SKILL_ONLY', submitted: false };
    if (args.waitForCompletion === false || args.turnId !== undefined) return { ok: false, status: 'DESKTOP_ONLY', submitted: false };
    if (selected === 'ego') {
      const { runEgo } = await import('./ego.mjs');
      return runEgo('gemini', operation, args, cfg, options.ego);
    }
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

function saveAnswer(cfg, args, prepared, actualModel, requestedModel, responseText, turnId) {
  const { contextMeta, scope } = prepared;
  const url = 'gemini://desktop';
  let savedNotePath = null;
  let archive = { status: 'disabled' };
  if (args.returnMode !== 'full' || args.saveNote !== false) {
    try {
      const { notePath, ...destination } = saveMarkdownNote(cfg, {
        title: args.title || args.prompt.slice(0, 36), project: args.project || args.gitDiff?.cwd,
        taskType: args.taskType || '问答/调研', url, model: actualModel,
        prompt: args.prompt, responseText, contextMeta, scope, complete: true, turnId,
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

// Render only known display syntax. Never normalize the source used for the
// receipt, archive or digest. Unknown UI text must fail, even between two anchors.
function prose(text) {
  return text.normalize('NFC').replace(/[\s\u200b\ufeff]/gu, '');
}

function inlineText(line, inCell = false) {
  return line.replace(/`([^`]+)`|\[([^\]\n]+)\]\((?:https?:\/\/|#)[^\s)]+\)|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\\(\|)/gu,
    // tableRow has already decoded escaped pipes in cells.
    (match, code, link, bold, strong, strike, pipe) => code ?? link ?? bold ?? strong ?? strike ?? (inCell ? match : pipe));
}

// Only unescaped pipes identify columns. Keep interior empty cells and
// strip at most one optional outer delimiter on either side.
function tableRow(line) {
  if (!line?.includes('|')) return null;
  const row = line.trim();
  const cells = [''];
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '\\' && (row[i + 1] === '\\' || row[i + 1] === '|')) {
      cells[cells.length - 1] += row[++i];
    } else if (row[i] === '|') cells.push('');
    else cells[cells.length - 1] += row[i];
  }
  if (cells.length === 1) return null;
  if (cells[0] === '') cells.shift();
  if (cells.at(-1) === '') cells.pop();
  return cells.map(cell => cell.trim());
}

const isDelimiter = cell => /^:?-+:?$/u.test(cell);

function displayedLines(markdown) {
  const lines = markdown.split('\n');
  const blocks = [];
  let text = '';
  const flush = () => {
    if (text) blocks.push({ text });
    text = '';
  };
  let table = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})\s*([\w.+#-]*)\s*$/u);
    if (fence) {
      flush();
      const close = new RegExp('^ {0,3}' + fence[1][0] + '{' + fence[1].length + ',}\\s*$');
      const start = ++i;
      while (i < lines.length && !close.test(lines[i])) i++;
      check(i < lines.length, 'MARKDOWN_MISMATCH');
      const code = lines.slice(start, i).join('\n');
      check(code.trim(), 'MARKDOWN_MISMATCH');
      blocks.push({ code, language: fence[2].toLowerCase() });
      table = false;
      continue;
    }
    const cells = tableRow(line);
    if (!cells) table = false;
    const separator = !table && tableRow(lines[i + 1]);
    // A delimiter may have just one column or one dash. Validate the
    // candidate before any exact-text or whitespace-insensitive fallback.
    if (separator?.length && (cells ? separator.some(isDelimiter) : separator.every(isDelimiter))) {
      check(cells && cells.length === separator.length && separator.every(isDelimiter),
        'MARKDOWN_MISMATCH');
      flush();
      table = { columns: cells.length, rows: 0, cells: [] };
      blocks.push(table);
      i++;
    }
    if (table) {
      check(cells.length === table.columns, 'MARKDOWN_MISMATCH');
      table.rows++;
      table.cells.push(...cells.map(cell => inlineText(cell, true)));
    } else {
      text += inlineText(line.replace(/^ {0,3}(?:#{1,6}|[-+*]|>)\s+/u, '')) + '\n';
    }
  }
  flush();
  return blocks;
}

function cellText(text) {
  return text.normalize('NFC').replace(/[\u200b\ufeff]/gu, '').trim().replace(/\s+/gu, ' ');
}

function verifyMarkdown(markdown, fragments) {
  const blocks = displayedLines(markdown);
  const tables = blocks.filter(block => block.cells);
  check(Array.isArray(fragments) && fragments.length, tables.length ? 'MARKDOWN_MISMATCH' : 'MARKDOWN_UNAVAILABLE');
  const grids = fragments.filter(part => typeof part !== 'string');
  // Even an equal number of flat text runs cannot prove boundaries: a
  // split cell and an empty neighbor produce the same number of runs.
  check(tables.length === grids.length, 'MARKDOWN_MISMATCH');
  if (!tables.length) {
    const ui = fragments.join('\n').replace(/\r\n/g, '\n');
    check(ui.trim(), 'MARKDOWN_MISMATCH');
    if (ui === markdown) return;
  }
  let start = 0, offset = 0;
  for (const [index, table] of tables.entries()) {
    const grid = grids[index];
    check(grid && grid.rows === table.rows && grid.columns === table.columns &&
      Array.isArray(grid.cells) && grid.cells.length === table.cells.length, 'MARKDOWN_MISMATCH');
    for (const [i, cell] of table.cells.entries()) {
      const pieces = grid.cells[i];
      check(Array.isArray(pieces) && pieces.every(s => typeof s === 'string') &&
        cellText(pieces.join('')) === cellText(cell), 'MARKDOWN_MISMATCH');
    }
    const end = blocks.indexOf(table, start);
    const next = fragments.indexOf(grid, offset);
    verifyText(blocks.slice(start, end), fragments.slice(offset, next));
    start = end + 1;
    offset = next + 1;
  }
  verifyText(blocks.slice(start), fragments.slice(offset));
}

function verifyText(blocks, fragments) {
  // Require complete, ordered coverage including both ends. Only consume
  // code controls next to a matching block. No sliding to the next match.
  const rows = [];
  const fragmentEnds = new Set();
  for (const fragment of fragments) {
    for (const line of fragment.replace(/\r\n/g, '\n').split('\n')) rows.push(line);
    fragmentEnds.add(rows.length);
  }
  let cursor = 0;
  function consumeText(expected) {
    let matched = 0;
    while (matched < expected.length && cursor < rows.length) {
      const piece = prose(rows[cursor++]);
      check(expected.startsWith(piece, matched), 'MARKDOWN_MISMATCH');
      matched += piece.length;
    }
    check(matched === expected.length, 'MARKDOWN_MISMATCH');
  }
  for (const block of blocks) {
    if (block.text) {
      consumeText(prose(block.text));
      continue;
    }
    while (cursor < rows.length && !rows[cursor].trim()) cursor++;
    const aliases = { js: 'javascript', ts: 'typescript', py: 'python', sh: 'bash' };
    const lines = block.code.split('\n');
    const language = rows[cursor]?.trim().toLowerCase();
    if (rows[cursor] !== lines[0] && block.language &&
        (block.language === language || aliases[block.language] === language)) cursor++;
    if (rows[cursor] !== lines[0] && /^(?:Copy(?: code)?|复制(?:代码)?|複製(?:程式碼|代碼)?)$/iu.test(rows[cursor]?.trim())) cursor++;
    for (const line of lines) {
      // Highlighting can split one line into multiple Text nodes. Only
      // join synthetic boundaries. Never discard literal whitespace.
      let actual = rows[cursor++];
      while (actual?.length < line.length && fragmentEnds.has(cursor) && cursor < rows.length) {
        actual += rows[cursor++];
      }
      check(actual === line, 'MARKDOWN_MISMATCH');
    }
  }
  check(rows.slice(cursor).every(row => !row.trim()), 'MARKDOWN_MISMATCH');
}

async function runDesktop(operation, args, cfg, {
  platform = process.platform, connect = startUIA, pause = sleep, started = Date.now(),
}) {
  const read = operation === 'read_active';
  const ask = operation === 'ask';
  const diagnostics = { stage: 'validate', stagesMs: {}, elapsedMs: 0 };
  let stageStart = started;
  function stage(name) {
    const now = Date.now();
    const prev = diagnostics.stage;
    diagnostics.stagesMs[prev] = (diagnostics.stagesMs[prev] || 0) + (now - stageStart);
    diagnostics.stage = name;
    diagnostics.elapsedMs = now - started;
    stageStart = now;
  }
  const base = {
    target: 'desktop', backend: 'windows-uia', running: false, connected: false,
    notesDir: resolveNotesDir(cfg), submitted: false, submission: read ? 'read_only' : 'not_sent', diagnostics,
  };
  let bridge, bundle;
  try {
    check(platform === 'win32', 'DESKTOP_WINDOWS_ONLY');
    check(args.waitForCompletion === undefined || (ask && typeof args.waitForCompletion === 'boolean'), 'DESKTOP_UNSUPPORTED_OPTION');
    check(args.turnId === undefined || (read && typeof args.turnId === 'string' && /^[a-f0-9]{64}$/.test(args.turnId)), 'INVALID_TURN_ID');
    if (read) check(Object.keys(args).every((key) => ['target', 'turnId', 'timeoutSeconds', 'title', 'project'].includes(key)), 'DESKTOP_UNSUPPORTED_OPTION');
    check(args.chatUrl === undefined && args.url === undefined && !(ask && args.newChat === false)
      && !args.downloadMedia && args.taskType !== 'media' && (ask || args.skill === undefined), 'DESKTOP_UNSUPPORTED_OPTION');
    const model = args.model ?? cfg.desktop?.defaultModel ?? '';
    const skill = args.skill ?? '';
    check(typeof model === 'string' && (args.model === undefined || model.trim()), 'MODEL_NOT_FOUND');
    check(typeof skill === 'string' && (args.skill === undefined || /^[\p{L}\p{N}_.-]{2,80}$/u.test(skill)), 'SKILL_NOT_FOUND');
    check(args.newChat === undefined || typeof args.newChat === 'boolean', 'DESKTOP_UNSUPPORTED_OPTION');
    const seconds = args.timeoutSeconds ?? (read ? 20 : 135);
    check(Number.isFinite(seconds) && seconds > 0, 'INVALID_TIMEOUT');
    const deadline = started + Math.min(135, seconds) * 1000;
    const remaining = () => deadline - Date.now();
    async function call(action, data = {}, cap = 30000) {
      stage(action);
      const budget = Math.floor(Math.min(remaining(), cap));
      check(budget > 0, 'UIA_TIMEOUT');
      let timer;
      try {
        return await Promise.race([bridge.call(action, data, budget), new Promise((_, reject) => {
          timer = setTimeout(() => {
            bridge.abort?.();
            reject(Object.assign(new Error(), { status: 'UIA_TIMEOUT' }));
          }, budget);
        })]);
      } finally {
        clearTimeout(timer);
      }
    }
    stage('context');
    let prepared = {}, files;
    if (ask) {
      check(typeof args.prompt === 'string' && args.prompt.trim(), 'PROMPT_REQUIRED');
      prepared = buildPromptWithContext(args, { deadline });
      files = validateFiles(args.uploadFiles ?? []);
      if (prepared.contextBundleMarkdown) {
        const path = join(tmpdir(), 'gemini-context-' + randomUUID() + '.md');
        writeFileSync(path, prepared.contextBundleMarkdown, { flag: 'wx', mode: 0o600 });
        bundle = path;
        files.push(path);
      }
    }

    check(remaining() > 0, 'UIA_TIMEOUT');
    bridge = connect();
    const info = await call('connect', {
      executable: cfg.desktop?.executablePath || '', readOnly: operation === 'status' || read, ...(read && { recover: true }),
    });
    Object.assign(base, info);
    if (operation === 'status') return base;
    check(info.connected && info.running && (read || info.focused), info.status === 'READY' ? 'FOCUS_FAILED' : info.status);
    if (!read && (ask || args.newChat || model)) {
      const ready = await call('prepare', { newChat: ask || Boolean(args.newChat), model, skill });
      check(!ready.draft, 'UNSENT_DRAFT');
      check(!(ask || args.newChat) || ready.fresh, 'NEW_CHAT_UNCONFIRMED');
      check(ready.currentModel && (!model || ready.modelVerified), 'MODEL_NOT_FOUND');
      check(!skill || ready.skill === skill, 'SKILL_NOT_FOUND');
      check(!skill || ready.skillVerified === true, 'SKILL_UNCONFIRMED');
      Object.assign(base, { currentModel: ready.currentModel, newChat: ready.fresh });
    }
    if (!ask && !read) return { ...base, ok: true };
    if (ask) {
      for (const file of files) {
        const ack = await call('attach', { file }, 45000);
        check(ack.ready && ack.file === basename(file), 'ATTACHMENT_NOT_READY');
      }
      if (files.length) prepared.contextMeta.uploadedFiles = files.map((file) => file === bundle ? 'context-bundle.md' : file);
      const composed = await call('compose', { prompt: prepared.fullPrompt });
      check(composed.verified && composed.files === files.length, 'INPUT_INCOMPLETE');
      check(composed.model === base.currentModel, 'MODEL_MISMATCH');
      check(composed.skill === skill, 'SKILL_MISMATCH');
      check(!skill || composed.skillVerified === true, 'SKILL_UNCONFIRMED');
      base.skill = skill || null;
      check(remaining() >= 5000, 'INSUFFICIENT_SUBMIT_TIME');
      // The legacy flag is conservative. Only a matched query confirms submission.
      base.submitted = true;
      base.submission = 'unknown';
      const sent = await call('submit', {}, 12000);
      if (sent.invoked === false) {
        base.submitted = false;
        base.submission = 'not_sent';
      }
      check(sent.invoked === true, 'SUBMISSION_UNCONFIRMED');
    }

    const confirmBy = Math.min(deadline, Date.now() + 15000);
    let last, stable = 0;
    const pending = () => ({ ...base, ok: true, status: 'PENDING', complete: false });
    while (remaining() > 0) {
      const expected = base.turnId || args.turnId;
      const state = await call('observe', { turnId: expected }, !base.turnId && ask ? confirmBy - Date.now() : 15000);
      diagnostics.observations = (diagnostics.observations || 0) + 1;
      diagnostics.phase = state.finished ? 'stabilizing' : state.phase;
      check(!state.changed, 'TURN_CHANGED');
      check(!state.interrupted, 'GENERATION_INCOMPLETE');
      check(!expected || state.turnId === expected, 'TURN_CHANGED');
      if (state.turnId) {
        check(/^[a-f0-9]{64}$/.test(state.turnId), 'INVALID_TURN_ID');
        base.turnId = state.turnId;
        if (ask) base.submission = 'confirmed';
        if (ask && args.waitForCompletion === false) return pending();
      }
      if (read && !base.turnId) check(false, 'NO_ACTIVE_TURN');
      if (state.finished && state.turnId && state.turn && state.signature) {
        stable = last?.turn === state.turn && last.signature === state.signature ? stable + 1 : 1;
        last = state;
        if (stable >= 3 && remaining() > 0) {
          const result = await call('copy', { turnId: base.turnId, turn: state.turn, signature: state.signature }, 20000);
          check(result.turnId === base.turnId && result.turn === state.turn && result.signature === state.signature, 'TURN_CHANGED');
          check(typeof result.markdown === 'string' && result.markdown.trim(), 'MARKDOWN_UNAVAILABLE');
          const markdown = result.markdown.replace(/\r\n/g, '\n');
          verifyMarkdown(markdown, result.fragments);
          const markdownSha256 = createHash('sha256').update(markdown).digest('hex');
          check(result.sourceSha256 === markdownSha256, 'MARKDOWN_MISMATCH');
          diagnostics.phase = 'verified';
          stage('archive');
          const receipt = saveAnswer(cfg, read ? {
            ...args, returnMode: 'full', title: args.title || 'Gemini Desktop', prompt: '',
          } : args, prepared, base.currentModel, read ? undefined : model, markdown, base.turnId);
          return { ...base, ...receipt, complete: true,
            ...(read && { responseText: markdown, truncated: false }),
            markdownSha256 };
        }
      } else stable = 0;
      if (ask && !base.turnId && Date.now() >= confirmBy) break;
      stage('wait');
      await pause(Math.max(0, Math.min(800, remaining())));
    }
    if (base.turnId) return pending();
    check(false, 'GENERATION_TIMEOUT');
  } catch (error) {
    if (error.invoked === false && diagnostics.stage === 'submit') {
      base.submitted = false;
      base.submission = 'not_sent';
    }
    if (error.status === 'UIA_TIMEOUT' && base.turnId) {
      return { ...base, ok: true, status: 'PENDING', complete: false, reason: 'UIA_TIMEOUT' };
    }
    return {
      ...base, ok: false, status: error.status || 'DESKTOP_BRIDGE_FAILED',
      message: read ? '无法安全读取当前轮次，请核对原窗口，勿重发。' : error.details ? error.message : base.submitted
        ? '可能已提交，请在原窗口核对，勿重发。' : '桌面操作已停止，未提交。请检查 Gemini 窗口和输入框。',
      ...error.details,
    };
  } finally {
    stage(diagnostics.stage);
    bridge?.close();
    if (bundle) {
      try { unlinkSync(bundle); } catch { /* Best effort after the picker releases the file. */ }
    }
  }
}
