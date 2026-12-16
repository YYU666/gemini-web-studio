import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncLocalPlugins } from '../scripts/sync-local-plugins.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'gws-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function installation(host) {
    const directory = join(root, host);
    mkdirSync(join(directory, 'skills', 'zhixia-local-docs'), { recursive: true });
    writeFileSync(join(directory, 'plugin.json'), '{"name":"gemini-web-studio","version":"0.0.0"}');
    writeFileSync(join(directory, 'storage.config.json'), 'local-storage-sentinel');
    writeFileSync(join(directory, 'skills', 'zhixia-local-docs', 'SKILL.md'), 'local-skill-sentinel');
    return directory;
  }
  return { root, antigravity: installation('antigravity'), codex: installation('codex') };
}

test('Antigravity-only installation includes all desktop runtime files and leaves Codex alone', (t) => {
  const { antigravity, codex } = fixture(t);
  const plan = syncLocalPlugins({ targets: { antigravity }, dryRun: false });
  assert.ok(plan.files.every(({ host }) => host === 'antigravity'));
  for (const file of ['desktop.mjs', 'desktop-math.mjs', 'windows-uia.ps1', 'windows-turn.ps1',
    'flow-references.mjs', 'flow.mjs', 'flow-browser.mjs', 'flow-ui.mjs', 'flow-download.mjs']) {
    assert.ok(existsSync(join(antigravity, 'mcp', file)));
    assert.ok(!existsSync(join(codex, 'mcp', file)));
  }
});

test('sync dry run plans only allowlisted files and fixture apply is incremental with protected paths preserved', (t) => {
  const { antigravity, codex } = fixture(t);
  const targets = { antigravity, codex };
  const preview = syncLocalPlugins({ targets, dryRun: true });
  assert.ok(preview.files.some(({ name, host, action }) => name === 'mcp/brief.mjs' && host === 'antigravity' && action === 'add'));
  assert.ok(preview.files.some(({ name, host, action }) => name === 'plugin.json' && host === 'codex' && action === 'update'));
  assert.ok(!preview.files.some(({ name }) => name === 'storage.config.json' || name.startsWith('skills/zhixia-local-docs/')));
  assert.ok(!existsSync(join(antigravity, 'mcp')));
  assert.match(readFileSync(join(codex, 'plugin.json'), 'utf8'), /0\.0\.0/);

  assert.deepEqual(syncLocalPlugins({ targets, dryRun: false }).files, preview.files);
  assert.ok(syncLocalPlugins({ targets }).files.every(({ name, action }) => action === (name === 'mcp_config.json' ? 'preserved' : 'unchanged')));
  assert.ok(existsSync(join(codex, '.codex-plugin', 'plugin.json')));
  assert.ok(!existsSync(join(antigravity, '.codex-plugin')));
  for (const directory of Object.values(targets)) {
    assert.equal(readFileSync(join(directory, 'storage.config.json'), 'utf8'), 'local-storage-sentinel');
    assert.equal(readFileSync(join(directory, 'skills', 'zhixia-local-docs', 'SKILL.md'), 'utf8'), 'local-skill-sentinel');
  }
});

test('default Codex cache planning targets package version without updating existing version directories', (t) => {
  const { root } = fixture(t);
  const codexCacheRoot = join(root, 'cache');
  const oldCache = join(codexCacheRoot, '1.4.3');
  const newCache = join(codexCacheRoot, '1.5.0');
  const oldManifest = '{"name":"gemini-web-studio","version":"1.4.3"}';
  mkdirSync(oldCache, { recursive: true });
  writeFileSync(join(oldCache, 'plugin.json'), oldManifest);
  writeFileSync(join(oldCache, 'storage.config.json'), 'old cache config');

  const preview = syncLocalPlugins({ targets: {}, codexCacheRoot });
  assert.ok(preview.files.length > 0);
  assert.ok(preview.files.every(({ root, action }) => root === newCache && action === 'add'));
  assert.equal(existsSync(newCache), false);
  syncLocalPlugins({ targets: {}, codexCacheRoot, dryRun: false });
  assert.equal(JSON.parse(readFileSync(join(newCache, 'plugin.json'), 'utf8')).version, '1.5.0');
  assert.equal(readFileSync(join(oldCache, 'plugin.json'), 'utf8'), oldManifest);
  assert.equal(readFileSync(join(oldCache, 'storage.config.json'), 'utf8'), 'old cache config');

  const explicit = syncLocalPlugins({ targets: { codex: oldCache }, codexCacheRoot });
  assert.ok(explicit.files.every(({ root }) => root === oldCache));
  assert.equal(readFileSync(join(oldCache, 'plugin.json'), 'utf8'), oldManifest);
});

test('Antigravity config is preserved by default and can be updated with an explicit override', (t) => {
  const { antigravity } = fixture(t);
  const path = join(antigravity, 'mcp_config.json');
  const args = { targets: { antigravity } };
  const configPlan = (plan) => plan.files.find(({ name }) => name === 'mcp_config.json').action;
  assert.equal(configPlan(syncLocalPlugins(args)), 'add');
  writeFileSync(path, 'custom MCP config');
  assert.equal(configPlan(syncLocalPlugins({ ...args, dryRun: false })), 'preserved');
  assert.equal(readFileSync(path, 'utf8'), 'custom MCP config');
  assert.equal(configPlan(syncLocalPlugins({ ...args, overwriteMcpConfig: true })), 'update');
  syncLocalPlugins({ ...args, dryRun: false, overwriteMcpConfig: true });
  assert.ok(JSON.parse(readFileSync(path, 'utf8')).mcpServers['gemini-web-studio']);
});

test('sync refuses redirected destination roots, directory junctions, and hardlinked allowlisted files', (t) => {
  const { root, codex, antigravity } = fixture(t);
  const alias = join(root, 'alias');
  symlinkSync(codex, alias, 'junction');
  assert.throws(() => syncLocalPlugins({ targets: { codex: alias } }), /Redirected path/);

  const protectedDir = join(codex, 'skills', 'zhixia-local-docs');
  symlinkSync(protectedDir, join(codex, 'skills', 'gemini-web'), 'junction');
  assert.throws(() => syncLocalPlugins({ targets: { antigravity, codex }, dryRun: false }), /Redirected path/);
  assert.ok(!existsSync(join(antigravity, 'mcp')), 'all destinations are checked before any write');

  linkSync(join(antigravity, 'storage.config.json'), join(antigravity, 'README.md'));
  assert.throws(() => syncLocalPlugins({ targets: { antigravity } }), /Unexpected path type/);
  assert.equal(readFileSync(join(protectedDir, 'SKILL.md'), 'utf8'), 'local-skill-sentinel');
  assert.equal(readFileSync(join(antigravity, 'storage.config.json'), 'utf8'), 'local-storage-sentinel');
});

test('selective sync checks both baselines before publishing and preserves unrelated files', t => {
  const { antigravity, codex } = fixture(t);
  const targets = { antigravity, codex };
  const name = 'mcp/ego.mjs';
  const expected = { antigravity: { [name]: null }, codex: { [name]: null } };
  const options = { targets, only: [name], expected, dryRun: false };
  mkdirSync(join(codex, 'mcp'));
  writeFileSync(join(codex, name), 'unexpected');
  assert.throws(() => syncLocalPlugins(options), /Changed installation/);
  assert.equal(existsSync(join(antigravity, name)), false);
  assert.equal(readFileSync(join(codex, name), 'utf8'), 'unexpected');
  rmSync(join(codex, name));
  assert.equal(syncLocalPlugins(options).files.length, 2);
  assert.ok(!existsSync(join(codex, 'README.md')));
  assert.match(readFileSync(join(codex, 'plugin.json'), 'utf8'), /0\.0\.0/);
});
