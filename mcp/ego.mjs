import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { promisify } from 'node:util';
import { buildPromptWithContext, chatOptions } from './chrome-cdp.mjs';
import { flowLease, flowName } from './ego-space.mjs';
import { check, flowStatus, pageDiagnostic, publicPageResult } from './flow-browser.mjs';

const version = '0.6.5.30';
const digest = '1e516a4efbe3af0b627e7d6964942ed44800a88dda52e6f8c05501ffd09b6d76';
const exec = promisify(execFile);
const options = { windowsHide: true, timeout: 8000, shell: false };

export async function trustedCLI() {
  check(process.platform === 'win32', 'EGO_WINDOWS_REQUIRED');
  const root = join(homedir(), 'AppData', 'Local', 'Citro Labs', 'ego lite', 'Application');
  let file;
  try {
    file = realpathSync.native(join(homedir(), '.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe'));
    check(!relative(join(root, version, 'ego-browser.exe'), file) &&
      createHash('sha256').update(readFileSync(file)).digest('hex') === digest, 'EGO_CLI_UNTRUSTED');
  } catch (err) { check(false, err.status || 'EGO_CLI_MISSING'); }
  const { stdout, stderr } = await exec(file, ['--version'], options);
  check((stdout || stderr).trim().split(/\r?\n/)[0] === 'ego-browser ' + version, 'EGO_CLI_UNTRUSTED');
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = 'if (!(Get-Process -Name ego -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:GWS_EGO })) {exit 1}';
  await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', command],
    { ...options, env: { ...process.env, GWS_EGO: join(root, 'ego.exe') } })
    .catch(() => check(false, 'EGO_NOT_RUNNING'));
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
    const seconds = Math.min(600, Math.max(15, Number(args.timeoutSeconds) || 180));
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
    if (reply.ok && !['PARTIAL', 'PENDING'].includes(reply.status) && base.connected) {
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
