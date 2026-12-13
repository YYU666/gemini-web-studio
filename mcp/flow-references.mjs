import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import { check, plainDirectory } from './flow-browser.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const invalid = 'INVALID_REFERENCE_IMAGE';

// Check drive type before probing paths. Walk from the root to reject
// offline placeholders and junctions to shares before descending into them.
const inspect = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::ReadLine() | ConvertFrom-Json
foreach ($path in $request.paths) {
  $root = [IO.Path]::GetPathRoot($path)
  if ([IO.DriveInfo]::new($root).DriveType -ne 'Fixed') { throw 'drive' }
  $current = $root
  foreach ($part in $path.Substring(3).Split('\')) {
    $current = [IO.Path]::Combine($current, $part)
    if ([IO.File]::GetAttributes($current) -band 0x441400) { throw 'redirect' }
  }
}
`;

// Decode the admitted bytes and encode pixels only. Original names, EXIF,
// text chunks and trailing payloads do not reach the site.
const encode = String.raw`
Add-Type -AssemblyName PresentationCore
foreach ($item in $request.items) {
  if ([IO.FileInfo]::new($item.path).Length -gt 24MB) { throw 'size' }
  $bytes = [IO.File]::ReadAllBytes($item.path)
  $digest = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-','')
  if ($digest -ne $item.hash) { throw 'changed' }
  $stream = [IO.MemoryStream]::new($bytes,$false)
  $bitmap = [Windows.Media.Imaging.BitmapDecoder]::Create($stream,'DelayCreation','None')
  if ($bitmap.Frames.Count -ne 1) { throw 'frames' }
  $frame = $bitmap.Frames[0]
  $w = $frame.PixelWidth
  $h = $frame.PixelHeight
  if ($w -lt 1 -or $h -lt 1 -or $w -gt 8192 -or $h -gt 8192 -or $w * $h -gt 16000000) { throw 'size' }
  $format = [Windows.Media.PixelFormats]::Bgra32
  $src = [Windows.Media.Imaging.FormatConvertedBitmap]::new($frame,$format,$null,0)
  $pixels = [byte[]]::new($w * $h * 4)
  $src.CopyPixels($pixels,4*$w,0)
  $clean = [Windows.Media.Imaging.BitmapSource]::Create($w,$h,96,96,$format,$null,$pixels,4*$w)
  $png = [Windows.Media.Imaging.PngBitmapEncoder]::new()
  $png.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($clean))
  $out = [IO.File]::Open($item.destination,'CreateNew','Write','None')
  try { $png.Save($out) } finally { $out.Dispose(); $stream.Dispose() }
}
`;

function windows(paths, items) {
  const script = inspect + (items ? encode : '') + "\n'OK'";
  const result = spawnSync(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { input: JSON.stringify({ paths, items }) + '\n', encoding: 'utf8', timeout: 30000, windowsHide: true });
  check(result.status === 0 && result.stdout.trim() === 'OK', invalid);
}

function localPath(path) {
  check(typeof path === 'string' && path.length <= 1024 && /^[a-z]:[\\/]/i.test(path) &&
    !/[<>:"|?*\x00-\x1f\x7f]/.test(path.slice(2)) &&
    path.slice(3).split(/[\\/]/).every(p => p && !/[ .]$|^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]|conin\$|conout\$) *(?:\.|$)/i.test(p)), invalid);
  return resolve(path);
}

function read(path, maxMB = 24) {
  plainDirectory(dirname(path));
  const info = lstatSync(path);
  check(info.isFile() && info.nlink === 1 && !relative(path, realpathSync.native(path)) &&
    info.size > 32 && info.size <= maxMB * 1024 * 1024, invalid);
  const data = readFileSync(path);
  check(data.length === info.size, invalid);
  return data;
}

function validateContainer(path, bytes) {
  if (/\.png$/i.test(path)) {
    check(bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
      bytes.subarray(-12).toString('hex') === '0000000049454e44ae426082', invalid);
    let image = false;
    for (let i = 8; i < bytes.length;) {
      const end = i + 8 + bytes.readUInt32BE(i);
      const type = bytes.toString('ascii', i + 4, i + 8);
      check(end + 4 <= bytes.length && crc32(bytes.subarray(i + 4, end)) === bytes.readUInt32BE(end) &&
        (i !== 8 || type === 'IHDR') && type !== 'acTL' && (type !== 'IEND' || end + 4 === bytes.length), invalid);
      if (type === 'IDAT') image = true;
      i = end + 4;
    }
    check(image, invalid);
  } else {
    check(bytes.subarray(0, 3).toString('hex') === 'ffd8ff' && bytes.readUInt16BE(bytes.length - 2) === 0xffd9, invalid);
  }
}

// Include content in synchronous admission, then revalidate queued inputs.
export function referenceInputs(value) {
  try {
    check(process.platform === 'win32' && Array.isArray(value) && value.length >= 1 && value.length <= 3, invalid);
    const paths = Array.from(value, localPath);
    check(paths.every(p => /\.(png|jpe?g)$/i.test(p)) &&
      new Set(paths.map(p => p.toLowerCase())).size === paths.length, invalid);
    windows([...paths, localPath(tmpdir())]);
    return paths.map(path => {
      const data = read(path);
      validateContainer(path, data);
      return { path, hash: sha(data) };
    });
  } catch { check(false, invalid); }
}

export function stageReferences(inputs) {
  let dir;
  const paths = [];
  function dispose() {
    for (const path of paths) {
      try { unlinkSync(path); } catch (e) { if (e.code !== 'ENOENT') process.stderr.write('Reference cleanup failed\n'); }
    }
    if (dir) try { rmdirSync(dir); } catch { process.stderr.write('Reference directory cleanup failed\n'); }
  }
  try {
    plainDirectory(tmpdir());
    dir = mkdtempSync(join(tmpdir(), 'gws-'));
    const items = inputs.map(item => {
      const destination = join(dir, randomUUID() + '.png');
      paths.push(destination);
      return { ...item, destination };
    });
    windows([dir, ...inputs.map(i => i.path)], items);
    const references = paths.map(path => {
      const data = read(path, 68);
      return { path, name: basename(path), bytes: data.length, hash: sha(data) };
    });
    return { references, dispose };
  } catch {
    dispose();
    check(false, invalid);
  }
}

export function uploadPaths(references) {
  return references.map(({ path, hash, name, bytes }) => {
    const data = read(path, 68);
    check(basename(path) === name && data.length === bytes && sha(data) === hash, 'REFERENCE_CHANGED');
    return path;
  });
}
