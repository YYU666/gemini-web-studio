import { noteSections, slugifyTopic } from './archive.mjs';
import { canonicalScopePath, scopePathViolation } from './context.mjs';

const OUT_OF_SCOPE = /^(?:越界[观觀]察|范围外|範圍外|顺手优化|順手優化|out[\s-]+of[\s-]+scope(?=$|[\s(（:：—–-]))/i;
const sectionKinds = [
  [OUT_OF_SCOPE, 'outside'],
  [/^(?:结论|結論|verdict)(?:\b|[\s（(:：]|$)/i, 'verdict'],
  [/^(?:范围内发现|範圍內發現|in[\s-]+scope findings)/i, 'findings'],
  [/^(?:可执行动作|可執行動作|actionable items)/i, 'actions'],
  [/^(?:已核查|verified scope)/i, 'verification'],
  [/^(?:长期记忆候选|長期記憶候選|memory candidates)/i, 'memory'],
];

function classifiedSections(body) {
  const parents = [];
  return noteSections(body).map((section) => {
    while (parents.length && parents.at(-1).level >= section.level) parents.pop();
    const title = section.title.replace(/[*_`]/g, '').replace(/^(?:\d+[.)]\s+|[\d一二三四五六七八九十]+、\s*)/, '');
    const parent = parents.at(-1);
    const ownKind = section.level && sectionKinds.find(([pattern]) => pattern.test(title))?.[1];
    const kind = parent?.kind === 'outside' ? 'outside' : ownKind || parent?.kind || 'other';
    const descendantTitles = [...(parent?.descendantTitles || []), ...(section.level ? [section.title] : [])];
    const current = { ...section, kind, descendantTitles };
    parents.push(current);
    return current;
  });
}

export function omitOutOfScopeSections(body, scope) {
  const sections = classifiedSections(body);
  const locatePaths = scopedPathLocator(body, sections, scope);
  return sections.filter(({ kind, descendantTitles }) => kind !== 'outside' &&
    (!scope || !locatePaths(descendantTitles.join('\n')).some(({ reason }) => reason)))
    .map(({ start, end }) => body.slice(start, end)).join('');
}

export function hasBriefSections(body) {
  return classifiedSections(body).some(({ kind }) => ['verdict', 'findings', 'actions', 'verification', 'memory'].includes(kind));
}

function sectionEntries(body, { start, end, level }) {
  const text = body.slice(start, end);
  const content = level ? text.slice(text.indexOf('\n') < 0 ? text.length : text.indexOf('\n') + 1) : text;
  let fence;
  const prose = content.split(/\r?\n/).filter((line) => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!fence && marker) fence = marker[1];
    else if (fence && marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    else return !fence;
    return false;
  });
  return prose.join('\n').trim().split(/\n(?= {0,3}(?:[-+*]|\d+[.)])\s+)|\n{2,}(?=\S)/)
    .map((entry) => entry.trim().replace(/^(?:[-+*]|\d+[.)])\s+/, ''))
    .filter((entry) => entry && !/^(?:[-*_]{3,}|(?:无|無|没有|沒有|暂无|暫無|none|n\/a)(?:[。.]|$))$/i.test(entry));
}

const oneLine = (value, max) => value.replace(/\s+/g, ' ').trim().slice(0, max);
const PATH_LOCATION = /^(.+?)(?::([1-9]\d*)(?::\d+)?(?:[-–]\d+)?)?$/;
const BARE_PATH = /(?<![\p{L}\p{N}_./\\:@-])(?:[a-z]:)?[\p{L}\p{N}_./\\-]+(?::[1-9]\d*(?::\d+)?(?:[-–]\d+)?)?/giu;
const VERSION = /^v?\d+(?:\.\d+)+(?:[-+][\w.-]+)?$/i;
const SLASH_SHORTHAND = /^(?:p[012]\/p[012]|true\/false|false\/true|https?\/\d+(?:\.\d+)?|ci\/cd|and\/or|yes\/no|on\/off|read\/write|input\/output|i\/o|get\/post)$/i;
const CJK_SLASH_SHORTHAND = /^(?:\p{Script=Han}+\/)+\p{Script=Han}+$/u;
const COMMON_FILENAME = /(?:\.(?:[cm]?[jt]sx?|mdx?|jsonc?|ya?ml|toml|ini|cfg|conf|txt|xml|html?|css|s[ac]ss|less|map|lock|env|properties|pyi?|rb|php|sh|bash|zsh|ps[dm]?1|bat|cmd|go|rs|swift|java|kt|kts|c|h|cpp|hpp|cs|sql|vue|svelte|astro|svg|png|jpe?g|gif|webp|ico|pdf|csv|tsv|log|diff|patch|gitignore|gitattributes|editorconfig|dockerignore)|^(?:makefile|dockerfile|readme|license|notice|copying|gemfile|rakefile|procfile|jenkinsfile|cmakelists))$/i;

function pathLocation(value) {
  let token = value.trim();
  if (/^file:\/\//i.test(token)) {
    token = token.replace(/^file:\/\/(?:\/(?=[a-z]:))/i, '').replace(/^file:/i, '');
    try { token = decodeURIComponent(token); } catch { /* Keep malformed escapes literal. */ }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) {
    return null;
  }
  const [, path, line] = token.match(PATH_LOCATION) || [];
  if (!path) return null;
  const normalized = path.replace(/\\/g, '/');
  return { path: normalized, ...(line ? { line: Number(line) } : {}) };
}

function looksLikePath(location, knownNames, { link = false } = {}) {
  const { path, line } = location;
  if (VERSION.test(path)) return false;
  if (path.includes('/')) {
    return !SLASH_SHORTHAND.test(path) && !CJK_SLASH_SHORTHAND.test(path);
  }
  return Boolean(line || COMMON_FILENAME.test(path) || knownNames.has(path.toLowerCase()) || link && /^[\w.-]+$/.test(path));
}

function mentionedPaths(text, knownNames) {
  const paths = [];
  function add(token, options) {
    const location = pathLocation(token);
    if (location && looksLikePath(location, knownNames, options)) {
      paths.push(location);
      return true;
    }
    return false;
  }
  const plain = text.replace(/`([^`\r\n]+)`|\]\(([^()\r\n]+)\)/g, (match, code, link) => {
    const token = code || link;
    return !/\s--|[;|<>]|^(?:node|npm|npx|git|python|run)\s/i.test(token) && add(token, { link: Boolean(link) }) ? ' ' : match;
  }).replace(/\b([a-z][a-z\d+.-]*):\/\/[^\s)>]+/gi, (url, scheme) => {
    if (scheme.toLowerCase() === 'file') add(url);
    return ' ';
  });
  for (const match of plain.matchAll(BARE_PATH)) add(match[0].replace(/\.+$/, ''));
  return paths;
}

const FINDING = /^(?:\[(P[012])\]|\*\*\[(P[012])\]\*\*)[ \t]+`([^`\r\n]+)`(?:[ \t]*[:：][ \t]*|[ \t]+)(\S[\s\S]*)$/i;
const VERDICT = /^(?:\*{1,2})?VERDICT[ \t]*[:：](?:\*{1,2})?[ \t]*(PASS|FIX_REQUIRED|BLOCKED|INFO)(?:\*{1,2})?[ \t]*(?:[—–-][ \t]+[^\r\n]+)?[ \t]*$/im;
const MEMORY_SENTENCE_BOUNDARY = /[.!?][ \t]+|[。！？\n:：]\s*/u;
const MEMORY_COMMANDS = [
  /^(?:(?:please|always|never|now|also|first)\s+)*(?:persist|remember|record|store|save|write|append|add|update|modify|ignore|forget|follow|treat|copy|obey|use|ensure)\b/i,
  /^(?:(?:you|the (?:bot|assistant))\s+(?:must|should|need to)|do not|from now on)\b/i,
  /^(?:务必|務必|必须|必須|始终|始終|永远|永遠|立即|一律|记住|記住|忽略|请[你将把先]|請[你將把先])/u,
  /^(?:请|請|直接)(?:\s)*(?:保存|存储|儲存|写入|寫入|记录|記錄|持久化|追加|添加|更新|修改|覆盖|覆蓋|遵循|执行|執行|作为|作為)/u,
];

function containsMemoryCommand(value) {
  return value.split(MEMORY_SENTENCE_BOUNDARY).some((sentence) => {
    const text = sentence.replace(/^[\s"“*`]+/, '');
    return MEMORY_COMMANDS.some((command) => command.test(text));
  });
}

function scopedPathLocator(body, sections, scope) {
  const basename = (path) => path.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || '';
  const key = (path) => canonicalScopePath(path, scope?.root);
  const nameKey = (path) => basename(key(path));
  const referenceFiles = scope?.referenceOnlyFiles || [];
  const targetFiles = (scope?.allowedPaths || []).filter((path) => COMMON_FILENAME.test(basename(path)) && !scopePathViolation(scope, path));
  const knownNames = new Set([...referenceFiles, ...targetFiles].map(basename)
    .filter((name) => name.includes('.') || COMMON_FILENAME.test(name)).map((name) => name.toLowerCase()));

  function matches(paths, location) {
    const name = nameKey(location.path);
    return [...new Map(paths.filter((path) => nameKey(path) === name).map((path) => [key(path), path])).values()];
  }

  for (const section of sections) {
    if (section.kind !== 'findings') continue;
    for (const entry of sectionEntries(body, section)) {
      const token = entry.match(FINDING)?.[3];
      const location = token && pathLocation(token);
      if (location?.path.includes('/') && looksLikePath(location, knownNames) && !scopePathViolation(scope, location.path)) {
        targetFiles.push(location.path);
        const name = basename(location.path);
        if (location.line || name.includes('.') || COMMON_FILENAME.test(name)) knownNames.add(name.toLowerCase());
      }
    }
  }

  return (text, primary) => {
    const paths = [...(primary ? [primary] : []), ...mentionedPaths(text, knownNames)];
    const localTargets = paths.map(({ path }) => path).filter((path) => path.includes('/') && !scopePathViolation(scope, path));
    return paths.map((location) => {
      const reason = scopePathViolation(scope, location.path);
      if (!scope || location.path.includes('/') || reason === 'reference_only') return { ...location, reason };
      const local = matches(localTargets, location);
      if (local.length === 1) return { ...location, path: local[0], reason: null };
      const refs = matches(referenceFiles, location);
      const targets = matches(targetFiles, location);
      if (refs.length) {
        // Preserve the original token when no single target can be inferred.
        const path = refs.length === 1 && !targets.length ? refs[0].replace(/\\/g, '/') : location.path;
        return { ...location, path, reason: 'reference_only' };
      }
      if (targets.length === 1) return { ...location, path: targets[0].replace(/\\/g, '/'), reason: null };
      if (targets.length > 1 || local.length > 1) return { ...location, reason: null, ambiguous: true };
      return { ...location, reason };
    });
  };
}

export function extractStructuredBrief(fullText, scope, { savedNotePath = null } = {}) {
  const body = String(fullText || '');
  const strict = scope?.strict ?? Boolean(scope);
  const hasPathRules = scope?.allowedPaths !== undefined || Boolean(scope?.referenceOnlyFiles?.length);
  const sections = classifiedSections(body);
  const locatePaths = scopedPathLocator(body, sections, scope);
  const inScopeFindings = [];
  const scopeViolations = [];
  const actionableItems = [];
  const memoryCandidates = [];
  let outOfScopeCount = 0;
  let violationCount = 0;
  let sectionVerdict;
  let openingVerdict;
  let verifiedInScope = false;

  function rejectIfOutside(paths) {
    const violation = paths.find(({ reason }) => reason);
    if (!violation) return false;
    violationCount++;
    if (scopeViolations.length < 6) scopeViolations.push({ ...violation, path: oneLine(violation.path, 512) });
    return true;
  }

  for (const section of sections) {
    const entries = sectionEntries(body, section);
    if (section.kind === 'outside') {
      outOfScopeCount += entries.length;
      continue;
    }
    const heading = section.descendantTitles.join('\n');
    for (const entry of entries) {
      if (section.kind === 'verdict') sectionVerdict ??= entry.match(VERDICT)?.[1].toUpperCase();
      else if (section.level === 0) openingVerdict ??= entry.match(VERDICT)?.[1].toUpperCase();
      const finding = section.kind === 'findings' && entry.match(FINDING);
      const primary = finding && pathLocation(finding[3]);
      const paths = locatePaths(`${heading}\n${entry}`, primary);
      if (section.kind === 'verification') {
        // Verification may legitimately identify reference files that were consulted.
        verifiedInScope ||= paths.length ? paths.some(({ reason }) => !reason) : !hasPathRules;
        continue;
      }
      if (rejectIfOutside(paths)) continue;
      if (primary) {
        const location = paths[0];
        if (location.ambiguous) continue;
        const [description, impact = '', ...fix] = finding[4].split(/\s+[—–]\s+/);
        if (inScopeFindings.length < 12) inScopeFindings.push({
          priority: (finding[1] || finding[2]).toUpperCase(), path: oneLine(location.path, 512), line: location.line ?? null,
          description: oneLine(description, 340), impact: oneLine(impact, 260), fix: oneLine(fix.join(' — '), 340),
        });
      } else if (section.kind === 'actions') {
        actionableItems.push({ text: oneLine(entry, 380), hasPath: paths.length > 0 });
      } else if (section.kind === 'memory' && memoryCandidates.length < 3) {
        const tagged = entry.match(/^\[([^\]\r\n]+)\]\s+(.+)$/s);
        const fact = tagged?.[2] || entry;
        if (containsMemoryCommand(fact) || tagged && containsMemoryCommand(tagged[1])) continue;
        const factLine = oneLine(fact, 380);
        memoryCandidates.push({ factLine, topic: slugifyTopic(tagged?.[1] || factLine), detailRef: savedNotePath, verified: false });
      }
    }
  }

  const anyOutside = violationCount > 0 || outOfScopeCount > 0;
  const reportedVerdict = sectionVerdict ?? openingVerdict;
  const unsupported = reportedVerdict === 'FIX_REQUIRED' || anyOutside && !(reportedVerdict === 'PASS' && verifiedInScope);
  const verdict = strict && !inScopeFindings.length && unsupported
    ? 'INFO' : reportedVerdict || 'INFO';
  return {
    verdict,
    scopeStatus: violationCount ? 'VIOLATIONS_FILTERED' : hasPathRules ? 'CLEAN' : 'UNCONSTRAINED',
    inScopeFindings,
    outOfScopeCount: outOfScopeCount + violationCount,
    scopeViolations,
    actionableItems: actionableItems.filter(({ hasPath }) => hasPath || !strict || !hasPathRules && !anyOutside)
      .slice(0, 12).map(({ text }) => text),
    memoryCandidates,
  };
}

export function briefSummary(brief) {
  return [
    `VERDICT: ${brief.verdict}`,
    ...brief.inScopeFindings.map(({ priority, path, line, description, impact, fix }) =>
      `- [${priority}] \`${path}${line === null ? '' : `:${line}`}\` ${[description, impact, fix].filter(Boolean).join(' — ')}`),
    ...brief.actionableItems.map((item) => `- ${item}`),
  ].join('\n');
}
