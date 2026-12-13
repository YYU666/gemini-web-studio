import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noteSections, resolveNotesDir, saveMarkdownNote, slugifyTopic, todayStr } from './archive.mjs';
import { briefSummary, extractStructuredBrief, hasBriefSections, omitOutOfScopeSections } from './brief.mjs';
import { buildPromptWithContext } from './context.mjs';

export { extractStructuredBrief } from './brief.mjs';
export { buildPromptWithContext } from './context.mjs';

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

function geminiChatUrl(value) {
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

export async function ensureModelSelected(cdp, targetModel = 'Neon High') {
  const initial = await inspectGeminiState(cdp);
  const current = initial?.currentModel || '';
  const targetTokens = String(targetModel || 'Neon High')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const matchesTarget = (label) => {
    const low = String(label || '').toLowerCase();
    return targetTokens.every((t) => low.includes(t.toLowerCase()));
  };

  if (current && matchesTarget(current)) {
    return { switched: false, requestedModel: targetModel, actualModel: current, availableOptions: [] };
  }

  const opened = await openModePickerIfNeeded(cdp);
  if (!opened) {
    return {
      switched: false,
      requestedModel: targetModel,
      actualModel: current || 'unknown',
      availableOptions: [],
      warning: '未找到模型选择器按钮，保持当前默认模型',
    };
  }

  await sleep(550);

  // Phase 1: Select primary model (e.g. "4 Neon") if not already checked
  const step1 = await evaluateValue(cdp, (tokens) => {
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      };
      const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item, button'))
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

      const primaryToken = (tokens[0] || 'Neon').toLowerCase();
      const primaryAliases = primaryToken === 'neon'
        ? ['neon', 'deeper analysis', '氖', '霓虹']
        : [primaryToken];
      let candidate = items.find((el) => {
        const txt = (el.innerText || '').toLowerCase();
        return primaryAliases.some((a) => txt.includes(a)) && !isLocked(el);
      });
      if (!candidate) {
        for (const fallback of ['neon', 'hydrogen', 'pro', 'auto', '氖', '霓虹']) {
          candidate = items.find((el) => (el.innerText || '').toLowerCase().includes(fallback) && !isLocked(el));
          if (candidate) break;
        }
      }
      if (candidate) {
        const label = (candidate.innerText || '').replace(/\s+/g, ' ').trim();
        if (isChecked(candidate)) {
          return { clicked: null, alreadySelected: label, labels };
        }
        candidate.click();
        return { clicked: label, alreadySelected: null, labels };
      }
      return { clicked: null, alreadySelected: null, labels };
    }, targetTokens);

  if (step1?.clicked) {
    await sleep(550);
  }

  // Phase 2: Select thinking level tier (e.g. "High") if requested
  const tierToken = targetTokens[1] || '';
  if (tierToken) {
    const mid = await inspectGeminiState(cdp);
    if (!mid?.currentModel || !matchesTarget(mid.currentModel)) {
      await openModePickerIfNeeded(cdp);
      await sleep(500);

      const tierRes = await evaluateValue(cdp, (tier) => {
          const isVisible = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
          };
          const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item, button'))
            .filter((el) => isVisible(el) && el.closest('[role="menu"], [role="listbox"], .cdk-overlay-pane, .mat-mdc-menu-panel'));
          const getIconNames = (el) => Array.from(el.querySelectorAll('mat-icon')).map((ic) =>
            (ic.getAttribute('data-mat-icon-name') || ic.getAttribute('fonticon') || ic.innerText || '').trim().toLowerCase()
          );
          const isLocked = (el) =>
            el.getAttribute('aria-disabled') === 'true' ||
            el.hasAttribute('disabled') ||
            getIconNames(el).some((n) => n.includes('lock'));

          const tierLow = tier.toLowerCase();
          const tierAliases = tierLow === 'high'
            ? ['high', 'extra thorough', '高']
            : tierLow === 'medium'
              ? ['medium', 'balanced', '中']
              : tierLow === 'low'
                ? ['low', 'fast', '低']
                : [tierLow];
          const hit = items.find((el) => {
            const txt = (el.innerText || '').toLowerCase();
            return tierAliases.some((a) => txt.startsWith(a) || txt.includes(a)) && !isLocked(el);
          });
          if (hit) {
            hit.click();
            return { clickedTier: (hit.innerText || '').replace(/\s+/g, ' ').trim(), openedSubmenu: false };
          }
          const thinkingRow = items.find((el) => /thinking level|思考/i.test(el.innerText || ''));
          if (thinkingRow) {
            thinkingRow.click();
            return { clickedTier: null, openedSubmenu: true };
          }
          return { clickedTier: null, openedSubmenu: false };
        }, tierToken);

      if (tierRes?.openedSubmenu && !tierRes?.clickedTier) {
        await sleep(400);
        await evaluateValue(cdp, (tier) => {
            const isVisible = (el) => {
              if (!el) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
            };
            const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item, button'))
              .filter((el) => isVisible(el) && el.closest('[role="menu"], [role="listbox"], .cdk-overlay-pane, .mat-mdc-menu-panel'));
            const hit = items.find((el) => (el.innerText || '').toLowerCase().split(/\s+/).includes(tier.toLowerCase()));
            if (hit) { hit.click(); return true; }
            return false;
          }, tierToken);
      }
      await sleep(450);
    }
  }

  // Close any lingering menu overlay safely
  try {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
  } catch {
    // ignore
  }
  await sleep(250);

  const after = await inspectGeminiState(cdp);
  return {
    switched: after?.currentModel !== current,
    requestedModel: targetModel,
    actualModel: after?.currentModel || step1?.clicked || step1?.alreadySelected || current || 'unknown',
    availableOptions: step1?.labels || [],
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
  responseText,
  mediaFiles = [],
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
    savedNotePath,
    archive,
    mediaFiles,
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
  return { count, isGenerating, text: md };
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
        copyFileSync(src, dst);
        saved.push(dst);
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
        modelResult = await ensureModelSelected(cdp, args.model || cfg.chrome?.defaultModel || 'Neon High');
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
          if (aria.includes('upload') || aria.includes('上传') || aria.includes('add files') || aria.includes('添加文件')) {
            return true;
          }
          return Boolean(b.querySelector('mat-icon[fonticon="add"], mat-icon[data-mat-icon-name="add"]'));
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
          const text = ((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
          return text.includes('upload file') || text.includes('上传文件') || text.includes('上传图片') || text.includes('documents, data, code');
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
      const modelInfo = await ensureModelSelected(
        cdp,
        args.model || cfg.chrome?.defaultModel || 'Neon High',
      );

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
      const prevCount = Number(beforeState?.count || 0);
      const prevText = String(beforeState?.text || '');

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
            return (aria.includes('send') || aria.includes('发送') || cls.includes('send-button')) &&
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

      const timeoutMs = Math.min(Math.max(Number(args.timeoutSeconds || 180), 15), 600) * 1000;
      const deadline = Date.now() + timeoutMs;
      let latestText = '';
      let stableTicks = 0;
      let sawNewTurn = false;
      let continueClicks = 0;
      let complete = false;

      while (Date.now() < deadline) {
        await sleep(1200);
        const cur = await cdp.evalJs(EXTRACT_RESPONSE_JS, { awaitPromise: false });
        if (cur?.count > prevCount || (cur?.text && cur.text !== prevText)) {
          sawNewTurn = true;
        }
        if (!sawNewTurn) continue;

        const textNow = String(cur?.text || '').trim();
        if (!cur?.isGenerating && textNow && textNow === latestText) {
          stableTicks += 1;
          if (stableTicks >= 2) {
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
        }
      }

      const finalHref = await cdp.evalJs('location.href', { awaitPromise: false });
      const blockedByBreak = !complete && await cdp.evalJs(FIND_BREAK_REMINDER_JS);
      if (!latestText) {
        if (blockedByBreak) return breakReminderResult(finalHref, true);
        throw new Error('等待 Gemini 网页版回复超时或未读取到正文');
      }

      let mediaFiles = [];
      if (args.downloadMedia || args.taskType === 'media') {
        mediaFiles = task ? await cdp.media(cfg, slug) : await downloadResponseMedia(cdp, cfg, slug);
      }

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
            prompt,
            responseText: latestText,
            mediaFiles,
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
        responseText: latestText,
        mediaFiles,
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
