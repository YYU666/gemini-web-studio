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

const pending = /^Page\.(frameScheduledNavigation|frameRequestedNavigation|frameStartedNavigating|frameStartedLoading)$/;
const committed = /^Page\.(frameNavigated|navigatedWithinDocument|frameDetached|documentOpened)$/;

// Frame IDs are scoped to one Page, not to a TaskSpace. Never infer a child
// from the destination alone: the main frame could navigate to that same URL.
export function navigationFence(href, status = 'PAGE_CHANGED') {
  const origin = new URL(href).origin;
  const children = new Map();
  let root, loader;
  const id = value => typeof value === 'string' && value.trim().length > 0;
  const trusted = url => {
    if (url === 'about:blank') return true;
    if (typeof url !== 'string' || !URL.canParse(url)) return false;
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password &&
      (u.origin === origin || u.origin === 'https://ogs.google.com');
  };
  const parentKnown = parent => parent === root || children.has(parent);
  function detach(key) {
    children.delete(key);
    for (const [child, parent] of children) if (parent === key) detach(child);
  }
  function observe(tree) {
    const frame = tree?.frame;
    check(id(frame?.id) && !frame.parentId && id(frame.loaderId) &&
      frame.url + (frame.urlFragment || '') === href &&
      (!root || (root === frame.id && loader === frame.loaderId)), status);
    root = frame.id;
    loader = frame.loaderId;
    function visit(node) {
      for (const child of node.childFrames || []) {
        const f = child.frame;
        check(id(f?.id) && f.id !== root && f.parentId === node.frame.id, status);
        if (trusted(f.url)) {
          check(!children.has(f.id) || children.get(f.id) === f.parentId, status);
          children.set(f.id, f.parentId);
          visit(child);
        } else detach(f.id);
      }
    }
    visit(tree);
  }
  function drain(events, pendingOnly = false) {
    check(root && Array.isArray(events), status);
    for (const event of events) {
      check(typeof event?.method === 'string', status);
      const { method, params = event } = event;
      if (method === 'Page.frameAttached') {
        if (id(params?.frameId) && params.frameId !== root && parentKnown(params.parentFrameId)) {
          check(params.frameId !== params.parentFrameId &&
            (!children.has(params.frameId) || children.get(params.frameId) === params.parentFrameId), status);
          children.set(params.frameId, params.parentFrameId);
        }
        continue;
      }
      if (!pending.test(method) && (pendingOnly || !committed.test(method))) continue;
      const full = method === 'Page.frameNavigated' || method === 'Page.documentOpened';
      const frame = full ? params?.frame : null;
      const key = full ? frame?.id : params?.frameId;
      check(id(key) && key !== root, status);
      check([params.frameId, params.frame?.id, event.frameId, event.frame?.id]
        .every(value => value === undefined || value === key), status);
      if (full) {
        check(parentKnown(frame.parentId) && frame.parentId !== key && trusted(frame.url) &&
          (!children.has(key) || children.get(key) === frame.parentId), status);
        children.set(key, frame.parentId);
      }
      check(children.has(key) && (params.url === undefined || trusted(params.url)), status);
      if (method === 'Page.frameDetached' && params.reason !== 'swap') detach(key);
    }
  }
  function begin(events, destinations) {
    check(Array.isArray(events), status);
    const committedAt = events.findLastIndex(e => {
      const params = e?.params ?? e;
      return e?.method === 'Page.frameNavigated' && params.frame?.id === root &&
        !params.frame.parentId && params.frame.loaderId === loader;
    });
    // For our own goto / new-project gesture there can be at most one
    // matching commit. Never rebase across a reload or a trip away and back.
    if (destinations) {
      for (const [index, e] of events.entries()) {
        const params = e?.params ?? e;
        check(typeof e?.method === 'string', status);
        const frame = params.frame;
        if (e.method === 'Page.frameNavigated' && !frame?.parentId) {
          check(index === committedAt && frame.url + (frame.urlFragment || '') === href, status);
        }
        if (params.frameId === root || frame?.id === root) {
          check((params.frameId === undefined || params.frameId === root) &&
            (frame === undefined || frame.id === root) && (e.frameId === undefined || e.frameId === root) &&
            (e.frame === undefined || e.frame.id === root), status);
          if (pending.test(e.method) && index < committedAt) {
            check((params.url === undefined || destinations.includes(params.url)) &&
              (params.loaderId === undefined || params.loaderId === loader), status);
          }
          if (committed.test(e.method) && index !== committedAt) {
            check(e.method === 'Page.navigatedWithinDocument' && params.url === href, status);
          }
        }
      }
    }
    // historyApi does not cancel a redirect. An explicit clear applies only
    // to the scheduled navigation of this frame, never to a started load.
    let scheduled = false;
    for (const e of events.slice(committedAt + 1)) {
      const params = e?.params ?? e;
      if (params?.frameId === root && e.method === 'Page.frameScheduledNavigation') scheduled = true;
      else if (params?.frameId === root && e.method === 'Page.frameClearedScheduledNavigation') scheduled = false;
      else drain([e], true);
    }
    check(!scheduled, status);
  }
  return { observe, drain, begin };
}

// Only a digest of the document and Space identity crosses rounds. Never
// persist page.targetId, a URL, an account, page text or browser credentials.
export async function idleDocument(scope) {
  const p = scope.page;
  let fence;
  const inspect = async () => {
    const { frameTree } = await scope.step(p, () => p.cdp('Page.getFrameTree', {}));
    const { id, loaderId, url } = frameTree.frame;
    check(loaderId && /^https:\/\/flow\.google\.com\/(?:project\/[\w-]+\/?)?$/.test(url) &&
      url === await scope.step(p, () => p.url()), 'EGO_SPACE_UNVERIFIED');
    fence ??= navigationFence(url, 'EGO_SPACE_UNVERIFIED');
    fence.observe(frameTree);
    return digest([flowName, scope.id, id, loaderId, url]);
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
  if (scope.document) await scope.document.verify();
  else fence.drain(await scope.step(p, () => p.events()));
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
