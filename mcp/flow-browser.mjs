import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { CdpSession, resolveChromeExecutable } from './chrome-cdp.mjs';

export const FLOW = 'https://flow.google.com';
export const FLOW_HOME = join(homedir(), '.gemini-web-studio', 'flow');
const chrome = Object.freeze({ profileDir: join(FLOW_HOME, 'chrome-profile'), debugPort: 9435 });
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
  $busy = Get-CimInstance Win32_Process -Filter "Name='chrome.exe' AND CommandLine LIKE '%gemini-web-studio%flow%chrome-profile%'"
  if ($busy) { throw 'profile in use' }
  '0'
  exit
}
if ($tcp.Count -ne 1 -or $tcp[0].LocalAddress -ne '127.0.0.1') { throw 'listener' }
$p = Get-CimInstance Win32_Process -Filter "ProcessId=$($tcp[0].OwningProcess) AND Name='chrome.exe'"
if (!$p -or $p.ExecutablePath -ne $exe -or (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'owner' }
if ($p.CommandLine -cne $env:GWS_COMMAND) { throw 'flags' }
[string]$p.ProcessId
`;

async function owner(exe, args) {
  try {
    const { stdout } = await promisify(execFile)(
      join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(inspect, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 12000, env: { ...process.env,
        GWS_PORT: String(chrome.debugPort), GWS_EXE: exe,
        GWS_COMMAND: [exe, ...args].map(a => /\s/.test(a) ? '"' + a + '"' : a).join(' ') } },
    );
    check(/^\d+$/.test(stdout.trim()));
    return Number(stdout.trim());
  } catch {
    check(false);
  }
}

export async function verifiedEndpoint(pid, currentOwner) {
  const port = chrome.debugPort;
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

export async function flowPage(action) {
  check(process.platform === 'win32', 'WINDOWS_REQUIRED');
  if (!prepareProfile(chrome.profileDir, action === 'open')) return { status: 'NOT_RUNNING' };
  const exe = resolveChromeExecutable({});
  check(/^chrome\.exe$/i.test(exe.split('\\').at(-1)) && same(realpathSync.native(exe), exe));
  const port = chrome.debugPort;
  const args = [
    '--user-data-dir=' + chrome.profileDir, '--remote-debugging-port=' + port,
    '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check', FLOW,
  ];
  let pid = await owner(exe, args);
  let launched = false;
  if (!pid) {
    if (action !== 'open') return { status: 'NOT_RUNNING' };
    const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
    await new Promise((ok, fail) => child.once('spawn', ok).once('error', fail));
    child.unref();
    launched = true;
    await sleep(2500);
    pid = await owner(exe, args);
    check(pid && pid === child.pid);
  }
  const ws = await verifiedEndpoint(pid, () => owner(exe, args));
  const browser = new CdpSession();
  const page = new CdpSession();
  try {
    await browser.connect(ws);
    const { targetInfos } = await browser.send('Target.getTargets', { filter: [{ type: 'page' }] });
    const pages = targetInfos.filter(t => t.type === 'page' && flowUrl(t.url));
    let targetId = pages[0]?.targetId;
    if (action === 'status' && !targetId) {
      browser.close();
      return { status: 'NOT_OPEN' };
    }
    if (!targetId || action === 'generate_image') {
      ({ targetId } = await browser.send('Target.createTarget', { url: FLOW }));
    } else if (action === 'open') {
      await browser.send('Target.activateTarget', { targetId });
    }
    check(/^[a-f0-9]+$/i.test(targetId));
    await page.connect('ws://127.0.0.1:' + port + '/devtools/page/' + targetId);
    return { page, browser, launched, targetId };
  } catch (err) {
    page.close();
    browser.close();
    throw err;
  }
}
