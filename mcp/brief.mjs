import { noteSections, slugifyTopic } from './archive.mjs';
import { scopePathViolation } from './context.mjs';

const OUT_OF_SCOPE = /越界觀察|越界观察|范围外|範圍外|out[\s-]+of[\s-]+scope|顺手优化|順手優化/i;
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
    const title = section.title.replace(/[*_`]/g, '').replace(/^(?:[\d一二三四五六七八九十]+[.、)]\s*)/, '');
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
  return sections.filter(({ kind, descendantTitles }) => kind !== 'outside' &&
    !mentionedPaths(descendantTitles.join('\n'), scope).some(({ path }) => scopePathViolation(scope, path)))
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
const PATH_SHAPE = /[\\/]|(?:^|[^.])\.[\p{L}\p{N}._-]+$/u;
const BARE_PATH = /(?<![\p{L}\p{N}_./\\:@-])(?:[a-z]:)?[\p{L}\p{N}_./\\-]+(?::[1-9]\d*(?::\d+)?(?:[-–]\d+)?)?/giu;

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

function mentionedPaths(text, scope) {
  const paths = [];
  const knownNames = new Set([...(scope?.referenceOnlyFiles || []), ...(scope?.allowedPaths || [])]
    .map((path) => path.split(/[\\/]/).at(-1).toLowerCase()));
  function add(token) {
    const location = pathLocation(token);
    if (location && (location.line || PATH_SHAPE.test(location.path) || knownNames.has(location.path.toLowerCase()))) {
      paths.push(location);
      return true;
    }
    return false;
  }
  const plain = text.replace(/`([^`\r\n]+)`|\]\(([^()\r\n]+)\)/g, (match, code, link) => {
    const token = code || link;
    return !/\s--|[;|<>]/.test(token) && add(token) ? ' ' : match;
  }).replace(/\b([a-z][a-z\d+.-]*):\/\/[^\s)>]+/gi, (url, scheme) => {
    if (scheme.toLowerCase() === 'file') add(url);
    return ' ';
  });
  for (const match of plain.matchAll(BARE_PATH)) add(match[0].replace(/\.+$/, ''));
  return paths;
}

const FINDING = /^\[(P[012])\]\s+`([^`\r\n]+)`\s+([\s\S]+)$/i;
const VERDICT = /^(?:\*{1,2})?VERDICT\s*[:：]\s*(PASS|FIX_REQUIRED|BLOCKED|INFO)(?:\*{1,2})?\s*$/im;

export function extractStructuredBrief(fullText, scope, { savedNotePath = null } = {}) {
  const body = String(fullText || '');
  const strict = scope?.strict ?? Boolean(scope);
  const hasPathRules = scope?.allowedPaths !== undefined || Boolean(scope?.referenceOnlyFiles?.length);
  const sections = classifiedSections(body);
  const inScopeFindings = [];
  const scopeViolations = [];
  const actionableItems = [];
  const memoryCandidates = [];
  let outOfScopeCount = 0;
  let violationCount = 0;
  let reportedVerdict;
  let verifiedInScope = false;

  function rejectIfOutside(paths) {
    const violation = paths.map((location) => ({ ...location, reason: scopePathViolation(scope, location.path) }))
      .find(({ reason }) => reason);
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
      if (section.kind === 'verdict' || section.level === 0) {
        reportedVerdict ??= entry.match(VERDICT)?.[1].toUpperCase();
      }
      const finding = section.kind === 'findings' && entry.match(FINDING);
      const location = finding && pathLocation(finding[2]);
      const paths = [...(location ? [location] : []), ...mentionedPaths(`${heading}\n${entry}`, scope)];
      if (section.kind === 'verification') {
        // Verification may legitimately identify reference files that were consulted.
        verifiedInScope ||= paths.length ? paths.some(({ path }) => !scopePathViolation(scope, path)) : !hasPathRules;
        continue;
      }
      if (rejectIfOutside(paths)) continue;
      if (location?.line) {
        const [description, impact = '', ...fix] = finding[3].split(/\s+[—–]\s+/);
        if (inScopeFindings.length < 12) inScopeFindings.push({
          priority: finding[1].toUpperCase(), path: oneLine(location.path, 512), line: location.line,
          description: oneLine(description, 340), impact: oneLine(impact, 260), fix: oneLine(fix.join(' — '), 340),
        });
      } else if (section.kind === 'actions') {
        actionableItems.push({ text: oneLine(entry, 380), hasPath: paths.length > 0 });
      } else if (section.kind === 'memory' && memoryCandidates.length < 3) {
        const tagged = entry.match(/^\[([^\]\r\n]+)\]\s+(.+)$/s);
        const factLine = oneLine(tagged?.[2] || entry, 380);
        memoryCandidates.push({ factLine, topic: slugifyTopic(tagged?.[1] || factLine), detailRef: savedNotePath });
      }
    }
  }

  const anyOutside = violationCount > 0 || outOfScopeCount > 0;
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
      `- [${priority}] \`${path}:${line}\` ${[description, impact, fix].filter(Boolean).join(' — ')}`),
    ...brief.actionableItems.map((item) => `- ${item}`),
  ].join('\n');
}
