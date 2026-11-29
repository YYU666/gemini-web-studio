import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';

const INLINE_INPUT_LIMIT = 12000;
const AUTO_ATTACHMENT_THRESHOLD = 4000;
const DEFAULT_CONTEXT_BUDGET = 1500000;
const DEFAULT_DIFF_BUDGET = 1200000;

class ContextError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function textBudget(value, fallback, maximum) {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw new Error(`字符预算须为 1 至 ${maximum} 的整数`);
  }
  return limit;
}

function codeBlock(text, language) {
  const markers = text.match(/^ {0,3}~{3,}/gm) || [];
  const size = markers.reduce((longest, marker) => Math.max(longest, marker.trimStart().length + 1), 3);
  const fence = '~'.repeat(size);
  return `${fence}${language}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}`;
}

export function buildPromptWithContext({
  prompt,
  contextFiles = [],
  attachFiles = [],
  gitDiff,
  maxContextChars,
  contextMode = 'auto',
  fileThresholdChars = AUTO_ATTACHMENT_THRESHOLD,
} = {}) {
  const task = String(prompt || '').trim();
  const budget = textBudget(maxContextChars, DEFAULT_CONTEXT_BUDGET, 2000000);
  const sections = [];
  const filesAttached = [];
  let used = task.length;
  let gitDiffChars = 0;
  let gitStatSummary = '';
  const warnings = [];

  function outOfBudget(source, chars, limit = budget) {
    throw new ContextError(
      'CONTEXT_BUDGET_EXCEEDED',
      '材料超出字符预算，未发送。请按文件或 gitDiff.paths 缩小范围后分批发送，或在允许范围内调整字符预算。',
      { source, requiredCharsAtLeast: chars, limit },
    );
  }

  function unavailable(source, reason) {
    throw new ContextError('CONTEXT_UNAVAILABLE', '无法准备全部材料，未发送。', { source, reason });
  }

  function append(label, text, language) {
    const block = `### ${label}\n\n${codeBlock(text, language)}`;
    used += block.length + 2;
    if (used > budget) outOfBudget(label, used);
    sections.push(block);
  }

  if (used > budget) outOfBudget('prompt', used);
  const files = new Set([...contextFiles, ...attachFiles].map((file) => resolve(file)));
  for (const path of files) {
    let buffer;
    try {
      const info = statSync(path);
      if (!info.isFile()) unavailable(path, '路径不是常规文件');
      if (info.size > (budget - used) * 3) {
        outOfBudget(path, used + Math.ceil(info.size / 3));
      }
      buffer = readFileSync(path);
    } catch (error) {
      if (error instanceof ContextError) throw error;
      unavailable(path, error.code || error.message);
    }
    if (buffer.includes(0)) unavailable(path, '上下文文件须为 UTF-8 文本，原始附件请用 uploadFiles');
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
    } catch {
      unavailable(path, '无法解码为 UTF-8，原始附件请用 uploadFiles');
    }
    const language = extname(path).slice(1).toLowerCase().replace(/[^a-z0-9_+-]/g, '');
    append(`文件 ${path.replace(/[\r\n]/g, ' ')}`, text, language);
    filesAttached.push(path);
  }

  if (gitDiff) {
    const cwd = String(gitDiff.cwd || '').trim();
    if (!cwd) unavailable('gitDiff', '请提供 Git 仓库路径。');
    const range = String(gitDiff.range || '').trim();
    if (range.startsWith('-')) throw new Error('非法的 gitDiff.range 参数');
    const paths = (gitDiff.paths || []).map((path) => String(path).trim()).filter(Boolean);
    if (paths.some((path) => path.startsWith('-'))) throw new Error('非法的 gitDiff.paths 参数');
    const diffLimit = textBudget(gitDiff.maxChars, DEFAULT_DIFF_BUDGET, 2000000);
    const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
    if (gitDiff.staged) args.push('--cached');
    else if (range) args.push(range);
    const tail = ['--', ...paths];
    const readDiff = (options, maxBuffer) => execFileSync('git', [...args, ...options, ...tail], {
      cwd, encoding: 'utf8', maxBuffer, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let diff;
    try {
      diff = readDiff([], Math.min(diffLimit, budget - used) * 3 + 65536);
    } catch (error) {
      if (error.code === 'ENOBUFS') outOfBudget('gitDiff', Math.min(diffLimit, budget - used) + 1, Math.min(diffLimit, budget - used));
      unavailable('gitDiff', `git diff 失败 (${error.code || error.status || 'unknown'})`);
    }
    if (diff.length > diffLimit) outOfBudget('gitDiff', diff.length, diffLimit);
    if (diff.length) {
      if (gitDiff.stat !== false) {
        try {
          gitStatSummary = readDiff(['--stat'], 1024 * 1024).trim();
        } catch {
          warnings.push('git diff --stat 概览不可用，正文 diff 仍完整。');
        }
      }
      append(`Git diff (${gitDiff.staged ? 'staged' : range || 'working tree'})`, diff, 'diff');
      gitDiffChars = diff.length;
    } else if (!sections.length) {
      unavailable('gitDiff', '选定范围无 Git diff。未跟踪文件可以通过 contextFiles 附带。');
    } else {
      warnings.push('选定范围无 Git diff，附带其他指定材料。');
    }
  }

  const materials = sections.join('\n\n');
  const inlinePrompt = materials ? `${task}\n\n## 参考材料\n\n${materials}` : task;
  if (contextMode === 'inline' && inlinePrompt.length > INLINE_INPUT_LIMIT) {
    throw new ContextError(
      'INLINE_LIMIT_EXCEEDED', '内联消息超过 12,000 字符，未发送。请使用 auto 或 file 模式。',
      { requiredCharsAtLeast: inlinePrompt.length, limit: INLINE_INPUT_LIMIT },
    );
  }

  let fullPrompt = inlinePrompt;
  let contextBundleMarkdown = null;
  const useAttachment = contextMode !== 'inline' &&
    (contextMode === 'file' || sections.length > 0 || inlinePrompt.length > Math.min(fileThresholdChars, INLINE_INPUT_LIMIT));
  if (useAttachment) {
    const taskInAttachment = !sections.length || task.length > AUTO_ATTACHMENT_THRESHOLD;
    const heading = '# Gemini Web 上下文附件\n\n';
    const materialSection = materials ? `## 参考材料\n\n${materials}\n` : '';
    contextBundleMarkdown = `${heading}${taskInAttachment ? `## 任务\n\n${task}\n\n` : ''}${materialSection}`;
    fullPrompt = taskInAttachment
      ? '请执行 Markdown 附件中「任务」一节的要求；将「参考材料」作为任务资料。'
      : `${task}\n\n请按上述任务使用 Markdown 附件中的参考材料。`;
  }

  return {
    fullPrompt,
    inlinePrompt,
    contextBundleMarkdown,
    contextMeta: {
      deliveryMode: useAttachment ? 'file' : 'inline',
      filesAttached,
      gitDiffChars,
      gitStatSummary,
      contextBundleChars: contextBundleMarkdown?.length || 0,
      totalPromptChars: fullPrompt.length,
      truncated: false,
      warnings,
    },
  };
}
