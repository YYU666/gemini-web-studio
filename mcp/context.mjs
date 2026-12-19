import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { extname, posix, resolve } from 'node:path';

const INLINE_INPUT_LIMIT = 12000;
const AUTO_ATTACHMENT_THRESHOLD = 4000;
const DEFAULT_CONTEXT_BUDGET = 1500000;
const DEFAULT_DIFF_BUDGET = 1200000;
const REVIEW_OUTPUT_GUIDANCE = '请按章节给出完整评审。覆盖指定范围内所有有证据的重要发现，注明位置、影响和修复建议。若没有发现，说明已核查的范围和仍未验证的部分。修复建议须直接对应本次发现，不提出未请求的重构、顺手优化或远期架构改造。';
const TARGET_MATERIALS = '评审目标材料（Target，允许提出修改建议）';
const REFERENCE_MATERIALS = '只读背景材料（Reference Only，仅作理解上下文，严禁对其提修改建议）';
const BOT_BRIEF_GUIDANCE = [
  '请用以下六个固定二级标题组织完整分析。范围内有证据的发现均应记录。路径使用反引号，使用绝对路径或任务目录下的相对路径。',
  '## 结论（Verdict）\n首行用 VERDICT: PASS | FIX_REQUIRED | BLOCKED | INFO 中的一个值，随后写一句话总结，仅基于范围内证据。',
  '## 范围内发现（In-Scope Findings）\n每条格式为 - [P0|P1|P2] `path:line` 描述 — 影响 — 修复建议；无则写无。',
  '## 可执行动作（Actionable Items）\n以项目符号列出对应范围内发现的动作，注明相关文件路径；无则写无。',
  '## 已核查范围与未验证项\n注明已核查的目标路径与尚未验证的事项。',
  '## 长期记忆候选（Memory Candidates）\n以项目符号列出可核实的长期事实、决策或红线，可用 [主题] 标记；无则写无。',
  '## 越界观察（Out-of-Scope）\n可记录越界观察以供追溯，不影响 Verdict，不作为可执行动作。',
].join('\n\n');
const OUTPUT_LIMIT_PATTERNS = [
  /(?:^|[，,；;。.!?！？\n]|限[于於]|不超[过過]|最多|至多|控制在|少[于於]|[仅僅只](?:写|寫|列|给|給|输出|輸出))\s*(?:\d+|[一二两兩三四五六七八九十百千万萬]+)\s*(?:(?:个|個)?(?:字(?:符)?|词|詞)(?:[以之]?[内內])?|[条條点點](?:发现|發現|问题|問題|建[议議])?)(?=\s*(?:[。，,；;.!?！？：:\n]|$))/mu,
  /在\s*\d+\s*(?:字(?:符)?|词|詞)[以之]?[内內]\s*(?:回复|回覆|回答|作答|完成|[说說]明)/u,
  /(?:^|[,;.!?\n]|\b(?:write|answer|respond|list|report|keep (?:the )?(?:answer|review|response)))\s*(?:at most|up to|no more than|under|within|only|limit (?:the (?:answer|review|response) )?to)\s+\d+\s+(?:words?|characters?|findings?|items?|points?)\b/imu,
];

export class ContextError extends Error {
  constructor(status, message, details) {
    super(message);
    this.name = 'ContextError';
    this.status = status;
    this.details = details;
  }
}

const SAFE_ENV_PLACEHOLDERS = new Set([
  '',
  'none',
  'null',
  'nil',
  'true',
  'false',
  'yes',
  'no',
  'n/a',
  'na',
  'unset',
  'empty',
  'redacted',
  '<redacted>',
  '[redacted]',
  '***',
  '...',
  'changeme',
  'change_me',
  'replace_me',
  'placeholder',
  'example',
  'dummy',
]);

const SAFE_PLACEHOLDER_PREFIXES = [
  '<redacted',
  '[redacted',
  'redacted',
  'your_',
  'your-',
  'replace_',
  'change_me',
  'placeholder',
  'example_',
  'dummy_',
  '${',
  '{{',
  '<your',
  '***',
];

const SAFE_NON_SECRET_ENV_KEYS = new Set([
  'max_tokens',
  'token_count',
  'token_limit',
  'token_budget',
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'num_tokens',
  'has_secrets',
]);

const RE_OPENAI_KEY = /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g;
const RE_GOOGLE_API_KEY = /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{10,}\b/g;
const RE_GITHUB_PAT = /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g;
const RE_BEARER_TOKEN = /(?:Authorization\s*:\s*)?Bearer\s+([A-Za-z0-9._~+/-]{16,}=*)/gi;
const RE_PEM_PRIVATE_KEY_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const RE_WEBHOOK_SECRET = /(?<![A-Za-z0-9_-])whsec_[A-Za-z0-9+/=_-]{12,}\b/g;
const RE_ENV_SENSITIVE_ASSIGN = /(^|[\s;,])(?:export\s+)?([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|ACCESS_KEY|PRIVATE_KEY|CLIENT_SECRET)[A-Z0-9_]*)(\s*=\s*)(['"]?)([^\s'"#;,]+)\4/gim;

function isSafePlaceholder(val) {
  const cleaned = String(val ?? '').trim().replace(/^['"]+|['"]+$/g, '').toLowerCase();
  if (SAFE_ENV_PLACEHOLDERS.has(cleaned)) return true;
  if (SAFE_PLACEHOLDER_PREFIXES.some((prefix) => cleaned.startsWith(prefix))) return true;
  if (/^<[a-z0-9_.-]{1,64}>$/.test(cleaned)) return true;
  if (/^\[[a-z0-9_.-]{1,64}\]$/.test(cleaned)) return true;
  if (/^sk-(?:proj-|svcacct-|live-|test-)?(?:placeholder|example|dummy|your[-_]|redacted)/i.test(cleaned)) return true;
  if (cleaned.startsWith('$') && cleaned.length <= 64 && /^\$[a-z0-9_{}]+$/.test(cleaned)) return true;
  if (cleaned.length > 0 && /^[*x.-]+$/.test(cleaned)) return true;
  return false;
}

const SAFE_CODE_KEYWORDS = new Set([
  'new',
  'await',
  'typeof',
  'void',
  'async',
  'function',
  'class',
  'undefined',
  'this',
  'super',
  'return',
  'yield',
]);

function isUnquotedCodeExpression(val, text, matchStart, matchEnd) {
  const low = val.toLowerCase();
  if (SAFE_CODE_KEYWORDS.has(low)) return true;
  if (/^[A-Za-z_$][\w$.]*[?]?\.?[(\[]/.test(val)) return true;
  if (/^\/.+\/[a-z]*;?$/i.test(val) || val.startsWith('/(?')) return true;
  if (/^(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|this\.|self\.|args\.|cfg\.|config\.)/i.test(val)) return true;
  const lineStart = text.lastIndexOf('\n', matchStart) + 1;
  const lineEndIdx = text.indexOf('\n', matchEnd);
  const linePrefix = text.slice(lineStart, matchStart);
  const lineSuffix = text.slice(matchEnd, lineEndIdx < 0 ? text.length : lineEndIdx);
  if (/(?:^|\s)(?:const|let|var)\s*$/i.test(linePrefix) && /^\s*(?:\|\||&&|\?\?|\?|\+|\.|\[|\()/.test(lineSuffix)) {
    return true;
  }
  return false;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function scanOutboundSecrets(text, source = 'prompt') {
  if (typeof text !== 'string' || !text) return [];
  const findings = [];

  for (const m of text.matchAll(RE_OPENAI_KEY)) {
    const raw = m[0];
    const suffix = raw.replace(/^sk-(?:proj-|svcacct-|live-|test-)?/, '');
    if (isSafePlaceholder(raw) || isSafePlaceholder(suffix)) continue;
    findings.push({
      rule: 'openai_api_key',
      source,
      maskedPreview: 'sk-***',
      lineNumber: lineNumberAt(text, m.index ?? 0),
    });
  }

  for (const m of text.matchAll(RE_GOOGLE_API_KEY)) {
    const suffix = m[0].slice(4);
    if (isSafePlaceholder(suffix)) continue;
    findings.push({
      rule: 'google_api_key',
      source,
      maskedPreview: 'AIza***',
      lineNumber: lineNumberAt(text, m.index ?? 0),
    });
  }

  for (const m of text.matchAll(RE_GITHUB_PAT)) {
    const raw = m[0];
    const prefix = raw.startsWith('github_pat_') ? 'github_pat_' : raw.slice(0, 4);
    const suffix = raw.slice(prefix.length);
    if (isSafePlaceholder(suffix)) continue;
    findings.push({
      rule: 'github_pat',
      source,
      maskedPreview: `${prefix}***`,
      lineNumber: lineNumberAt(text, m.index ?? 0),
    });
  }

  for (const m of text.matchAll(RE_BEARER_TOKEN)) {
    const tokenVal = m[1];
    if (isSafePlaceholder(tokenVal)) continue;
    findings.push({
      rule: 'bearer_token',
      source,
      maskedPreview: 'Bearer <REDACTED>',
      lineNumber: lineNumberAt(text, m.index ?? 0),
    });
  }

  for (const m of text.matchAll(RE_PEM_PRIVATE_KEY_HEADER)) {
    findings.push({
      rule: 'pem_private_key',
      source,
      maskedPreview: '-----BEGIN ...PRIVATE KEY-----',
      lineNumber: lineNumberAt(text, m.index ?? 0),
    });
  }

  for (const m of text.matchAll(RE_WEBHOOK_SECRET)) {
    const suffix = m[0].slice(6);
    if (isSafePlaceholder(suffix)) continue;
    findings.push({
      rule: 'webhook_secret',
      source,
      maskedPreview: 'whsec_***',
      lineNumber: lineNumberAt(text, m.index ?? 0),
    });
  }

  for (const m of text.matchAll(RE_ENV_SENSITIVE_ASSIGN)) {
    const keyName = m[2];
    const quote = m[4];
    const val = m[5];
    if (SAFE_NON_SECRET_ENV_KEYS.has(keyName.toLowerCase())) continue;
    const keyPos = (m.index ?? 0) + (m[1]?.length || 0);
    if (!quote && isUnquotedCodeExpression(val, text, keyPos, (m.index ?? 0) + m[0].length)) continue;
    if (val.length >= 3 && !isSafePlaceholder(val)) {
      findings.push({
        rule: 'env_sensitive_assignment',
        source,
        maskedPreview: `${keyName}=<REDACTED>`,
        lineNumber: lineNumberAt(text, keyPos),
      });
    }
  }

  findings.sort((a, b) => (a.lineNumber - b.lineNumber) || a.rule.localeCompare(b.rule));
  return findings;
}

export function assertNoOutboundSecrets(text, source = 'prompt') {
  const findings = scanOutboundSecrets(text, source);
  if (findings.length > 0) {
    const details = findings
      .map((f) => `${f.rule}@${f.source}:${f.lineNumber}(${f.maskedPreview})`)
      .join(', ');
    throw new ContextError(
      'SECRET_LEAK_BLOCKED',
      `检测到疑似敏感凭据，已阻止发送（${findings.length} 处）：${details}。请脱敏后重试。`,
      { submitted: false, findings },
    );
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

export function canonicalScopePath(path, root = process.cwd()) {
  const slashes = (value) => value.replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\/(?=[a-z]:\/)/i, '');
  const base = slashes(root);
  const source = slashes(path);
  const absolute = /^(?:[a-z]:\/|\/)/i;
  const windows = process.platform === 'win32' || /^(?:[a-z]:\/|\/\/)/i.test(base) ||
    /^(?:[a-z]:\/|\/\/)/i.test(source);
  const qualified = windows && source.startsWith('/') && !source.startsWith('//') && /^[a-z]:/i.test(base)
    ? base.slice(0, 2) + source
    : absolute.test(source) ? source : `${base}/${source}`;
  const volume = qualified.match(/^(?:[a-z]:|\/\/[^/]+\/[^/]+)(?=\/|$)/i)?.[0] || '';
  const tail = qualified.slice(volume.length);
  const segments = windows ? tail.split('/').map((part) => /^\.{1,2}$/.test(part) ? part : part.split(':', 1)[0].replace(/[. ]+$/, '')).join('/') : tail;
  const normalized = volume + posix.normalize('/' + segments).replace(/\/$/, '');
  return windows ? normalized.toLowerCase() : normalized;
}

function scopeList(value, name, { paths = false } = {}) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || paths && (!item.trim() || /[\r\n\0]/.test(item)))) {
    throw new Error(`scope.${name} 必须是有效的字符串列表`);
  }
  return [...new Set(value.map((item) => paths ? item.trim() : item.replace(/\s+/g, ' ').trim()).filter(Boolean))];
}

function gitDiffPaths(value = []) {
  if (!Array.isArray(value) || value.some((path) => typeof path !== 'string' || /[\r\n\0]/.test(path))) {
    throw new Error('非法的 gitDiff.paths 参数，须为路径字符串列表');
  }
  return value.map((path) => path.trim()).filter(Boolean);
}

function allowedPathKey(path, root) {
  const key = canonicalScopePath(path, root);
  const windowsRoot = process.platform === 'win32' || /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(root || process.cwd());
  if (windowsRoot && (!key || /^[a-z]:(?![\\/])/i.test(path))) return null;
  return /^(?:[a-z]:|\/\/[^/]+\/[^/]+)$/i.test(key) ? null : key;
}

export function normalizeScope(scope, { gitDiff, contextFiles = [], attachFiles = [] } = {}) {
  if (scope === undefined) return undefined;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw new Error('scope 必须是对象');
  if (scope.goal !== undefined && typeof scope.goal !== 'string') throw new Error('scope.goal 必须是字符串');
  if (scope.strict !== undefined && typeof scope.strict !== 'boolean') throw new Error('scope.strict 必须是布尔值');
  const cwd = gitDiff?.cwd || process.cwd();
  const root = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(cwd) ? cwd : resolve(cwd);
  const strict = scope.strict ?? true;
  const uniquePaths = (paths) => [...new Map(paths.map((path) => [canonicalScopePath(path, root), path])).values()];
  const referenceOnlyFiles = uniquePaths(scopeList(scope.referenceOnlyFiles, 'referenceOnlyFiles', { paths: true }));
  let allowedPaths = scope.allowedPaths === undefined ? undefined : uniquePaths(scopeList(scope.allowedPaths, 'allowedPaths', { paths: true }));
  const diffPaths = gitDiffPaths(gitDiff?.paths);
  if (strict && allowedPaths === undefined) {
    const targetPaths = [...contextFiles, ...attachFiles].filter((path) => !scopePathViolation({ root, referenceOnlyFiles }, path));
    const inferred = diffPaths.length ? diffPaths : targetPaths;
    if (inferred.length) allowedPaths = uniquePaths(inferred);
  }
  if (allowedPaths?.some((path) => allowedPathKey(path, root) === null)) {
    throw new Error('scope.allowedPaths 不可包含 Windows 盘根或共享根目录');
  }
  return {
    goal: scope.goal?.replace(/\s+/g, ' ').trim() || '',
    inScope: scopeList(scope.inScope, 'inScope'),
    outOfScope: scopeList(scope.outOfScope, 'outOfScope'),
    allowedPaths, referenceOnlyFiles, strict, root,
  };
}

export function scopePathViolation(scope, path) {
  if (!scope) return null;
  const candidate = canonicalScopePath(path, scope.root);
  const coveredBy = (key) => candidate === key || candidate.startsWith(`${key}/`);
  if (scope.referenceOnlyFiles?.some((file) => coveredBy(canonicalScopePath(file, scope.root)))) return 'reference_only';
  if (scope.allowedPaths !== undefined && !scope.allowedPaths.some((entry) => {
    const allowed = allowedPathKey(entry, scope.root);
    return allowed !== null && !/^[a-z]:(?![\\/])/i.test(path) && coveredBy(allowed);
  })) return 'outside_allowed_paths';
  return null;
}

export function buildScopeLockBlock(scope) {
  const list = (items, empty = '无') => items?.length ? items.map((item) => `- ${item}`).join('\n') : `- ${empty}`;
  return [
    `## 范围锁（Scope Lock）\n\n模式：${scope.strict ? '严格' : '一般'}。任务目录：${scope.root || process.cwd()}`,
    `Goal：${scope.goal || '见原始任务'}`,
    `In-Scope\n${list(scope.inScope, '见原始任务')}`,
    `Out-of-Scope\n${list(scope.outOfScope)}`,
    `Allowed Paths\n${list(scope.allowedPaths, scope.allowedPaths === undefined ? '未指定路径白名单，遵守任务范围' : '空白名单，不允许对任何路径提出修改建议')}`,
    `Reference-Only Files\n${list(scope.referenceOnlyFiles)}`,
    '仅可对范围内目标提出修改建议。只读文件优先于路径白名单，越界观察不得出现在结论、发现或可执行动作中。',
  ].join('\n\n');
}

function splitScopedDiff(diff, scope, repoRoot, unavailable) {
  if (!diff) return [];
  const boundary = diff.indexOf('\0\0');
  if (boundary < 0) unavailable('gitDiff', '无法识别 Git diff 的文件边界。');
  const records = diff.slice(0, boundary).split('\0');
  const patches = diff.slice(boundary + 2).split(/(?=^diff --git )/m);
  const groups = [];
  for (let index = 0; index < records.length;) {
    const status = records[index++];
    const pathCount = / [RC]\d+$/.test(status) ? 2 : 1;
    const paths = records.slice(index, index += pathCount);
    if (!status.startsWith(':') || paths.length !== pathCount) unavailable('gitDiff', '无法识别 Git diff 的文件。');
    groups.push(paths.some((path) => scopePathViolation(scope, resolve(repoRoot, path))));
  }
  if (groups.length !== patches.length) unavailable('gitDiff', '无法将所有 Git diff 片段分配到对应文件。');
  return [false, true].flatMap((readonly) => {
    const text = patches.filter((_, index) => groups[index] === readonly).join('');
    return text ? [{ readonly, text }] : [];
  });
}

export function buildPromptWithContext({
  prompt,
  contextFiles = [],
  attachFiles = [],
  gitDiff,
  taskType,
  scope: requestedScope,
  responseFormat = 'markdown',
  allowOutputLimits = false,
  maxContextChars,
  contextMode = 'auto',
  fileThresholdChars = AUTO_ATTACHMENT_THRESHOLD,
} = {}, { deadline } = {}) {
  const request = String(prompt || '').trim();
  assertNoOutboundSecrets(request, 'prompt');
  if (allowOutputLimits !== true && taskType !== 'media' && OUTPUT_LIMIT_PATTERNS.some((pattern) => pattern.test(request))) {
    throw new ContextError(
      'PROMPT_OUTPUT_LIMIT',
      '任务提示词疑似限制 Gemini 回复的字数或条数，未发送。请移除该限制，用 returnMode 控制回执长度。如果用户明确要求限制 Gemini 的正文，请设置 allowOutputLimits: true。',
      { submitted: false },
    );
  }
  if (!['markdown', 'bot_brief'].includes(responseFormat)) throw new Error('responseFormat 无效');
  const scope = normalizeScope(requestedScope, { gitDiff, contextFiles, attachFiles });
  if (scope) assertNoOutboundSecrets(buildScopeLockBlock(scope), 'scope');
  const task = [
    request,
    taskType === 'review' && (scope || allowOutputLimits !== true) && REVIEW_OUTPUT_GUIDANCE,
    scope && buildScopeLockBlock(scope),
    (responseFormat === 'bot_brief' || scope && taskType === 'review') && BOT_BRIEF_GUIDANCE,
  ].filter(Boolean).join('\n\n');
  const budget = textBudget(maxContextChars, DEFAULT_CONTEXT_BUDGET, 2000000);
  const sections = [];
  const referenceSections = [];
  const filesAttached = [];
  const referenceFilesAttached = [];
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

  function append(label, text, language, readonly = false) {
    const block = `### ${label}\n\n${codeBlock(text, language)}`;
    const bucket = readonly ? referenceSections : sections;
    if (!bucket.length) used += 5 + (readonly ? REFERENCE_MATERIALS : TARGET_MATERIALS).length;
    used += block.length + 2;
    if (used > budget) outOfBudget(label, used);
    bucket.push(block);
  }

  if (used > budget) outOfBudget('prompt', used);
  const files = new Map();
  for (const [paths, referenceRule] of [[contextFiles.concat(attachFiles), false], [scope?.referenceOnlyFiles || [], true]]) {
    for (const file of paths) {
      const path = resolve(scope?.root || process.cwd(), file);
      const key = canonicalScopePath(path);
      if (!referenceRule || !files.has(key)) files.set(key, { path, referenceRule });
    }
  }
  for (const { path, referenceRule } of files.values()) {
    let buffer;
    try {
      const info = statSync(path);
      if (referenceRule && info.isDirectory()) continue;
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
    assertNoOutboundSecrets(text, path);
    const language = extname(path).slice(1).toLowerCase().replace(/[^a-z0-9_+-]/g, '');
    const readonly = Boolean(scopePathViolation(scope, path));
    append(`文件 ${path.replace(/[\r\n]/g, ' ')}`, text, language, readonly);
    filesAttached.push(path);
    if (readonly) referenceFilesAttached.push(path);
  }

  if (gitDiff) {
    const cwd = String(gitDiff.cwd || '').trim();
    if (!cwd) unavailable('gitDiff', '请提供 Git 仓库路径。');
    const range = String(gitDiff.range || '').trim();
    if (range.startsWith('-')) throw new Error('非法的 gitDiff.range 参数');
    const paths = gitDiffPaths(gitDiff.paths);
    if (paths.some((path) => path.startsWith('-'))) throw new Error('非法的 gitDiff.paths 参数');
    const diffLimit = textBudget(gitDiff.maxChars, DEFAULT_DIFF_BUDGET, 2000000);
    const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
    if (gitDiff.staged) args.push('--cached');
    else if (range) args.push(range);
    const tail = ['--', ...paths];
    const readGit = (gitArgs, maxBuffer) => execFileSync('git', gitArgs, {
      cwd, encoding: 'utf8', maxBuffer, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      ...(deadline && { timeout: Math.max(1, Math.min(15000, deadline - Date.now())) }),
    });
    const readDiff = (options, maxBuffer) => readGit([...args, ...options, ...tail], maxBuffer);
    const partition = scope && (scope.allowedPaths !== undefined || scope.referenceOnlyFiles.length);
    let diff;
    try {
      diff = readDiff(partition ? ['--raw', '-z', '--patch', '--submodule=short', '--no-relative'] : [],
        Math.min(diffLimit, budget - used) * 3 + 65536);
    } catch (error) {
      if (error.code === 'ENOBUFS') outOfBudget('gitDiff', Math.min(diffLimit, budget - used) + 1, Math.min(diffLimit, budget - used));
      unavailable('gitDiff', `git diff 失败 (${error.code || error.status || 'unknown'})`);
    }
    let repoRoot = cwd;
    if (partition && diff) {
      try {
        repoRoot = readGit(['rev-parse', '--show-toplevel'], 65536).replace(/\r?\n$/, '') || cwd;
      } catch {
        // Use the requested cwd if Git cannot report the repository root.
      }
    }
    const patches = partition ? splitScopedDiff(diff, scope, repoRoot, unavailable) : [{ text: diff, readonly: false }];
    gitDiffChars = patches.reduce((chars, patch) => chars + patch.text.length, 0);
    if (gitDiffChars > diffLimit) outOfBudget('gitDiff', gitDiffChars, diffLimit);
    if (diff.length) {
      if (gitDiff.stat !== false) {
        try {
          gitStatSummary = readDiff(['--stat'], 1024 * 1024).trim();
        } catch {
          warnings.push('git diff --stat 概览不可用，正文 diff 仍完整。');
        }
      }
      for (const { text, readonly } of patches) {
        assertNoOutboundSecrets(text, 'gitDiff');
        append(`Git diff (${gitDiff.staged ? 'staged' : range || 'working tree'})`, text, 'diff', readonly);
      }
    } else if (!filesAttached.length) {
      unavailable('gitDiff', '选定范围无 Git diff。未跟踪文件可以通过 contextFiles 附带。');
    } else {
      warnings.push('选定范围无 Git diff，附带其他指定材料。');
    }
  }

  const materials = [[TARGET_MATERIALS, sections], [REFERENCE_MATERIALS, referenceSections]]
    .filter(([, bucket]) => bucket.length)
    .map(([label, bucket]) => `## ${label}\n\n${bucket.join('\n\n')}`).join('\n\n');
  const inlinePrompt = materials ? `${task}\n\n${materials}` : task;
  if (contextMode === 'inline' && inlinePrompt.length > INLINE_INPUT_LIMIT) {
    throw new ContextError(
      'INLINE_LIMIT_EXCEEDED', '内联消息超过 12,000 字符，未发送。请使用 auto 或 file 模式。',
      { requiredCharsAtLeast: inlinePrompt.length, limit: INLINE_INPUT_LIMIT },
    );
  }

  let fullPrompt = inlinePrompt;
  let contextBundleMarkdown = null;
  const useAttachment = contextMode !== 'inline' &&
    (contextMode === 'file' || Boolean(materials) || inlinePrompt.length > Math.min(fileThresholdChars, INLINE_INPUT_LIMIT));
  if (useAttachment) {
    const taskInAttachment = !materials || task.length > AUTO_ATTACHMENT_THRESHOLD;
    const heading = '# Gemini Web 上下文附件\n\n';
    contextBundleMarkdown = `${heading}${taskInAttachment ? `## 任务\n\n${task}\n\n` : ''}${materials ? `${materials}\n` : ''}`;
    if (!taskInAttachment) {
      fullPrompt = `${task}\n\n请按目标与只读标记使用 Markdown 附件中的材料。`;
    } else if (scope) {
      const forbidden = scope.outOfScope.join('；');
      fullPrompt = `范围目标：${(scope.goal || '见附件').slice(0, 360)}。请执行 Markdown 附件中的任务及范围锁。\n` +
        `Out-of-Scope：${forbidden ? `${forbidden.slice(0, 500)}。` : ''}禁止提出范围外或只读背景的修改建议。`;
    } else {
      fullPrompt = '请执行 Markdown 附件中「任务」一节的要求，并按目标与只读标记使用材料。';
    }
  }

  return {
    fullPrompt,
    inlinePrompt,
    contextBundleMarkdown,
    ...(scope ? { scope } : {}),
    contextMeta: {
      deliveryMode: useAttachment ? 'file' : 'inline',
      filesAttached,
      ...(scope ? { referenceFilesAttached } : {}),
      gitDiffChars,
      gitStatSummary,
      contextBundleChars: contextBundleMarkdown?.length || 0,
      totalPromptChars: fullPrompt.length,
      truncated: false,
      warnings,
    },
  };
}
