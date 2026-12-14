import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { CdpSession, resolveChromeExecutable } from './chrome-cdp.mjs';
import { onePlan } from './flow-ui.mjs';

export const FLOW = 'https://flow.google.com';
export const FLOW_HOME = join(homedir(), '.gemini-web-studio', 'flow');
const dedicated = Object.freeze({ profileDir: join(FLOW_HOME, 'chrome-profile'), debugPort: 9435 });
const shared = Object.freeze({
  profileDir: join(homedir(), '.gemini', 'config', 'plugins', 'gemini-web-studio', 'chrome-profile'),
  debugPort: 9333,
});
const same = (a, b) => relative(a, b) === '';

// These are the only values allowed in a public navigation diagnostic.
// Rebuild it at each transport boundary, never spread a Page/CDP exception.
const reasons = new Set([
  'INITIAL_PAGE', 'INITIAL_DESTINATION', 'INITIAL_COMMIT', 'INITIAL_UNSTABLE',
  'ROOT_MISSING', 'ROOT_CHANGED', 'LOADER_CHANGED', 'URL_CHANGED', 'SITE_CHANGED',
  'FRAME_INVALID', 'FRAME_CONFLICT', 'FRAME_UNKNOWN', 'FRAME_DESTINATION',
  'EVENT_INVALID', 'EVENT_BATCH', 'NAVIGATION_PENDING', 'NAVIGATION_COMMITTED',
  'MARKER_MISSING', 'MARKER_INVALID', 'SPACE_IDENTITY', 'DOCUMENT_IDENTITY',
  'IDLE_CONDITION', 'IDLE_UNVERIFIED', 'OPERATION_INVALID', 'TARGET_CHANGED',
  'TAB_SET', 'PROOF_HANDLE', 'UNEXPECTED_DOCUMENT', 'INVALID_STATUS', 'BINDING_CHANGED', 'IDENTITY_UNCONFIRMED',
]);
const idleConditions = new Set(['LOADING', 'FOCUSED_EDITOR', 'BUSY', 'FILE_SELECTED', 'DRAFT',
  'AUTH_SCREEN', 'ACCOUNT_HEADER', 'BINDING_REQUIRED', 'NEW_PROJECT', 'PROMPT_BOX', 'UNKNOWN']);
const entryKinds = new Set(['about_blank', 'chrome_newtab', 'flow_home', 'empty', 'other_scheme',
  'other_origin', 'other_path', 'fragment', 'mismatch']);
const frameKinds = new Set(['empty', 'missing', 'about_blank', 'about_srcdoc', 'ntp_background',
  'ntp_one_google_bar', 'other_internal', 'other_origin', 'other_scheme', 'fragment', 'unreachable', 'mismatch']);
// Classify the literal value. URL normalization could hide credentials,
// explicit ports or a path traversing back to the home page.
export function entryKind(url) {
  if (url === 'about:blank') return 'about_blank';
  if (url === 'chrome://newtab/' || url === 'chrome://new-tab-page/') return 'chrome_newtab';
  if (url === FLOW || url === FLOW + '/') return 'flow_home';
  if (url === '') return 'empty';
  if (typeof url !== 'string') return 'unknown';
  if (url.startsWith(FLOW + '/')) return 'other_path';
  return /^https?:/i.test(url) ? 'other_origin' : 'other_scheme';
}
const pageEvents = new Set(['frameScheduledNavigation', 'frameRequestedNavigation', 'frameStartedNavigating',
  'frameStartedLoading', 'frameNavigated', 'navigatedWithinDocument', 'frameDetached', 'documentOpened',
  'frameAttached', 'frameClearedScheduledNavigation'].map(name => 'Page.' + name));
export function pageDiagnostic(error, status = error?.status) {
  if (!['PAGE_CHANGED', 'EGO_SPACE_UNVERIFIED', 'EGO_PAGE_CHANGED'].includes(status)) return undefined;
  const d = error?.diagnostic;
  const reason = reasons.has(d?.reason) ? d.reason : status === 'EGO_SPACE_UNVERIFIED' ? 'IDLE_UNVERIFIED' :
    status === 'EGO_PAGE_CHANGED' ? 'TARGET_CHANGED' : 'OPERATION_INVALID';
  return { reason,
    ...(reason === 'INITIAL_PAGE' && { entryKind: entryKinds.has(d?.entryKind) ? d.entryKind : 'unknown' }),
    ...(reason === 'FRAME_DESTINATION' && { frameKind: frameKinds.has(d?.frameKind) ? d.frameKind : 'unknown' }),
    ...(reason === 'FRAME_UNKNOWN' && ['unseen', 'unconfirmed', 'retired', 'consumed'].includes(d?.frameState) &&
      { frameState: d.frameState }),
    ...(pageEvents.has(d?.event) && { event: d.event }),
    ...(['root', 'child', 'unknown'].includes(d?.frame) && { frame: d.frame }),
    ...(idleConditions.has(d?.idle) && { idle: d.idle }),
    ...(['bootstrap', 'operation', 'idle', 'resume', 'finish'].includes(d?.phase) && { phase: d.phase }),
  };
}

// Error payloads can originate in an evaluated page or a serialized ego
// round. Restrict their public shape as well as the nested diagnostic.
const stages = new Set(['validate', 'connect', 'status', 'account', 'verify', 'new', 'project', 'sidebar',
  'standard', 'settings', 'image', 'resolution', 'count', 'ratio', 'choose', 'check', 'references',
  'referenceInput', 'insert', 'submit', 'result', 'info', 'details', 'more', 'download', 'original']);
const flowStatuses = new Set([
  'ACCOUNT_LOADING', 'ACCOUNT_MISMATCH', 'ACCOUNT_UNCONFIRMED', 'AMBIGUOUS_DOWNLOAD', 'AMBIGUOUS_RESULT',
  'AUTH_REQUIRED', 'COMPLETED', 'CONTROL_UNAVAILABLE', 'COST_CHANGED', 'CREDIT_LIMIT_EXCEEDED',
  'DOWNLOAD_CANCELED', 'DOWNLOAD_MISMATCH', 'DOWNLOAD_PATH_UNKNOWN', 'DOWNLOAD_TIMEOUT', 'DOWNLOAD_UNAVAILABLE',
  'EGO_CLEANUP_FAILED', 'EGO_CLI_MISSING', 'EGO_CLI_UNTRUSTED', 'EGO_DISCONNECTED', 'EGO_FINISH_FAILED',
  'EGO_FINISH_UNCONFIRMED', 'EGO_NOT_RUNNING', 'EGO_PAGE_CHANGED', 'EGO_SPACE_BUSY', 'EGO_SPACE_MISMATCH',
  'EGO_SPACE_UNVERIFIED', 'EGO_STOPPED', 'EGO_UNAVAILABLE', 'EGO_USER_CONTROL', 'EGO_WINDOWS_REQUIRED',
  'FLOW_ERROR', 'GENERATION_FAILED', 'IMAGE_CHANGED', 'INVALID_ARGUMENT', 'INVALID_DIRECTORY', 'INVALID_IMAGE',
  'INVALID_REFERENCE_IMAGE', 'ISOLATION_UNVERIFIED', 'LOAD_TIMEOUT', 'MANUAL_REQUIRED', 'NOT_OPEN', 'NOT_RUNNING',
  'OPERATION_CACHE_FULL', 'OPERATION_CONFLICT', 'OPERATION_IN_PROGRESS', 'ORIGINAL_UNAVAILABLE', 'PAGE_CHANGED',
  'PENDING', 'PLAN_CREDITS_UNVERIFIED', 'PRIOR_ATTEMPT_UNRESOLVED', 'PROJECT_CHANGED', 'PROJECT_NOT_EMPTY',
  'QUOTA_EXCEEDED', 'REACHABLE', 'REFERENCE_CHANGED', 'REFERENCE_UNVERIFIED', 'RESULT_CHANGED', 'RESULT_UNVERIFIED',
  'SAVE_FAILED', 'SETTINGS_UNVERIFIED', 'SIGNED_IN', 'SUBMIT_CHANGED', 'SUBMIT_DISABLED', 'TIMEOUT',
  'ULTRA_UNCONFIRMED', 'UNAVAILABLE', 'UNSAFE_DIRECTORY', 'VERIFICATION_REQUIRED', 'VIDEO_UNSUPPORTED',
  'WINDOWS_REQUIRED', 'WRONG_ASPECT_RATIO',
]);
export const flowStatus = (status, fallback = 'FLOW_ERROR') => flowStatuses.has(status) ? status : fallback;

// The only successful ego image receipt is the zero-credit original
// produced by saveOriginal in the requested directory.
function imageReceipt(result, args) {
  const { path, model, outputs, quotedCredits, aspectRatio, width, height, bytes, sha256 } = result;
  if (result.submitted !== true || result.submission !== 'confirmed' ||
      model !== 'Nano Banana 3' || outputs !== 1 || quotedCredits !== 0 ||
      !['1:1', '9:16', '16:9'].includes(aspectRatio) || aspectRatio !== args?.aspectRatio ||
      ![width, height, bytes].every(n => Number.isSafeInteger(n) && n > 0) ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
      typeof path !== 'string' || typeof args.outputDir !== 'string' ||
      !/^flow-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg)$/.test(basename(path)) ||
      path !== join(resolve(args.outputDir), basename(path))) return;
  return { path, model, outputs, quotedCredits, aspectRatio, width, height, bytes, sha256 };
}

export function publicPageResult(result, flow = false, action = 'status', args) {
  const diagnostic = pageDiagnostic(result);
  if (!diagnostic && !flow) return result;
  const generate = action === 'generate_image';
  const read = ['open', 'status'].includes(action) && result.ok === true && ['SIGNED_IN', 'REACHABLE'].includes(result.status) &&
    result.submitted !== true && [undefined, 'not_sent'].includes(result.submission);
  const image = generate && result.ok === true && result.status === 'COMPLETED' && imageReceipt(result, args);
  const ok = read || !!image;
  const invalid = !ok && !diagnostic && (result.ok === true || ['COMPLETED', 'SIGNED_IN', 'REACHABLE'].includes(result.status));
  const safe = { ok, status: invalid ? 'FLOW_ERROR' : flowStatus(result.status), retryAutomatically: false };
  if (ok) {
    if (result.url === FLOW) safe.url = FLOW;
    if (['ego-task', 'studio-9333', 'flow-9435'].includes(result.profile)) safe.profile = result.profile;
    if (image) Object.assign(safe, image);
  }
  if (diagnostic) safe.diagnostic = diagnostic;
  else if (invalid || safe.status !== result.status || (safe.status === 'FLOW_ERROR' && result.diagnostic?.reason === 'INVALID_STATUS')) {
    safe.diagnostic = { reason: 'INVALID_STATUS' };
  }
  if (stages.has(result.stage)) safe.stage = result.stage;
  if (['ego-flow', 'ego-gemini', 'flow-chrome'].includes(result.backend)) safe.backend = result.backend;
  if (['ego', 'chrome'].includes(result.target)) safe.target = result.target;
  if (['not_sent', 'unknown', 'confirmed'].includes(result.submission)) safe.submission = result.submission;
  const flags = ['submitted', 'connected', 'running', 'launched'];
  if (!image) flags.push('planVerified', 'identityMatched', 'loggedIn', 'bound');
  for (const key of flags) {
    if (typeof result[key] === 'boolean') safe[key] = result[key];
  }
  // A malformed delivered round cannot prove that a gesture was never sent.
  // Keep the operation cached as uncertain unless non-submission is explicit.
  if (generate && (result.ok !== false || result.submitted !== false ||
      ![undefined, 'not_sent'].includes(result.submission) || result.status === 'COMPLETED')) {
    safe.submitted = true;
    safe.submission = result.submission === 'confirmed' ? 'confirmed' : 'unknown';
  }
  if (!ok && result.lastObservation) {
    const { draftStillVisible, emptyGallery } = result.lastObservation;
    if (typeof draftStillVisible === 'boolean' && typeof emptyGallery === 'boolean') {
      safe.lastObservation = { draftStillVisible, emptyGallery };
    }
  }
  if (result.cleanupStatus) {
    const cleanup = pageDiagnostic({ status: result.cleanupStatus, diagnostic: result.cleanupDiagnostic });
    safe.cleanupStatus = flowStatus(result.cleanupStatus, 'EGO_CLEANUP_FAILED');
    if (cleanup) safe.cleanupDiagnostic = cleanup;
  }
  return safe;
}

export function guardError(status, reason, fields) {
  const diagnostic = pageDiagnostic({ status, diagnostic: { reason, ...fields } });
  return Object.assign(new Error(status), { status, ...(diagnostic && { diagnostic }) });
}

export function check(value, status = 'ISOLATION_UNVERIFIED', reason, fields) {
  if (!value) throw guardError(status, reason, fields);
}

export function plainDirectory(path, missing = false) {
  for (let dir = path; dirname(dir) !== dir; dir = dirname(dir)) {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info && missing) continue;
    check(info?.isDirectory() && same(realpathSync.native(dir), dir), 'UNSAFE_DIRECTORY');
  }
}

export function localText(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return '';
  check(info.isFile() && info.nlink === 1 && info.size <= 256);
  return readFileSync(path, 'utf8').trim();
}

export function prepareProfile(profileDir, create) {
  plainDirectory(join(profileDir, 'Default'), true);
  const marker = join(profileDir, '.gws-flow-v1');
  if (!existsSync(profileDir)) {
    if (!create) return false;
    mkdirSync(dirname(profileDir), { recursive: true });
    mkdirSync(profileDir);
    writeFileSync(marker, FLOW, { flag: 'wx' });
  }
  check(localText(marker) === FLOW);
  return true;
}

// Only a local owner can opt into reuse. Never infer the profile from the
// listener and never fall back to the other profile when verification fails.
export function flowProfile() {
  plainDirectory(FLOW_HOME, true);
  const mode = localText(join(FLOW_HOME, 'browser-mode'));
  check(!mode || mode === 'gemini-studio-9333');
  if (!mode) return dedicated;
  plainDirectory(join(shared.profileDir, 'Default'));
  const config = join(dirname(shared.profileDir), 'storage.config.json');
  const stat = lstatSync(config);
  check(stat.isFile() && stat.nlink === 1);
  const { chrome } = JSON.parse(readFileSync(config, 'utf8'));
  check(chrome?.debugPort === shared.debugPort && chrome.profileDir === shared.profileDir);
  return shared;
}

// Query the OS before any HTTP or WebSocket traffic. Never use a port scan,
// a saved browser URL, or a CDP response as evidence of profile ownership.
const inspect = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
$port = [int]$env:GWS_PORT
$exe = $env:GWS_EXE
$signature = Get-AuthenticodeSignature -LiteralPath $exe
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName',$false) -ne 'Google LLC') { throw 'signature' }
$tcp = @(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter "LocalPort=$port AND State=2")
if (!$tcp.Count) {
  $busy = Get-CimInstance Win32_Process -Filter "Name='chrome.exe' AND CommandLine LIKE '%gemini-web-studio%chrome-profile%' AND NOT CommandLine LIKE '%--type=%'" | Where-Object {
    $_.CommandLine.IndexOf($env:GWS_PROFILE,[StringComparison]::OrdinalIgnoreCase) -ge 0
  }
  if ($busy) { throw 'profile in use' }
  '0'
  exit
}
if ($tcp.Count -ne 1 -or $tcp[0].LocalAddress -ne '127.0.0.1') { throw 'listener' }
$p = Get-CimInstance Win32_Process -Filter "ProcessId=$($tcp[0].OwningProcess) AND Name='chrome.exe'"
if (!$p -or $p.ExecutablePath -ne $exe -or (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'owner' }
if ($p.CommandLine -cne $env:GWS_COMMAND) {
  if ($port -ne 9333 -or !$p.CommandLine.StartsWith($env:GWS_PREFIX,[StringComparison]::Ordinal)) { throw 'flags' }
  $tail = $p.CommandLine.Substring($env:GWS_PREFIX.Length)
  if ($tail -cnotmatch '^(?: --window-position=-?\d+,-?\d+ --window-size=\d+,\d+ --disable-features=Translate --disable-translate)? --no-first-run --no-default-browser-check https://(?:labs\.google/flow|gemini\.google\.com/(?:u/\d+/)?app(?:/[\w-]+)?)/?$') { throw 'flags' }
}
[string]$p.ProcessId
`;

async function owner(chrome, exe, args) {
  try {
    const command = [exe, ...args].map(a => /\s/.test(a) ? '"' + a + '"' : a);
    const { stdout } = await promisify(execFile)(
      join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(inspect, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 12000, env: { ...process.env,
        GWS_PORT: String(chrome.debugPort), GWS_EXE: exe,
        GWS_PROFILE: chrome.profileDir, GWS_PREFIX: command.slice(0, 4).join(' '), GWS_COMMAND: command.join(' ') } },
    );
    check(/^\d+$/.test(stdout.trim()));
    return Number(stdout.trim());
  } catch {
    check(false);
  }
}

export async function verifiedEndpoint(pid, currentOwner, port = 9435) {
  check(port === 9435 || port === 9333);
  check(Number.isSafeInteger(pid) && pid > 0 && await currentOwner() === pid);
  const http = 'http://127.0.0.1:' + port;
  const res = await fetch(http + '/json/version', { redirect: 'error', signal: AbortSignal.timeout(3000) });
  const { webSocketDebuggerUrl: ws } = await res.json();
  const prefix = 'ws://127.0.0.1:' + port + '/devtools/browser/';
  check(ws?.startsWith(prefix) && /^[\da-f-]+$/i.test(ws.slice(prefix.length)));
  check(await currentOwner() === pid);
  return ws;
}

export function flowUrl(value) {
  try {
    const { origin, username, password, protocol } = new URL(value);
    return protocol === 'https:' && !username && !password && origin === FLOW;
  } catch { return false; }
}

// On Windows Node may still be closing the libuv socket when a one-shot
// stdio host exits. Wait for the WebSocket close event, not browser shutdown.
export async function disconnectFlow(session) {
  await Promise.all([session?.page, session?.browser].map(async client => {
    if (!client) return;
    const socket = client.ws;
    if (!socket || socket.readyState === WebSocket.CLOSED) return client.close();
    await new Promise(resolve => {
      const timeout = setTimeout(resolve, 1500);
      socket.addEventListener('close', () => { clearTimeout(timeout); resolve(); }, { once: true });
      client.close();
    });
  }));
}

// Keep element references in a CDP object handle, never in DOM attributes,
// page globals, cookies or local storage. Navigation destroys the handle.
export async function pageOperation(page, fn) {
  let invalid = false, objectId, event;
  const invalidate = method => { invalid = true; event ??= method; };
  const events = ['frameNavigated', 'navigatedWithinDocument', 'frameStartedNavigating', 'frameScheduledNavigation',
    'frameRequestedNavigation', 'frameStartedLoading', 'frameDetached', 'documentOpened'];
  const listeners = events.map(name => ['Page.' + name, () => invalidate('Page.' + name)]);
  for (const [name, listener] of listeners) page.on(name, listener);
  const detach = () => { for (const [name, listener] of listeners) page.off(name, listener); };
  const valid = value => check(value, 'PAGE_CHANGED', 'OPERATION_INVALID', { phase: 'operation', event });
  try {
    await page.send('Page.enable', {});
    ({ result: { objectId } } = await page.send('Runtime.evaluate', { expression: '({})' }));
    check(objectId && !invalid, 'CONTROL_UNAVAILABLE');
  } catch (error) {
    detach();
    throw error;
  }
  const invoke = async (args, timeout = 8000) => {
    valid(!invalid);
    const reply = await page.send('Runtime.callFunctionOn', {
      objectId, functionDeclaration: 'function(...args){return (' + fn.toString() + ')(...args,this)}',
      arguments: args.map(value => ({ value })), returnByValue: true, awaitPromise: true,
    }, timeout);
    valid(!invalid);
    check(!reply.exceptionDetails, 'CONTROL_UNAVAILABLE');
    return reply.result.value;
  };
  invoke.valid = () => !invalid && (!page.ws || page.ws.readyState === WebSocket.OPEN);
  // Return a handle to the pinned input itself. Never query a document-wide
  // selector in CDP or interpolate filenames into page JavaScript.
  invoke.upload = async (files, remaining, validate) => {
    valid(invoke.valid());
    const reply = await page.send('Runtime.callFunctionOn', {
      objectId, functionDeclaration: 'function(){return this.reference?.ready() ? this.reference.input : null}',
      returnByValue: false,
    }, remaining());
    const input = reply.result?.objectId;
    check(!reply.exceptionDetails && input && reply.result.subtype === 'node', 'REFERENCE_UNVERIFIED');
    try {
      valid(invoke.valid());
      validate();
      await page.send('DOM.setFileInputFiles', { objectId: input, files }, remaining());
      valid(invoke.valid());
    } finally {
      await page.send('Runtime.releaseObject', { objectId: input }, 1500).catch(() => {});
    }
  };
  invoke.dispose = async () => {
    invalidate();
    detach();
    await page.send('Runtime.callFunctionOn', { objectId,
      functionDeclaration: 'function(){this.observer?.disconnect();this.reference?.dispose()}' }, 1500).catch(() => {});
    await page.send('Runtime.releaseObject', { objectId }, 1500).catch(() => {});
  };
  return invoke;
}

// Create only a new background tab on the already verified 9333 browser.
// Never follow account chooser, upgrade, billing or sign-in links.
export async function openPlanProof(session, account, remaining) {
  check(session.shared && flowProfile() === shared, 'ISOLATION_UNVERIFIED');
  const { browser } = session;
  const url = 'https://one.google.com/';
  const home = [url, url + '?g1_landing_page=1'];
  const { targetId } = await browser.send('Target.createTarget', { url, background: true }, remaining());
  check(/^[a-f0-9]+$/i.test(targetId));
  const page = new CdpSession();
  let inspect;
  const close = async () => {
    const changed = inspect && !inspect.valid();
    await inspect?.dispose();
    await disconnectFlow({ page });
    const info = await browser.send('Target.getTargetInfo', { targetId }).catch(() => null);
    if (home.includes(info?.targetInfo.url) && !changed) await browser.send('Target.closeTarget', { targetId }).catch(() => {});
  };
  try {
    await page.connect('ws://127.0.0.1:9333/devtools/page/' + targetId, remaining());
    const until = Date.now() + 15000;
    while (true) {
      const ready = await page.evalJs(`location.href === 'about:blank' ? 'wait' :
        !${JSON.stringify(home)}.includes(location.href) ? 'stop' : document.readyState`, { timeoutMs: remaining() });
      check(ready !== 'stop', 'ULTRA_UNCONFIRMED');
      if (ready === 'complete') break;
      check(Date.now() < until, 'ULTRA_UNCONFIRMED');
      await sleep(300);
    }
    inspect = await pageOperation(page, onePlan);
    const started = Date.now();
    return {
      close,
      valid: () => inspect.valid() && page.ws?.readyState === WebSocket.OPEN && Date.now() - started <= 60000,
      async verify() {
        check(this.valid(), 'ULTRA_UNCONFIRMED');
        const status = await inspect([account], remaining());
        check(status === 'OK' && this.valid(), status === 'ACCOUNT_MISMATCH' ? status : 'ULTRA_UNCONFIRMED');
        return Date.now();
      },
    };
  } catch (err) {
    await close();
    throw err;
  }
}

export async function flowPage(action) {
  check(process.platform === 'win32', 'WINDOWS_REQUIRED');
  const chrome = flowProfile();
  if (chrome === dedicated && !prepareProfile(chrome.profileDir, action === 'open')) return { status: 'NOT_RUNNING' };
  const exe = resolveChromeExecutable({});
  check(/^chrome\.exe$/i.test(exe.split('\\').at(-1)) && same(realpathSync.native(exe), exe));
  const port = chrome.debugPort;
  const args = [
    '--user-data-dir=' + chrome.profileDir, '--remote-debugging-port=' + port,
    '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check', FLOW,
  ];
  let pid = await owner(chrome, exe, args);
  let launched = false;
  if (!pid) {
    if (action !== 'open') return { status: 'NOT_RUNNING' };
    const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
    await new Promise((ok, fail) => child.once('spawn', ok).once('error', fail));
    child.unref();
    launched = true;
    await sleep(2500);
    pid = await owner(chrome, exe, args);
    check(pid && pid === child.pid);
  }
  const ws = await verifiedEndpoint(pid, () => owner(chrome, exe, args), port);
  const browser = new CdpSession();
  const page = new CdpSession();
  try {
    await browser.connect(ws);
    const { targetInfos } = await browser.send('Target.getTargets', { filter: [{ type: 'page' }] });
    const pages = targetInfos.filter(t => t.type === 'page' && flowUrl(t.url));
    let targetId = pages[0]?.targetId;
    if (action === 'status' && !targetId) {
      await disconnectFlow({ browser });
      return { status: 'NOT_OPEN' };
    }
    if (!targetId || action === 'generate_image' || (chrome === shared && !launched && action === 'open')) {
      ({ targetId } = await browser.send('Target.createTarget', { url: FLOW }));
    } else if (action === 'open') {
      await browser.send('Target.activateTarget', { targetId });
    }
    check(/^[a-f0-9]+$/i.test(targetId));
    await page.connect('ws://127.0.0.1:' + port + '/devtools/page/' + targetId);
    return { page, browser, launched, targetId, shared: chrome === shared };
  } catch (err) {
    await disconnectFlow({ page, browser });
    throw err;
  }
}
