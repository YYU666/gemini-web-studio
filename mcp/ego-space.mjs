import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, FLOW_HOME, localText, plainDirectory } from './flow-browser.mjs';

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export const flowName = 'GWS-flow';

// Kernel-owned lifetime, no stale PID guessing or scavenging. Serialize
// admission through finish, and independently fence an orphaned CLI round.
export async function flowLease(kind) {
  const key = 'gws-flow-' + kind + '-' + digest(FLOW_HOME.toLowerCase());
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\' + key : '\0' + key;
  const server = createServer(client => client.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', () => reject(Object.assign(Error(), { status: 'EGO_SPACE_BUSY' })));
    server.listen(pipe, resolve);
  });
  return () => server.close();
}

const marker = join(FLOW_HOME, 'ego-space.sha256');
export function checkUnresolved() {
  plainDirectory(FLOW_HOME, true);
  check(!lstatSync(join(FLOW_HOME, 'generation.lock'), { throwIfNoEntry: false }), 'PRIOR_ATTEMPT_UNRESOLVED');
}

export function forgetSpace() {
  plainDirectory(FLOW_HOME, true);
  if (localText(marker)) unlinkSync(marker);
}

// Only a digest of the document and Space identity crosses rounds. Never
// persist page.targetId, a URL, an account, page text or browser credentials.
export async function idleDocument(scope) {
  const p = scope.page;
  const inspect = async () => {
    const { frameTree } = await scope.step(p, () => p.cdp('Page.getFrameTree', {}));
    const { loaderId, url } = frameTree.frame;
    check(loaderId && /^https:\/\/flow\.google\.com\/(?:project\/[\w-]+\/?)?$/.test(url) &&
      url === await scope.step(p, () => p.url()), 'EGO_SPACE_UNVERIFIED');
    return digest([flowName, scope.id, loaderId, url]);
  };
  const before = await inspect();
  const idle = await scope.step(p, () => p.evaluate(function flowIdle() {
    const visible = el => el.getClientRects().length && el.checkVisibility({ opacityProperty: true });
    const active = selector => [...document.querySelectorAll(selector)].filter(visible);
    if (document.readyState !== 'complete' || !document.body ||
        (document.hasFocus() && document.activeElement?.isContentEditable) ||
        active('[role=dialog],[role=alertdialog],[role=progressbar],[aria-busy=true],progress,iframe,flow-reference-image,[data-reference-image]').length ||
        document.querySelector('input[type=file]')?.files?.length ||
        active('textarea,input,[contenteditable=true]').some(el => (el.value || el.textContent || '').trim()) ||
        /sign in|log in|captcha|verify (you|your)|登录|登入|驗證您|验证您/i.test(document.body.innerText)) return false;
    const headers = active('button,[role=button],a').filter(el => /^Google (Account|帐号|帳戶|账号)/i.test(el.ariaLabel || ''));
    return headers.length === 1 && (location.pathname === '/' ?
      active('button,[role=button]').some(el => /^(add\s+)?(New project|新建项目|新增專案)$/i.test(el.innerText.trim())) :
      active('flow-prompt-box').length === 1);
  }));
  check(idle === true && before === await inspect(), 'EGO_SPACE_UNVERIFIED');
  await scope.guard(p);
  const events = await p.events();
  check(Array.isArray(events) && !events.some(e =>
    /^Page\.(frameScheduledNavigation|frameRequestedNavigation|frameStartedNavigating|frameStartedLoading)$/.test(e.method)), 'EGO_SPACE_UNVERIFIED');
  return before;
}

export async function rememberIdle(scope) {
  const href = await scope.step(scope.page, () => scope.page.url());
  const expected = 'https://flow.google.com/' + (scope.project ? 'project/' + scope.project : '');
  check(href === expected || (scope.project && href === expected + '/'), 'EGO_SPACE_UNVERIFIED');
  const hash = await idleDocument(scope);
  check(href === await scope.step(scope.page, () => scope.page.url()), 'EGO_SPACE_UNVERIFIED');
  plainDirectory(FLOW_HOME, true);
  mkdirSync(FLOW_HOME, { recursive: true });
  plainDirectory(FLOW_HOME);
  const file = join(FLOW_HOME, randomUUID() + '.tmp');
  writeFileSync(file, digest([flowName, scope.id]) + ':' + hash, { flag: 'wx', mode: 0o600 });
  try { renameSync(file, marker); } catch (e) { unlinkSync(file); throw e; }
}

export function knownSpace(id) {
  checkUnresolved();
  const [identity, hash] = localText(marker).split(':');
  check(identity === digest([flowName, id]), 'EGO_SPACE_UNVERIFIED');
  return hash;
}

export async function verifyIdle(scope) {
  const hash = knownSpace(scope.id);
  check(/^[a-f0-9]{64}$/.test(hash) && hash === await idleDocument(scope), 'EGO_SPACE_UNVERIFIED');
  checkUnresolved();
}
