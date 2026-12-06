import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SCRIPT = fileURLToPath(import.meta.url);
const SOURCE = resolve(dirname(SCRIPT), '..');
const COMMON_FILES = [
  'plugin.json', 'README.md', 'storage.config.example.json', 'assets/logo.svg', 'examples/AGENTS.auto.md',
  'mcp/archive.mjs', 'mcp/brief.mjs', 'mcp/chrome-cdp.mjs', 'mcp/context.mjs', 'mcp/server.mjs',
  'skills/gemini-web/SKILL.md', 'skills/gemini-web/agents/openai.yaml',
];
const HOST_FILES = {
  antigravity: [...COMMON_FILES, 'mcp_config.json'],
  codex: [...COMMON_FILES, '.codex-plugin/plugin.json', '.mcp.json'],
};
const PROTECTED = ['storage.config.json', 'skills/zhixia-local-docs/'];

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
  if (JSON.parse(readFileSync(path, 'utf8')).name !== 'gemini-web-studio') {
    throw new Error(`Expected a Gemini Web Studio installation: ${root}`);
  }
}

function whitelistPath(root, name) {
  const key = name.toLowerCase();
  if (!/^(?:[\w.-]+\/)*[\w.-]+$/.test(name) || name.split('/').some((part) => part === '.' || part === '..') ||
      key === PROTECTED[0] || key === PROTECTED[1].slice(0, -1) || key.startsWith(PROTECTED[1])) {
    throw new Error(`Forbidden sync entry: ${name}`);
  }
  return join(root, name);
}

export function syncLocalPlugins({ sourceRoot = SOURCE, targets, dryRun = true }) {
  const source = checkedPath(sourceRoot, 'directory');
  identity(source);
  const seen = [source];
  const plan = [];
  for (const [host, target] of Object.entries(targets)) {
    if (!Object.hasOwn(HOST_FILES, host)) throw new Error(`Unknown sync host: ${host}`);
    const root = checkedPath(target, 'directory');
    if (seen.some((path) => !relative(path, root))) throw new Error(`Duplicate sync root: ${root}`);
    seen.push(root);
    identity(root);
    for (const name of HOST_FILES[host]) {
      const contents = readFileSync(checkedPath(whitelistPath(source, name), 'file'));
      const destination = whitelistPath(root, name);
      const current = checkedPath(destination, 'file', { missing: true });
      const action = !current ? 'add' : contents.equals(readFileSync(current)) ? 'unchanged' : 'update';
      plan.push({ host, root, name, destination, contents, action });
    }
  }
  if (!dryRun) {
    for (const { action, destination, contents } of plan) {
      if (action === 'unchanged') continue;
      checkedPath(destination, 'file', { missing: true });
      const parent = dirname(destination);
      mkdirSync(parent, { recursive: true });
      checkedPath(parent, 'directory');
      const temporary = join(parent, `.gws-sync-${randomUUID()}.tmp`);
      writeFileSync(temporary, contents, { flag: 'wx' });
      try {
        checkedPath(destination, 'file', { missing: true });
        renameSync(temporary, destination);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
  }
  return { dryRun, files: plan.map(({ host, root, name, action }) => ({ host, root, name, action })) };
}

function installedCodexDir() {
  const base = checkedPath(join(process.env.CODEX_HOME || join(homedir(), '.codex'),
    'plugins', 'cache', 'gemini-web-studio-local', 'gemini-web-studio'), 'directory');
  const versions = readdirSync(base).filter((name) => /^\d+\.\d+\.\d+$/.test(name));
  versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  if (!versions.length) throw new Error(`No installed Codex version under ${base}`);
  return join(base, versions[0]);
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT) {
  try {
    const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' } } });
    if (values.apply && values['dry-run']) throw new Error('Choose --dry-run or --apply');
    const result = syncLocalPlugins({
      targets: {
        antigravity: join(homedir(), '.gemini', 'config', 'plugins', 'gemini-web-studio'),
        codex: installedCodexDir(),
      },
      dryRun: !values.apply,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
