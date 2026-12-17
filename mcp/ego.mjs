import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { buildPromptWithContext, chatOptions } from './chrome-cdp.mjs';
import { flowLease, flowName } from './ego-space.mjs';
import { check, flowStatus, pageDiagnostic, publicPageResult } from './flow-browser.mjs';

export const MIN_EGO_VERSION = '0.6.5.30';
export const EXPECTED_EGO_SIGNER = 'CITRO LABS PTE. LIMITED';
export const KNOWN_EGO_DIGESTS = Object.freeze({
  '0.6.5.30': '1e516a4efbe3af0b627e7d6964942ed44800a88dda52e6f8c05501ffd09b6d76',
  '0.6.5.32': 'ad53f12fa6d70b3a5ddb19eee725f9a0675df49e8f81793caa497f767c112845',
});

const SEMVER_DIR_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const verifiedDigests = new Map();
const exec = promisify(execFile);
const options = { windowsHide: true, timeout: 8000, shell: false };

export function compareEgoVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function parseTrustedEgoPath(realRoot, realFile) {
  const rel = relative(realRoot, realFile);
  if (!rel || rel.startsWith('..') || rel.includes(':' ) || rel.startsWith(sep)) return null;
  const parts = rel.split(/[\\/]/);
  if (parts.length !== 2) return null;
  const [ver, exeName] = parts;
  if (!SEMVER_DIR_RE.test(ver) || exeName.toLowerCase() !== 'ego-browser.exe') return null;
  return ver;
}

const AUTHENTICODE_CMD = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
$sig = Get-AuthenticodeSignature -LiteralPath $env:GWS_EGO_CLI
if ($sig.Status -ne 'Valid' -or !$sig.SignerCertificate) { exit 1 }
$simple = $sig.SignerCertificate.GetNameInfo('SimpleName', $false)
$subject = [string]$sig.SignerCertificate.Subject
if ($simple -ne $env:GWS_EGO_SIGNER -or $subject.IndexOf("O=$($env:GWS_EGO_SIGNER)", [StringComparison]::OrdinalIgnoreCase) -lt 0) { exit 1 }
`;

async function verifyWindowsAuthenticode(file, runExec = exec) {
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    await runExec(powershell, [
      '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(AUTHENTICODE_CMD, 'utf16le').toString('base64'),
    ], {
      ...options,
      timeout: 12000,
      env: { ...process.env, GWS_EGO_CLI: file, GWS_EGO_SIGNER: EXPECTED_EGO_SIGNER },
    });
    return true;
  } catch {
    return false;
  }
}

async function defaultCheckRunning(root, runExec = exec) {
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = 'if (!(Get-Process -Name ego -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:GWS_EGO })) {exit 1}';
  await runExec(powershell, ['-NoProfile', '-NonInteractive', '-Command', command],
    { ...options, env: { ...process.env, GWS_EGO: join(root, 'ego.exe') } })
    .catch(() => check(false, 'EGO_NOT_RUNNING'));
}

export async function trustedCLI(deps = {}) {
  const platform = deps.platform ?? process.platform;
  check(platform === 'win32', 'EGO_WINDOWS_REQUIRED');
  const home = deps.homedir ?? homedir();
  const localAppData = deps.localAppData ?? process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
  const realpath = deps.realpath ?? realpathSync.native;
  const lstat = deps.lstat ?? lstatSync;
  const readFile = deps.readFile ?? readFileSync;
  const runExec = deps.execFile ?? exec;
  const verifySig = deps.verifySignature ?? (file => verifyWindowsAuthenticode(file, runExec));
  const checkRunning = deps.checkRunning ?? (root => defaultCheckRunning(root, runExec));
  const cache = deps.cache ?? verifiedDigests;

  const rawRoot = join(localAppData, 'Citro Labs', 'ego lite', 'Application');
  const candidates = [
    join(home, '.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe'),
    join(rawRoot, 'Current', 'ego-browser.exe'),
  ];

  let root, file, dirVersion;
  try {
    root = realpath(rawRoot);
  } catch {
    check(false, 'EGO_CLI_MISSING');
  }

  let resolvedAny = false;
  let lastError;
  for (const candidate of candidates) {
    try {
      const resolved = realpath(candidate);
      resolvedAny = true;
      const ver = parseTrustedEgoPath(root, resolved);
      check(ver && compareEgoVersion(ver, MIN_EGO_VERSION) >= 0, 'EGO_CLI_UNTRUSTED');
      const info = lstat(resolved);
      check(info.isFile() && info.nlink === 1, 'EGO_CLI_UNTRUSTED');
      file = resolved;
      dirVersion = ver;
      break;
    } catch (err) {
      if (err?.status === 'EGO_CLI_UNTRUSTED') throw err;
      lastError = err;
    }
  }
  if (!file) check(false, resolvedAny ? 'EGO_CLI_UNTRUSTED' : (lastError?.status || 'EGO_CLI_MISSING'));

  const digest = createHash('sha256').update(readFile(file)).digest('hex');
  const knownDigest = KNOWN_EGO_DIGESTS[dirVersion];
  const cacheKey = `${dirVersion}:${file.toLowerCase()}`;
  const isKnownHash = Boolean(knownDigest && digest === knownDigest);
  const isCachedHash = cache.get(cacheKey) === digest;

  if (!isKnownHash && !isCachedHash) {
    const validSignature = await verifySig(file);
    check(validSignature === true, 'EGO_CLI_UNTRUSTED');
    const postDigest = createHash('sha256').update(readFile(file)).digest('hex');
    check(postDigest === digest, 'EGO_CLI_UNTRUSTED');
    cache.set(cacheKey, digest);
  }

  let stdout = '', stderr = '';
  try {
    ({ stdout, stderr } = await runExec(file, ['--version'], options));
  } catch {
    check(false, 'EGO_CLI_UNTRUSTED');
  }
  const firstLine = (stdout || stderr).trim().split(/\r?\n/)[0];
  check(firstLine === 'ego-browser ' + dirVersion, 'EGO_CLI_UNTRUSTED');

  await checkRunning(root);
  return file;
}

// Only the installed module URL and fresh random capabilities enter the loader.
// Tool arguments and replies use an authenticated, single-use Windows named pipe.
// No TCP, shell, command-line data, stdout parsing or on-disk request files.
export function round(file, request, timeout) {
  const pipe = '\\\\.\\pipe\\gws-' + randomUUID();
  const token = randomUUID();
  const module = new URL('./ego-round.mjs', import.meta.url).href;
  const loader = 'const m=await import(' + JSON.stringify(module) + '); await m.serve(' +
    JSON.stringify(pipe) + ',' + JSON.stringify(token) + ',{createTaskSpace,useTaskSpace,listTaskSpaces});';
  return new Promise((resolve, reject) => {
    let socket, child, result, done = false, delivered = false;
    const finish = success => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket?.destroy();
      server.close();
      if (success && result) resolve(result);
      else {
        child?.kill();
        reject(Object.assign(new Error('EGO_DISCONNECTED'), { status: 'EGO_DISCONNECTED', delivered }));
      }
    };
    const timer = setTimeout(() => finish(false), timeout);
    const server = createServer(client => {
      if (socket || done) return client.destroy();
      socket = client;
      let data = '';
      client.setEncoding('utf8');
      client.on('error', () => finish(false));
      client.on('data', chunk => {
        data += chunk;
        if (data.length > 8_000_000) return finish(false);
        if (!data.endsWith('\n')) return;
        if (!delivered) {
          if (data !== token + '\n') return finish(false);
          delivered = true;
          data = '';
          client.write(JSON.stringify(request) + '\n');
        } else {
          try { result = JSON.parse(data); } catch { finish(false); }
        }
      });
    });
    server.once('error', () => finish(false));
    server.listen(pipe, () => {
      child = spawn(file, ['nodejs'], { windowsHide: true, shell: false, stdio: ['pipe', 'ignore', 'ignore'] });
      child.once('error', () => finish(false));
      child.stdin.once('error', () => finish(false));
      child.once('close', code => finish(code === 0));
      child.stdin.end(loader);
    });
  });
}

export async function runEgo(site, action, args, cfg, { cli = trustedCLI, invoke = round } = {}) {
  const flow = site === 'flow';
  const name = flow ? flowName : 'GWS-' + site + '-' + randomUUID();
  const base = { target: 'ego', backend: 'ego-' + site, retryAutomatically: false, running: false, connected: false };
  const writing = action === 'ask' || action === 'generate_image';
  let bundle, release, finish, reply, received = false;
  try {
    check(!['spaceId', 'space', 'taskSpace', 'page', 'profileId', 'debugPort', 'executablePath', 'cli']
      .some(k => Object.hasOwn(args, k)), 'INVALID_ARGUMENT');
    const file = await cli();
    base.running = true;
    if (flow) release = await flowLease('host');
    const request = { site, name, action, args };
    if (site === 'gemini') {
      // Do not pass unrelated local configuration into the browser runtime.
      const { localNotesDir, knowledgeBase, mediaArchiveDir, chrome = {} } = cfg;
      request.cfg = { localNotesDir, knowledgeBase, mediaArchiveDir,
        chrome: { defaultModel: chrome.defaultModel, url: chrome.url } };
      const opts = chatOptions(cfg, args, action === 'ask');
      request.url = opts.chatUrl || (opts.newChat ? 'https://gemini.google.com/app' : opts.defaultUrl);
      if (action === 'ask') {
        check(typeof args.prompt === 'string' && args.prompt.trim(), 'INVALID_ARGUMENT');
        const prepared = buildPromptWithContext({ ...args, prompt: args.prompt.trim() });
        request.args = { ...args, uploadFiles: (args.uploadFiles || []).map(p => resolve(p)) };
        if (prepared.contextBundleMarkdown) {
          const path = join(tmpdir(), 'gemini-context-' + randomUUID() + '.md');
          writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
          bundle = path;
          writeFileSync(path, prepared.contextBundleMarkdown, { flag: 'r+' });
          request.bundle = path;
          delete prepared.contextBundleMarkdown;
        }
        request.prepared = prepared;
      }
    }
    const defaultSeconds = /^(video|music|deep_research|建立影片|建立视频|創作音樂|创作音乐|深度研究)$/i.test(String(args.tool || '').trim()) ? 360 : 180;
    const seconds = Math.min(600, Math.max(15, Number(args.timeoutSeconds) || defaultSeconds));
    const response = await invoke(file, request, (seconds + 100) * 1000);
    received = true;
    const { result, spaceId, idle, idleDiagnostic } = response;
    base.connected = Number.isSafeInteger(spaceId);
    const { lockReceipt, ...payload } = result;
    reply = publicPageResult(flow ? { ...payload, ...base } : { ...base, ...payload }, flow, action, args);
    if (pageDiagnostic(reply) || (flow && reply.status !== result.status)) return reply;
    if (flow && action === 'generate_image' && reply.ok) {
      try {
        const { settleGeneration } = await import('./flow.mjs');
        settleGeneration(lockReceipt);
      } catch {
        return { ...reply, ok: false, status: 'PRIOR_ATTEMPT_UNRESOLVED', submitted: true };
      }
    }
    if (['ACCOUNT_MISMATCH', 'ACCOUNT_UNCONFIRMED', 'ULTRA_UNCONFIRMED', 'AUTH_REQUIRED', 'VERIFICATION_REQUIRED'].includes(result.status)) {
      reply.message = flow ? '请人工检查 Flow 登录、绑定账号及验证状态。禁止自动重发。' : 'ego 内无法核实已绑定的 mu 与当前 Ultra 套餐，请人工检查登录、验证及订阅。禁止自动重发。';
    }
    const cleanAbort = !flow && reply.submitted === false &&
      ['MODEL_NOT_FOUND', 'MODEL_MISMATCH', 'TOOL_NOT_FOUND', 'TOOL_NOT_ACTIVE', 'INVALID_TOOL'].includes(reply.status);
    if ((reply.ok && !['PARTIAL', 'PENDING'].includes(reply.status) || cleanAbort) && base.connected) {
      if (!flow || (idle === true && (action === 'generate_image' ||
          (reply.status === 'SIGNED_IN' && reply.bound === true && reply.identityMatched === true)))) {
        finish = { site, name, action: 'finish', spaceId };
      }
      else Object.assign(reply, { finished: false, finishStatus: 'EGO_SPACE_UNVERIFIED',
        finishDiagnostic: pageDiagnostic({ diagnostic: idleDiagnostic }, 'EGO_SPACE_UNVERIFIED') });
    }
    return reply;
  } catch (err) {
    const unknown = writing && (received || !!err.delivered);
    return publicPageResult({ ...base, ok: false, status: err.status || 'EGO_UNAVAILABLE', diagnostic: pageDiagnostic(err),
      submitted: unknown, submission: unknown ? 'unknown' : 'not_sent' }, flow, action, args);
  } finally {
    try {
      if (finish) {
        const end = await invoke(await cli(), finish, 20000);
        reply.finished = end.finished === true;
        if (!reply.finished) {
          reply.finishStatus = flowStatus(end.result?.status, 'EGO_FINISH_FAILED');
          reply.finishDiagnostic = pageDiagnostic(end.result);
        }
      }
    } catch (error) {
      reply.finished = false;
      reply.finishDiagnostic = pageDiagnostic(error);
      reply.finishStatus = reply.finishDiagnostic ? error.status : 'EGO_FINISH_FAILED';
    } finally {
      if (flow && (reply?.finishDiagnostic || reply?.cleanupDiagnostic)) delete reply.url;
      release?.();
    }
    if (bundle) try { unlinkSync(bundle); } catch (e) {
      if (e.code !== 'ENOENT') process.stderr.write('[gemini-web-studio] ego bundle cleanup failed\n');
    }
  }
}
