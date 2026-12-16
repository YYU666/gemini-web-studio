import { createHash, randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SCRIPT = fileURLToPath(import.meta.url);
const SOURCE = resolve(dirname(SCRIPT), '..');
const DEFAULT_CODEX_CACHE = join(process.env.CODEX_HOME || join(homedir(), '.codex'),
  'plugins', 'cache', 'gemini-web-studio-local', 'gemini-web-studio');
const COMMON_FILES = [
  'plugin.json', 'README.md', 'storage.config.example.json', 'assets/logo.svg', 'examples/AGENTS.auto.md',
  'mcp/archive.mjs', 'mcp/brief.mjs', 'mcp/chrome-cdp.mjs', 'mcp/context.mjs', 'mcp/server.mjs',
  'mcp/ego-space.mjs', 'mcp/ego.mjs', 'mcp/ego-round.mjs', 'mcp/desktop-math.mjs', 'mcp/desktop.mjs',
  'mcp/windows-uia.ps1', 'mcp/windows-turn.ps1',
  'mcp/flow-references.mjs', 'mcp/flow.mjs', 'mcp/flow-browser.mjs', 'mcp/flow-ui.mjs', 'mcp/flow-download.mjs',
  'skills/gemini-web/SKILL.md', 'skills/gemini-web/agents/openai.yaml',
];
const HOST_FILES = {
  antigravity: [...COMMON_FILES, 'mcp_config.json'],
  codex: [...COMMON_FILES, '.codex-plugin/plugin.json', '.mcp.json'],
};
const PROTECTED = ['storage.config.json', 'skills/zhixia-local-docs/'];
const MCP_CONFIG = 'mcp_config.json';

function checkedPath(path, kind, { missing = false } = {}) {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  const parts = relative(root, absolute).split(sep).filter(Boolean);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (!entry) {
      if (missing) return null;
      throw new Error(`Path does not exist: ${current}`);
    }
    if (entry.isSymbolicLink() || relative(current, realpathSync(current)) !== '') {
      throw new Error(`Redirected path is forbidden: ${current}`);
    }
    const expectFile = index === parts.length - 1 && kind === 'file';
    if (expectFile ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory()) {
      throw new Error(`Unexpected path type: ${current}`);
    }
  }
  if (!parts.length && kind === 'file') throw new Error(`Expected a file: ${absolute}`);
  return absolute;
}

function identity(root) {
  const path = checkedPath(join(root, 'plugin.json'), 'file');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  if (manifest.name !== 'gemini-web-studio') {
    throw new Error(`Expected a Gemini Web Studio installation: ${root}`);
  }
  return manifest;
}

function whitelistPath(root, name) {
  const key = name.toLowerCase();
  if (!/^(?:[\w.-]+\/)*[\w.-]+$/.test(name) || name.split('/').some((part) => part === '.' || part === '..') ||
      key === PROTECTED[0] || key === PROTECTED[1].slice(0, -1) || key.startsWith(PROTECTED[1])) {
    throw new Error(`Forbidden sync entry: ${name}`);
  }
  return join(root, name);
}

export function syncLocalPlugins({ sourceRoot = SOURCE, targets, only, expected, dryRun = true, overwriteMcpConfig = false, codexCacheRoot }) {
  const source = checkedPath(sourceRoot, 'directory');
  const { version } = identity(source);
  const useVersionedCache = !Object.hasOwn(targets, 'codex') && codexCacheRoot !== undefined;
  const destinations = useVersionedCache ? { ...targets, codex: versionedCodexDir(version, codexCacheRoot) } : targets;
  const seen = [source];
  const plan = [];
  function verifyBaseline(host, name, destination) {
    if (!expected) return;
    const current = checkedPath(destination, 'file', { missing: true });
    const hash = current ? createHash('sha256').update(readFileSync(current)).digest('hex') : null;
    if (expected[host]?.[name] !== hash) throw new Error('Changed installation: ' + host + '/' + name);
  }
  let newCacheDir;
  for (const [host, target] of Object.entries(destinations)) {
    if (!Object.hasOwn(HOST_FILES, host)) throw new Error(`Unknown sync host: ${host}`);
    const existingRoot = checkedPath(target, 'directory', { missing: host === 'codex' && useVersionedCache });
    const root = existingRoot || resolve(target);
    if (seen.some((path) => !relative(path, root))) throw new Error(`Duplicate sync root: ${root}`);
    seen.push(root);
    if (existingRoot) identity(root);
    else newCacheDir = root;
    for (const name of HOST_FILES[host]) {
      if (only && !only.includes(name)) continue;
      const contents = readFileSync(checkedPath(whitelistPath(source, name), 'file'));
      const destination = whitelistPath(root, name);
      const current = checkedPath(destination, 'file', { missing: true });
      verifyBaseline(host, name, destination);
      const preserve = host === 'antigravity' && name === MCP_CONFIG && !overwriteMcpConfig;
      const action = !current ? 'add' : preserve ? 'preserved' : contents.equals(readFileSync(current)) ? 'unchanged' : 'update';
      plan.push({ host, root, name, destination, contents, action, preserve });
    }
  }
  if (!dryRun) {
    if (newCacheDir) {
      checkedPath(dirname(newCacheDir), 'directory');
      mkdirSync(newCacheDir);
    }
    for (const { host, name, action, destination, contents, preserve } of plan) {
      if (action === 'unchanged' || action === 'preserved') continue;
      checkedPath(destination, 'file', { missing: true });
      const parent = dirname(destination);
      mkdirSync(parent, { recursive: true });
      checkedPath(parent, 'directory');
      const temporary = join(parent, `.gws-sync-${randomUUID()}.tmp`);
      writeFileSync(temporary, contents, { flag: 'wx' });
      try {
        checkedPath(destination, 'file', { missing: true });
        verifyBaseline(host, name, destination);
        if (preserve) {
          // Publish a missing config atomically without overwriting one created after the plan.
          try {
            linkSync(temporary, destination);
          } catch (error) {
            if (error.code !== 'EEXIST') throw error;
          }
        } else {
          renameSync(temporary, destination);
        }
      } finally {
        rmSync(temporary, { force: true });
      }
    }
  }
  return { dryRun, files: plan.map(({ host, root, name, action }) => ({ host, root, name, action })) };
}

function versionedCodexDir(version, cacheRoot) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid package version for Codex cache');
  return join(checkedPath(cacheRoot, 'directory'), version);
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT) {
  try {
    const { values } = parseArgs({ options: {
      'dry-run': { type: 'boolean' }, apply: { type: 'boolean' },
      'antigravity-only': { type: 'boolean' },
      'codex-dir': { type: 'string' }, 'overwrite-mcp-config': { type: 'boolean' },
    } });
    if (values.apply && values['dry-run']) throw new Error('Choose --dry-run or --apply');
    if (values['antigravity-only'] && values['codex-dir'] !== undefined) throw new Error('Conflicting sync targets');
    if (values['codex-dir'] !== undefined && !values['codex-dir'].trim()) throw new Error('--codex-dir requires a directory');
    const result = syncLocalPlugins({
      targets: {
        antigravity: join(homedir(), '.gemini', 'config', 'plugins', 'gemini-web-studio'),
        ...(values['codex-dir'] !== undefined && { codex: values['codex-dir'] }),
      },
      dryRun: !values.apply,
      overwriteMcpConfig: values['overwrite-mcp-config'],
      codexCacheRoot: values['antigravity-only'] ? undefined : DEFAULT_CODEX_CACHE,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
