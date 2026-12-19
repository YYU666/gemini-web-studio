import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMediaReceipt, detectMediaFormat, noteSections, resolveNotesDir, saveMarkdownNote, slugifyTopic, todayStr } from './archive.mjs';
import { briefSummary, extractStructuredBrief, hasBriefSections, omitOutOfScopeSections } from './brief.mjs';
import { buildPromptWithContext } from './context.mjs';

export { extractStructuredBrief } from './brief.mjs';
export { buildPromptWithContext, scanOutboundSecrets, assertNoOutboundSecrets } from './context.mjs';

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let runtime = {};

export function configureRuntime({ configPath, host } = {}) {
  if (host !== undefined && !['default', 'codex'].includes(host)) throw new Error('--host 须为 default 或 codex');
  if (configPath !== undefined && (typeof configPath !== 'string' || !configPath.trim())) {
    throw new Error('--config 须指定配置文件路径');
  }
  runtime = { configPath: configPath === undefined ? undefined : resolve(configPath), host };
}

const DEFAULT_CONFIG = {
  target: 'ego',
  desktop: { executablePath: '', defaultModel: '' },
  localNotesDir: join(homedir(), 'GeminiWebAssets', 'notes'),
  mediaArchiveDir: join(homedir(), 'GeminiWebAssets', 'media'),
  chrome: {
    executablePath: '',
    profileDir: join(PLUGIN_ROOT, 'chrome-profile'),
    debugPort: 9333,
    url: 'https://gemini.google.com/app',
    defaultModel: 'Neon High',
    autoCloseIdleChats: true,
    keepRecentChats: 4,
    window: { x: 1280, y: 0, width: 1280, height: 1392 },
  },
  knowledgeBase: {
    enabled: false,
    root: '',
    notesSubdir: 'docs/knowledge/gemini-web',
  },
};

let mutexQueue = Promise.resolve();
let spawnedByServer = false;

function withLock(fn) {
  const next = mutexQueue.then(fn, fn);
  mutexQueue = next.catch(() => {});
  return next;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function nonEmpty(val, fallback) {
  return typeof val === 'string' && val.trim() ? val.trim() : fallback;
}

export function loadConfig() {
  const isCodex = (runtime.host ?? process.env.GEMINI_WEB_STUDIO_HOST) === 'codex';
  const dataDir = isCodex ? join(homedir(), '.gemini-web-studio', 'codex') : PLUGIN_ROOT;
  const configOverride = runtime.configPath ?? process.env.GEMINI_WEB_STUDIO_CONFIG;
  const configPath = configOverride ? resolve(configOverride) : join(dataDir, 'storage.config.json');
  const defaults = {
    ...DEFAULT_CONFIG,
    chrome: { ...DEFAULT_CONFIG.chrome, profileDir: join(dataDir, 'chrome-profile'), debugPort: isCodex ? 9334 : 9333 },
  };
  try {
    if (existsSync(configPath)) {
      const raw = JSON.parse(readFileSync(configPath, 'utf8'));
      const rawChrome = raw.chrome || {};
      return {
        ...defaults,
        ...raw,
        desktop: { ...defaults.desktop, ...raw.desktop },
        localNotesDir: nonEmpty(raw.localNotesDir, DEFAULT_CONFIG.localNotesDir),
        mediaArchiveDir: nonEmpty(raw.mediaArchiveDir, DEFAULT_CONFIG.mediaArchiveDir),
        chrome: {
          ...defaults.chrome,
          ...rawChrome,
          debugPort: rawChrome.debugPort || defaults.chrome.debugPort,
          executablePath: nonEmpty(rawChrome.executablePath, DEFAULT_CONFIG.chrome.executablePath),
          profileDir: nonEmpty(rawChrome.profileDir, defaults.chrome.profileDir),
          url: nonEmpty(rawChrome.url, DEFAULT_CONFIG.chrome.url),
          defaultModel: nonEmpty(rawChrome.defaultModel, DEFAULT_CONFIG.chrome.defaultModel),
          window: {
            ...DEFAULT_CONFIG.chrome.window,
            ...(rawChrome.window || {}),
          },
        },
        knowledgeBase: {
          ...DEFAULT_CONFIG.knowledgeBase,
          ...(raw.knowledgeBase || {}),
        },
      };
    }
  } catch (err) {
    if (configOverride) throw new Error(`无法读取 MCP 指定的配置：${err.message}`, { cause: err });
    process.stderr.write(`[gemini-web-studio] Failed to read storage.config.json: ${err.message}\n`);
  }
  if (configOverride) throw new Error(`MCP 指定的配置文件不存在：${configPath}`);
  return structuredClone(defaults);
}

export function resolveChromeExecutable(cfg) {
  const osCandidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          process.env.LOCALAPPDATA
            ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
            : null,
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

  const candidates = [cfg.chrome?.executablePath, ...osCandidates].filter(Boolean);
  for (const exe of candidates) {
    if (existsSync(exe)) return exe;
  }
  throw new Error('未找到 Chrome 可执行文件，请在 storage.config.json 中设置 chrome.executablePath');
}

function disableProfileTranslate(profileDir) {
  try {
    const prefsPath = join(profileDir, 'Default', 'Preferences');
    if (!existsSync(prefsPath)) return;
    const prefs = JSON.parse(readFileSync(prefsPath, 'utf8'));
    prefs.translate = { ...(prefs.translate || {}), enabled: false };
    prefs.translate_whitelists = {};
    writeFileSync(prefsPath, JSON.stringify(prefs), 'utf8');
  } catch (err) {
    process.stderr.write(`[gemini-web-studio] Failed to update Chrome translate preference: ${err.message}\n`);
  }
}

async function fetchJson(url, timeoutMs = 1500, method = 'GET') {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function isChromeDebugReady(port) {
  try {
    const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 1200);
    return Boolean(ver && ver.webSocketDebuggerUrl);
  } catch {
    return false;
  }
}

async function ensureChromeRunning(cfg, targetUrl) {
  const port = Number(cfg.chrome?.debugPort || DEFAULT_CONFIG.chrome.debugPort);
  if (await isChromeDebugReady(port)) {
    return { launched: false, port };
  }

  const profileDir = cfg.chrome?.profileDir || DEFAULT_CONFIG.chrome.profileDir;
  mkdirSync(profileDir, { recursive: true });
  const guard = join(profileDir, 'gemini-web-studio-chrome-starting');
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await isChromeDebugReady(port)) return { launched: false, port };
    try {
      writeFileSync(guard, String(process.pid), { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const info = statSync(guard, { throwIfNoEntry: false });
      if (info && Date.now() - info.mtimeMs > 60000) {
        try {
          unlinkSync(guard);
        } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') throw cleanupError;
        }
      }
      await sleep(300);
      continue;
    }
    try {
      if (await isChromeDebugReady(port)) return { launched: false, port };
      return await launchChrome(cfg, targetUrl, profileDir, port);
    } finally {
      unlinkSync(guard);
    }
  }
  throw new Error('等待专用 Chrome 启动超时，请确认默认 Gemini 页已打开。');
}

async function launchChrome(cfg, targetUrl, profileDir, port) {
  const exe = resolveChromeExecutable(cfg);
  disableProfileTranslate(profileDir);

  const win = cfg.chrome?.window || DEFAULT_CONFIG.chrome.window;
  const startUrl = targetUrl || cfg.chrome?.url || 'https://gemini.google.com/app';

  // Intentionally omit --enable-automation so Google Sign-In works cleanly.
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--window-position=${Number(win.x ?? 1280)},${Number(win.y ?? 0)}`,
    `--window-size=${Number(win.width ?? 1280)},${Number(win.height ?? 1392)}`,
    '--disable-features=Translate',
    '--disable-translate',
    '--no-first-run',
    '--no-default-browser-check',
    startUrl,
  ];

  const child = spawn(exe, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  spawnedByServer = true;

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await isChromeDebugReady(port)) {
      await sleep(500);
      return { launched: true, port };
    }
    await sleep(300);
  }
  throw new Error(`启动 Chrome 调试端口 127.0.0.1:${port} 超时（15 秒），请检查端口占用或杀毒软件拦截`);
}

export class CdpSession {
  constructor() {
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
  }

  on(method, fn) {
    if (!this.eventListeners.has(method)) {
      this.eventListeners.set(method, new Set());
    }
    this.eventListeners.get(method).add(fn);
  }

  off(method, fn) {
    this.eventListeners.get(method)?.delete(fn);
  }

  waitForEvent(method, timeoutMs = 8000) {
    return new Promise((resolveEv, rejectEv) => {
      const onEv = (params) => {
        clearTimeout(timer);
        this.off(method, onEv);
        resolveEv(params);
      };
      const timer = setTimeout(() => {
        this.off(method, onEv);
        rejectEv(new Error(`等待 CDP 事件 ${method} 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      this.on(method, onEv);
    });
  }

  async connect(wsUrl, timeoutMs = 8000) {
    return await new Promise((resolveConn, rejectConn) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        rejectConn(new Error('CDP WebSocket 连接超时'));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        resolveConn();
      });
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        rejectConn(new Error(`CDP WebSocket 错误: ${ev?.message || 'connection error'}`));
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) {
              entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
            } else {
              entry.resolve(msg.result);
            }
          } else if (msg.id === undefined && msg.method) {
            const listeners = this.eventListeners.get(msg.method);
            if (listeners) {
              for (const fn of Array.from(listeners)) {
                try {
                  fn(msg.params);
                } catch {
                  // ignore listener errors
                }
              }
            }
          }
        } catch {
          // ignore malformed event
        }
      });
      ws.addEventListener('close', () => {
        for (const [, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error('CDP 连接已关闭'));
        }
        this.pending.clear();
        this.eventListeners.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP 未连接'));
    }
    const id = this.nextId++;
    return new Promise((resolveCmd, rejectCmd) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCmd(new Error(`CDP ${method} 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolveCmd, reject: rejectCmd, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs(expression, { awaitPromise = true, timeoutMs = 15000 } = {}) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise,
        returnByValue: true,
      },
      timeoutMs,
    );
    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Runtime.evaluate exception';
      throw new Error(desc);
    }
    return res?.result?.value;
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}

const FIND_PICKER_BTN_JS = `
  function findPickerBtn(isVisible) {
    const structuralSelectors = [
      'button[data-test-id="bard-mode-menu-button"]',
      'bard-mode-switcher button',
      '.model-picker-container button'
    ];
    for (const sel of structuralSelectors) {
      const el = Array.from(document.querySelectorAll(sel)).find(isVisible);
      if (el) return el;
    }
    return Array.from(document.querySelectorAll('button')).find((b) => {
      if (!isVisible(b)) return false;
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      const txt = (b.innerText || '').trim();
      if (aria.includes('mode picker') || aria.includes('model') || aria.includes('模型') || aria.includes('模式')) {
        return true;
      }
      return /\\b(Neon|Hydrogen|Carbon|Auto|Pro|Flash|Thinking)\\b/i.test(txt) && txt.length < 40;
    }) || null;
  }
`;

export async function waitForGeminiReady(cdp, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const state = await inspectGeminiState(cdp);
      if (['AUTH_REQUIRED', 'VERIFICATION_REQUIRED', 'BREAK_REMINDER'].includes(state?.status)) {
        return state;
      }
      if (state?.hasInput && state?.currentModel) {
        return state;
      }
    } catch (err) {
      if (cdp.ego) throw err;
      // page still navigating or Angular bootstrapping
    }
    await sleep(350);
  }

  try {
    return await inspectGeminiState(cdp);
  } catch (err) {
    if (cdp.ego) throw err;
    return null;
  }
}

const GEMINI_ORIGIN = 'https://gemini.google.com';
const DEFAULT_GEMINI_URL = GEMINI_ORIGIN + '/app';
const CHAT_PATH = /^((?:\/u\/\d+)?\/app)\/[a-z0-9_-]+\/?$/i;
const CHAT_HOME_PATH = /^(?:\/u\/\d+)?\/app\/?$/;

function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function geminiChatUrl(value) {
  const url = parseUrl(value);
  return url?.origin === GEMINI_ORIGIN && CHAT_PATH.test(url.pathname)
    ? url.origin + url.pathname.replace(/\/$/, '')
    : null;
}

function geminiHomeUrl(value) {
  const url = parseUrl(value);
  return url?.origin === GEMINI_ORIGIN && CHAT_HOME_PATH.test(url.pathname)
    ? url.origin + url.pathname.replace(/\/$/, '')
    : null;
}

export function chatOptions(cfg, args, forAsk = false) {
  const defaultUrl = geminiHomeUrl(cfg.chrome.url) || geminiChatUrl(cfg.chrome.url) || DEFAULT_GEMINI_URL;
  const requestedUrl = args.chatUrl ?? args.url;
  const chatUrl = geminiChatUrl(requestedUrl);
  if (requestedUrl !== undefined && !chatUrl && (args.chatUrl !== undefined || geminiHomeUrl(requestedUrl) !== defaultUrl)) {
    throw new Error('请使用配置的 Gemini 默认主页，或通过 chatUrl 提供 Gemini 对话链接');
  }
  if (args.newChat && chatUrl) {
    throw new Error('newChat 和 chatUrl 只能选其一');
  }
  return { defaultUrl, chatUrl, newChat: !chatUrl && (args.newChat === true || args.newChat === undefined && forAsk) };
}

function defaultTabPath(cfg) {
  return join(cfg.chrome.profileDir, 'gemini-web-studio-default-tab.json');
}

function readDefaultTab(cfg) {
  try {
    return JSON.parse(readFileSync(defaultTabPath(cfg), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

function bindDefaultTab(cfg, browserSession, targetId) {
  const path = defaultTabPath(cfg);
  const temporary = path + '.' + randomUUID() + '.tmp';
  mkdirSync(cfg.chrome.profileDir, { recursive: true });
  try {
    writeFileSync(temporary, JSON.stringify({ browserSession, targetId }), { flag: 'wx' });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function chooseGeminiTarget(targets, { defaultUrl, boundId }) {
  const pages = targets.filter((target) => target.type === 'page' && target.webSocketDebuggerUrl);
  const isGemini = (target) => parseUrl(target.url)?.origin === GEMINI_ORIGIN;
  const isSignIn = (target) => parseUrl(target.url)?.origin === 'https://accounts.google.com';
  const bound = boundId && pages.find((target) => target.id === boundId);
  if (bound) return isGemini(bound) || isSignIn(bound) ? { target: bound } : { status: 'DEFAULT_TAB_UNAVAILABLE' };

  const candidates = pages.filter((target) => (geminiHomeUrl(target.url) || geminiChatUrl(target.url)) === defaultUrl);
  if (candidates.length === 1) return { target: candidates[0] };
  if (candidates.length > 1) return { status: 'DEFAULT_TAB_AMBIGUOUS' };
  const authentication = boundId || pages.some(isGemini) ? [] : pages.filter(isSignIn);
  if (authentication.length === 1) return { target: authentication[0] };
  return { status: 'DEFAULT_TAB_UNAVAILABLE' };
}

function defaultTabUnavailable(status, defaultUrl) {
  return {
    ok: false, status, defaultUrl, submitted: false,
    message: status === 'DEFAULT_TAB_AMBIGUOUS'
      ? '有多个可作为默认页的 Gemini 标签页。请在专用 Chrome 中只保留要绑定的默认页。'
      : '找不到可用的默认 Gemini 标签页。请在装好插件的专用 Chrome 中恢复默认 Gemini 页。',
  };
}

async function connectDefaultGeminiPage(cfg, options) {
  const port = Number(cfg.chrome?.debugPort || DEFAULT_CONFIG.chrome.debugPort);
  const [targets, version] = await Promise.all([
    fetchJson(`http://127.0.0.1:${port}/json/list`, 3000),
    fetchJson(`http://127.0.0.1:${port}/json/version`, 2000),
  ]);
  const browserSession = version.webSocketDebuggerUrl;
  const binding = readDefaultTab(cfg);
  const boundId = binding?.browserSession === browserSession ? binding.targetId : null;
  const selection = chooseGeminiTarget(targets, { defaultUrl: options.defaultUrl, boundId });
  if (selection.status) return selection;
  const target = selection.target;

  const cdp = new CdpSession();
  try {
    await cdp.connect(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    if (options.focus !== false) {
      await cdp.send('Page.bringToFront').catch(() => {});
      if (target.id !== boundId) bindDefaultTab(cfg, browserSession, target.id);
    }
    if (options.launched) await waitForGeminiReady(cdp, 10000);
    return { cdp, targetId: target.id };
  } catch (err) {
    cdp.close();
    throw err;
  }
}

function conversationDestination(options, href) {
  if (options.chatUrl) return geminiChatUrl(href) === options.chatUrl ? null : options.chatUrl;
  if (!options.newChat || geminiHomeUrl(href)) return null;
  const path = CHAT_PATH.exec(parseUrl(href)?.pathname || '')?.[1];
  return path ? GEMINI_ORIGIN + path : options.defaultUrl;
}

function chatUnavailable(destination) {
  return { ok: false, status: 'CHAT_UNAVAILABLE', href: destination, submitted: false, message: '默认 Gemini 页未进入指定对话。请检查链接、登录账号和页面状态。' };
}

async function switchConversation(cdp, destination, state) {
  if (!destination) return state;
  const clicked = await cdp.evalJs(`((url) => {
    const link = Array.from(document.querySelectorAll('a[href]')).find((link) => {
      const href = new URL(link.href);
      return href.origin + href.pathname.replace(/\\/$/, '') === url &&
        (!link.target || link.target === '_self') && !link.hasAttribute('download') && link.getClientRects().length;
    });
    if (!link) return false;
    link.click();
    return true;
  })(${JSON.stringify(destination)})`, { awaitPromise: false });
  if (!clicked) {
    const result = await cdp.send('Page.navigate', { url: destination });
    if (result?.errorText) return null;
  }
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    state = await inspectGeminiState(cdp).catch(() => null);
    if (['AUTH_REQUIRED', 'VERIFICATION_REQUIRED', 'BREAK_REMINDER'].includes(state?.status)) return state;
    if (state?.hasInput && (geminiChatUrl(state.href) || geminiHomeUrl(state.href)) === destination) return state;
    await sleep(250);
  }
  return null;
}

export const FIND_BREAK_REMINDER_JS = `(() => {
  return [...document.querySelectorAll('dialog,[role="dialog"],[role="alertdialog"],mat-dialog-container,[aria-modal="true"]')].some((dialog) => {
    if (!dialog.getClientRects().length || getComputedStyle(dialog).visibility === 'hidden') return false;
    const text = (dialog.innerText || dialog.textContent || '').replace(/\\s+/g, ' ').trim();
    return /try a short break|休息一下|短暂休息|短暫休息|休息片刻/i.test(text) &&
      Array.from(dialog.querySelectorAll('button')).some((button) =>
        /^(got it|知道了|明白了|我知道了|瞭解|了解了)$/i.test((button.innerText || button.textContent || '').trim()));
  });
})()`;

function breakReminderResult(href, submitted, archiveResult = {}) {
  return {
    ...archiveResult, ok: false, status: 'BREAK_REMINDER', submitted, href,
    message: submitted
      ? 'Gemini 显示了休息提醒。请求已经提交。点「Got it」后在原对话查看进度。'
      : 'Gemini 显示了休息提醒，提示词未发送。点「Got it」后可以继续。',
  };
}

export async function inspectGeminiState(cdp) {
  return await cdp.evalJs(
    `(() => {
      const href = location.href || '';
      const host = location.hostname || '';
      const title = document.title || '';
      const bodyText = (document.body?.innerText || '').slice(0, 4000);
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
      };

      const inputSelectors = [
        'rich-textarea div.ql-editor[contenteditable="true"]',
        'div.ql-editor[contenteditable="true"]',
        '[role="textbox"][contenteditable="true"]',
        'textarea'
      ];
      let hasInput = false;
      for (const sel of inputSelectors) {
        const el = document.querySelector(sel);
        if (isVisible(el)) { hasInput = true; break; }
      }

      const hasCaptcha = Boolean(
        document.querySelector('iframe[src*="recaptcha"], iframe[src*="turnstile"], #captcha-form') ||
        /verify you are human|unusual traffic|captcha|人机验证/i.test(bodyText)
      );

      const signInBtn = Array.from(document.querySelectorAll('a, button')).find((el) => {
        if (!isVisible(el)) return false;
        const t = (el.innerText || el.getAttribute('aria-label') || '').trim();
        return /^(Sign in|登录|登入)$/i.test(t);
      });

      const isAccountsHost = /accounts\\.google\\.com$/i.test(host);
      let status = 'READY';
      if (hasCaptcha) {
        status = 'VERIFICATION_REQUIRED';
      } else if (isAccountsHost || signInBtn) {
        status = 'AUTH_REQUIRED';
      } else if (${FIND_BREAK_REMINDER_JS}) {
        status = 'BREAK_REMINDER';
      } else if (!hasInput) {
        status = 'LOADING_OR_UNAVAILABLE';
      }

      ${FIND_PICKER_BTN_JS}
      const pickerBtn = findPickerBtn(isVisible);
      let currentModel = null;
      if (pickerBtn) {
        const aria = (pickerBtn.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
        const ariaModel = aria
          .replace(/^open mode picker,?\\s*(currently\\s*)?/i, '')
          .replace(/^打开模式选择器[,，]?\\s*(当前[为是]?\\s*)?/i, '')
          .replace(/^開啟模式挑選器[,，]?\\s*(目前[為是]?\\s*)?/i, '')
          .replace(/^[「“"']/, '')
          .replace(/[」”"']\\s*(模式|mode)?$/i, '')
          .replace(/\\s*(模式|mode)$/i, '')
          .trim();
        const txt = (pickerBtn.innerText || '').replace(/\\s+/g, ' ').trim();
        currentModel = (ariaModel && ariaModel !== aria ? ariaModel : txt || aria) || null;
      }

      return { status, href, title, hasInput, currentModel };
    })()`,
    { awaitPromise: false },
  );
}

async function openModePickerIfNeeded(cdp) {
  return await cdp.evalJs(
    `(() => {
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      };
      const existingMenu = document.querySelector('.cdk-overlay-pane [role="menuitemradio"], [role="menu"] [role="menuitemradio"]');
      if (existingMenu && isVisible(existingMenu)) return true;

      ${FIND_PICKER_BTN_JS}
      const btn = findPickerBtn(isVisible);
      if (!btn) return false;
      btn.click();
      return true;
    })()`,
    { awaitPromise: false },
  );
}

// The task-space runtime passes values separately to Page.evaluate.
function evaluateValue(cdp, fn, value) {
  return cdp.evaluateValue ? cdp.evaluateValue(fn, value) :
    cdp.evalJs('(' + fn.toString() + ')(' + JSON.stringify(value) + ')', { awaitPromise: false });
}

const MODEL_PRIMARY_ALIASES = Object.freeze({
  auto: ['auto', '自动', '自動'],
  hydrogen: ['hydrogen', '4 hydrogen', '全天候贴心协助', '全天候貼心協助'],
  neon: ['neon', '4 neon', 'deeper analysis', '深入分析', '深度分析', '氖', '霓虹'],
  carbon: ['carbon', '4 carbon', '编程与复杂任务', '程式編寫與複雜任務', '碳'],
  pro: ['pro'],
  thinking: ['thinking', '深度思考'],
  fast: ['fast', 'flash', '快速'],
});

const MODEL_TIER_PATTERNS = Object.freeze({
  high: '^(?:high|extra\\s+thorough|高|详尽|詳盡)(?:\\s|$)',
  medium: '^(?:medium|med|balanced|中等|中|适中|適中|均衡)(?:\\s|$)',
  low: '^(?:low|fast(?:\\s+and\\s+efficient)?|低|快速高效)(?:\\s|$)',
});

export function parseModelSpec(rawModel) {
  const cleaned = String(rawModel || '')
    .replace(/[()（）「」"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return { raw: '', primary: '', primaryAliases: [], tier: null, tierAliases: [] };

  let tier = null;
  let rest = cleaned;
  const tierPatterns = [
    ['high', /(?:^|\s)(high|extra\s+thorough|高|详尽|詳盡)(?=$|\s)/i],
    ['medium', /(?:^|\s)(medium|med|balanced|中等|适中|適中|均衡|中)(?=$|\s)/i],
    ['low', /(?:^|\s)(low|fast\s+and\s+efficient|低|快速高效)(?=$|\s)/i],
  ];
  for (const [tierKey, re] of tierPatterns) {
    if (re.test(rest)) {
      tier = tierKey;
      rest = rest.replace(re, ' ').replace(/\s+/g, ' ').trim();
      break;
    }
  }
  // Also handle compact Chinese suffix like "Neon高" or "Carbon中等"
  if (!tier) {
    const suffixMatch = rest.match(/^(.*?)([高中低]|中等|详尽|詳盡)$/i);
    if (suffixMatch && suffixMatch[1].trim()) {
      const sfx = suffixMatch[2];
      tier = /高|详尽|詳盡/.test(sfx) ? 'high' : /中/.test(sfx) ? 'medium' : 'low';
      rest = suffixMatch[1].trim();
    }
  }

  const normalizedRest = rest
    .replace(/\bgemini\b/gi, ' ')
    .replace(/\b4(?=\s+(?:hydrogen|neon|carbon)\b)/gi, ' ')
    .replace(/(?:模式|mode)$/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const lowRest = (normalizedRest || rest).toLowerCase();
  let primaryKey = null;
  for (const [key, aliases] of Object.entries(MODEL_PRIMARY_ALIASES)) {
    if (aliases.some((alias) => lowRest === alias || lowRest.includes(alias))) {
      primaryKey = key;
      break;
    }
  }
  const primary = primaryKey || lowRest;
  const primaryAliases = primaryKey
    ? [...MODEL_PRIMARY_ALIASES[primaryKey]]
    : (lowRest ? [lowRest] : []);
  const tierAliases = tier ? [MODEL_TIER_PATTERNS[tier]] : [];

  return { raw: cleaned, primary, primaryAliases, tier, tierAliases };
}

function detectLabelTier(label) {
  const s = String(label || '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (/(?:^|\s)(high|extra\s+thorough|高|详尽|詳盡)(?=$|\s)/i.test(s) || /(?:neon|carbon|hydrogen|pro|auto)(?:高|详尽|詳盡)$/i.test(s)) {
    return 'high';
  }
  if (/(?:^|\s)(medium|med|balanced|中等|适中|適中|均衡|中)(?=$|\s)/i.test(s) || /(?:neon|carbon|hydrogen|pro|auto)(?:中等|中|适中|適中)$/i.test(s)) {
    return 'medium';
  }
  if (/(?:^|\s)(low|fast\s+and\s+efficient|低|快速高效)(?=$|\s)/i.test(s) || /(?:neon|carbon|hydrogen|pro|auto)(?:低|快速高效)$/i.test(s)) {
    return 'low';
  }
  return null;
}

export function matchesModelLabel(label, rawModel, { allowImplicitTier = false } = {}) {
  const spec = typeof rawModel === 'string' ? parseModelSpec(rawModel) : rawModel;
  const low = String(label || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!low || !spec?.primaryAliases?.length) return false;
  const primaryHit = spec.primaryAliases.some((alias) => {
    if (/^[a-z0-9\s]+$/.test(alias)) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(low);
    }
    return low.includes(alias.toLowerCase());
  });
  if (!primaryHit) return false;
  if (!spec.tier) return true;
  const labelTier = detectLabelTier(label);
  if (labelTier === spec.tier) return true;
  return Boolean(allowImplicitTier && labelTier === null);
}

async function closeOverlayMenus(cdp, maxEscapes = 2) {
  for (let i = 0; i < maxEscapes; i++) {
    const hasOverlay = await cdp.evalJs(
      `(() => Boolean(document.querySelector('.cdk-overlay-pane [role="menu"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane [role="menuitemcheckbox"], [role="menu"]')))()`,
      { awaitPromise: false },
    ).catch(() => false);
    if (!hasOverlay) break;
    try {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    } catch {
      break;
    }
    await sleep(200);
  }
}

export async function ensureModelSelected(cdp, targetModel = 'Neon High', { strict = false } = {}) {
  const requested = String(targetModel || 'Neon High').trim();
  const spec = parseModelSpec(requested);
  const initial = await inspectGeminiState(cdp);
  const current = initial?.currentModel || '';

  if (current && matchesModelLabel(current, spec)) {
    return { ok: true, switched: false, requestedModel: requested, actualModel: current, availableOptions: [] };
  }

  const opened = await openModePickerIfNeeded(cdp);
  if (!opened) {
    if (strict) {
      return {
        ok: false,
        status: 'MODEL_NOT_FOUND',
        switched: false,
        requestedModel: requested,
        actualModel: current || 'unknown',
        availableOptions: [],
        message: `未找到模型选择器按钮，无法切换到「${requested}」，已中止发送。`,
      };
    }
    return {
      ok: true,
      switched: false,
      requestedModel: requested,
      actualModel: current || 'unknown',
      availableOptions: [],
      warning: '未找到模型选择器按钮，保持当前默认模型',
    };
  }

  await sleep(500);

  // Phase 1: Select primary model (e.g. "4 Neon", "4 Carbon", "4 Hydrogen", "自動")
  const step1 = await evaluateValue(cdp, ({ primaryAliases, allowFallback }) => {
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    };
    const items = Array.from(document.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"], .mat-mdc-menu-item, button'))
      .filter((el) => isVisible(el) && el.closest('[role="menu"], [role="listbox"], .cdk-overlay-pane, .mat-mdc-menu-panel'));
    const labels = items.map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean);

    const getIconNames = (el) => Array.from(el.querySelectorAll('mat-icon')).map((ic) =>
      (ic.getAttribute('data-mat-icon-name') || ic.getAttribute('fonticon') || ic.innerText || '').trim().toLowerCase()
    );
    const isLocked = (el) =>
      el.getAttribute('aria-disabled') === 'true' ||
      el.hasAttribute('disabled') ||
      getIconNames(el).some((n) => n.includes('lock'));
    const isChecked = (el) =>
      el.getAttribute('aria-checked') === 'true' ||
      getIconNames(el).some((n) => n === 'check' || n === 'done');
    const isSubmenuTrigger = (el) =>
      el.getAttribute('aria-haspopup') === 'true' ||
      /thinking\s*level|思考程度|思考强度|推理强度/i.test(el.innerText || '');

    const matchesAlias = (txt, aliases) => aliases.some((a) => {
      if (/^[a-z0-9\s]+$/.test(a)) {
        const escaped = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(txt);
      }
      return txt.includes(a.toLowerCase());
    });

    const primaryItems = items.filter((el) => !isSubmenuTrigger(el));
    let candidate = primaryItems.find((el) => matchesAlias((el.innerText || '').toLowerCase(), primaryAliases) && !isLocked(el));
    const lockedMatch = !candidate && primaryItems.some((el) => matchesAlias((el.innerText || '').toLowerCase(), primaryAliases) && isLocked(el));

    if (!candidate && allowFallback) {
      for (const fallback of ['neon', 'hydrogen', 'carbon', 'pro', 'auto', '氖', '霓虹']) {
        candidate = primaryItems.find((el) => (el.innerText || '').toLowerCase().includes(fallback) && !isLocked(el));
        if (candidate) break;
      }
    }
    if (candidate) {
      const label = (candidate.innerText || '').replace(/\s+/g, ' ').trim();
      if (isChecked(candidate)) {
        return { matched: true, clicked: null, alreadySelected: label, lockedMatch: false, labels };
      }
      candidate.click();
      return { matched: true, clicked: label, alreadySelected: null, lockedMatch: false, labels };
    }
    return { matched: false, clicked: null, alreadySelected: null, lockedMatch, labels };
  }, { primaryAliases: spec.primaryAliases, allowFallback: !strict });

  if (!step1?.matched) {
    await closeOverlayMenus(cdp);
    if (strict) {
      return {
        ok: false,
        status: 'MODEL_NOT_FOUND',
        switched: false,
        requestedModel: requested,
        actualModel: current || 'unknown',
        availableOptions: step1?.labels || [],
        message: step1?.lockedMatch
          ? `目标模型「${requested}」当前被锁定或不可用，已中止发送。`
          : `页面模型菜单中未找到目标模型「${requested}」，已中止发送。`,
      };
    }
  }

  if (step1?.clicked) {
    await sleep(550);
  }

  // Phase 2: Select thinking level tier (e.g. "High" / "高", "Medium" / "中等", "Low" / "低") if requested
  let tierConfirmed = !spec.tier;
  if (spec.tier && step1?.matched) {
    const mid = await inspectGeminiState(cdp);
    if (mid?.currentModel && matchesModelLabel(mid.currentModel, spec)) {
      tierConfirmed = true;
    } else {
      await openModePickerIfNeeded(cdp);
      await sleep(450);

      const selectTierInMenu = (tierSpec) => {
        const isVisible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
        };
        const items = Array.from(document.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"], .mat-mdc-menu-item, button'))
          .filter((el) => isVisible(el) && el.closest('[role="menu"], [role="listbox"], .cdk-overlay-pane, .mat-mdc-menu-panel'));
        const getIconNames = (el) => Array.from(el.querySelectorAll('mat-icon')).map((ic) =>
          (ic.getAttribute('data-mat-icon-name') || ic.getAttribute('fonticon') || ic.innerText || '').trim().toLowerCase()
        );
        const isLocked = (el) =>
          el.getAttribute('aria-disabled') === 'true' ||
          el.hasAttribute('disabled') ||
          getIconNames(el).some((n) => n.includes('lock'));
        const isChecked = (el) =>
          el.getAttribute('aria-checked') === 'true' ||
          getIconNames(el).some((n) => n === 'check' || n === 'done');
        const isModelItem = (el) => Boolean(el.getAttribute('data-test-id')?.startsWith('bard-mode-option-'));
        const isSubmenuTrigger = (el) =>
          el.getAttribute('aria-haspopup') === 'true' ||
          /thinking\s*level|思考程度|思考强度|推理强度/i.test(el.innerText || '');

        const tierItems = items.filter((el) => !isModelItem(el) && !isSubmenuTrigger(el));
        const tierRe = tierSpec.tierPattern ? new RegExp(tierSpec.tierPattern, 'i') : null;
        const matchTier = (el) => {
          const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
          return Boolean(tierRe && tierRe.test(txt));
        };

        const hit = tierItems.find((el) => matchTier(el) && !isLocked(el));
        if (hit) {
          const label = (hit.innerText || '').replace(/\s+/g, ' ').trim();
          const already = isChecked(hit);
          if (!already) hit.click();
          return { found: true, clickedTier: already ? null : label, alreadySelected: already ? label : null, openedSubmenu: false };
        }
        const thinkingRow = items.find((el) => isSubmenuTrigger(el) && !isLocked(el));
        if (thinkingRow) {
          thinkingRow.click();
          return { found: false, clickedTier: null, alreadySelected: null, openedSubmenu: true };
        }
        return { found: false, clickedTier: null, alreadySelected: null, openedSubmenu: false };
      };

      const tierRes1 = await evaluateValue(cdp, selectTierInMenu, { tierPattern: spec.tierAliases[0] });
      if (tierRes1?.found) {
        tierConfirmed = true;
      } else if (tierRes1?.openedSubmenu) {
        await sleep(450);
        const tierRes2 = await evaluateValue(cdp, selectTierInMenu, { tierPattern: spec.tierAliases[0] });
        if (tierRes2?.found) {
          tierConfirmed = true;
        }
      }
      await sleep(450);

      if (!tierConfirmed && strict) {
        await closeOverlayMenus(cdp);
        const failedState = await inspectGeminiState(cdp);
        return {
          ok: false,
          status: 'MODEL_NOT_FOUND',
          switched: failedState?.currentModel !== current,
          requestedModel: requested,
          actualModel: failedState?.currentModel || current || 'unknown',
          availableOptions: step1?.labels || [],
          message: `未能在思考程度菜单中找到目标强度「${requested}」，已中止发送。`,
        };
      }
    }
  }

  await closeOverlayMenus(cdp);
  await sleep(250);

  const after = await inspectGeminiState(cdp);
  const actualModel = after?.currentModel || step1?.clicked || step1?.alreadySelected || current || 'unknown';
  const verified = Boolean(after?.currentModel && matchesModelLabel(after.currentModel, spec, {
    allowImplicitTier: tierConfirmed && spec.tier === 'low',
  }));

  if (strict && !verified) {
    return {
      ok: false,
      status: 'MODEL_MISMATCH',
      switched: after?.currentModel !== current,
      requestedModel: requested,
      actualModel,
      availableOptions: step1?.labels || [],
      message: `模型切换复核失败：目标「${requested}」，当前显示「${actualModel}」，已中止发送。`,
    };
  }

  return {
    ok: true,
    switched: after?.currentModel !== current,
    requestedModel: requested,
    actualModel,
    availableOptions: step1?.labels || [],
  };
}

const TOOL_SPECS = Object.freeze({
  image: {
    id: 'image',
    aliases: ['image', 'img', 'create image', 'create_image', 'create-image', 'generate image', 'imagen', 'nano banana',
      '生图', '生成图片', '生成图像', '建立图像', '建立圖像', '图片', '圖片', '图像', '圖像'],
    icons: ['image_create', 'add_photo_alternate', 'image', 'photo', 'brush'],
    menuTerms: ['create image', 'imagen', '建立圖像', '建立图像', '建立圖片', '建立图片', '生成图片', '生成图像', '生成圖片', '生成圖像'],
    chipTerms: ['image', '圖片', '图片', '圖像', '图像', 'imagen'],
  },
  video: {
    id: 'video',
    aliases: ['video', 'vid', 'create video', 'create_video', 'create-video', 'generate video', 'veo',
      '生视频', '生影片', '生成视频', '生成影片', '生成視頻', '建立视频', '建立影片', '建立視頻', '视频', '影片', '視頻'],
    icons: ['movie', 'videocam', 'video_call', 'smart_display', 'video_spark'],
    menuTerms: ['create video', 'veo', '建立影片', '建立视频', '建立視頻', '生成影片', '生成视频', '生成視頻'],
    chipTerms: ['video', 'veo', '影片', '视频', '視頻'],
  },
  music: {
    id: 'music',
    aliases: ['music', 'audio', 'song', 'create music', 'create_music', 'create-music', 'generate music', 'lyria',
      '生成音乐', '生成音樂', '创作音乐', '創作音樂', '音乐', '音樂'],
    icons: ['music', 'music_note', 'audio_spark', 'library_music', 'audiotrack'],
    menuTerms: ['create music', 'lyria', '創作音樂', '创作音乐', '生成音樂', '生成音乐'],
    chipTerms: ['music', 'lyria', '音樂', '音乐'],
  },
  deep_research: {
    id: 'deep_research',
    aliases: ['deep_research', 'deep research', 'deep-research', 'research', '深度研究', '深度调研', '深度調研'],
    icons: ['deep_research', 'travel_explore', 'manage_search', 'science'],
    menuTerms: ['deep research', '深度研究', '深度调研', '深度調研'],
    chipTerms: ['deep research', '深度研究', '深度调研', '深度調研'],
  },
  canvas: {
    id: 'canvas',
    aliases: ['canvas', '画布', '畫布'],
    icons: ['canvas', 'draw', 'edit_note', 'article'],
    menuTerms: ['canvas', '画布', '畫布'],
    chipTerms: ['canvas', '画布', '畫布'],
  },
});

export function normalizeToolSpec(rawTool) {
  if (rawTool === undefined || rawTool === null) return null;
  const trimmed = String(rawTool).trim();
  if (!trimmed) return null;
  const low = trimmed.toLowerCase().replace(/\s+/g, ' ');
  for (const spec of Object.values(TOOL_SPECS)) {
    if (spec.aliases.some((alias) => low === alias.toLowerCase())) {
      return { ...spec, requested: trimmed };
    }
  }
  return { invalid: true, requested: trimmed };
}

export async function ensureToolSelected(cdp, rawTool) {
  const spec = normalizeToolSpec(rawTool);
  if (!spec) return { ok: true, selected: false, tool: null };
  if (spec.invalid) {
    return {
      ok: false,
      status: 'INVALID_TOOL',
      requestedTool: spec.requested,
      supportedTools: Object.keys(TOOL_SPECS),
      message: `不支持的 tool 参数「${spec.requested}」，仅支持：${Object.keys(TOOL_SPECS).join(', ')}。`,
    };
  }

  const readActiveTool = () => evaluateValue(cdp, ({ icons, chipTerms }) => {
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    const composer = document.querySelector('input-area-v2, input-area, .input-area, .input-area-container') || document;
    const candidates = Array.from(composer.querySelectorAll(
      'gem-button[data-test-id="deselect-drawer-item-gem-button"] button, ' +
      'gem-button[data-test-id="deselect-drawer-item-gem-button"], ' +
      '.toolbox-drawer-container button, ' +
      '.selected-item-gem-button button, ' +
      'button[aria-pressed="true"], ' +
      'button[aria-label*="取消選取"], button[aria-label*="取消选择"], button[aria-label*="Deselect"], button[aria-label*="Remove"]'
    )).filter(isVisible);

    const getIcons = (el) => Array.from(el.querySelectorAll('mat-icon')).map((ic) =>
      (ic.getAttribute('data-mat-icon-name') || ic.getAttribute('fonticon') || ic.innerText || '').trim().toLowerCase()
    );

    const activeLabels = [];
    for (const el of candidates) {
      const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
      const aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const combined = `${text} ${aria}`.toLowerCase();
      const elIcons = getIcons(el);
      const isDeselectChip = Boolean(
        el.closest('gem-button[data-test-id="deselect-drawer-item-gem-button"], .selected-item-gem-button, .toolbox-drawer-container') ||
        /取消選取|取消选择|deselect|remove/i.test(aria) ||
        el.getAttribute('aria-pressed') === 'true'
      );
      if (!isDeselectChip) continue;
      if (text || aria) activeLabels.push(text || aria);
      const iconMatch = elIcons.some((ic) => icons.includes(ic));
      const textMatch = chipTerms.some((term) => combined.includes(term.toLowerCase()));
      if (iconMatch || textMatch) {
        return { active: true, label: text || aria, activeLabels };
      }
    }
    return { active: false, label: null, activeLabels };
  }, { icons: spec.icons, chipTerms: spec.chipTerms });

  const already = await readActiveTool();
  if (already?.active) {
    return { ok: true, selected: true, alreadySelected: true, tool: spec.id, requestedTool: spec.requested, activeLabel: already.label };
  }

  const opened = await cdp.evalJs(
    `(() => {
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
      };
      if (Array.from(document.querySelectorAll('.cdk-overlay-pane [role="menuitemcheckbox"]')).some(isVisible)) {
        return true;
      }
      const composer = document.querySelector('input-area-v2, input-area, .input-area, .input-area-container') || document;
      const btns = Array.from(composer.querySelectorAll('button, [role="button"]')).filter(isVisible);
      // Prefer explicit Tools / 上傳與工具 button, then fallback to composer "+" button
      const hit = btns.find((b) => {
        const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')).toLowerCase();
        return /\\btools?\\b|工具|上傳與工具|上传与工具/.test(label) || (b.className || '').toLowerCase().includes('toolbox');
      }) || btns.find((b) => Boolean(b.querySelector('mat-icon[fonticon="plus"], mat-icon[data-mat-icon-name="plus"], mat-icon[fonticon="add"], mat-icon[data-mat-icon-name="add"]')));
      if (!hit) return false;
      hit.click();
      return true;
    })()`,
    { awaitPromise: false },
  );

  if (!opened) {
    return {
      ok: false,
      status: 'TOOL_NOT_FOUND',
      requestedTool: spec.requested,
      tool: spec.id,
      availableTools: [],
      message: `未找到网页端「工具 / Tools」按钮，无法启用「${spec.requested}」，已中止发送。`,
    };
  }

  await sleep(500);

  const clickToolInMenu = ({ icons, menuTerms }) => {
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    };
    const items = Array.from(document.querySelectorAll(
      '.cdk-overlay-pane [role="menuitemcheckbox"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], [role="menu"] [role="menuitemcheckbox"], [role="menu"] [role="menuitem"], .cdk-overlay-pane button'
    )).filter(isVisible);
    const getIcons = (el) => Array.from(el.querySelectorAll('mat-icon')).map((ic) =>
      (ic.getAttribute('data-mat-icon-name') || ic.getAttribute('fonticon') || ic.innerText || '').trim().toLowerCase()
    );
    const isLocked = (el) =>
      el.getAttribute('aria-disabled') === 'true' ||
      el.hasAttribute('disabled') ||
      getIcons(el).some((n) => n.includes('lock'));

    const availableTools = items
      .filter((el) => el.getAttribute('role') === 'menuitemcheckbox' || !/上傳|上传|雲端硬碟|云端硬盘|drive|upload/i.test(el.innerText || ''))
      .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);

    const matchesItem = (el) => {
      const elIcons = getIcons(el);
      if (elIcons.some((ic) => icons.includes(ic))) return true;
      const combined = ((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/\s+/g, ' ').trim().toLowerCase();
      return menuTerms.some((term) => combined.includes(term.toLowerCase()));
    };

    const hit = items.find((el) => matchesItem(el) && !isLocked(el));
    if (hit) {
      const label = (hit.innerText || '').replace(/\s+/g, ' ').trim();
      if (hit.getAttribute('aria-checked') !== 'true') hit.click();
      return { found: true, clicked: label, locked: false, openedMore: false, availableTools };
    }
    const locked = items.some((el) => matchesItem(el) && isLocked(el));
    if (locked) {
      return { found: false, clicked: null, locked: true, openedMore: false, availableTools };
    }
    const more = items.find((el) => {
      const txt = (el.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return /更多工具|more tools/i.test(txt) && !isLocked(el);
    });
    if (more) {
      more.click();
      return { found: false, clicked: null, locked: false, openedMore: true, availableTools };
    }
    return { found: false, clicked: null, locked: false, openedMore: false, availableTools };
  };

  let menuRes = await evaluateValue(cdp, clickToolInMenu, { icons: spec.icons, menuTerms: spec.menuTerms });
  let availableTools = menuRes?.availableTools || [];

  if (!menuRes?.found && menuRes?.openedMore) {
    await sleep(500);
    menuRes = await evaluateValue(cdp, clickToolInMenu, { icons: spec.icons, menuTerms: spec.menuTerms });
    availableTools = [...new Set([...availableTools, ...(menuRes?.availableTools || [])])];
  }

  if (!menuRes?.found) {
    await closeOverlayMenus(cdp);
    return {
      ok: false,
      status: 'TOOL_NOT_FOUND',
      requestedTool: spec.requested,
      tool: spec.id,
      availableTools,
      message: menuRes?.locked
        ? `网页端工具「${spec.requested}」当前被禁用或不可用，已中止发送。`
        : `网页端「工具 / Tools」菜单中未找到「${spec.requested}」，已中止发送。`,
    };
  }

  // Strongly verify that the selected tool chip is visible and active in the composer
  const verifyDeadline = Date.now() + 3500;
  let activeCheck = null;
  while (Date.now() < verifyDeadline) {
    await sleep(250);
    activeCheck = await readActiveTool();
    if (activeCheck?.active) break;
  }

  await closeOverlayMenus(cdp);
  await sleep(150);
  activeCheck = await readActiveTool();

  if (!activeCheck?.active) {
    return {
      ok: false,
      status: 'TOOL_NOT_ACTIVE',
      requestedTool: spec.requested,
      tool: spec.id,
      clickedLabel: menuRes.clicked,
      availableTools,
      message: `已点击工具「${menuRes.clicked || spec.requested}」，但输入框未出现已激活的工具芯片，已中止发送。`,
    };
  }

  return {
    ok: true,
    selected: true,
    alreadySelected: false,
    tool: spec.id,
    requestedTool: spec.requested,
    clickedLabel: menuRes.clicked,
    activeLabel: activeCheck.label,
    availableTools,
  };
}

function toOneLineGitStat(statOut) {
  const lines = String(statOut || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : '';
}

function compactContextMeta(meta, mode) {
  if (!meta || typeof meta !== 'object') return meta;
  if (mode !== 'summary' && mode !== 'path_only') return meta;
  const { filesAttached = [], referenceFilesAttached, uploadedFiles = [], warnings = [], ...rest } = meta;
  const preview = (values) => values.slice(0, 4).map((value) => String(value).slice(0, 180));
  return {
    ...rest,
    filesAttached: preview(filesAttached),
    ...(referenceFilesAttached && { referenceFilesAttached: preview(referenceFilesAttached), referenceFileCount: referenceFilesAttached.length }),
    uploadedFiles: preview(uploadedFiles),
    warnings: preview(warnings),
    fileCount: filesAttached.length,
    uploadCount: uploadedFiles.length,
    warningCount: warnings.length,
    gitStatSummary: toOneLineGitStat(meta.gitStatSummary).slice(0, 180),
  };
}

function summarizeText(fullText, cap) {
  if (fullText.length <= cap) {
    return fullText;
  }

  const lines = fullText.split(/\r?\n/);
  // 1. Lead conclusion section: up to the 2nd heading or ~55% of budget (respecting line boundaries)
  const leadCap = Math.min(cap, Math.max(160, Math.min(480, Math.floor(cap * 0.55))));
  const leadLines = [];
  let leadChars = 0;
  let headingSeen = 0;
  let bodyLineIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^#{1,4}\s+/.test(trimmed)) {
      headingSeen += 1;
      if (headingSeen >= 2 && leadChars >= 80) break;
    }
    const nextLen = leadChars + lines[i].length + 1;
    if (nextLen > leadCap && leadLines.length > 0) break;
    leadLines.push(lines[i]);
    leadChars = nextLen;
    bodyLineIdx = i + 1;
  }
  const leadText = (leadLines.join('\n').trim() || fullText).slice(0, leadCap).trim();

  // 2. Scan remaining lines for blocker / must-fix / verdict keywords
  const priorityRe = /(P0|P1|阻断|必改|严重|高危|漏洞|缺陷|需修复|可合并|建议修改|BLOCKER|CRITICAL|MUST FIX)/i;
  const highlights = [];
  const seen = new Set();
  for (let i = bodyLineIdx; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || /^#{1,6}\s+/.test(t) || /^[-*_]{3,}$/.test(t)) continue;
    if (!priorityRe.test(t)) continue;
    const clipped = t.length > 160 ? `${t.slice(0, 157)}...` : t;
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    highlights.push(clipped.startsWith('-') || /^\d+\./.test(clipped) ? clipped : `- ${clipped}`);
    if (highlights.length >= 8) break;
  }

  let composed = leadText;
  let remaining = cap - composed.length;
  if (highlights.length > 0 && remaining > 60) {
    const header = '\n\n### 关键阻断 / 要点摘录\n';
    if (remaining > header.length + 30) {
      let block = header;
      remaining -= header.length;
      for (const item of highlights) {
        if (item.length + 1 > remaining) break;
        block += `${item}\n`;
        remaining -= item.length + 1;
      }
      if (block.trim() !== header.trim()) {
        composed += block.trimEnd();
      }
    }
  }

  return composed;
}

export function formatReturnPayload({
  returnMode = 'summary',
  maxReturnChars,
  savedNotePath = null,
  archive = null,
  url,
  actualModel,
  requestedModel,
  tool = null,
  responseText,
  mediaFiles = [],
  mediaAssets = [],
  contextMeta = null,
  complete = true,
  scope,
  responseFormat = 'markdown',
  taskType,
}) {
  const mode = ['full', 'summary', 'path_only'].includes(returnMode) ? returnMode : 'summary';
  const fullText = String(responseText || '');
  const structured = scope || responseFormat === 'bot_brief' ? extractStructuredBrief(fullText, scope, { savedNotePath }) : null;
  const useBrief = structured && (responseFormat === 'bot_brief' || taskType === 'review' ||
    structured.outOfScopeCount > 0 || hasBriefSections(fullText));
  const effectiveMeta = compactContextMeta(contextMeta, mode);
  const common = {
    ok: archive?.status !== 'failed',
    status: archive?.status === 'failed' ? 'ARCHIVE_FAILED' : complete ? 'COMPLETED' : 'PARTIAL',
    returnMode: mode,
    url,
    actualModel,
    requestedModel,
    ...(tool && { tool }),
    savedNotePath,
    archive,
    mediaFiles,
    ...(mediaAssets.length > 0 && { mediaAssets }),
    contextMeta: effectiveMeta,
    responseLength: fullText.length,
  };

  if (mode === 'path_only') {
    const previewText = useBrief ? briefSummary(structured) : fullText;
    return {
      ...common,
      truncated: fullText.length > 0,
      preview: previewText.replace(/\s+/g, ' ').trim().slice(0, 180),
      responseText: null,
    };
  }

  if (mode === 'summary') {
    const cap = Math.min(Math.max(Number(maxReturnChars || 900), 120), 6000);
    const safeSections = omitOutOfScopeSections(fullText, scope);
    const summary = summarizeText(useBrief ? briefSummary(structured) : safeSections, cap);
    return {
      ...common,
      headings: noteSections(safeSections).filter(({ level }) => level > 0 && level <= 4).slice(0, 15)
        .map(({ start, end }) => safeSections.slice(start, end).split('\n', 1)[0].trim().slice(0, 120)),
      sectionIndex: noteSections(fullText).slice(0, 20).map(({ id, title, level, chars }) => ({ id, title, level, chars })),
      truncated: summary.length < fullText.length,
      responseText: summary,
      ...(structured && { structured }),
    };
  }

  const fullCap = Math.min(Math.max(Number(maxReturnChars || 6000), 400), 50000);
  const isTruncated = fullText.length > fullCap;
  return {
    ...common,
    truncated: isTruncated,
    responseText: fullText.slice(0, fullCap),
    ...(structured && { structured }),
  };
}

const FIND_STOP_BUTTON_JS = `
  Array.from(document.querySelectorAll('button')).find((b) => {
    const r = b.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || getComputedStyle(b).visibility === 'hidden') return false;
    const aria = (b.getAttribute('aria-label') || '').toLowerCase();
    const txt = (b.innerText || '').trim().toLowerCase();
    return /^(stop(?: response| generating)?|停止(?:生成|回覆|回复)?)/i.test(aria) ||
      txt === 'stop' || txt === '停止生成' || b.classList.contains('stop-button');
  })
`;

const FIND_CONTINUE_BUTTON_JS = `
  Array.from(document.querySelectorAll('button')).find((button) => {
    const rect = button.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0 || getComputedStyle(button).visibility === 'hidden') return false;
    const label = (button.getAttribute('aria-label') || '') + ' ' + (button.innerText || '');
    return /continue generating|继续生成|繼續生成/i.test(label);
  })
`;

const COMPOSER_LOCK = 'gemini-web-studio.composer';
const COMPOSER_DRAFT_JS = `(() => {
  const input = document.querySelector('rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
  const composer = input?.closest('input-area-v2, input-area, .input-area, .input-area-container');
  return Boolean(input && (
    (input.value ?? input.textContent ?? '').replace(/[\\s\\u200B]+/g, '') ||
    input.querySelector('img, video, audio, canvas') ||
    composer?.querySelector('uploader-file-preview, .file-preview-chip, mat-progress-spinner, mat-progress-bar, [role="progressbar"]') ||
    Array.from(composer?.querySelectorAll('input[type="file"]') || []).some((file) => file.files?.length)
  ));
})()`;

async function reserveComposer(cdp, protectDraft) {
  // A fresh private task has no shared composer. Do not touch browser storage.
  if (cdp.ego) {
    const status = await cdp.evalJs('(' + FIND_STOP_BUTTON_JS + ') || (' + FIND_CONTINUE_BUTTON_JS +
      ') ? "CHAT_BUSY" : (' + COMPOSER_DRAFT_JS + ') ? "UNSENT_DRAFT" : null');
    return { owner: !status, status };
  }
  const owner = randomUUID();
  const status = await cdp.evalJs(`((owner, protectDraft) => {
    const key = ${JSON.stringify(COMPOSER_LOCK)};
    const stored = JSON.parse(sessionStorage.getItem(key));
    if (stored?.expires > Date.now() || globalThis[Symbol.for(key)]?.expires > Date.now() ||
        (${FIND_STOP_BUTTON_JS}) || (${FIND_CONTINUE_BUTTON_JS})) return 'CHAT_BUSY';
    if (protectDraft && (${COMPOSER_DRAFT_JS})) return 'UNSENT_DRAFT';
    const lock = { owner, expires: Date.now() + 15 * 60 * 1000 };
    sessionStorage.setItem(key, JSON.stringify(lock));
    globalThis[Symbol.for(key)] = lock;
    return null;
  })(${JSON.stringify(owner)}, ${Boolean(protectDraft)})`, { awaitPromise: false });
  return { owner: status ? null : owner, status };
}

function composerUnavailable(status, href) {
  return {
    ok: false, status, href, submitted: false,
    message: status === 'UNSENT_DRAFT'
      ? '默认 Gemini 页有未发送的草稿或附件。请先处理草稿，再重试。'
      : '默认 Gemini 页正在生成、等待继续或被其他任务使用。请等当前任务结束后重试。',
  };
}

async function releaseComposer(cdp, owner, timeoutMs = 15000) {
  if (!owner || cdp.ego) return;
  await cdp.evalJs(`((owner) => {
    const key = ${JSON.stringify(COMPOSER_LOCK)};
    if (globalThis[Symbol.for(key)]?.owner === owner) delete globalThis[Symbol.for(key)];
    if (JSON.parse(globalThis.sessionStorage?.getItem(key) || 'null')?.owner === owner) sessionStorage.removeItem(key);
  })(${JSON.stringify(owner)})`, { awaitPromise: false, timeoutMs }).catch(() => {});
}

async function canCloseGeminiPage(cdp, expectedUrl, savedConversation, owner) {
  return await cdp.evalJs(`((expectedUrl, savedConversation, owner) => {
    const here = location.origin + location.pathname.replace(/\\/$/, '');
    const key = ${JSON.stringify(COMPOSER_LOCK)};
    const lock = Symbol.for(key);
    if (here !== expectedUrl || document.hasFocus()) return false;
    const stored = JSON.parse(globalThis.sessionStorage?.getItem(key) || 'null');
    if (stored?.expires > Date.now() || globalThis[lock]?.expires > Date.now() || (${FIND_STOP_BUTTON_JS}) || (${FIND_CONTINUE_BUTTON_JS})) return false;
    if (document.querySelector('[aria-modal="true"], .cdk-overlay-pane [role="menu"]')) return false;

    const input = document.querySelector('rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
    const composer = input?.closest('input-area-v2, input-area, .input-area, .input-area-container');
    if (!composer || (${COMPOSER_DRAFT_JS})) return false;

    const replies = document.querySelectorAll('model-response, [data-message-author-role="model"]');
    const lastReply = replies[replies.length - 1];
    const lastQuery = Array.from(document.querySelectorAll('user-query')).at(-1);
    if (savedConversation) {
      const inHistory = Array.from(document.querySelectorAll('a[aria-current="page"][href]'))
        .some((link) => link.origin + link.pathname.replace(/\\/$/, '') === expectedUrl);
      if (!inHistory || !lastReply || !lastQuery ||
          !(lastQuery.compareDocumentPosition(lastReply) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      const content = lastReply.querySelector('message-content, .markdown, .model-response-text');
      if (!content?.textContent?.trim() && !content?.querySelector('img, video, audio')) return false;
    } else if (lastQuery || lastReply) {
      return false;
    }

    if (owner) globalThis[lock] = { owner, expires: Date.now() + 10000 };
    return true;
  })(${JSON.stringify(expectedUrl)}, ${savedConversation}, ${JSON.stringify(owner)})`, { awaitPromise: false, timeoutMs: 1800 });
}

async function pruneGeminiTabs(cfg, { keepRecent, dryRun = false, protectedTargetId } = {}) {
  const keep = keepRecent ?? cfg.chrome.keepRecentChats ?? DEFAULT_CONFIG.chrome.keepRecentChats;
  if (!Number.isSafeInteger(keep) || keep < 1) {
    throw new Error('keepRecent 必须是大于或等于 1 的整数');
  }
  const port = Number(cfg.chrome.debugPort || DEFAULT_CONFIG.chrome.debugPort);
  const tabs = await fetchJson(`http://127.0.0.1:${port}/json/list`, 3000);
  // Chromium returns /json/list in descending last-activity order.
  const pages = tabs.filter((tab) => tab.type === 'page' && tab.id && tab.webSocketDebuggerUrl);
  const conversations = pages.filter((tab) => geminiChatUrl(tab.url));
  const homes = pages.filter((tab) => geminiHomeUrl(tab.url));
  const older = [...conversations.slice(keep), ...homes];
  const result = { ok: true, dryRun, keepRecent: keep, conversationTabs: conversations.length, homeTabs: homes.length, eligible: 0, closed: 0, skipped: 0 };
  if (!older.length) return result;

  const browser = new CdpSession();
  try {
    const version = await fetchJson(`http://127.0.0.1:${port}/json/version`, 2000);
    const binding = readDefaultTab(cfg);
    const boundId = binding?.browserSession === version.webSocketDebuggerUrl ? binding.targetId : null;
    const defaultTargetId = chooseGeminiTarget(pages, { ...chatOptions(cfg, {}), boundId }).target?.id;
    await browser.connect(version.webSocketDebuggerUrl, 1800);
    const windowIds = await Promise.all(pages.map(async (page) => {
      const info = await browser.send('Browser.getWindowForTarget', { targetId: page.id }, 1800).catch(() => null);
      return info?.windowId;
    }));
    const firstByWindow = new Map();
    const windowByTarget = new Map();
    for (const [index, page] of pages.entries()) {
      const windowId = windowIds[index];
      if (windowId === undefined) continue;
      windowByTarget.set(page.id, windowId);
      if (!firstByWindow.has(windowId)) firstByWindow.set(windowId, page.id);
    }
    for (const tab of older) {
      const windowId = windowByTarget.get(tab.id);
      if (windowId === undefined || firstByWindow.get(windowId) === tab.id || tab.id === protectedTargetId || tab.id === defaultTargetId) {
        result.skipped += 1;
        continue;
      }
      const page = new CdpSession();
      const owner = dryRun ? null : randomUUID();
      let reserved = false;
      let closed = false;
      try {
        await page.connect(tab.webSocketDebuggerUrl, 1800);
        const chatUrl = geminiChatUrl(tab.url);
        reserved = await canCloseGeminiPage(page, chatUrl || geminiHomeUrl(tab.url), Boolean(chatUrl), owner);
        if (!reserved) {
          result.skipped += 1;
          continue;
        }
        result.eligible += 1;
        if (!dryRun) {
          const response = await browser.send('Target.closeTarget', { targetId: tab.id }, 2500);
          closed = response?.success === true;
          if (closed) result.closed += 1;
          else result.skipped += 1;
        }
      } catch {
        result.skipped += 1;
      } finally {
        if (reserved && !closed) await releaseComposer(page, owner, 1500);
        page.close();
      }
    }
    return result;
  } finally {
    browser.close();
  }
}

export async function cleanupGeminiTabs(args = {}) {
  return await withLock(async () => {
    const cfg = loadConfig();
    const port = Number(cfg.chrome.debugPort || DEFAULT_CONFIG.chrome.debugPort);
    if (!(await isChromeDebugReady(port))) {
      return { ok: true, status: 'NOT_RUNNING', closed: 0 };
    }
    return await pruneGeminiTabs(cfg, { keepRecent: args.keepRecent, dryRun: args.dryRun === true });
  });
}

async function pruneIdleTabsForTask(cfg, protectedTargetId) {
  if (cfg.chrome.autoCloseIdleChats === false) return 0;
  try {
    const cleanup = await pruneGeminiTabs(cfg, { protectedTargetId });
    return cleanup.closed;
  } catch (err) {
    process.stderr.write(`[gemini-web-studio] Could not prune idle tabs: ${err.message}\n`);
    return 0;
  }
}

export const EXTRACT_RESPONSE_JS = `(() => {
  const containers = Array.from(document.querySelectorAll('model-response, .response-container, [data-message-author-role="model"]'));
  const count = containers.length;
  const isGenerating = Boolean(${FIND_STOP_BUTTON_JS});

  if (count === 0) {
    return { count: 0, isGenerating, text: '' };
  }
  const latest = containers[count - 1];
  const body = latest.querySelector('message-content, .markdown, .model-response-text') || latest;

  function toMd(node) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || '';
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tag = node.tagName.toLowerCase();
    if (
      tag === 'style' ||
      tag === 'script' ||
      tag === 'button' ||
      tag === 'mat-icon' ||
      tag === 'svg' ||
      tag === 'noscript' ||
      tag === 'annotation' ||
      tag === 'math' ||
      node.hasAttribute('hidden')
    ) {
      return '';
    }

    const clsList = node.classList;
    if (
      clsList?.contains('katex-mathml') ||
      clsList?.contains('cdk-visually-hidden') ||
      clsList?.contains('sr-only') ||
      clsList?.contains('visually-hidden')
    ) {
      return '';
    }

    if (clsList?.contains('katex-display') || clsList?.contains('katex')) {
      const ann = node.querySelector('annotation[encoding="application/x-tex"], annotation');
      const tex = (ann?.textContent || '').trim();
      const isDisplay = clsList.contains('katex-display') || Boolean(node.closest('.katex-display'));
      if (tex) {
        return isDisplay ? '\\n$$' + tex + '$$\\n\\n' : '$' + tex + '$';
      }
      const htmlEl = node.querySelector('.katex-html');
      const fallback = ((htmlEl ? htmlEl.innerText : node.innerText) || '').replace(/\\s+/g, ' ').trim();
      return isDisplay ? '\\n$$' + fallback + '$$\\n\\n' : fallback;
    }

    if (tag === 'pre') {
      const codeEl = node.querySelector('code');
      const cls = codeEl?.className || '';
      const langMatch = cls.match(/language-([a-z0-9_+-]+)/i);
      const lang = langMatch ? langMatch[1] : '';
      const raw = (codeEl ? codeEl.innerText : node.innerText) || '';
      const longest = (raw.match(/^ {0,3}\`{3,}/gm) || [])
        .reduce((size, line) => Math.max(size, line.trimStart().length + 1), 3);
      const fence = '\`'.repeat(longest);
      return '\\n' + fence + lang + '\\n' + raw + (raw.endsWith('\\n') ? '' : '\\n') + fence + '\\n\\n';
    }
    if (tag === 'code') {
      if (node.closest('pre')) return node.innerText || '';
      return '\`' + (node.innerText || '').replace(/\`/g, '\\\\\`') + '\`';
    }
    if (tag === 'table') {
      const rows = Array.from(node.querySelectorAll('tr'));
      if (rows.length === 0) return '';
      const parsedRows = rows.map((tr) =>
        Array.from(tr.children)
          .filter((c) => c.tagName === 'TH' || c.tagName === 'TD')
          .map((c) => toMd(c).replace(/\\n+/g, ' ').replace(/\\|/g, '\\\\|').trim())
      ).filter((r) => r.length > 0);
      if (parsedRows.length === 0) return '';
      const header = '| ' + parsedRows[0].join(' | ') + ' |';
      const sep = '| ' + parsedRows[0].map(() => '---').join(' | ') + ' |';
      const bodyRows = parsedRows.slice(1).map((r) => '| ' + r.join(' | ') + ' |');
      return '\\n' + [header, sep, ...bodyRows].join('\\n') + '\\n\\n';
    }

    const childrenMd = Array.from(node.childNodes).map(toMd).join('');
    if (tag === 'a' && /^https?:\\/\\//i.test(node.href || '') && childrenMd.trim()) {
      return '[' + childrenMd.trim() + '](<' + node.href.replace(/>/g, '%3E') + '>)';
    }
    if (/^h[1-6]$/.test(tag)) {
      return '\\n' + '#'.repeat(Number(tag[1])) + ' ' + childrenMd.trim() + '\\n\\n';
    }
    if (tag === 'p') return childrenMd.trim() ? childrenMd.trim() + '\\n\\n' : '';
    if (tag === 'br') return '\\n';
    if (tag === 'strong' || tag === 'b') return childrenMd.trim() ? '**' + childrenMd.trim() + '**' : '';
    if (tag === 'em' || tag === 'i') return childrenMd.trim() ? '*' + childrenMd.trim() + '*' : '';
    if (tag === 'li') {
      const parentTag = node.parentElement?.tagName?.toLowerCase();
      if (parentTag === 'ol') {
        const idx = Array.from(node.parentElement.children).indexOf(node) + 1;
        return idx + '. ' + childrenMd.trim() + '\\n';
      }
      return '- ' + childrenMd.trim() + '\\n';
    }
    if (tag === 'ul' || tag === 'ol') return childrenMd + '\\n';
    if (tag === 'blockquote') {
      return childrenMd.trim().split('\\n').map((l) => '> ' + l).join('\\n') + '\\n\\n';
    }
    return childrenMd;
  }

  let md = toMd(body).trim();
  if (!md) {
    md = (body.innerText || '').trim();
  }
  const isVisibleEl = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const mediaLoading = Boolean(
    Array.from(latest.querySelectorAll('[aria-busy="true"], mat-progress-spinner, mat-progress-bar, [role="progressbar"], .loading-indicator, .shimmer, [data-test-id*="loading"]'))
      .some(isVisibleEl)
  );
  const downloadBtns = Array.from(latest.querySelectorAll('button, a')).filter((el) => {
    if (!isVisibleEl(el)) return false;
    const aria = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '') + ' ' + (el.innerText || '')).toLowerCase();
    if (/download|下载|下載/.test(aria)) return true;
    return Array.from(el.querySelectorAll('mat-icon')).some((ic) => {
      const icon = (ic.getAttribute('data-mat-icon-name') || ic.getAttribute('fonticon') || ic.innerText || '').trim().toLowerCase();
      return icon === 'download' || icon === 'file_download' || icon === 'save_alt';
    });
  });
  const directMediaEls = [
    ...Array.from(latest.querySelectorAll('audio, video')).filter((el) => {
      const src = el.currentSrc || el.getAttribute('src') || el.querySelector('source')?.getAttribute('src') || '';
      return Boolean(src);
    }),
    ...Array.from(latest.querySelectorAll('img')).filter((img) => {
      if (!isVisibleEl(img)) return false;
      const src = img.currentSrc || img.getAttribute('src') || '';
      if (!src || src.startsWith('data:image/svg')) return false;
      const r = img.getBoundingClientRect();
      return (img.naturalWidth >= 128 && img.naturalHeight >= 128) || (r.width >= 128 && r.height >= 128 && img.complete);
    }),
  ];
  const mediaCount = Math.max(downloadBtns.length, directMediaEls.length);
  return { count, isGenerating, text: md, mediaCount, mediaLoading };
})()`;

async function downloadResponseMedia(cdp, cfg, slug) {
  const mediaRoot = cfg.mediaArchiveDir || DEFAULT_CONFIG.mediaArchiveDir;
  const destDir = join(mediaRoot, todayStr(), slug);
  const stagingDir = join(destDir, '_dl');
  mkdirSync(stagingDir, { recursive: true });

  try {
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: stagingDir,
      eventsEnabled: false,
    });
  } catch {
    return [];
  }

  const clickedCount = await cdp.evalJs(
    `(() => {
      const containers = Array.from(document.querySelectorAll('model-response, .response-container, [data-message-author-role="model"]'));
      const latest = containers[containers.length - 1];
      if (!latest) return 0;
      const btns = Array.from(latest.querySelectorAll('button, a')).filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const aria = (el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || '').toLowerCase();
        return aria.includes('download') || aria.includes('下载');
      });
      btns.forEach((b, i) => setTimeout(() => b.click(), i * 800));
      return btns.length;
    })()`,
    { awaitPromise: false },
  );

  if (!clickedCount) return [];

  const deadline = Date.now() + 25000;
  let downloaded = [];
  while (Date.now() < deadline) {
    await sleep(1000);
    const entries = readdirSync(stagingDir);
    const active = entries.some((f) => f.endsWith('.crdownload') || f.endsWith('.tmp'));
    const ready = entries.filter((f) => !f.endsWith('.crdownload') && !f.endsWith('.tmp'));
    if (ready.length >= clickedCount && !active) {
      downloaded = ready;
      break;
    }
    if (ready.length > 0 && !active && Date.now() + 5000 > deadline) {
      downloaded = ready;
      break;
    }
  }

  const saved = [];
  for (const name of downloaded) {
    const src = join(stagingDir, name);
    const dst = join(destDir, name);
    try {
      if (statSync(src).isFile()) {
        const bytes = readFileSync(src);
        const fmt = detectMediaFormat(bytes);
        if (!fmt) continue;
        copyFileSync(src, dst);
        saved.push(buildMediaReceipt(dst, bytes, fmt));
      }
    } catch {
      // ignore
    }
  }
  return saved;
}

export async function openGeminiWeb(args = {}) {
  return await withLock(async () => {
    const cfg = loadConfig();
    const options = chatOptions(cfg, args);
    const { launched, port } = await ensureChromeRunning(cfg, options.defaultUrl);
    const { cdp, status } = await connectDefaultGeminiPage(cfg, { ...options, launched });
    if (!cdp) return defaultTabUnavailable(status, options.defaultUrl);
    let owner = null;
    try {
      let state = await inspectGeminiState(cdp);
      if (state?.hasInput && !state?.currentModel) {
        state = (await waitForGeminiReady(cdp, 5000)) || state;
      }
      if (state?.status === 'BREAK_REMINDER') return breakReminderResult(state.href, false);
      let modelResult = null;
      const destination = conversationDestination(options, state?.href);
      const selectModel = args.ensureDefaultModel !== false && (args.model || (launched && !options.chatUrl));
      if (state?.status === 'READY' && (destination || selectModel)) {
        const reservation = await reserveComposer(cdp, Boolean(destination));
        owner = reservation.owner;
        if (!owner) return composerUnavailable(reservation.status, state.href);
        state = await switchConversation(cdp, destination, state);
        if (!state) return chatUnavailable(destination);
      }
      if (state?.status === 'BREAK_REMINDER') return breakReminderResult(state.href, false);
      if (state?.status === 'READY' && selectModel) {
        modelResult = await ensureModelSelected(cdp, args.model || cfg.chrome?.defaultModel || 'Neon High', { strict: Boolean(args.model) });
        if (modelResult?.ok === false) {
          return {
            ok: false,
            status: modelResult.status || 'MODEL_MISMATCH',
            launchedChrome: launched,
            debugPort: port,
            ...state,
            modelResult,
            submitted: false,
            message: modelResult.message,
          };
        }
      }
      return {
        ok: true,
        launchedChrome: launched,
        debugPort: port,
        ...state,
        modelResult,
        notesDir: resolveNotesDir(cfg),
        knowledgeBaseEnabled: Boolean(cfg.knowledgeBase?.enabled),
      };
    } finally {
      await releaseComposer(cdp, owner);
      cdp.close();
    }
  });
}

export async function getGeminiWebStatus() {
  const cfg = loadConfig();
  const port = Number(cfg.chrome?.debugPort || DEFAULT_CONFIG.chrome.debugPort);
  const running = await isChromeDebugReady(port);
  const base = {
    chromeRunning: running,
    debugPort: port,
    defaultUrl: cfg.chrome?.url,
    defaultModel: cfg.chrome?.defaultModel || 'Neon High',
    notesDir: resolveNotesDir(cfg),
    mediaArchiveDir: cfg.mediaArchiveDir,
    knowledgeBase: {
      enabled: Boolean(cfg.knowledgeBase?.enabled),
      root: cfg.knowledgeBase?.root || '',
    },
  };
  if (!running) {
    return { ...base, status: 'NOT_RUNNING' };
  }
  const { cdp, status } = await connectDefaultGeminiPage(cfg, { ...chatOptions(cfg, {}), focus: false });
  if (!cdp) return { ...base, status };
  try {
    const state = await inspectGeminiState(cdp);
    return { ...base, ...state };
  } finally {
    cdp.close();
  }
}

async function uploadFilesToGemini(cdp, filePaths) {
  const absPaths = [];
  for (const fp of filePaths) {
    const abs = resolve(String(fp || '').trim());
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new Error(`上传文件不存在或不可读: ${fp}`);
    }
    absPaths.push(abs);
  }
  if (absPaths.length === 0) return [];

  const readAttachments = () => cdp.evalJs(
    `(() => {
      const inputArea = document.querySelector('rich-textarea')?.closest('input-area-v2, input-area, .input-area, .input-area-container') || document.body;
      const uploading = Boolean(inputArea.querySelector('mat-progress-bar, mat-progress-spinner, [role="progressbar"]'));
      const chips = inputArea.querySelectorAll('uploader-file-preview, .file-preview-chip');
      const chipCount = Array.from(chips).filter((chip) =>
        !chip.parentElement?.closest('uploader-file-preview, .file-preview-chip, user-query, model-response') &&
        chip.getClientRects().length > 0
      ).length;
      return { uploading, chipCount };
    })()`,
    { awaitPromise: false },
  );
  const before = await readAttachments();
  if (before?.uploading || before?.chipCount) {
    throw new Error('输入框中已有附件，请清理草稿附件或使用新对话。');
  }
  if (!cdp.ego) {
    await cdp.send('DOM.enable');
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
  }

  try {
    const chooserPromise = cdp.ego ? null : cdp.waitForEvent('Page.fileChooserOpened', 9000);
    chooserPromise?.catch(() => {});

    const plusClicked = await cdp.evalJs(
      `(() => {
        const isVisible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
        };
        if (Array.from(document.querySelectorAll('.cdk-overlay-pane [role="menuitem"]')).some(isVisible)) {
          return true;
        }
        const btn = Array.from(document.querySelectorAll('button')).find((b) => {
          if (!isVisible(b)) return false;
          const aria = (b.getAttribute('aria-label') || '').toLowerCase();
          if (aria.includes('upload') || aria.includes('上传') || aria.includes('上傳') || aria.includes('add files') || aria.includes('添加文件') || aria.includes('新增檔案')) {
            return true;
          }
          return Boolean(b.querySelector('mat-icon[fonticon="plus"], mat-icon[data-mat-icon-name="plus"], mat-icon[fonticon="add"], mat-icon[data-mat-icon-name="add"]'));
        });
        if (!btn) return false;
        btn.click();
        return true;
      })()`,
      { awaitPromise: false },
    );

    if (!plusClicked) {
      throw new Error('未找到 Gemini 上传 "+" 按钮');
    }

    await sleep(450);

    const menuRect = await cdp.evalJs(
      `(() => {
        const isVisible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 10 && r.height > 10 && getComputedStyle(el).visibility !== 'hidden';
        };
        const candidates = Array.from(
          document.querySelectorAll('.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane [role="menuitem"], [role="menu"] [role="menuitem"], .cdk-overlay-pane button')
        ).filter(isVisible);
        const hit = candidates.find((el) => {
          const icons = Array.from(el.querySelectorAll('mat-icon')).map((ic) =>
            (ic.getAttribute('data-mat-icon-name') || ic.getAttribute('fonticon') || ic.innerText || '').trim().toLowerCase()
          );
          if (icons.includes('attach_file') || icons.includes('upload_file')) return true;
          const text = ((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
          return text.includes('upload file') || text.includes('上传文件') || text.includes('上傳檔案') ||
            text.includes('上传图片') || text.includes('上傳圖片') || text.includes('documents, data, code') ||
            text.includes('文件、資料、程式碼');
        });
        if (!hit) return null;
        const r = hit.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
      { awaitPromise: false },
    );

    if (!menuRect) {
      throw new Error('未找到 "Upload files" 上传菜单项');
    }

    if (cdp.ego) {
      await cdp.upload(menuRect, absPaths);
    } else {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: menuRect.x,
        y: menuRect.y,
        button: 'left',
        clickCount: 1,
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: menuRect.x,
        y: menuRect.y,
        button: 'left',
        clickCount: 1,
      });

      const chooserEvent = await chooserPromise;
      if (!chooserEvent?.backendNodeId) {
        throw new Error('未获取到文件选择框 backendNodeId');
      }

      await cdp.send('DOM.setFileInputFiles', {
        backendNodeId: chooserEvent.backendNodeId,
        files: absPaths,
      });
    }

    // Wait for file chip(s) to finish attaching and any upload spinner to clear
    await sleep(1600);
    const uploadDeadline = Date.now() + 12000;
    while (Date.now() < uploadDeadline) {
      const chipState = await readAttachments();
      if (!chipState?.uploading && chipState?.chipCount >= absPaths.length) {
        return absPaths;
      }
      await sleep(500);
    }
    throw new Error('Gemini 未确认全部附件已就绪。');
  } finally {
    try {
      if (!cdp.ego) await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false });
    } catch {
      // ignore
    }
    try {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    } catch {
      // ignore
    }
  }
}

export async function askGeminiWeb(args = {}, task) {
  const prompt = String(args.prompt || '').trim();
  if (!prompt) {
    throw new Error('prompt 不能为空');
  }

  const toolSpec = normalizeToolSpec(args.tool);
  if (toolSpec?.invalid) {
    return {
      ok: false,
      status: 'INVALID_TOOL',
      submitted: false,
      requestedTool: toolSpec.requested,
      supportedTools: Object.keys(TOOL_SPECS),
      message: `不支持的 tool 参数「${toolSpec.requested}」，仅支持：${Object.keys(TOOL_SPECS).join(', ')}。`,
    };
  }

  const returnMode = ['full', 'summary', 'path_only'].includes(args.returnMode)
    ? args.returnMode
    : 'summary';

  let prepared;
  try {
    prepared = task?.prepared ?? buildPromptWithContext({ ...args, prompt });
  } catch (error) {
    if (!error.status) throw error;
    return { ok: false, status: error.status, message: error.message, ...error.details };
  }
  const { fullPrompt, contextBundleMarkdown, contextMeta, scope } = prepared;

  const slug = slugifyTopic(args.title || prompt);
  const directUploadFiles = Array.isArray(args.uploadFiles)
    ? [...new Set(args.uploadFiles.map((p) => String(p || '').trim()).filter(Boolean).map((p) => resolve(p)))]
    : [];
  for (const path of directUploadFiles) {
    try {
      if (statSync(path).isFile()) continue;
    } catch {
      // Report unusable files before opening Chrome.
    }
    return { ok: false, status: 'CONTEXT_UNAVAILABLE', message: '附件不存在或不可读，未发送。', source: path };
  }

  return await withLock(async () => {
    const cfg = task?.cfg ?? loadConfig();
    const options = chatOptions(cfg, args, true);
    const { cdp, status, targetId } = task || await connectDefaultGeminiPage(cfg, {
      ...options, launched: (await ensureChromeRunning(cfg, options.defaultUrl)).launched,
    });
    if (!cdp) return defaultTabUnavailable(status, options.defaultUrl);
    let tempBundlePath = task?.bundle;
    let owner = null;

    try {
      let state = await inspectGeminiState(cdp);
      if (state?.hasInput && !state?.currentModel) {
        state = (await waitForGeminiReady(cdp, 5000)) || state;
      }
      if (state?.status === 'READY' && state.hasInput) {
        const reservation = await reserveComposer(cdp, true);
        owner = reservation.owner;
        if (!owner) return composerUnavailable(reservation.status, state.href);
        const destination = conversationDestination(options, state.href);
        if (task && destination) return chatUnavailable(destination);
        state = await switchConversation(cdp, destination, state);
        if (!state) return chatUnavailable(destination);
      }
      if (state?.status === 'AUTH_REQUIRED' || state?.status === 'VERIFICATION_REQUIRED') {
        return {
          ok: false,
          status: state.status,
          href: state.href,
          message:
            state.status === 'AUTH_REQUIRED'
              ? '右侧 Chrome 中的 Gemini 尚未登录或需要二次验证，请先在 Chrome 窗口中手动完成登录后再试。'
              : '页面出现人机验证（CAPTCHA），请先在 Chrome 窗口中手动完成后再试。',
        };
      }
      if (state?.status === 'BREAK_REMINDER') return breakReminderResult(state.href, false);
      if (!state?.hasInput) {
        return {
          ok: false,
          status: state?.status || 'INPUT_NOT_FOUND',
          href: state?.href,
          message: '未检测到 Gemini 输入框，请确认右侧 Chrome 页面已加载完成。',
        };
      }

      if (options.chatUrl && geminiChatUrl(state.href) !== options.chatUrl) return chatUnavailable(options.chatUrl);
      if (!owner) {
        return composerUnavailable('CHAT_BUSY', state.href);
      }
      const explicitModel = typeof args.model === 'string' && args.model.trim().length > 0;
      const modelInfo = await ensureModelSelected(
        cdp,
        explicitModel ? args.model.trim() : (cfg.chrome?.defaultModel || 'Neon High'),
        { strict: explicitModel },
      );
      if (modelInfo?.ok === false) {
        return {
          ok: false,
          status: modelInfo.status || 'MODEL_MISMATCH',
          submitted: false,
          href: state.href,
          requestedModel: modelInfo.requestedModel,
          actualModel: modelInfo.actualModel,
          availableOptions: modelInfo.availableOptions || [],
          message: modelInfo.message || '目标模型未找到或切换未生效，已中止发送。',
        };
      }

      let toolInfo = null;
      if (toolSpec) {
        const runToolSelect = () => ensureToolSelected(cdp, args.tool);
        toolInfo = cdp.withToolSelection ? await cdp.withToolSelection(runToolSelect) : await runToolSelect();
        if (toolInfo?.ok === false) {
          return {
            ok: false,
            status: toolInfo.status || 'TOOL_NOT_FOUND',
            submitted: false,
            href: state.href,
            requestedTool: toolInfo.requestedTool,
            tool: toolInfo.tool,
            availableTools: toolInfo.availableTools || [],
            message: toolInfo.message || '目标工具未找到或未生效，已中止发送。',
          };
        }
      }

      const filesToUpload = [...directUploadFiles];
      if (task?.bundle) filesToUpload.push(task.bundle);
      if (task) await cdp.verify();
      if (contextBundleMarkdown) {
        tempBundlePath = join(tmpdir(), `gemini-context-${randomUUID()}.md`);
        writeFileSync(tempBundlePath, contextBundleMarkdown, 'utf8');
        filesToUpload.push(tempBundlePath);
      }

      if (filesToUpload.length > 0) {
        try {
          const uploaded = await uploadFilesToGemini(cdp, filesToUpload);
          contextMeta.uploadedFiles = uploaded.map((file) => file === tempBundlePath ? 'context-bundle.md' : file);
        } catch (uploadErr) {
          if (task) throw uploadErr;
          if (await cdp.evalJs(FIND_BREAK_REMINDER_JS)) return breakReminderResult(state.href, false);
          return { ok: false, status: 'ATTACHMENT_NOT_READY', message: `附件未确认，提示词未发送。${uploadErr.message}` };
        }
      }

      const beforeState = await cdp.evalJs(EXTRACT_RESPONSE_JS, { awaitPromise: false });
      const beforeUrl = (await cdp.evalJs('location.href', { awaitPromise: false })) || state.href;
      const beforeCount = Number(beforeState?.count || 0);
      const beforeMediaCount = Number(beforeState?.mediaCount || 0);
      const beforeText = String(beforeState?.text || '');
      const beforeDigest = createHash('sha256').update(beforeText).digest('hex');
      const beforeChatUrl = geminiChatUrl(beforeUrl) || geminiChatUrl(state.href);

      const focused = await cdp.evalJs(
        `(() => {
          if (${FIND_BREAK_REMINDER_JS}) return 'break_reminder';
          const selectors = [
            'rich-textarea div.ql-editor[contenteditable="true"]',
            'div.ql-editor[contenteditable="true"]',
            '[role="textbox"][contenteditable="true"]',
            'textarea'
          ];
          for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (!el) continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            el.focus();
            if (el.tagName.toLowerCase() === 'textarea') {
              el.value = '';
            } else {
              document.execCommand('selectAll', false, null);
              document.execCommand('delete', false, null);
            }
            return true;
          }
          return false;
        })()`,
        { awaitPromise: false },
      );

      if (focused === 'break_reminder') return breakReminderResult(state.href, false);
      if (!focused) {
        throw new Error('无法聚焦 Gemini 输入框');
      }

      await cdp.send('Input.insertText', { text: fullPrompt });
      await sleep(350);

      const inputVerified = await evaluateValue(cdp, (expected) => {
          const input = document.activeElement;
          if (!input?.isContentEditable && input?.tagName !== 'TEXTAREA') return false;
          const normalize = (value) => value.replace(/\u200B/g, '').replace(/\s+/g, ' ').trim();
          return normalize(input.value ?? input.innerText ?? '') === normalize(expected);
        }, fullPrompt);
      if (!inputVerified) {
        if (await cdp.evalJs(FIND_BREAK_REMINDER_JS)) return breakReminderResult(state.href, false);
        return { ok: false, status: 'INPUT_INCOMPLETE', message: 'Gemini 输入框内容与预期不一致，提示词未发送。' };
      }

      const send = task ? code => cdp.sendPrompt(fullPrompt, code) :
        code => cdp.evalJs(code, { awaitPromise: false });
      const sent = await send(
        `(() => {
          if (${FIND_BREAK_REMINDER_JS}) return 'break_reminder';
          const btns = Array.from(document.querySelectorAll('button'));
          const sendBtn = btns.find((b) => {
            const r = b.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return false;
            const aria = (b.getAttribute('aria-label') || '').toLowerCase();
            const cls = (b.className || '').toLowerCase();
            return (aria.includes('send') || aria.includes('发送') || aria.includes('傳送') || cls.includes('send-button')) &&
                   b.getAttribute('aria-disabled') !== 'true' && !b.disabled;
          });
          if (sendBtn) { sendBtn.click(); return true; }
          return false;
        })()`,
      );

      if (sent === 'break_reminder' || (!sent && await cdp.evalJs(FIND_BREAK_REMINDER_JS))) {
        return breakReminderResult(state.href, false);
      }
      if (task && sent !== true) return { ok: false, status: 'SEND_NOT_FOUND', submitted: false };
      if (!sent) {
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
      }

      if (task && args.waitForCompletion === false) {
        const defaultTimeoutSec = toolSpec && ['video', 'music', 'deep_research'].includes(toolSpec.id) ? 360 : 180;
        const maxTimeoutMs = Math.min(Math.max(Number(args.timeoutSeconds || defaultTimeoutSec), 15), 600) * 1000;
        const confirmBudgetMs = Math.min(Math.max(Number(task.confirmTimeoutMs || 15000), 100), maxTimeoutMs);
        const pollMs = Math.min(Math.max(Number(task.pollIntervalMs || 450), 10), 2000);
        const confirmDeadline = Date.now() + confirmBudgetMs;
        let sawActivity = false;
        let confirmedChatUrl = beforeChatUrl;
        let latestHref = beforeUrl;
        let isGeneratingNow = false;

        while (Date.now() < confirmDeadline) {
          await sleep(pollMs);
          const cur = await cdp.evalJs(EXTRACT_RESPONSE_JS, { awaitPromise: false });
          latestHref = (await cdp.evalJs('location.href', { awaitPromise: false })) || latestHref;
          const afterChatUrl = geminiChatUrl(latestHref);
          confirmedChatUrl = afterChatUrl;
          const afterCount = Number(cur?.count || 0);
          const afterMediaCount = Number(cur?.mediaCount || 0);
          const afterText = String(cur?.text || '');
          const afterDigest = createHash('sha256').update(afterText).digest('hex');
          isGeneratingNow = Boolean(cur?.isGenerating || cur?.mediaLoading);
          const hasCountDelta = afterCount > beforeCount;
          const hasMediaDelta = afterMediaCount > beforeMediaCount;
          const hasTextDelta = Boolean(afterText) && (afterText !== beforeText || afterDigest !== beforeDigest);
          const hasChatUrlDelta = Boolean(afterChatUrl && afterChatUrl !== beforeChatUrl);
          if (
            isGeneratingNow ||
            hasCountDelta ||
            hasMediaDelta ||
            hasTextDelta ||
            hasChatUrlDelta
          ) {
            sawActivity = true;
          }
          if (sawActivity && confirmedChatUrl) break;
        }

        if (!sawActivity) {
          if (await cdp.evalJs(FIND_BREAK_REMINDER_JS)) return breakReminderResult(latestHref, true);
          return {
            ok: false,
            status: 'SUBMISSION_UNCONFIRMED',
            submitted: false,
            submission: 'unknown',
            complete: false,
            url: latestHref,
            chatUrl: confirmedChatUrl || null,
            actualModel: modelInfo.actualModel,
            requestedModel: modelInfo.requestedModel,
            ...(toolInfo?.tool ? { tool: toolInfo.tool } : {}),
            ...(task?.interactionMode ? { interactionMode: task.interactionMode } : {}),
            message: '已触发发送但未在限定时间内观测到本轮新增增量证据，已拒绝确认提交。',
          };
        }

        if (!confirmedChatUrl) {
          return {
            ok: false,
            status: 'CHAT_URL_UNAVAILABLE',
            submitted: true,
            submission: 'confirmed',
            doNotResend: true,
            complete: false,
            generating: isGeneratingNow,
            url: latestHref,
            chatUrl: null,
            actualModel: modelInfo.actualModel,
            requestedModel: modelInfo.requestedModel,
            ...(toolInfo?.tool ? { tool: toolInfo.tool } : {}),
            ...(task?.interactionMode ? { interactionMode: task.interactionMode } : {}),
            contextMeta: compactContextMeta(contextMeta, returnMode),
            message: '已确认本轮提交并检测到生成活动，但确认窗口内未能获取可续查的对话链接（仍停留在裸 /app），无法自动续查，禁止重复发送。',
          };
        }

        return {
          ok: true,
          status: 'PENDING',
          submitted: true,
          submission: 'confirmed',
          complete: false,
          generating: isGeneratingNow,
          url: confirmedChatUrl,
          chatUrl: confirmedChatUrl,
          actualModel: modelInfo.actualModel,
          requestedModel: modelInfo.requestedModel,
          ...(toolInfo?.tool ? { tool: toolInfo.tool } : {}),
          ...(task?.interactionMode ? { interactionMode: task.interactionMode } : {}),
          contextMeta: compactContextMeta(contextMeta, returnMode),
          message: '已确认发送并获取对话链接，请使用 gemini_web_read_active(target="ego", chatUrl=...) 续查，禁止重发。',
        };
      }

      const isMediaGeneration = Boolean(
        (toolSpec && ['image', 'video', 'music'].includes(toolSpec.id)) ||
        args.downloadMedia ||
        args.taskType === 'media'
      );
      const defaultTimeoutSec = toolSpec && ['video', 'music', 'deep_research'].includes(toolSpec.id) ? 360 : 180;
      const timeoutMs = Math.min(Math.max(Number(args.timeoutSeconds || defaultTimeoutSec), 15), 600) * 1000;
      const deadline = Date.now() + timeoutMs;
      let latestText = '';
      let latestMediaCount = 0;
      let stableTicks = 0;
      let sawNewTurn = false;
      let continueClicks = 0;
      let complete = false;

      while (Date.now() < deadline) {
        await sleep(1200);
        const cur = await cdp.evalJs(EXTRACT_RESPONSE_JS, { awaitPromise: false });
        const mediaCountNow = Number(cur?.mediaCount || 0);
        const textCur = String(cur?.text || '');
        const digestCur = createHash('sha256').update(textCur).digest('hex');
        if (
          cur?.count > beforeCount ||
          (textCur && (textCur !== beforeText || digestCur !== beforeDigest)) ||
          mediaCountNow > beforeMediaCount
        ) {
          sawNewTurn = true;
        }
        if (!sawNewTurn) continue;

        const textNow = String(cur?.text || '').trim();
        const busy = Boolean(cur?.isGenerating || cur?.mediaLoading);
        const hasOutput = Boolean(textNow) || mediaCountNow > 0;
        const requiredStableTicks = isMediaGeneration && mediaCountNow === 0 ? 5 : (isMediaGeneration ? 3 : 2);

        if (!busy && hasOutput && textNow === latestText && mediaCountNow === latestMediaCount) {
          stableTicks += 1;
          if (stableTicks >= requiredStableTicks) {
            const continuation = await cdp.evalJs(
                `((allowContinue) => {
                  const btn = ${FIND_CONTINUE_BUTTON_JS};
                  if (!btn) return 'none';
                  if (!allowContinue || btn.disabled || btn.getAttribute('aria-disabled') === 'true' || ${FIND_BREAK_REMINDER_JS}) return 'pending';
                  btn.click();
                  return 'continued';
                })(${args.autoContinue !== false && continueClicks < 2})`,
                { awaitPromise: false },
            );
            if (continuation === 'continued') {
              continueClicks += 1;
              stableTicks = 0;
              await sleep(1000);
              continue;
            }
            complete = continuation === 'none';
            break;
          }
        } else {
          stableTicks = 0;
          latestText = textNow;
          latestMediaCount = mediaCountNow;
        }
      }

      const finalHref = await cdp.evalJs('location.href', { awaitPromise: false });
      const blockedByBreak = !complete && await cdp.evalJs(FIND_BREAK_REMINDER_JS);
      if (!latestText && latestMediaCount === 0) {
        if (blockedByBreak) return breakReminderResult(finalHref, true);
        throw new Error('等待 Gemini 网页版回复超时或未读取到正文');
      }
      if (!latestText && latestMediaCount > 0) {
        latestText = '(已生成媒体文件，详见归档素材清单)';
      }

      let rawMedia = [];
      if (args.downloadMedia || args.taskType === 'media') {
        rawMedia = task ? await cdp.media(cfg, slug) : await downloadResponseMedia(cdp, cfg, slug);
      }
      const mediaAssets = (Array.isArray(rawMedia) ? rawMedia : [])
        .filter((item) => item && typeof item === 'object' && typeof item.path === 'string');
      const mediaFiles = (Array.isArray(rawMedia) ? rawMedia : [])
        .map((item) => (typeof item === 'string' ? item : item?.path))
        .filter(Boolean);

      const shouldSave = returnMode !== 'full' || args.saveNote !== false;
      let savedNotePath = null;
      let archive = { status: 'disabled' };
      if (shouldSave) {
        try {
          const { notePath, ...destination } = saveMarkdownNote(cfg, {
            title: args.title || prompt.slice(0, 36),
            project: args.project || args.gitDiff?.cwd,
            taskType: args.taskType || '问答/调研',
            url: finalHref,
            model: modelInfo.actualModel,
            tool: toolInfo?.tool || null,
            prompt,
            responseText: latestText,
            mediaFiles,
            mediaAssets,
            contextMeta,
            complete,
            scope,
          });
          savedNotePath = notePath;
          archive = { status: 'saved', ...destination };
        } catch (error) {
          archive = { status: 'failed', reason: error.code || error.message, complete };
        }
      }

      const result = formatReturnPayload({
        returnMode,
        maxReturnChars: args.maxReturnChars,
        savedNotePath,
        archive,
        url: finalHref,
        actualModel: modelInfo.actualModel,
        requestedModel: modelInfo.requestedModel,
        tool: toolInfo?.tool || null,
        responseText: latestText,
        mediaFiles,
        mediaAssets,
        contextMeta,
        complete,
        scope,
        responseFormat: args.responseFormat,
        taskType: args.taskType,
      });
      const closedIdleTabs = !task && complete && archive.status !== 'failed' ? await pruneIdleTabsForTask(cfg, targetId) : 0;
      if (closedIdleTabs) result.closedIdleTabs = closedIdleTabs;
      return blockedByBreak ? breakReminderResult(finalHref, true, result) : result;
    } finally {
      await releaseComposer(cdp, owner);
      if (!task && tempBundlePath && existsSync(tempBundlePath)) {
        try {
          unlinkSync(tempBundlePath);
        } catch {
          // ignore cleanup errors
        }
      }
      cdp.close();
    }
  });
}

export async function readGeminiWebActive(args = {}, task) {
  if (!task?.cdp) {
    return { ok: false, status: 'EGO_UNAVAILABLE', submitted: false, submission: 'read_only' };
  }
  const expectedChatUrl = geminiChatUrl(args.chatUrl ?? task.url);
  if (!expectedChatUrl) {
    return {
      ok: false,
      status: 'INVALID_CHAT_URL',
      submitted: false,
      submission: 'read_only',
      message: 'ego 续查必须提供有效的 Gemini 对话链接（chatUrl）。',
    };
  }
  const returnMode = ['full', 'summary', 'path_only'].includes(args.returnMode)
    ? args.returnMode
    : 'summary';
  const cfg = task.cfg ?? loadConfig();
  const cdp = task.cdp;

  let state = await inspectGeminiState(cdp);
  if (state?.hasInput && !state?.currentModel) {
    state = (await waitForGeminiReady(cdp, 3000)) || state;
  }
  if (state?.status === 'AUTH_REQUIRED' || state?.status === 'VERIFICATION_REQUIRED') {
    return {
      ok: false,
      status: state.status,
      submitted: false,
      submission: 'read_only',
      href: state.href,
      chatUrl: expectedChatUrl,
    };
  }
  if (state?.status === 'BREAK_REMINDER') {
    return { ...breakReminderResult(state.href, false), submission: 'read_only', chatUrl: expectedChatUrl };
  }
  if (geminiChatUrl(state?.href) !== expectedChatUrl) {
    return { ...chatUnavailable(expectedChatUrl), submitted: false, submission: 'read_only', chatUrl: expectedChatUrl };
  }

  const hydrationMs = Math.min(
    Math.max(Number(task.hydrationWaitMs ?? Math.min(Number(args.timeoutSeconds || 5) * 1000, 5000)), 0),
    15000,
  );
  const stabilityMs = Math.min(Math.max(Number(task.stabilityWaitMs ?? 450), 0), 3000);
  const pollMs = Math.min(Math.max(Number(task.pollIntervalMs ?? 350), 10), 1500);
  const hydrationDeadline = Date.now() + hydrationMs;

  let cur = await cdp.evalJs(EXTRACT_RESPONSE_JS, { awaitPromise: false });
  while (
    Date.now() < hydrationDeadline &&
    !cur?.isGenerating &&
    !cur?.mediaLoading &&
    Number(cur?.count || 0) === 0
  ) {
    await sleep(pollMs);
    cur = await cdp.evalJs(EXTRACT_RESPONSE_JS, { awaitPromise: false });
  }

  const finalHref = await cdp.evalJs('location.href', { awaitPromise: false });
  if (geminiChatUrl(finalHref) !== expectedChatUrl) {
    return { ...chatUnavailable(expectedChatUrl), submitted: false, submission: 'read_only', chatUrl: expectedChatUrl };
  }

  const makeGenerating = (snapshot) => ({
    ok: true,
    status: 'GENERATING',
    complete: false,
    submitted: false,
    submission: 'read_only',
    url: expectedChatUrl,
    chatUrl: expectedChatUrl,
    actualModel: state?.currentModel || null,
    responseLength: String(snapshot?.text || '').trim().length,
    mediaCount: Number(snapshot?.mediaCount || 0),
    message: 'Gemini 仍在生成回复，请稍后继续使用 gemini_web_read_active 续查，禁止重发。',
  });

  if (cur?.isGenerating || cur?.mediaLoading) {
    return makeGenerating(cur);
  }

  let latestText = String(cur?.text || '').trim();
  const mediaCountNow = Number(cur?.mediaCount || 0);
  if (!latestText && mediaCountNow === 0) {
    const hasPendingUserTurn = await cdp.evalJs(
      `(() => {
        const hasUserTurn = Boolean(document.querySelector('user-query, .user-query-container, [data-message-author-role="user"]'));
        const hasProgress = Array.from(document.querySelectorAll('[aria-busy="true"], mat-progress-spinner, mat-progress-bar, [role="progressbar"], .loading-indicator'))
          .some((el) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          });
        return hasUserTurn || hasProgress;
      })()`,
      { awaitPromise: false },
    );
    if (hasPendingUserTurn) return makeGenerating(cur);
    return {
      ok: false,
      status: 'NO_ACTIVE_TURN',
      complete: false,
      submitted: false,
      submission: 'read_only',
      url: expectedChatUrl,
      chatUrl: expectedChatUrl,
      actualModel: state?.currentModel || null,
      message: '该对话中未检测到有效模型回复。',
    };
  }

  if (stabilityMs > 0) {
    await sleep(stabilityMs);
    const cur2 = await cdp.evalJs(EXTRACT_RESPONSE_JS, { awaitPromise: false });
    if (
      cur2?.isGenerating ||
      cur2?.mediaLoading ||
      String(cur2?.text || '').trim() !== latestText ||
      Number(cur2?.mediaCount || 0) !== mediaCountNow
    ) {
      return makeGenerating(cur2);
    }
  }

  const hasContinueBtn = Boolean(await cdp.evalJs(`Boolean(${FIND_CONTINUE_BUTTON_JS})`, { awaitPromise: false }));
  const complete = !hasContinueBtn;
  if (!latestText && mediaCountNow > 0) {
    latestText = '(已生成媒体文件，详见归档素材清单)';
  }

  const slug = slugifyTopic(args.title || 'gemini-web');
  let rawMedia = [];
  if (args.downloadMedia || args.taskType === 'media') {
    rawMedia = await cdp.media(cfg, slug);
  }
  const mediaAssets = (Array.isArray(rawMedia) ? rawMedia : [])
    .filter((item) => item && typeof item === 'object' && typeof item.path === 'string');
  const mediaFiles = (Array.isArray(rawMedia) ? rawMedia : [])
    .map((item) => (typeof item === 'string' ? item : item?.path))
    .filter(Boolean);

  const shouldSave = returnMode !== 'full' || args.saveNote !== false;
  let savedNotePath = null;
  let archive = { status: 'disabled' };
  if (shouldSave) {
    try {
      const { notePath, ...destination } = saveMarkdownNote(cfg, {
        title: args.title || 'Gemini Web',
        project: args.project,
        taskType: args.taskType || '问答/调研',
        url: expectedChatUrl,
        model: state?.currentModel || null,
        prompt: '',
        responseText: latestText,
        mediaFiles,
        mediaAssets,
        complete,
      });
      savedNotePath = notePath;
      archive = { status: 'saved', ...destination };
    } catch (error) {
      archive = { status: 'failed', reason: error.code || error.message, complete };
    }
  }

  const result = formatReturnPayload({
    returnMode,
    maxReturnChars: args.maxReturnChars,
    savedNotePath,
    archive,
    url: expectedChatUrl,
    actualModel: state?.currentModel || null,
    responseText: latestText,
    mediaFiles,
    mediaAssets,
    complete,
    responseFormat: args.responseFormat,
    taskType: args.taskType,
  });

  return {
    ...result,
    complete,
    chatUrl: expectedChatUrl,
    submitted: false,
    submission: 'read_only',
  };
}

export async function closeGeminiChrome() {
  const cfg = loadConfig();
  const port = Number(cfg.chrome?.debugPort || DEFAULT_CONFIG.chrome.debugPort);
  if (!(await isChromeDebugReady(port))) {
    return { ok: true, closed: false, message: '专用 Chrome 当前未运行' };
  }
  const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 2000);
  const cdp = new CdpSession();
  await cdp.connect(ver.webSocketDebuggerUrl);
  try {
    await cdp.send('Browser.close', {}, 5000);
    spawnedByServer = false;
    return { ok: true, closed: true, debugPort: port, spawnedByServer };
  } finally {
    cdp.close();
  }
}
