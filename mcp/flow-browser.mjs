import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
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

export function check(value, status = 'ISOLATION_UNVERIFIED') {
  if (!value) throw Object.assign(new Error(status), { status });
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
  let invalid = false, objectId;
  const invalidate = () => { invalid = true; };
  const events = ['frameNavigated', 'navigatedWithinDocument', 'frameStartedNavigating', 'frameScheduledNavigation',
    'frameRequestedNavigation', 'frameStartedLoading', 'frameDetached', 'documentOpened'];
  for (const name of events) page.on('Page.' + name, invalidate);
  const detach = () => { for (const name of events) page.off('Page.' + name, invalidate); };
  try {
    await page.send('Page.enable', {});
    ({ result: { objectId } } = await page.send('Runtime.evaluate', { expression: '({})' }));
    check(objectId && !invalid, 'CONTROL_UNAVAILABLE');
  } catch (error) {
    detach();
    throw error;
  }
  const invoke = async (args, timeout = 8000) => {
    check(!invalid, 'PAGE_CHANGED');
    const reply = await page.send('Runtime.callFunctionOn', {
      objectId, functionDeclaration: 'function(...args){return (' + fn.toString() + ')(...args,this)}',
      arguments: args.map(value => ({ value })), returnByValue: true, awaitPromise: true,
    }, timeout);
    check(!invalid, 'PAGE_CHANGED');
    check(!reply.exceptionDetails, 'CONTROL_UNAVAILABLE');
    return reply.result.value;
  };
  invoke.valid = () => !invalid && (!page.ws || page.ws.readyState === WebSocket.OPEN);
  // Return a handle to the pinned input itself. Never query a document-wide
  // selector in CDP or interpolate filenames into page JavaScript.
  invoke.upload = async (files, remaining, validate) => {
    check(invoke.valid(), 'PAGE_CHANGED');
    const reply = await page.send('Runtime.callFunctionOn', {
      objectId, functionDeclaration: 'function(){return this.reference?.ready() ? this.reference.input : null}',
      returnByValue: false,
    }, remaining());
    const input = reply.result?.objectId;
    check(!reply.exceptionDetails && input && reply.result.subtype === 'node', 'REFERENCE_UNVERIFIED');
    try {
      check(invoke.valid(), 'PAGE_CHANGED');
      validate();
      await page.send('DOM.setFileInputFiles', { objectId: input, files }, remaining());
      check(invoke.valid(), 'PAGE_CHANGED');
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
