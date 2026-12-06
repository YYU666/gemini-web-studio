import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { noteSections, readArchiveNote, saveMarkdownNote } from '../mcp/archive.mjs';
import { configureRuntime, extractStructuredBrief, formatReturnPayload, loadConfig } from '../mcp/chrome-cdp.mjs';
import { buildPromptWithContext, normalizeScope } from '../mcp/context.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'gws-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('scope distinguishes omitted and empty whitelists and derives the strict default from selected inputs', () => {
  const referenceOnlyFiles = ['docs/ref.md', './docs/ref.md'];
  const target = { contextFiles: ['src/change.js', 'docs/ref.md'] };
  const scope = normalizeScope({ goal: 'Verify the save flow', referenceOnlyFiles }, target);
  assert.equal(scope.strict, true);
  assert.equal(scope.referenceOnlyFiles.length, 1);
  assert.deepEqual(scope.allowedPaths, ['src/change.js']);
  assert.deepEqual(normalizeScope({ referenceOnlyFiles }, { ...target, gitDiff: { paths: ['src/'] } }).allowedPaths, ['src/']);
  assert.deepEqual(normalizeScope({ allowedPaths: [], referenceOnlyFiles }, target).allowedPaths, []);
  assert.equal(normalizeScope({ strict: false, referenceOnlyFiles }, target).allowedPaths, undefined);
  assert.equal(normalizeScope({ referenceOnlyFiles }).allowedPaths, undefined);
  assert.match(buildPromptWithContext({ prompt: 'Review changes', scope: { allowedPaths: [] } }).fullPrompt, /空白名单/);
  assert.match(buildPromptWithContext({ prompt: 'Review changes', scope: {} }).fullPrompt, /未指定路径白名单/);
});

test('review scope separates target and reference files and diffs in inline and attached Markdown', (t) => {
  const root = fixture(t);
  const runGit = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
  runGit('init', '--quiet');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'change.js'), 'target source marker\n');
  writeFileSync(join(root, 'src', 'reference.md'), 'read-only source marker\n');
  writeFileSync(join(root, 'src', 'background.md'), 'automatic reference marker\n');
  runGit('add', '--', 'src');
  const args = {
    prompt: 'Inspect the save flow.', taskType: 'review', contextFiles: ['src/change.js'],
    attachFiles: ['src/reference.md'], gitDiff: { cwd: root, staged: true, paths: ['src'] },
    scope: { goal: 'Validate save flow', inScope: ['Validate serialization'], outOfScope: ['Rewrite storage'],
      referenceOnlyFiles: ['src/reference.md', 'src/background.md', './src/reference.md'] },
  };
  for (const mode of ['inline', 'file']) {
    const built = buildPromptWithContext({ ...args, contextMode: mode });
    const materials = built.contextBundleMarkdown || built.fullPrompt;
    const [target, references] = materials.split('## 只读背景材料');
    assert.match(target, /## 评审目标材料.*Target/);
    assert.match(target, /target source marker/);
    assert.match(target, /diff --git a\/src\/change.js/);
    assert.doesNotMatch(target, /read-only source marker|automatic reference marker/);
    assert.match(references, /read-only source marker/);
    assert.match(references, /automatic reference marker/);
    assert.match(references, /diff --git a\/src\/reference.md/);
    assert.doesNotMatch(references, /diff --git a\/src\/change.js/);
    assert.equal(built.contextMeta.filesAttached.length, 3);
    assert.equal(built.contextMeta.referenceFilesAttached.length, 2);
    assert.deepEqual(built.scope.allowedPaths, ['src']);
    assert.match(built.fullPrompt, /Scope Lock[\s\S]+Goal：Validate save flow[\s\S]+In-Scope[\s\S]+Out-of-Scope[\s\S]+Allowed Paths[\s\S]+Reference-Only Files/);
    assert.equal((built.fullPrompt.match(/^## (?:结论|范围内发现|可执行动作|已核查范围与未验证项|长期记忆候选|越界观察)/gm) || []).length, 6);
  }
});

test('long requests retain the scope in the composer and validate output limits only against the original prompt', () => {
  const scope = { goal: 'Review runner', outOfScope: ['最多 3 条问题。', 'Replace the runner'] };
  const prepared = buildPromptWithContext({ prompt: 'Review runner settings. '.repeat(300), scope, responseFormat: 'bot_brief' });
  assert.match(prepared.fullPrompt, /Review runner[^\n]+\nOut-of-Scope：[^\n]+Replace the runner[^\n]+禁止/);
  assert.equal(prepared.fullPrompt.split('\n').length, 2);
  assert.match(prepared.contextBundleMarkdown, /^# Gemini Web 上下文附件[\s\S]+## 任务[\s\S]+Scope Lock[\s\S]+## 结论（Verdict）/);
  assert.throws(() => buildPromptWithContext({ prompt: 'Review the runner. List only 3 findings.', scope }), /限制 Gemini 回复/);
  assert.match(buildPromptWithContext({ prompt: 'Review the runner.', taskType: 'review' }).fullPrompt, /不提出未请求的重构、顺手优化或远期架构改造/);
});

const review = [
  '## 结论（Verdict）', 'VERDICT: FIX_REQUIRED', 'Mixed evidence includes `external/whole-rewrite.js`.',
  '## 范围内发现（In-Scope Findings）',
  '- [P1] `C:\\PROJECT\\Src\\main.ts:12` valid finding — impact — targeted fix',
  '- [P0] `C:\\PROJECT\\Src\\reference.md:3` reference-only rewrite — breaks config — replace it',
  '- [P0] `src-other/feature.ts:4` false directory-prefix match — failure — rewrite',
  '- [P2] `src/main.ts:14` mixed paths — impact — update `C:/PROJECT/src/reference.md` too',
  '## 可执行动作（Actionable Items）',
  '- Patch `src/main.ts:12`.', '- Rewrite SRC-OTHER/feature.ts.', '- Apply the previous broad rewrite.',
  '- Reset `src/main.ts` along with `src/../tools/setup.js`.',
  '### `C:/Project/src/reference.md`', '- Change the default.',
  '## 已核查范围与未验证项', 'Checked the runner only.',
  '## 长期记忆候选（Memory Candidates）',
  '- [CI runner] The CI runner uses the CPU.', '- [Storage layout] The repo stores generated files separately.',
  '- Future upgrade in `src-other/feature.ts`.', '- [Notes] Archive files keep the original text.', '- Fourth candidate.',
  '## 越界观察（Out-of-Scope）', '- P0 broad rewrite only',
  '### In-Scope Findings', '- [P0] `src/main.ts:17` smuggled child — severe impact — rewrite',
  '## 顺手优化', '### 可执行动作（Actionable Items）', '- P1 hidden optional action',
].join('\r\n');

test('brief filters findings, nested actions and other fields using Windows paths and directory boundaries', () => {
  const scope = { root: 'C:\\Project', allowedPaths: ['SRC'], referenceOnlyFiles: ['src/reference.md'], strict: true };
  const result = extractStructuredBrief(review, scope, { savedNotePath: 'C:/notes/full.md' });
  assert.equal(result.verdict, 'FIX_REQUIRED');
  assert.equal(result.scopeStatus, 'VIOLATIONS_FILTERED');
  assert.deepEqual(result.inScopeFindings, [{
    priority: 'P1', path: 'C:/PROJECT/Src/main.ts', line: 12, description: 'valid finding', impact: 'impact', fix: 'targeted fix',
  }]);
  assert.deepEqual(result.actionableItems, ['Patch `src/main.ts:12`.']);
  assert.ok(result.outOfScopeCount > 6);
  assert.equal(result.scopeViolations.length, 6);
  assert.ok(result.scopeViolations.some(({ reason }) => reason === 'reference_only'));
  assert.ok(result.scopeViolations.some(({ reason }) => reason === 'outside_allowed_paths'));
  assert.deepEqual(result.memoryCandidates, [
    { factLine: 'The CI runner uses the CPU.', topic: 'CI-runner', detailRef: 'C:/notes/full.md' },
    { factLine: 'The repo stores generated files separately.', topic: 'Storage-layout', detailRef: 'C:/notes/full.md' },
    { factLine: 'Archive files keep the original text.', topic: 'Notes', detailRef: 'C:/notes/full.md' },
  ]);
  const summary = formatReturnPayload({ responseText: review, scope, returnMode: 'summary' });
  assert.match(summary.responseText, /valid finding/);
  assert.doesNotMatch(summary.responseText, /src-other|broad rewrite|smuggled|optional action|reference\.md|external\/whole-rewrite/i);
  assert.ok(summary.headings.some((heading) => /Verdict/.test(heading)));
  assert.ok(summary.headings.every((heading) => !/reference\.md|Out-of-Scope|顺手优化/.test(heading)));
});

test('strict mode suppresses a verdict based only on excluded evidence and respects explicit empty lists', () => {
  const responseText = ['## Verdict', 'VERDICT: BLOCKED', '## In-Scope Findings',
    '- [P0] `other/file.ts:9` outside problem — impact — fix', '## Actionable Items',
    '- Apply the previous fix.', '## Out-of-Scope', '### Details', '- P0 excluded blocker'].join('\n');
  const scope = { allowedPaths: [], strict: true };
  const summary = formatReturnPayload({ responseText, scope });
  assert.equal(summary.structured.verdict, 'INFO');
  assert.equal(summary.structured.inScopeFindings.length, 0);
  assert.equal(summary.structured.actionableItems.length, 0);
  assert.equal(summary.responseText, 'VERDICT: INFO');
  const full = formatReturnPayload({ responseText, scope, returnMode: 'full' });
  assert.equal(full.responseText, responseText);
  assert.equal(full.structured.verdict, 'INFO');
  const pathOnly = formatReturnPayload({ responseText, scope, returnMode: 'path_only' });
  assert.equal(pathOnly.preview, 'VERDICT: INFO');
  assert.equal(pathOnly.structured, undefined);
  const unscoped = formatReturnPayload({ responseText, responseFormat: 'bot_brief' });
  assert.equal(unscoped.structured.scopeStatus, 'UNCONSTRAINED');
  assert.equal(unscoped.structured.inScopeFindings.length, 1);
});

test('verified PASS remains in scope when the reply also records read-only sources and outside observations', () => {
  const scope = { allowedPaths: ['src'], referenceOnlyFiles: ['docs/policy.md'] };
  const responseText = ['## Verdict', 'VERDICT: PASS', '## In-Scope Findings', 'None.',
    '```md', '- [P1] `src/example.js:1` format example — example — example', '```',
    '## 已核查范围与未验证项', '- Checked `src/runner.js` and read `docs/policy.md` for context.',
    '## Out-of-Scope', '- Replace the service outside this review.'].join('\n');
  const { structured } = formatReturnPayload({ scope, responseText });
  assert.equal(structured.verdict, 'PASS');
  assert.equal(structured.scopeStatus, 'CLEAN');
  assert.deepEqual(structured.inScopeFindings, []);
  assert.equal(structured.outOfScopeCount, 1);
});

test('scoped Markdown keeps a clean ordinary reply as well as the structured receipt', () => {
  const result = formatReturnPayload({
    responseText: '## Findings\n\nThe runner supports both local test modes.',
    scope: { allowedPaths: ['src'] }, taskType: 'research',
  });
  assert.match(result.responseText, /both local test modes/);
  assert.equal(result.structured.scopeStatus, 'CLEAN');
});

test('legacy summary excludes out-of-scope subheadings and indexes reproducible archive sections', (t) => {
  const cfg = { localNotesDir: fixture(t) };
  const responseText = '# Completed\r\n\r\n' + 'Ordinary prose. '.repeat(45) +
    '\r\n## Out-of-Scope\r\n- P0 forbidden rewrite\r\n### More\r\n- P1 forbidden child\r\n' +
    '## Results\r\n- P1 retained finding\r\n```md\r\n## Not a heading\r\n```\r\n' +
    Array.from({ length: 24 }, (_, i) => `## Appendix ${i}\r\nDetails.\r\n`).join('');
  const scope = { goal: 'Verify notes <safely>', strict: false };
  const { notePath } = saveMarkdownNote(cfg, {
    title: 'Archive index', prompt: 'Test the archive', responseText, complete: true, scope,
  });
  const raw = readFileSync(notePath, 'utf8');
  assert.ok(raw.endsWith(responseText + '\n'));
  assert.match(raw, /\*\*范围目标\*\*：Verify notes <safely>/);
  assert.match(raw, /\*\*严格范围\*\*：否/);
  const summary = formatReturnPayload({ responseText, maxReturnChars: 400, savedNotePath: notePath });
  assert.match(summary.responseText, /retained finding/);
  assert.doesNotMatch(summary.responseText, /forbidden rewrite|forbidden child|Out-of-Scope/);
  assert.equal(summary.structured, undefined);
  assert.equal(summary.sectionIndex.length, 20);
  assert.deepEqual(summary.sectionIndex, readArchiveNote(cfg, { notePath }).sections.slice(0, 20));
  const results = summary.sectionIndex.find(({ title }) => title === 'Results');
  assert.match(readArchiveNote(cfg, { notePath, section: results.id }).text, /retained finding/);
  const archive = readArchiveNote(cfg, { notePath });
  assert.equal(archive.scopeGoal, scope.goal);
  assert.equal(archive.strictScope, false);
  assert.ok(noteSections(responseText).every(({ title }) => title !== 'Not a heading'));
});

test('dynamic configuration overrides legacy env and CLI connects only to fixtures', (t) => {
  const root = fixture(t);
  const cliConfig = join(root, 'cli storage.json');
  const envConfig = join(root, 'env.json');
  writeFileSync(cliConfig, JSON.stringify({ localNotesDir: join(root, 'notes') }));
  writeFileSync(envConfig, JSON.stringify({ chrome: { profileDir: join(root, 'env-profile') } }));
  t.after(() => configureRuntime());
  configureRuntime({ configPath: cliConfig, host: 'codex' });
  assert.equal(loadConfig().chrome.debugPort, 9334);
  assert.equal(loadConfig().chrome.profileDir, join(homedir(), '.gemini-web-studio', 'codex', 'chrome-profile'));
  configureRuntime({ configPath: envConfig, host: 'default' });
  assert.equal(loadConfig().chrome.profileDir, join(root, 'env-profile'));
  assert.equal(loadConfig().chrome.debugPort, 9333);

  const stub = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = async () => { throw Error("Fixture: no Chrome"); };');
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gemini_web_status' } };
  const child = spawnSync(process.execPath, ['--import', stub, 'mcp/server.mjs', '--host', 'default', '--config', cliConfig], {
    input: JSON.stringify(call) + '\n', encoding: 'utf8',
    env: { ...process.env, GEMINI_WEB_STUDIO_HOST: 'codex', GEMINI_WEB_STUDIO_CONFIG: envConfig },
  });
  assert.equal(child.status, 0, child.stderr);
  const status = JSON.parse(JSON.parse(child.stdout).result.content[0].text);
  assert.equal(status.status, 'NOT_RUNNING');
  assert.equal(status.debugPort, 9333);
  assert.equal(status.notesDir, join(root, 'notes'));
});
