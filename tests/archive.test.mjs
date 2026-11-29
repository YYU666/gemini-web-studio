import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { readArchiveNote, saveMarkdownNote, searchArchiveNotes } from '../mcp/archive.mjs';

const note = {
  title: 'Code review',
  project: 'Sample Project',
  url: 'https://gemini.google.com/app/sample',
  model: 'Neon High',
  taskType: 'review',
  prompt: 'Preserve heading markers in prompts too.\n## Gemini Web 输出内容\n\nNot a response.',
  responseText: '## Start\n\nCheck.\n\n````js\n# Inside a code block\n\n\n```\n````\n\n## Evidence\n\n📄 ' +
    'Exact body '.repeat(900) + 'ENDING-531\n\n',
  complete: true,
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'gws-archive-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const knowledgeRoot = join(root, 'knowledge');
  mkdirSync(knowledgeRoot);
  return {
    root,
    localNotesDir: join(root, 'local'),
    knowledgeBase: { enabled: true, root: knowledgeRoot, notesSubdir: 'gemini-notes' },
  };
}

test('archives the full exact response and finds a heading without returning the rest of the note', (t) => {
  const cfg = fixture(t);
  const result = saveMarkdownNote(cfg, note);
  assert.equal(result.destination, 'knowledgeBase');
  assert.equal(dirname(result.notePath), join(cfg.knowledgeBase.root, 'gemini-notes'));
  const original = readFileSync(result.notePath, 'utf8');
  assert.ok(original.endsWith(note.responseText + '\n'));

  const found = searchArchiveNotes(cfg, { query: 'ending-531', project: 'sample' });
  assert.equal(found.notes[0].notePath, result.notePath);
  assert.equal(found.notes[0].body, undefined);
  assert.equal(searchArchiveNotes(cfg, { project: 'other' }).notes.length, 0);
  const outline = readArchiveNote(cfg, { notePath: result.notePath });
  assert.equal(outline.responseLength, note.responseText.length);
  assert.deepEqual(outline.sections.map((s) => s.title), ['Start', 'Evidence']);

  let offset = 0;
  let text = '';
  do {
    const page = readArchiveNote(cfg, { notePath: result.notePath, section: 2, offset, maxChars: 127 });
    assert.ok(page.text.length <= 127);
    text += page.text;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(text, note.responseText.slice(note.responseText.indexOf('## Evidence')));
  assert.throws(() => readArchiveNote(cfg, { notePath: result.notePath, section: 3 }), /章节/);
});

test('unavailable knowledge destination falls back to local archive and still supports legacy reads', (t) => {
  const cfg = fixture(t);
  cfg.knowledgeBase.notesSubdir = '..';
  const result = saveMarkdownNote(cfg, { ...note, complete: false });
  assert.equal(result.destination, 'local');
  assert.ok(result.fallbackReason);
  assert.equal(readArchiveNote(cfg, { notePath: result.notePath }).complete, false);

  const legacy = '# Old note\n\n- **来源网页**：`https://gemini.google.com/app/old`\n\n' +
    '## 提示词\n\nOld prompt\n\n## Gemini Web 输出内容\n\n## Old section\n\nLegacy body\n';
  const legacyPath = join(cfg.localNotesDir, 'old.md');
  writeFileSync(legacyPath, legacy);
  const legacySection = readArchiveNote(cfg, { notePath: legacyPath, section: 1 });
  assert.equal(legacySection.text, '## Old section\n\nLegacy body');
  assert.equal(searchArchiveNotes(cfg, { query: 'Legacy body' }).notes[0].notePath, legacyPath);
  const unrelated = join(cfg.root, 'unrelated.md');
  writeFileSync(unrelated, legacy);
  assert.throws(() => readArchiveNote(cfg, { notePath: unrelated }), /归档目录/);
});
