import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const isCodex = process.env.GEMINI_WEB_STUDIO_HOST === 'codex';
const dataDir = isCodex ? join(homedir(), '.gemini-web-studio', 'codex') : PLUGIN_ROOT;
const CONFIG_PATH = join(dataDir, 'storage.config.json');

const DEFAULT_CONFIG = {
  localNotesDir: join(homedir(), 'GeminiWebAssets', 'notes'),
  mediaArchiveDir: join(homedir(), 'GeminiWebAssets', 'media'),
  chrome: {
    executablePath: '',
    profileDir: join(dataDir, 'chrome-profile'),
    debugPort: isCodex ? 9334 : 9333,
    url: 'https://gemini.google.com/app',
    defaultModel: 'Neon High',
    window: { x: 1280, y: 0, width: 1280, height: 1392 },
  },
  knowledgeBase: {
    enabled: false,
    type: 'markdown',
    root: '',
    notesSubdir: 'docs/knowledge/gemini-web',
    importScript: '',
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
  try {
    if (existsSync(CONFIG_PATH)) {
      const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
      const rawChrome = raw.chrome || {};
      return {
        ...DEFAULT_CONFIG,
        ...raw,
        localNotesDir: nonEmpty(raw.localNotesDir, DEFAULT_CONFIG.localNotesDir),
        mediaArchiveDir: nonEmpty(raw.mediaArchiveDir, DEFAULT_CONFIG.mediaArchiveDir),
        chrome: {
          ...DEFAULT_CONFIG.chrome,
          ...rawChrome,
          executablePath: nonEmpty(rawChrome.executablePath, DEFAULT_CONFIG.chrome.executablePath),
          profileDir: nonEmpty(rawChrome.profileDir, DEFAULT_CONFIG.chrome.profileDir),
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
    process.stderr.write(`[gemini-web-studio] Failed to read storage.config.json: ${err.message}\n`);
  }
  return structuredClone(DEFAULT_CONFIG);
}

export function resolveNotesDir(cfg) {
  const kb = cfg.knowledgeBase;
  if (kb?.enabled && kb.root && existsSync(kb.root)) {
    return join(kb.root, kb.notesSubdir || 'docs/knowledge/gemini-web');
  }
  return cfg.localNotesDir || DEFAULT_CONFIG.localNotesDir;
}

function resolveChromeExecutable(cfg) {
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

  const exe = resolveChromeExecutable(cfg);
  const profileDir = cfg.chrome?.profileDir || DEFAULT_CONFIG.chrome.profileDir;
  mkdirSync(profileDir, { recursive: true });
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

class CdpSession {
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

async function waitForGeminiReady(cdp, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const state = await inspectGeminiState(cdp);
      if (state?.status === 'AUTH_REQUIRED' || state?.status === 'VERIFICATION_REQUIRED') {
        return state;
      }
      if (state?.hasInput && state?.currentModel) {
        return state;
      }
    } catch {
      // page still navigating or Angular bootstrapping
    }
    await sleep(350);
  }

  try {
    return await inspectGeminiState(cdp);
  } catch {
    return null;
  }
}

const GEMINI_ORIGIN = 'https://gemini.google.com';
const DEFAULT_GEMINI_URL = GEMINI_ORIGIN + '/app';
const CHAT_PATH = /^((?:\/u\/\d+)?\/app)\/[a-z0-9_-]+\/?$/i;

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

function chatOptions(cfg, args) {
  const chatUrl = args.chatUrl === undefined ? null : geminiChatUrl(args.chatUrl);
  if (args.chatUrl !== undefined && !chatUrl) {
    throw new Error('chatUrl 必须是 Gemini 的已有对话链接');
  }
  if (args.newChat && chatUrl) {
    throw new Error('newChat 和 chatUrl 只能选其一');
  }
  const url = args.url || cfg.chrome?.url || DEFAULT_GEMINI_URL;
  const configured = parseUrl(url);
  const welcomePath = configured?.origin === GEMINI_ORIGIN && CHAT_PATH.exec(configured.pathname)?.[1];
  const targetUrl = chatUrl || (args.newChat && welcomePath ? GEMINI_ORIGIN + welcomePath : url);
  return { targetUrl, chatUrl, newChat: Boolean(args.newChat) };
}

export function chooseGeminiTarget(targets, { targetUrl, chatUrl, newChat, launched, mustSelect, allowCreate = true }) {
  const pages = (Array.isArray(targets) ? targets : []).filter(
    (target) => target.type === 'page' && target.webSocketDebuggerUrl,
  );
  const gemini = pages.filter((target) => parseUrl(target.url)?.origin === GEMINI_ORIGIN);
  const authentication = pages.find((target) => parseUrl(target.url)?.origin === 'https://accounts.google.com');

  if (chatUrl || newChat) {
    const existing = chatUrl
      ? gemini.find((target) => geminiChatUrl(target.url) === chatUrl)
      : launched && (gemini.find((target) => target.url === targetUrl) || authentication);
    return existing ? { target: existing } : { create: targetUrl };
  }
  if (mustSelect && gemini.length > 1) {
    return { status: 'CHAT_SELECTION_REQUIRED' };
  }
  const existing = gemini[0] || authentication || pages.find((target) => target.url === targetUrl);
  if (existing) return { target: existing };
  return allowCreate ? { create: targetUrl } : { status: 'NO_GEMINI_TAB' };
}

async function getOrOpenGeminiPage(cfg, options) {
  const port = Number(cfg.chrome?.debugPort || DEFAULT_CONFIG.chrome.debugPort);
  const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`, 3000);
  const selection = chooseGeminiTarget(targets, options);
  if (selection.status) return selection;
  const target = selection.target || await fetchJson(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent(selection.create)}`,
    5000,
    'PUT',
  );
  if (!target?.webSocketDebuggerUrl) {
    throw new Error('无法获取 Chrome 页面调试地址');
  }

  const cdp = new CdpSession();
  try {
    await cdp.connect(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    if (options.focus !== false) {
      await cdp.send('Page.bringToFront').catch(() => {});
    }
    const fresh = Boolean(selection.create || options.launched);
    if (fresh) await waitForGeminiReady(cdp, 10000);
    return { cdp, fresh };
  } catch (err) {
    cdp.close();
    throw err;
  }
}

async function inspectGeminiState(cdp) {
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

async function ensureModelSelected(cdp, targetModel = 'Neon High') {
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
  const step1 = await cdp.evalJs(
    `((tokens) => {
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      };
      const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item, button'))
        .filter((el) => isVisible(el) && el.closest('[role="menu"], [role="listbox"], .cdk-overlay-pane, .mat-mdc-menu-panel'));
      const labels = items.map((el) => (el.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);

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
        const label = (candidate.innerText || '').replace(/\\s+/g, ' ').trim();
        if (isChecked(candidate)) {
          return { clicked: null, alreadySelected: label, labels };
        }
        candidate.click();
        return { clicked: label, alreadySelected: null, labels };
      }
      return { clicked: null, alreadySelected: null, labels };
    })(${JSON.stringify(targetTokens)})`,
    { awaitPromise: false },
  );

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

      const tierRes = await cdp.evalJs(
        `((tier) => {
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
            return { clickedTier: (hit.innerText || '').replace(/\\s+/g, ' ').trim(), openedSubmenu: false };
          }
          const thinkingRow = items.find((el) => /thinking level|思考/i.test(el.innerText || ''));
          if (thinkingRow) {
            thinkingRow.click();
            return { clickedTier: null, openedSubmenu: true };
          }
          return { clickedTier: null, openedSubmenu: false };
        })(${JSON.stringify(tierToken)})`,
        { awaitPromise: false },
      );

      if (tierRes?.openedSubmenu && !tierRes?.clickedTier) {
        await sleep(400);
        await cdp.evalJs(
          `((tier) => {
            const isVisible = (el) => {
              if (!el) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
            };
            const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item, button'))
              .filter((el) => isVisible(el) && el.closest('[role="menu"], [role="listbox"], .cdk-overlay-pane, .mat-mdc-menu-panel'));
            const hit = items.find((el) => new RegExp('\\\\b' + tier + '\\\\b', 'i').test(el.innerText || ''));
            if (hit) { hit.click(); return true; }
            return false;
          })(${JSON.stringify(tierToken)})`,
          { awaitPromise: false },
        );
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

function appendBudgetedBlock(sections, label, bodyText, budgetState) {
  if (budgetState.remaining <= 200) {
    budgetState.truncated = true;
    budgetState.warnings.push(`上下文总字符预算已满，跳过 ${label}`);
    return false;
  }
  const clean = String(bodyText || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return false;
  let content = clean;
  if (content.length > budgetState.remaining) {
    content = `${content.slice(0, budgetState.remaining - 80)}\n...[已按 maxContextChars 截断]...`;
    budgetState.truncated = true;
  }
  budgetState.remaining -= content.length;
  sections.push(`${label}\n${content}`);
  return true;
}

const INLINE_INPUT_LIMIT = 12000;

export function buildPromptWithContext({
  prompt,
  contextFiles = [],
  attachFiles = [],
  gitDiff = null,
  maxContextChars,
  contextMode = 'auto',
  fileThresholdChars = INLINE_INPUT_LIMIT,
  taskType = '',
  returnMode = 'full',
} = {}) {
  let basePrompt = String(prompt || '').trim();
  if (!basePrompt.includes('[输出格式约定')) {
    if (taskType === 'review') {
      basePrompt +=
        '\n\n[输出格式约定：请在前 300 字内先给出【最终结论（可合并 / 需修复 / 阻断）】与【P0/P1 阻断与必改清单】。' +
        (returnMode === 'summary'
          ? '每项给出位置、影响和修复方向。没有阻断项时直接说明，仅在任务需要时展开。]'
          : '随后给出有证据支持的详细分析。]');
    } else if (returnMode === 'summary') {
      basePrompt +=
        '\n\n[输出格式约定：结论先行，简述关键要点和证据。根据任务需要展开。]';
    }
  }
  const normalizedMode = ['auto', 'file', 'inline'].includes(contextMode) ? contextMode : 'auto';
  const defaultBudget = normalizedMode === 'inline' ? 80000 : 1500000;
  const totalBudget = Math.min(Math.max(Number(maxContextChars || defaultBudget), 2000), 2000000);
  if (basePrompt.length > totalBudget) {
    throw new Error('提示词超出 maxContextChars，请缩小任务范围或把材料放到本地文件。');
  }
  const budgetState = {
    remaining: totalBudget - basePrompt.length,
    truncated: false,
    warnings: [],
  };

  const sections = [];
  const filesAttached = [];
  let gitDiffChars = 0;
  let gitStatSummary = '';

  const rawFiles = [
    ...(Array.isArray(contextFiles) ? contextFiles : []),
    ...(Array.isArray(attachFiles) ? attachFiles : []),
  ]
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  const uniqueFiles = Array.from(new Set(rawFiles));

  for (const filePath of uniqueFiles) {
    const absPath = resolve(filePath);
    if (!existsSync(absPath)) {
      budgetState.warnings.push(`文件不存在，已跳过: ${filePath}`);
      continue;
    }
    let st;
    try {
      st = statSync(absPath);
    } catch (err) {
      budgetState.warnings.push(`无法读取文件状态 (${filePath}): ${err.message}`);
      continue;
    }
    if (!st.isFile()) {
      budgetState.warnings.push(`不是常规文件，已跳过: ${filePath}`);
      continue;
    }

    const buf = readFileSync(absPath);
    const probeLen = Math.min(buf.length, 4096);
    let isBinary = false;
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) {
        isBinary = true;
        break;
      }
    }
    if (isBinary) {
      budgetState.warnings.push(`检测到二进制文件，已跳过: ${filePath}`);
      continue;
    }

    const ext = extname(absPath).replace(/^\./, '').toLowerCase();
    const text = buf.toString('utf8');
    const block = `\`\`\`${ext}\n${text}\n\`\`\``;
    if (appendBudgetedBlock(sections, `### 附带文件：\`${filePath}\``, block, budgetState)) {
      filesAttached.push(filePath);
    }
  }

  if (gitDiff && typeof gitDiff === 'object') {
    const cwd = String(gitDiff.cwd || '').trim();
    if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new Error(`gitDiff.cwd 无效或不存在: ${cwd || '(empty)'}`);
    }

    const range = gitDiff.range !== undefined && gitDiff.range !== null ? String(gitDiff.range).trim() : '';
    if (range && range.startsWith('-')) {
      throw new Error(`非法的 gitDiff.range 参数（禁止以 '-' 开头）: ${range}`);
    }

    const pathFilters = Array.isArray(gitDiff.paths)
      ? gitDiff.paths.map((p) => String(p || '').trim()).filter(Boolean)
      : [];
    for (const pf of pathFilters) {
      if (pf.startsWith('-')) {
        throw new Error(`非法的 gitDiff.paths 参数（禁止以 '-' 开头）: ${pf}`);
      }
    }

    const commonArgs = ['diff', '--no-color'];
    if (gitDiff.staged) {
      commonArgs.push('--cached');
    } else if (range) {
      commonArgs.push(range);
    }
    const tailArgs = pathFilters.length > 0 ? ['--', ...pathFilters] : [];

    if (gitDiff.stat !== false) {
      try {
        const statOut = execFileSync('git', [...commonArgs, '--stat', ...tailArgs], {
          cwd,
          encoding: 'utf8',
          maxBuffer: 4 * 1024 * 1024,
        }).trim();
        if (statOut) {
          gitStatSummary = statOut;
          appendBudgetedBlock(sections, `### Git Diff Stat（\`${cwd}\`）`, `\`\`\`text\n${statOut}\n\`\`\``, budgetState);
        }
      } catch (err) {
        budgetState.warnings.push(`git diff --stat 失败: ${err.message}`);
      }
    }

    const rawDiff = execFileSync('git', [...commonArgs, ...tailArgs], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    const defaultDiffCap = normalizedMode === 'inline' ? 60000 : 1200000;
    const diffLimit = Math.min(
      Math.max(Number(gitDiff.maxChars || defaultDiffCap), 1000),
      budgetState.remaining,
    );
    let trimmedDiff = String(rawDiff || '').trim();
    if (!trimmedDiff) {
      budgetState.warnings.push('git diff 输出为空');
    } else {
      if (trimmedDiff.length > diffLimit) {
        trimmedDiff = `${trimmedDiff.slice(0, diffLimit - 80)}\n...[git diff 已截断，原始长度 ${rawDiff.length} 字符]...`;
        budgetState.truncated = true;
      }
      gitDiffChars = trimmedDiff.length;
      const scopeLabel = gitDiff.staged ? 'staged' : range || 'working-tree';
      appendBudgetedBlock(
        sections,
        `### Git Diff（\`${cwd}\` · \`${scopeLabel}\`）`,
        `\`\`\`diff\n${trimmedDiff}\n\`\`\``,
        budgetState,
      );
    }
  }

  const sectionsJoined = sections.join('\n\n');
  const hasContext = sections.length > 0;
  const inlinePrompt = hasContext ? `${basePrompt}\n\n---\n\n以下是本地上下文：\n\n${sectionsJoined}` : basePrompt;
  if (normalizedMode === 'inline' && inlinePrompt.length > INLINE_INPUT_LIMIT) {
    throw new Error('完整内联消息超过 12,000 字符，请使用 auto 或 file，或缩小上下文范围。');
  }
  const deliveryMode =
    normalizedMode !== 'inline' &&
    ((normalizedMode === 'file' && hasContext) || inlinePrompt.length > Math.min(fileThresholdChars, INLINE_INPUT_LIMIT))
      ? 'file'
      : 'inline';

  let contextBundleMarkdown = null;
  let fullPrompt = inlinePrompt;

  if (deliveryMode === 'file') {
    const promptWithHint = `${basePrompt}\n\n[相关材料已通过 Markdown 附件上传，请根据任务查阅。]`;
    const promptInAttachment = !hasContext || promptWithHint.length > INLINE_INPUT_LIMIT;
    const attachment = promptInAttachment ? `## 任务\n\n${basePrompt}\n\n${sectionsJoined}` : sectionsJoined;
    contextBundleMarkdown = `# Gemini Web 上下文附件\n\n${attachment}\n`;
    fullPrompt = promptInAttachment ? '请执行 Markdown 附件中「任务」一节的要求，并按需查阅附带材料。' : promptWithHint;
  }

  return {
    fullPrompt,
    inlinePrompt,
    contextBundleMarkdown,
    contextMeta: {
      deliveryMode,
      filesAttached,
      gitDiffChars,
      gitStatSummary,
      contextBundleChars: contextBundleMarkdown ? contextBundleMarkdown.length : 0,
      totalPromptChars: fullPrompt.length,
      truncated: budgetState.truncated,
      warnings: budgetState.warnings,
    },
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
  return {
    ...meta,
    gitStatSummary: toOneLineGitStat(meta.gitStatSummary),
  };
}

function buildStructuredSummary(fullText, cap) {
  const lines = fullText.split(/\r?\n/);
  const headings = lines
    .map((l) => l.trim())
    .filter((l) => /^#{1,4}\s+/.test(l))
    .slice(0, 15)
    .map((heading) => heading.slice(0, 120));

  if (fullText.length <= cap) {
    return { responseText: fullText, headings, truncated: false };
  }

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

  return {
    responseText: composed,
    headings,
    truncated: true,
  };
}

export function formatReturnPayload({
  returnMode = 'full',
  maxReturnChars,
  savedNotePath = null,
  url,
  actualModel,
  requestedModel,
  responseText,
  mediaFiles = [],
  contextMeta = null,
  complete = true,
}) {
  const mode = ['full', 'summary', 'path_only'].includes(returnMode) ? returnMode : 'full';
  const fullText = String(responseText || '');
  const singleLinePreview = fullText.replace(/\s+/g, ' ').trim().slice(0, 180);
  const effectiveMeta = compactContextMeta(contextMeta, mode);
  const status = complete ? 'COMPLETED' : 'PARTIAL';

  if (mode === 'path_only') {
    return {
      ok: true,
      status,
      returnMode: mode,
      url,
      actualModel,
      requestedModel,
      savedNotePath,
      mediaFiles,
      contextMeta: effectiveMeta,
      responseLength: fullText.length,
      truncated: fullText.length > 0,
      preview: singleLinePreview,
      responseText: null,
    };
  }

  if (mode === 'summary') {
    const cap = Math.min(Math.max(Number(maxReturnChars || 900), 120), 6000);
    const structured = buildStructuredSummary(fullText, cap);
    return {
      ok: true,
      status,
      returnMode: mode,
      url,
      actualModel,
      requestedModel,
      savedNotePath,
      mediaFiles,
      contextMeta: effectiveMeta,
      headings: structured.headings,
      responseLength: fullText.length,
      truncated: structured.truncated,
      responseText: structured.responseText,
    };
  }

  const fullCap = Math.min(Math.max(Number(maxReturnChars || 6000), 400), 50000);
  const isTruncated = fullText.length > fullCap;
  return {
    ok: true,
    status,
    returnMode: mode,
    url,
    actualModel,
    requestedModel,
    savedNotePath,
    mediaFiles,
    contextMeta: effectiveMeta,
    responseLength: fullText.length,
    truncated: isTruncated,
    responseText: fullText.slice(0, fullCap),
  };
}

function slugifyTopic(text) {
  const clean = String(text || 'note')
    .trim()
    .slice(0, 40)
    .replace(/[\\/:*?"<>|\r\n]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return clean || 'gemini-output';
}

function todayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function saveMarkdownNote(
  cfg,
  { title, taskType, url, model, prompt, responseText, mediaFiles = [], contextMeta = null, complete = true },
) {
  const notesDir = resolveNotesDir(cfg);
  mkdirSync(notesDir, { recursive: true });
  const date = todayStr();
  const slug = slugifyTopic(title || prompt);
  const stamp = `${String(new Date().getHours()).padStart(2, '0')}${String(new Date().getMinutes()).padStart(2, '0')}`;
  let filePath = join(notesDir, `${date}-${slug}.md`);
  if (existsSync(filePath)) {
    filePath = join(notesDir, `${date}-${slug}-${stamp}.md`);
  }

  const lines = [
    `# ${title || slug}`,
    '',
    `- **日期**：${date}`,
    `- **任务类型**：${taskType || '问答/调研'}`,
    `- **来源网页**：\`${url}\``,
    `- **使用模型**：\`${model || 'unknown'}\``,
    `- **存储模式**：\`${cfg.knowledgeBase?.enabled ? 'knowledgeBase' : 'localNotesDir'}\``,
  ];
  if (!complete) lines.push('- **回复状态**：归档时回复尚未完整生成。');
  if (
    contextMeta &&
    (contextMeta.filesAttached?.length > 0 || contextMeta.gitDiffChars > 0 || contextMeta.uploadedFiles?.length > 0)
  ) {
    lines.push('- **附带上下文**：');
    if (contextMeta.deliveryMode) {
      lines.push(`  - 投递方式：\`${contextMeta.deliveryMode}\``);
    }
    for (const f of contextMeta.filesAttached || []) {
      lines.push(`  - 文件：\`${f}\``);
    }
    for (const uf of contextMeta.uploadedFiles || []) {
      lines.push(`  - 附件上传：\`${uf}\``);
    }
    if (contextMeta.gitDiffChars > 0) {
      lines.push(`  - Git Diff：已注入 ${contextMeta.gitDiffChars} 字符`);
    }
  }
  if (mediaFiles.length > 0) {
    lines.push('- **关联素材**：');
    for (const mf of mediaFiles) {
      lines.push(`  - \`${mf}\``);
    }
  }
  lines.push('', '## 提示词', '', prompt, '', '## Gemini Web 输出内容', '', responseText, '');
  writeFileSync(filePath, lines.join('\n'), 'utf8');
  return filePath;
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

async function reserveComposer(cdp) {
  const owner = randomUUID();
  const reserved = await cdp.evalJs(`((owner) => {
    const key = Symbol.for('gemini-web-studio.composer');
    if (globalThis[key]?.expires > Date.now() || (${FIND_STOP_BUTTON_JS})) return false;
    globalThis[key] = { owner, expires: Date.now() + 15 * 60 * 1000 };
    return true;
  })(${JSON.stringify(owner)})`, { awaitPromise: false });
  return reserved ? owner : null;
}

async function releaseComposer(cdp, owner) {
  if (!owner) return;
  await cdp.evalJs(`((owner) => {
    const key = Symbol.for('gemini-web-studio.composer');
    if (globalThis[key]?.owner === owner) delete globalThis[key];
  })(${JSON.stringify(owner)})`, { awaitPromise: false }).catch(() => {});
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
      return '\\n\`\`\`' + lang + '\\n' + raw.replace(/\\n+$/, '') + '\\n\`\`\`\\n\\n';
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

  let md = toMd(body).replace(/\\n{3,}/g, '\\n\\n').trim();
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
    const { launched, port } = await ensureChromeRunning(cfg, options.targetUrl);
    const { cdp, fresh } = await getOrOpenGeminiPage(cfg, { ...options, launched });
    let owner = null;
    try {
      let state = await inspectGeminiState(cdp);
      if (state?.hasInput && !state?.currentModel) {
        state = (await waitForGeminiReady(cdp, 5000)) || state;
      }
      let modelResult = null;
      if (state?.status === 'READY' && args.ensureDefaultModel !== false && (args.model || (fresh && !options.chatUrl))) {
        owner = await reserveComposer(cdp);
        if (!owner) return { ok: false, status: 'CHAT_BUSY', message: '此 Gemini 对话正在生成或被其他任务使用。' };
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
  const { cdp, status } = await getOrOpenGeminiPage(cfg, { ...chatOptions(cfg, {}), allowCreate: false, focus: false });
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
  await cdp.send('DOM.enable');
  await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });

  try {
    const chooserPromise = cdp.waitForEvent('Page.fileChooserOpened', 9000);
    chooserPromise.catch(() => {});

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
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false });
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

export async function askGeminiWeb(args = {}) {
  const prompt = String(args.prompt || '').trim();
  if (!prompt) {
    throw new Error('prompt 不能为空');
  }

  const returnMode = ['full', 'summary', 'path_only'].includes(args.returnMode)
    ? args.returnMode
    : args.taskType === 'review' ? 'summary' : 'full';

  const { fullPrompt, contextBundleMarkdown, contextMeta } = buildPromptWithContext({
    prompt,
    contextFiles: args.contextFiles,
    attachFiles: args.attachFiles,
    gitDiff: args.gitDiff,
    maxContextChars: args.maxContextChars,
    contextMode: args.contextMode,
    taskType: args.taskType,
    returnMode,
  });

  const slug = slugifyTopic(args.title || prompt);
  const directUploadFiles = Array.isArray(args.uploadFiles)
    ? args.uploadFiles.map((p) => String(p || '').trim()).filter(Boolean)
    : [];

  return await withLock(async () => {
    const cfg = loadConfig();
    const options = chatOptions(cfg, args);
    const { launched } = await ensureChromeRunning(cfg, options.targetUrl);
    const { cdp, status } = await getOrOpenGeminiPage(cfg, { ...options, launched, mustSelect: true });
    if (!cdp) {
      return { ok: false, status, message: '已打开多个 Gemini 标签页。使用 newChat 新开对话，或提供 chatUrl 续聊。' };
    }
    let tempBundlePath = null;
    let owner = null;

    try {
      let state = await inspectGeminiState(cdp);
      if (state?.hasInput && !state?.currentModel) {
        state = (await waitForGeminiReady(cdp, 5000)) || state;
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
      if (!state?.hasInput) {
        return {
          ok: false,
          status: state?.status || 'INPUT_NOT_FOUND',
          href: state?.href,
          message: '未检测到 Gemini 输入框，请确认右侧 Chrome 页面已加载完成。',
        };
      }

      if (options.chatUrl && geminiChatUrl(state.href) !== options.chatUrl) {
        return { ok: false, status: 'CHAT_UNAVAILABLE', message: '网页未进入指定的 Gemini 对话，请检查链接和当前登录账号。' };
      }
      owner = await reserveComposer(cdp);
      if (!owner) {
        return { ok: false, status: 'CHAT_BUSY', message: '此 Gemini 对话正在生成或被其他任务使用。' };
      }
      const modelInfo = await ensureModelSelected(
        cdp,
        args.model || cfg.chrome?.defaultModel || 'Neon High',
      );

      const filesToUpload = [...directUploadFiles];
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
          return { ok: false, status: 'ATTACHMENT_NOT_READY', message: `附件未确认，提示词未发送。${uploadErr.message}` };
        }
      }

      const beforeState = await cdp.evalJs(EXTRACT_RESPONSE_JS, { awaitPromise: false });
      const prevCount = Number(beforeState?.count || 0);
      const prevText = String(beforeState?.text || '');

      const focused = await cdp.evalJs(
        `(() => {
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

      if (!focused) {
        throw new Error('无法聚焦 Gemini 输入框');
      }

      for (const text of fullPrompt.match(/[\s\S]{1,4000}/gu) || []) {
        await cdp.send('Input.insertText', { text });
      }
      await sleep(350);

      const inputVerified = await cdp.evalJs(
        `((expected) => {
          const input = document.activeElement;
          if (!input?.isContentEditable && input?.tagName !== 'TEXTAREA') return false;
          const normalize = (value) => value.replace(/\\s+/g, ' ').trim();
          return normalize(input.value ?? input.innerText ?? '') === normalize(expected);
        })(${JSON.stringify(fullPrompt)})`,
        { awaitPromise: false },
      );
      if (!inputVerified) {
        return { ok: false, status: 'INPUT_INCOMPLETE', message: 'Gemini 输入框内容与预期不一致，提示词未发送。' };
      }

      const sent = await cdp.evalJs(
        `(() => {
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
        { awaitPromise: false },
      );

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
                  const isVisible = (el) => {
                    if (!el) return false;
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
                  };
                  const btn = Array.from(document.querySelectorAll('button')).find((b) => {
                    if (!isVisible(b)) return false;
                    const t = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase();
                    return t.includes('continue generating') || t.includes('继续生成') || t.includes('繼續生成');
                  });
                  if (!btn) return 'none';
                  if (!allowContinue || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return 'pending';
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

      if (!latestText) {
        throw new Error('等待 Gemini 网页版回复超时或未读取到正文');
      }

      const finalHref = await cdp.evalJs('location.href', { awaitPromise: false });

      let mediaFiles = [];
      if (args.downloadMedia || args.taskType === 'media') {
        mediaFiles = await downloadResponseMedia(cdp, cfg, slug);
      }

      const shouldSave = returnMode === 'path_only' ? true : args.saveNote !== false;
      let savedNotePath = null;
      if (shouldSave) {
        savedNotePath = saveMarkdownNote(cfg, {
          title: args.title || prompt.slice(0, 36),
          taskType: args.taskType || '问答/调研',
          url: finalHref,
          model: modelInfo.actualModel,
          prompt,
          responseText: latestText,
          mediaFiles,
          contextMeta,
          complete,
        });
      }

      return formatReturnPayload({
        returnMode,
        maxReturnChars: args.maxReturnChars,
        savedNotePath,
        url: finalHref,
        actualModel: modelInfo.actualModel,
        requestedModel: modelInfo.requestedModel,
        responseText: latestText,
        mediaFiles,
        contextMeta,
        complete,
      });
    } finally {
      await releaseComposer(cdp, owner);
      if (tempBundlePath && existsSync(tempBundlePath)) {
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
