import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';

const DEFAULT_NOTES_DIR = join(homedir(), 'GeminiWebAssets', 'notes');
const RESPONSE_HEADING = '\n## Gemini Web 输出内容\n\n';
const AUDIO_FTYP_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B ']);

export function detectMediaFormat(input, hintMime = '') {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (bytes.length < 4) return null;
  const hint = String(hintMime || '').trim().toLowerCase();

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { ext: 'png', mime: 'image/png', kind: 'image' };
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg', kind: 'image' };
  }
  // RIFF container: WEBP or WAVE
  if (bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    const fourcc = bytes.subarray(8, 12).toString('ascii');
    if (fourcc === 'WEBP') return { ext: 'webp', mime: 'image/webp', kind: 'image' };
    if (fourcc === 'WAVE') return { ext: 'wav', mime: 'audio/wav', kind: 'audio' };
    return null;
  }
  // WebM / Matroska: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return hint.startsWith('audio/')
      ? { ext: 'webm', mime: 'audio/webm', kind: 'audio' }
      : { ext: 'webm', mime: 'video/webm', kind: 'video' };
  }
  // ISO BMFF (MP4 / M4A): offset 4..8 === 'ftyp'
  if (bytes.length >= 12 &&
      bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const majorBrand = bytes.subarray(8, 12).toString('ascii');
    const boxSize = Math.min(bytes.length, Math.max(12, Math.min(64, bytes.readUInt32BE(0) || 12)));
    const compatBrands = [];
    for (let off = 16; off + 4 <= boxSize; off += 4) {
      compatBrands.push(bytes.subarray(off, off + 4).toString('ascii'));
    }
    const isAudioBrand = AUDIO_FTYP_BRANDS.has(majorBrand) ||
      (!hint.startsWith('video/') && compatBrands.some(b => AUDIO_FTYP_BRANDS.has(b)));
    if (hint.startsWith('audio/') || isAudioBrand) {
      return { ext: 'm4a', mime: 'audio/mp4', kind: 'audio' };
    }
    return { ext: 'mp4', mime: 'video/mp4', kind: 'video' };
  }
  // MP3 with ID3v2 tag: 49 44 33 ('ID3')
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return { ext: 'mp3', mime: 'audio/mpeg', kind: 'audio' };
  }
  // MP3 raw MPEG audio frame sync: FF FB / FF F3 / FF F2 / FF E3
  if (bytes[0] === 0xff && (bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2 || bytes[1] === 0xe3) &&
      (bytes[2] & 0xf0) !== 0xf0 && (bytes[2] & 0x0c) !== 0x0c) {
    return { ext: 'mp3', mime: 'audio/mpeg', kind: 'audio' };
  }
  // OGG: 4F 67 67 53 ('OggS')
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return { ext: 'ogg', mime: 'audio/ogg', kind: 'audio' };
  }
  // FLAC: 66 4C 61 43 ('fLaC')
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    return { ext: 'flac', mime: 'audio/flac', kind: 'audio' };
  }
  return null;
}

export function buildMediaReceipt(filePath, bytes, format) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  return {
    path: filePath,
    kind: format.kind,
    mime: format.mime,
    ext: format.ext,
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

export function todayStr() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

const singleLine = (value, max = 160) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);

export function slugifyTopic(topic) {
  return singleLine(topic).replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-|-$/g, '').slice(0, 44) || 'gemini';
}

function isInside(root, path) {
  const location = relative(root, path);
  return location !== '..' && !location.startsWith(`..${sep}`) && !isAbsolute(location);
}

function knowledgeDirectory(cfg) {
  const kb = cfg.knowledgeBase;
  if (!kb?.enabled) return null;
  if (!kb.root || !existsSync(kb.root) || !statSync(kb.root).isDirectory()) {
    throw new Error('知识库根目录不存在或不可用');
  }
  const root = realpathSync(kb.root);
  const subdir = kb.notesSubdir || 'docs/knowledge/gemini-web';
  const dir = resolve(root, subdir);
  if (isAbsolute(subdir) || win32.isAbsolute(subdir) || !isInside(root, dir)) {
    throw new Error('知识库归档子目录须位于配置的根目录内');
  }
  let existing = dir;
  while (!existsSync(existing)) existing = dirname(existing);
  if (!isInside(root, realpathSync(existing))) {
    throw new Error('知识库归档子目录指向根目录外');
  }
  return dir;
}

const localDirectory = (cfg) => resolve(cfg.localNotesDir || DEFAULT_NOTES_DIR);

export function resolveNotesDir(cfg) {
  try {
    return knowledgeDirectory(cfg) || localDirectory(cfg);
  } catch {
    return localDirectory(cfg);
  }
}

export function saveMarkdownNote(cfg, {
  title, project, taskType, url, model, tool, prompt, responseText, mediaFiles = [], mediaAssets = [], contextMeta, complete, scope, turnId,
}) {
  const date = todayStr();
  const name = singleLine(title || prompt) || 'Gemini';
  const projectName = singleLine(project, 260);
  const scopeMetadata = scope ? { scopeGoal: singleLine(scope.goal, 512), strictScope: scope.strict ?? true } : {};
  const metadata = JSON.stringify({
    title: name, project: projectName, taskType, url, date, complete, ...scopeMetadata, responseChars: responseText.length,
  }).replace(/[<>]/g, (character) => character === '<' ? '\\u003c' : '\\u003e');
  const lines = [
    `# ${name}`, `<!-- gemini-web-studio ${metadata} -->`, '',
    `- **日期**：${date}`,
    `- **任务类型**：${taskType || '问答/调研'}`,
    `- **来源网页**：<${url}>`,
    `- **使用模型**：${singleLine(model) || 'unknown'}`,
  ];
  if (tool) lines.push(`- **启用工具**：${singleLine(tool)}`);
  if (projectName) lines.push(`- **项目**：${projectName}`);
  if (scope) {
    if (scopeMetadata.scopeGoal) lines.push(`- **范围目标**：${scopeMetadata.scopeGoal}`);
    lines.push(`- **严格范围**：${scopeMetadata.strictScope ? '是' : '否'}`);
  }
  if (!complete) lines.push('- **回复状态**：归档时回复尚未完整生成。');
  for (const file of [...(contextMeta?.filesAttached || []), ...(contextMeta?.uploadedFiles || [])]) {
    lines.push(`- **材料**：${singleLine(file, 512)}`);
  }
  const assetsByPath = new Map(
    (Array.isArray(mediaAssets) ? mediaAssets : [])
      .filter((item) => item && typeof item.path === 'string')
      .map((item) => [item.path, item]),
  );
  const renderedPaths = new Set();
  for (const entry of mediaFiles) {
    const filePath = typeof entry === 'string' ? entry : entry?.path;
    if (!filePath) continue;
    renderedPaths.add(filePath);
    const meta = typeof entry === 'object' && entry ? entry : assetsByPath.get(filePath);
    if (meta && meta.mime && Number.isFinite(meta.bytes) && meta.sha256) {
      lines.push(`- **素材**：${singleLine(filePath, 512)}（类型：${singleLine(meta.kind || 'media', 32)}，MIME：${singleLine(meta.mime, 64)}，大小：${meta.bytes} bytes，SHA-256：${singleLine(meta.sha256, 64)}）`);
    } else {
      lines.push(`- **素材**：${singleLine(filePath, 512)}`);
    }
  }
  for (const meta of assetsByPath.values()) {
    if (renderedPaths.has(meta.path)) continue;
    lines.push(`- **素材**：${singleLine(meta.path, 512)}（类型：${singleLine(meta.kind || 'media', 32)}，MIME：${singleLine(meta.mime, 64)}，大小：${meta.bytes} bytes，SHA-256：${singleLine(meta.sha256, 64)}）`);
  }
  if (contextMeta?.gitDiffChars) lines.push(`- **Git diff**：${contextMeta.gitDiffChars} 字符`);
  const content = `${lines.join('\n')}\n\n## 提示词\n\n${prompt}\n${RESPONSE_HEADING}${responseText}\n`;
  if (turnId !== undefined && !/^[a-f0-9]{64}$/.test(turnId)) throw new Error('Invalid desktop turn');
  const filename = turnId ? `desktop-${turnId}.md` : `${date}-${slugifyTopic(name)}-${randomUUID().slice(0, 12)}.md`;

  let reused = false;
  function writeNote(dir) {
    mkdirSync(dir, { recursive: true });
    const notePath = join(dir, filename);
    const tempPath = `${notePath}.${randomUUID()}.tmp`;
    function verifyExisting() {
      try {
        const file = lstatSync(notePath);
        if (file.isFile() && file.nlink === 1) {
          const note = parseNote(notePath, [realpathSync(dir)]);
          if (note.complete && note.url === url && note.body === responseText) {
            reused = true;
            return notePath;
          }
        }
      } catch { /* A damaged or unreadable note must not produce a second copy. */ }
      throw Object.assign(new Error('Archive conflict'), { code: 'ARCHIVE_CONFLICT' });
    }
    if (turnId && existsSync(notePath)) return verifyExisting();
    try {
      writeFileSync(tempPath, content, { encoding: 'utf8', flag: 'wx' });
      if (turnId) {
        // Publish a complete file without clobbering a concurrent read or a user edit.
        try { linkSync(tempPath, notePath); }
        catch (error) {
          if (error.code === 'EEXIST') return verifyExisting();
          throw error;
        }
      } else renameSync(tempPath, notePath);
    } finally {
      rmSync(tempPath, { force: true });
    }
    return notePath;
  }

  let fallbackReason;
  try {
    const dir = knowledgeDirectory(cfg);
    if (turnId && dir && !existsSync(join(dir, filename)) && existsSync(join(localDirectory(cfg), filename))) {
      return { notePath: writeNote(localDirectory(cfg)), destination: 'local', reused: true };
    }
    if (dir) return { notePath: writeNote(dir), destination: 'knowledgeBase', ...(reused && { reused }) };
  } catch (error) {
    if (error.code === 'ARCHIVE_CONFLICT') throw error;
    fallbackReason = error.code || error.message;
  }
  return { notePath: writeNote(localDirectory(cfg)), destination: 'local', fallbackReason, ...(reused && { reused }) };
}

function archiveRoots(cfg) {
  return [...new Set([resolveNotesDir(cfg), localDirectory(cfg)]
    .flatMap((dir) => {
      try {
        return statSync(dir).isDirectory() ? [realpathSync(dir)] : [];
      } catch {
        return [];
      }
    }))];
}

function parseNote(path, roots) {
  const fullPath = realpathSync(path);
  if (extname(fullPath).toLowerCase() !== '.md' || !roots.includes(dirname(fullPath)) ||
      !statSync(fullPath).isFile()) {
    throw new Error('文件须为配置归档目录下的 Gemini Markdown 笔记');
  }
  const content = readFileSync(fullPath, 'utf8');
  const metadata = content.split('\n', 2)[1]?.match(/^<!-- gemini-web-studio (\{.*\}) -->$/);
  if (metadata) {
    const { responseChars, ...details } = JSON.parse(metadata[1]);
    const start = content.length - responseChars - 1;
    if (!Number.isSafeInteger(responseChars) || start < RESPONSE_HEADING.length ||
        content.slice(start - RESPONSE_HEADING.length, start) !== RESPONSE_HEADING || !content.endsWith('\n')) {
      throw new Error('Gemini 归档正文长度与记录不符');
    }
    return { ...details, notePath: fullPath, body: content.slice(start, -1) };
  }

  // Older plugin versions wrote Markdown headers before the response without machine metadata.
  const legacy = content.replace(/\r\n/g, '\n');
  const offset = legacy.indexOf(RESPONSE_HEADING);
  if (offset < 0 || !legacy.startsWith('# ') || !legacy.includes('\n## 提示词\n') ||
      !legacy.slice(0, offset).includes('- **来源网页**：')) {
    throw new Error('未找到 Gemini Markdown 归档正文');
  }
  const header = legacy.slice(0, legacy.indexOf('\n## 提示词\n'));
  const field = (key) => header.split('\n').find((line) => line.startsWith(`- **${key}**：`))?.split('**：')[1];
  return {
    title: singleLine(header.split('\n')[0].slice(2)),
    notePath: fullPath, url: field('来源网页')?.replace(/^`|`$/g, ''),
    date: field('日期'), taskType: field('任务类型'),
    complete: !header.includes('归档时回复尚未完整生成'),
    body: legacy.slice(offset + RESPONSE_HEADING.length).trimEnd(),
  };
}

export function noteSections(body) {
  const sections = [];
  let start = 0;
  let title = '开头';
  let level = 0;
  let offset = 0;
  let fence = null;
  for (const rawLine of body.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const boundary = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    const heading = !fence && line.match(/^ {0,3}(#{1,6})[ \t]+(.+)$/);
    if (boundary) {
      const [, marker, rest] = boundary;
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && !rest.trim()) fence = null;
    } else if (heading) {
      if (offset > start && body.slice(start, offset).trim()) sections.push({ title, level, start, end: offset });
      title = singleLine(heading[2].replace(/[ \t]+#+[ \t]*$/, ''));
      level = heading[1].length;
      start = offset;
    }
    offset += rawLine.length + 1;
  }
  sections.push({ title: sections.length || level ? title : '正文', level, start, end: body.length });
  return sections.map(({ title, level, start, end }, index) => ({
    id: index + 1, title, level, start, end, chars: end - start,
  }));
}

export function readArchiveNote(cfg, { notePath, section, offset = 0, maxChars = 2400 } = {}) {
  if (typeof notePath !== 'string' || !isAbsolute(notePath)) throw new Error('请传入回执中的笔记绝对路径');
  const { body, ...note } = parseNote(notePath, archiveRoots(cfg));
  const sections = noteSections(body);
  if (!Number.isInteger(offset) || offset < 0) throw new Error('分页偏移量无效');
  if (section === undefined) {
    const end = Math.min(offset + 24, sections.length);
    return {
      ok: true, ...note, responseLength: body.length, sectionCount: sections.length,
      sections: sections.slice(offset, end).map(({ id, title, level, chars }) => ({ id, title, level, chars })),
      nextOffset: end < sections.length ? end : null,
    };
  }
  const selected = sections[section - 1];
  if (!Number.isInteger(section) || !selected) throw new Error('章节编号不存在，请先读取章节目录');
  if (offset > selected.chars) throw new Error('章节偏移量无效');
  if (!Number.isInteger(maxChars) || maxChars < 2 || maxChars > 6000) throw new Error('maxChars 须为 2 到 6000');
  let end = Math.min(selected.end, selected.start + offset + maxChars);
  if (end < selected.end && /[\uDC00-\uDFFF]/.test(body[end])) {
    end -= 1;
  }
  return {
    ok: true, notePath: note.notePath, complete: note.complete,
    section: selected.id, title: selected.title, offset,
    text: body.slice(selected.start + offset, end),
    nextOffset: end < selected.end ? end - selected.start : null,
  };
}

export function searchArchiveNotes(cfg, { query = '', project = '', limit = 6 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('limit 须为 1 到 20');
  const terms = singleLine(query, 400).toLowerCase().split(' ').filter(Boolean);
  const projectFilter = singleLine(project, 260).toLowerCase();
  const roots = archiveRoots(cfg);
  const files = roots.flatMap((root) => readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === '.md')
    .map((entry) => {
      const path = join(root, entry.name);
      try {
        return { path, mtime: statSync(path).mtimeMs };
      } catch {
        return null;
      }
    })).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
  const notes = [];
  for (const { path } of files) {
    let parsed;
    try {
      parsed = parseNote(path, roots);
    } catch {
      continue;
    }
    const { body, ...note } = parsed;
    if (projectFilter && !(note.project || '').toLowerCase().includes(projectFilter)) continue;
    const content = `${note.title}\n${note.project || ''}\n${body}`.toLowerCase();
    if (!terms.every((term) => content.includes(term))) continue;
    notes.push(note);
    if (notes.length === limit) break;
  }
  return { ok: true, notes };
}
