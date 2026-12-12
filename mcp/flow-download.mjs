import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { check, plainDirectory } from './flow-browser.mjs';

export const DEFAULT_DIR = 'D:\\RefmuseMedia\\flow';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const maxBytes = 48 * 1024 * 1024;

export function outputDirectory(dir) {
  check(typeof dir === 'string' && /^[a-z]:[\\/]/i.test(dir) &&
    !/[<>:"|?*\x00-\x1f]/.test(dir.slice(2)) &&
    !dir.slice(3).split(/[\\/]/).some(s => /[ .]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s)), 'INVALID_DIRECTORY');
  const path = resolve(dir);
  plainDirectory(path, true);
  mkdirSync(path, { recursive: true });
  plainDirectory(path);
  return path;
}

// Force a full CPU decode, including pixel data. Never re-encode the download.
const decode = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
Add-Type -AssemblyName PresentationCore
$stream = [IO.File]::OpenRead($env:GWS_IMAGE)
try {
  $bitmap = [Windows.Media.Imaging.BitmapDecoder]::Create($stream,0,'OnLoad')
  if ($bitmap.Frames.Count -ne 1) { throw 'frames' }
  $f = $bitmap.Frames[0]
  $w = $f.PixelWidth
  $h = $f.PixelHeight
  if ($w -lt 256 -or $h -lt 256 -or $w -gt 8192 -or $h -gt 8192) { throw 'size' }
  $stride = [int][Math]::Ceiling($w * $f.Format.BitsPerPixel / 8)
  $pixels = New-Object byte[] ($stride * $h)
  $f.CopyPixels($pixels,$stride,0)
  "$w $h"
} finally { $stream.Dispose() }
`;

export async function saveOriginal(source, output, ratio) {
  const file = lstatSync(source);
  check(file.isFile() && file.nlink === 1 && file.size > 32 && file.size <= maxBytes, 'INVALID_IMAGE');
  const bytes = readFileSync(source);
  const png = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    bytes.subarray(-12).toString('hex') === '0000000049454e44ae426082';
  const jpg = bytes.subarray(0, 3).toString('hex') === 'ffd8ff' && bytes.readUInt16BE(bytes.length - 2) === 0xffd9;
  check(png || jpg, 'INVALID_IMAGE');
  const { stdout } = await promisify(execFile)(
    join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(decode, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 20000, env: { ...process.env, GWS_IMAGE: source } },
  ).catch(() => check(false, 'INVALID_IMAGE'));
  const [width, height] = stdout.trim().split(' ').map(Number);
  const [x, y] = ratio.split(':').map(Number);
  check(Math.abs(width * y / (height * x) - 1) <= 0.025, 'WRONG_ASPECT_RATIO');
  plainDirectory(output);
  const path = join(output, 'flow-' + randomUUID() + (png ? '.png' : '.jpg'));
  const sha256 = sha(bytes);
  check(sha(readFileSync(source)) === sha256, 'IMAGE_CHANGED');
  writeFileSync(path, bytes, { flag: 'wx' });
  check(relative(path, realpathSync.native(path)) === '' && sha(readFileSync(path)) === sha256, 'SAVE_FAILED');
  return { path, width, height, bytes: bytes.length, sha256 };
}

// Correlate the original menu click to a single completed browser GUID from
// this frame. Ignore filenames from the page and never scan the Downloads folder.
export async function downloadOriginal({ browser, page, shared }, output, ratio, click, deadline) {
  const { frameTree } = await page.send('Page.getFrameTree');
  const stage = shared ? null : mkdtempSync(join(output, '.flow-'));
  const started = Date.now();
  let guid, error, completed, requested = false;
  const start = event => {
    if (!requested || event.frameId !== frameTree.frame.id || guid || !/^[a-f0-9-]{36}$/i.test(event.guid)) {
      error = 'AMBIGUOUS_DOWNLOAD';
    } else guid = event.guid;
  };
  const progress = event => {
    if (!guid || event.guid !== guid) return;
    if (event.state === 'canceled') error = 'DOWNLOAD_CANCELED';
    if (event.state === 'completed') completed = event;
  };
  browser.on('Browser.downloadWillBegin', start);
  browser.on('Browser.downloadProgress', progress);
  try {
    try {
      // With the Gemini profile, leave the user's normal download destination
      // alone and copy only the file identified by the matching completion event.
      await browser.send('Browser.setDownloadBehavior', shared ? { behavior: 'default', eventsEnabled: true } :
        { behavior: 'allowAndName', eventsEnabled: true, downloadPath: stage });
      check(!error && Date.now() < deadline, error || 'DOWNLOAD_TIMEOUT');
      requested = true;
      await click();
      while (!completed && !error && Date.now() < deadline) await sleep(150);
    } finally {
      await browser.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: false });
    }
    check(!error && completed, error || 'DOWNLOAD_TIMEOUT');
    const source = shared ? completed.filePath : join(stage, guid);
    if (shared) {
      check(source && isAbsolute(source) && !source.startsWith('\\\\') && !source.slice(2).includes(':'), 'DOWNLOAD_PATH_UNKNOWN');
      plainDirectory(dirname(source));
      check(lstatSync(source).birthtimeMs >= started - 1000, 'DOWNLOAD_MISMATCH');
    }
    check((!completed.filePath || relative(source, completed.filePath) === '') &&
      lstatSync(source).size === completed.receivedBytes, 'DOWNLOAD_MISMATCH');
    const image = await saveOriginal(source, output, ratio);
    if (!shared) unlinkSync(source);
    return image;
  } finally {
    browser.off('Browser.downloadWillBegin', start);
    browser.off('Browser.downloadProgress', progress);
    if (stage) try { rmdirSync(stage); } catch { /* Keep incomplete or ambiguous files for manual recovery. */ }
  }
}
