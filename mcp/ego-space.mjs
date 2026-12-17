import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { check, entryKind, FLOW, FLOW_HOME, flowProject, guardError, localText, plainDirectory } from './flow-browser.mjs';
import { binding } from './flow.mjs';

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
const changesDocument = /^Page\.(frameNavigated|navigatedWithinDocument|frameDetached|documentOpened)$/;
const id = value => typeof value === 'string' && value.trim().length > 0;
const rootFrame = f => id(f?.id) && f.parentId === undefined && f.parentFrameId === undefined &&
  (f.frameId === undefined || f.frameId === f.id);
const redirectOnly = source => !source.unreachableUrl && !source.urlFragment &&
  !['reload', 'reloadBypassingCache', 'restore', 'restoreWithPost', 'historyDifferentDocument',
    'historySameDocument', 'historyApi'].includes(source.navigationType) &&
  !['reload', 'httpHeaderRefresh', 'metaTagRefresh'].includes(source.reason);

// The existing product entry remains the goto target. Only this exact
// alternate landing is recognized by the ego Flow backend.
const labsHome = 'https://labs.google/fx/tools/flow';
// Only exact Flow routes have slash aliases. Keep origin and project ID
// in both the live document comparison and the cross-round digest.
export const flowHref = href => href === FLOW || href === labsHome ? href + '/' :
  flowProject(href) ? href.replace(/\/$/, '') : href;
export const isFlowHome = href => [FLOW + '/', labsHome + '/'].includes(flowHref(href));
export const isFlowDocument = href => isFlowHome(href) || !!flowProject(href);
export const oneHome = Object.freeze(['https://one.google.com/', 'https://one.google.com/?g1_landing_page=1']);

function frameKind(url) {
  if (url === undefined) return 'missing';
  if (url === '') return 'empty';
  if (typeof url !== 'string') return 'unknown';
  return /^https?:/i.test(url) ? 'other_origin' : 'other_scheme';
}

// The root comes from the target's frame tree, never from a URL or
// an attach event. A different parentless document is another root.
function identify(event, root, status, phase) {
  const { method, params = event } = event;
  const full = method === 'Page.frameNavigated' || method === 'Page.documentOpened';
  const frame = params?.frame;
  const key = full ? frame?.id : params?.frameId;
  const context = { phase, event: method, frame: key === root ? 'root' : 'unknown' };
  check(id(key), status, 'FRAME_INVALID', context);
  const sources = [params, frame, event, event.frame].filter(Boolean);
  const parents = sources.flatMap(s => [s.parentId, s.parentFrameId]).filter(v => v !== undefined);
  check(sources.every(s => [s.id, s.frameId].every(v => v === undefined || v === key)) &&
    parents.every(v => id(v) && v === parents[0] && v !== key) &&
    (key !== root || (!parents.length && method !== 'Page.frameAttached')),
  status, 'FRAME_CONFLICT', context);
  check(key === root || !full || id(frame.parentId), status, 'ROOT_CHANGED', context);
  return { key, frame, full, context, sources };
}

// A within-document notification never supplies a new loader or cancels a
// pending navigation. Check both the SDK envelope and the CDP params.
function sameDocument(params, sources, loader) {
  return [undefined, 'historyApi', 'other', 'navigation'].includes(params.navigationType) &&
    sources.every(s => (s.navigationType === undefined || s.navigationType === params.navigationType) &&
      (s.loaderId === undefined || s.loaderId === loader) && s.reason === undefined &&
      (s.url === undefined || s.url === params.url) &&
      [s.urlFragment, s.unreachableUrl].every(v => v === undefined || v === ''));
}

function checkTree(tree, root, status, phase, visit) {
  const seen = new Set([root]);
  function walk(node) {
    for (const child of node.childFrames || []) {
      const f = child?.frame;
      check(id(f?.id) && !seen.has(f.id) && f.parentId === node.frame.id &&
        (f.frameId === undefined || f.frameId === f.id) && (f.parentFrameId === undefined || f.parentFrameId === f.parentId),
      status, 'FRAME_INVALID', { phase, frame: 'child' });
      seen.add(f.id);
      if (!visit || visit(f)) walk(child);
    }
  }
  walk(tree);
}

// Frame IDs are scoped to one Page, not to a TaskSpace. Never infer a child
// from the destination alone: the main frame could navigate to that same URL.
export function navigationFence(href, status = 'PAGE_CHANGED', landing = false) {
  href = flowHref(href);
  const origin = new URL(href).origin;
  const flowOrProof = isFlowDocument(href) || oneHome.includes(href);
  landing &&= isFlowDocument(href);
  const children = new Map();
  let root, loader, projectRoute = false;
  const phase = status === 'EGO_SPACE_UNVERIFIED' ? 'idle' : 'operation';
  const rootDetails = { phase, frame: 'root' };
  function details(e, key) {
    return { phase, event: e?.method, frame: key === root ? 'root' : children.has(key) ? 'child' : 'unknown' };
  }
  const trusted = url => {
    if (url === 'about:blank' || (flowOrProof && url === 'about:srcdoc')) return true;
    if (typeof url !== 'string' || !URL.canParse(url)) return false;
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    if (!flowOrProof) {
      return u.origin === origin || u.origin === 'https://ogs.google.com' ||
        (origin === 'https://gemini.google.com' && u.origin === 'https://accounts.google.com' && u.pathname === '/RotateCookiesPage');
    }
    if (!/^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?#]|$)/i.test(url) || /[\\\x00-\x20\x7f]/.test(url)) return false;
    return u.origin === origin || /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:google|gstatic)\.com$/.test(u.hostname);
  };
  const parentKnown = parent => parent === root || children.has(parent);
  function detach(key) {
    children.delete(key);
    for (const [child, parent] of children) if (parent === key) detach(child);
  }
  function observe(tree) {
    const frame = tree?.frame;
    check(rootFrame(frame) && id(frame.loaderId), status, 'ROOT_MISSING', rootDetails);
    check(!root || root === frame.id, status, 'ROOT_CHANGED', rootDetails);
    check(!root || loader === frame.loaderId, status, 'LOADER_CHANGED', rootDetails);
    check(!frame.unreachableUrl && (flowOrProof ? !frame.urlFragment && flowHref(frame.url) === href :
      frame.url + (frame.urlFragment || '') === href), status, 'URL_CHANGED', rootDetails);
    root = frame.id;
    loader = frame.loaderId;
    checkTree(tree, root, status, phase, landing ? undefined : f => {
      // Only a verified Flow or One child snapshot may be empty. Keep walking its
      // descendants and require real destinations for navigation events.
      const placeholder = flowOrProof && f.url === '' && [f.unreachableUrl, f.urlFragment].every(v => v === undefined || v === '');
      if (!placeholder && (!trusted(f.url) || f.unreachableUrl || (flowOrProof && f.url.startsWith('about:') && f.urlFragment))) {
        check(!flowOrProof && id(f.url), status, 'FRAME_DESTINATION',
          { phase, frame: 'child', frameKind: f.unreachableUrl ? 'unreachable' : frameKind(f.url) });
        detach(f.id);
        return false;
      }
      check(!children.has(f.id) || children.get(f.id) === f.parentId, status, 'FRAME_CONFLICT', { phase, frame: 'child' });
      children.set(f.id, f.parentId);
      return true;
    });
  }
  const loadingEvent = 'Page.frameStartedLoading';
  function needsTail(events, transition = false) {
    if ((!projectRoute && !transition) || !Array.isArray(events)) return false;
    const last = events.findLast(e => (e?.params ?? e)?.frameId === root &&
      (pending.test(e?.method) || changesDocument.test(e?.method)));
    return last?.method === loadingEvent;
  }
  function checkLoader(sources, context) {
    check(sources.every(s => s.loaderId === undefined || s.loaderId === loader), status, 'LOADER_CHANGED', context);
  }
  function checkLoading(sources, context) {
    checkLoader(sources, context);
    check(sources.every(s => s.url === undefined && s.urlFragment === undefined && s.unreachableUrl === undefined &&
      s.reason === undefined && s.navigationType === undefined), status, 'NAVIGATION_PENDING', context);
  }
  function drain(events, pendingOnly = false) {
    check(root && Array.isArray(events), status, 'EVENT_BATCH', { phase });
    let loading = false;
    for (const event of events) {
      check(typeof event?.method === 'string', status, 'EVENT_INVALID', { phase });
      const { method, params = event } = event;
      if (!pending.test(method) && !changesDocument.test(method) && method !== 'Page.frameAttached') continue;
      const { key, frame, full, sources } = identify(event, root, status, phase);
      if (landing && key !== root) continue;
      const context = details(event, key);
      // A bare loading notification has no destination. Only an independently
      // verified restatement of this exact project can complete the pair.
      if (key === root && projectRoute && method === loadingEvent) {
        check(!loading, status, 'NAVIGATION_PENDING', context);
        checkLoading(sources, context);
        loading = true;
        continue;
      }
      if (key === root && projectRoute && method === 'Page.navigatedWithinDocument') {
        checkLoader(sources, context);
        check(flowHref(params.url) === href && sameDocument(params, sources, loader),
          status, 'NAVIGATION_COMMITTED', context);
        loading = false;
        continue;
      }
      if (flowOrProof && key !== root) {
        const attaching = method === 'Page.frameAttached';
        if (!full && !attaching) check(children.has(key), status, 'FRAME_UNKNOWN', context);
        if (attaching) check(parentKnown(params.parentFrameId), status, 'FRAME_CONFLICT', context);
        const target = full ? frame.url : params.url;
        const needsURL = full || (method !== 'Page.frameStartedLoading' && pending.test(method)) ||
          method === 'Page.navigatedWithinDocument';
        check((!needsURL || trusted(target)) && sources.every(s => !s.unreachableUrl &&
          (s.url === undefined || (trusted(s.url) && (!needsURL || s.url === target))) &&
          (!s.urlFragment || (typeof target === 'string' && target.startsWith('https:')))),
          status, 'FRAME_DESTINATION', { ...context, frameKind: sources.some(s => s.unreachableUrl) ?
            'unreachable' : frameKind(target) });
      }
      if (method === 'Page.frameAttached') {
        if (id(params?.frameId) && params.frameId !== root && parentKnown(params.parentFrameId)) {
          check(params.frameId !== params.parentFrameId &&
            (!children.has(params.frameId) || children.get(params.frameId) === params.parentFrameId),
          status, 'FRAME_CONFLICT', details(event, params.frameId));
          children.set(params.frameId, params.parentFrameId);
        }
        continue;
      }
      if (!pending.test(method) && (pendingOnly || !changesDocument.test(method))) continue;
      check(key !== root, status, pending.test(method) ? 'NAVIGATION_PENDING' : 'NAVIGATION_COMMITTED', context);
      if (full) {
        check(parentKnown(frame.parentId) && frame.parentId !== key &&
          (!children.has(key) || children.get(key) === frame.parentId), status, 'FRAME_CONFLICT', context);
        check(trusted(frame.url) && !frame.unreachableUrl, status, 'FRAME_DESTINATION',
          { ...context, frameKind: frame.unreachableUrl ? 'unreachable' : frameKind(frame.url) });
        children.set(key, frame.parentId);
      }
      check(children.has(key), status, 'FRAME_UNKNOWN', context);
      check(params.url === undefined || trusted(params.url), status, 'FRAME_DESTINATION',
        { ...context, frameKind: frameKind(params.url) });
      if (method === 'Page.frameDetached' && params.reason !== 'swap') detach(key);
    }
    check(!loading, status, 'NAVIGATION_PENDING', { ...rootDetails, event: loadingEvent });
  }
  function begin(events, destinations, previous) {
    check(Array.isArray(events), status, 'EVENT_BATCH', { phase });
    if (flowOrProof) {
      // Resumed goto, project creation and One have no fresh-page exception.
      // Admit only the prefix of one owned root commit on this exact loader.
      const create = previous && isFlowHome(previous.href) && !!flowProject(href);
      const returning = previous && !!flowProject(previous.href) && isFlowHome(href);
      const route = create || returning;
      const sameLoader = route && loader === previous.loader;
      if (route) {
        check(destinations?.some(d => flowHref(d) === href), status, 'INITIAL_DESTINATION', rootDetails);
        check(root === previous.root, status, 'ROOT_CHANGED', rootDetails);
        check(!sameLoader || new URL(previous.href).origin === origin, status, 'INITIAL_DESTINATION', rootDetails);
      }
      const oneProof = oneHome.includes(href);
      let started, landed = false, prefix = false, routed = false, loading = false, landedUrl = null;
      for (const e of events) {
        const method = e?.method;
        check(typeof method === 'string', status, 'EVENT_INVALID', { phase });
        if (!pending.test(method) && !changesDocument.test(method) && method !== 'Page.frameAttached') continue;
        const { key, frame, sources, context } = identify(e, root, status, phase);
        if (key !== root) { drain([e]); continue; }
        const url = method === 'Page.frameNavigated' ? frame.url : (e.params ?? e).url;
        if (sameLoader && method === loadingEvent) {
          check(!started && !loading, status, 'NAVIGATION_PENDING', context);
          checkLoading(sources, context);
          loading = true;
          continue;
        }
        if (oneProof && landed && method === 'Page.navigatedWithinDocument') {
          checkLoader(sources, context);
          check(!loading && sameDocument(e.params ?? e, sources, loader) && oneHome.includes(url),
            status, 'NAVIGATION_COMMITTED', context);
          landedUrl = url;
          continue;
        }
        if (route && method === 'Page.navigatedWithinDocument') {
          check(sameLoader, status, 'LOADER_CHANGED', context);
          checkLoader(sources, context);
          check(!started, status, 'NAVIGATION_PENDING', { ...context, event: started });
          check(!landed && sameDocument(e.params ?? e, sources, loader), status, 'NAVIGATION_COMMITTED', context);
          // Only a leading canonicalization of the verified source home may
          // precede the target. After entry even one hop back is fatal.
          if (create && !routed && flowHref(url) === previous.href) prefix = true;
          else {
            check(flowHref(url) === href, status, 'INITIAL_DESTINATION', context);
            loading = false;
            routed = true;
          }
          continue;
        }
        check(!loading && !landed && !prefix && !routed && sources.every(s => redirectOnly(s) && (s.url === undefined || s.url === url) &&
          (s.loaderId === undefined || s.loaderId === loader)), status, 'INITIAL_COMMIT', context);
        if (method === 'Page.frameNavigated') {
          const validCommit = oneProof ? oneHome.includes(url) : flowHref(url) === href;
          check(!sameLoader && frame.loaderId === loader && validCommit, status, 'INITIAL_COMMIT', context);
          landed = true;
          landedUrl = url;
        } else {
          check(pending.test(method) && ((destinations ?? [href]).some(d => flowHref(d) === flowHref(url)) ||
            (method === 'Page.frameStartedLoading' && url === undefined)), status, 'INITIAL_DESTINATION', context);
          started = method;
        }
      }
      check(!started || landed, status, 'NAVIGATION_PENDING', { ...rootDetails, event: started });
      check(!landed || flowHref(landedUrl) === href, status, 'INITIAL_COMMIT', rootDetails);
      check(!loading, status, 'NAVIGATION_PENDING', { ...rootDetails, event: loadingEvent });
      check(!prefix || routed, status, 'INITIAL_DESTINATION', rootDetails);
      projectRoute = create && (sameLoader || landed);
      return;
    }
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
        check(typeof e?.method === 'string' && params, status, 'EVENT_INVALID', { phase });
        const frame = params.frame;
        if (e.method === 'Page.frameNavigated' && !frame?.parentId) {
          check(index === committedAt && frame.url + (frame.urlFragment || '') === href,
            status, 'INITIAL_COMMIT', details(e, frame?.id));
        }
        if (params.frameId === root || frame?.id === root) {
          check((params.frameId === undefined || params.frameId === root) &&
            (frame === undefined || frame.id === root) && (e.frameId === undefined || e.frameId === root) &&
            (e.frame === undefined || e.frame?.id === root), status, 'FRAME_CONFLICT', details(e, root));
          if (pending.test(e.method) && index < committedAt) {
            check((params.url === undefined || destinations.includes(params.url)) &&
              (params.loaderId === undefined || params.loaderId === loader), status, 'INITIAL_DESTINATION', details(e, root));
          }
          if (changesDocument.test(e.method) && index !== committedAt) {
            check(e.method === 'Page.navigatedWithinDocument' && params.url === href,
              status, 'NAVIGATION_COMMITTED', details(e, root));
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
    check(!scheduled, status, 'NAVIGATION_PENDING', { ...rootDetails, event: 'Page.frameScheduledNavigation' });
  }
  return { observe, drain, begin, needsTail, href, get root() { return root; }, get loader() { return loader; },
    activate() { landing = false; } };
}

// Serialized for Page.evaluate. Return no DOM text or account identifiers.
export async function flowIdle([account, framesOnly] = []) {
  const visible = el => el.getClientRects().length && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const active = selector => [...document.querySelectorAll(selector)].filter(visible);
  if (active('iframe').length) return 'VISIBLE_FRAME';
  if (framesOnly) return !active('[role=alert],[role=alertdialog]').length || 'BUSY';
  if (document.readyState !== 'complete' || !document.body) return 'LOADING';
  if (document.hasFocus() && document.activeElement?.isContentEditable) return 'FOCUSED_EDITOR';
  if (active('[role=dialog],[role=alertdialog],[role=alert],dialog,[role=progressbar],[aria-busy=true],progress,flow-reference-image,[data-reference-image]').length) return 'BUSY';
  if ([...document.querySelectorAll('input[type=file]')].some(el => el.files?.length || visible(el))) return 'FILE_SELECTED';
  if (active('textarea,input,[contenteditable=true]').some(el => (el.value || el.textContent || '').trim())) return 'DRAFT';
  if (/sign in|log in|captcha|verify (you|your)|登录|登入|驗證您|验证您/i.test(document.body.innerText)) return 'AUTH_SCREEN';
  const accounts = () => active('button,[role=button],a').filter(el => /^Google (Account|帐号|帳戶|账号)/i.test(el.ariaLabel || ''));
  const headers = accounts();
  if (headers.length !== 1) return 'ACCOUNT_HEADER';
  if (!account) return 'BINDING_REQUIRED';
  const label = headers[0].ariaLabel;
  const ids = label.toLowerCase().match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/g);
  if (ids?.length !== 1) return 'ACCOUNT_HEADER';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ids[0]));
  const current = accounts();
  if (current.length !== 1 || current[0].ariaLabel !== label || headers[0].ariaLabel !== label ||
      !headers[0].isConnected || !visible(headers[0]) ||
      Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('') !== account) {
    return 'ACCOUNT_MISMATCH';
  }
  if (active('flow-prompt-box').length === 1) return true;
  if (location.pathname !== '/' && !['https://labs.google/fx/tools/flow', 'https://labs.google/fx/tools/flow/'].includes(location.href)) return 'PROMPT_BOX';
  return active('button,[role=button]').some(el => /^(add\s+)?(New project|新建项目|新增專案)$/i.test(el.innerText.trim())) || 'NEW_PROJECT';
}

function idleFailure(idle, phase) {
  if (idle === true) return;
  if (idle === 'ACCOUNT_MISMATCH') return guardError('ACCOUNT_MISMATCH');
  return guardError('EGO_SPACE_UNVERIFIED', 'IDLE_CONDITION', { idle: idle || 'UNKNOWN', phase });
}

// Only the caller that just created p1 may enter this one-shot bootstrap.
// No page action runs here. Consume each event in order, including events
// preceding the last home commit. History cannot discharge a pending load.
export async function bootstrapHome(scope) {
  const p = scope.page;
  const step = fn => scope.step(p, fn);
  const blank = 'about:blank';
  const status = 'PAGE_CHANGED';
  const rootContext = { phase: 'bootstrap', frame: 'root' };
  check(scope.fresh && !scope.document, status, 'INITIAL_PAGE', rootContext);
  scope.fresh = false;
  await step(() => p.cdp('Page.enable', {}));
  const tree = async () => (await step(() => p.cdp('Page.getFrameTree', {})))?.frameTree;
  let root, entry, entryCommit, started, scheduled, expectedLoader, committed, initialized, observed;
  function consume(events, beforeGoto = false) {
    check(Array.isArray(events), status, 'EVENT_BATCH', rootContext);
    let changed = false;
    for (const event of events) {
      const method = event?.method;
      const params = event?.params ?? event;
      check(typeof method === 'string', status, 'EVENT_INVALID', rootContext);
      if (!pending.test(method) && !changesDocument.test(method) &&
          method !== 'Page.frameClearedScheduledNavigation' && method !== 'Page.frameAttached') continue;
      const { key, frame, full, context, sources } = identify(event, root, status, 'bootstrap');
      // Hidden frames can load, swap or disappear while the old document
      // unloads. Never replay this traffic into the operation fence.
      if (key !== root) continue;
      changed = true;
      const url = full ? frame.url : params.url;
      const allowed = beforeGoto ? entry && entryKind(url) === entry : isFlowHome(url) ||
        (url === blank && entry === 'about_blank' && !committed);
      check(sources.every(s => !s.urlFragment && !s.unreachableUrl && (s.url === undefined || s.url === url)) &&
        (allowed || (url === undefined && ['Page.frameStartedLoading', 'Page.frameClearedScheduledNavigation'].includes(method))),
        status, 'INITIAL_DESTINATION', context);
      if (!beforeGoto && method === 'Page.navigatedWithinDocument') {
        // SPA initialization can restate an already identified home. It
        // cannot establish a loader, finish a load or clear a redirect.
        const doc = committed ?? observed;
        check(doc && flowHref(url) === flowHref(doc.href) &&
          [undefined, 'historyApi', 'other', 'navigation'].includes(params.navigationType) &&
          sources.every(s => (s.navigationType === undefined || s.navigationType === params.navigationType) &&
            (s.loaderId === undefined || s.loaderId === doc.loader) && s.reason === undefined),
        status, 'NAVIGATION_COMMITTED', context);
        if (committed) committed.href = url;
        continue;
      }
      check(!committed && sources.every(s => redirectOnly(s) &&
        (s.loaderId === undefined || s.loaderId === (full ? frame.loaderId : params.loaderId))),
        status, 'NAVIGATION_COMMITTED', context);
      if (method === 'Page.frameNavigated') {
        check(id(frame.loaderId) && (!expectedLoader || frame.loaderId === expectedLoader),
          status, 'INITIAL_COMMIT', context);
        if (beforeGoto) {
          check(!entryCommit, status, 'INITIAL_COMMIT', context);
          entryCommit = { kind: entry, loader: frame.loaderId };
        } else if (url === blank) {
          check(!initialized && !entryCommit && frame.loaderId === stable, status, 'INITIAL_COMMIT', context);
          initialized = true;
        } else committed = { loader: frame.loaderId, href: url };
        scheduled = started = expectedLoader = undefined;
      } else if (method === 'Page.frameClearedScheduledNavigation') scheduled = undefined;
      else if (method === 'Page.frameScheduledNavigation') scheduled = method;
      else if (pending.test(method)) {
        if (params.loaderId !== undefined) {
          check(id(params.loaderId) && (!expectedLoader || params.loaderId === expectedLoader),
            status, 'INITIAL_COMMIT', context);
          expectedLoader = params.loaderId;
        }
        started = method;
      }
      else check(false, status, 'NAVIGATION_COMMITTED', context);
    }
    return changed;
  }
  // Native creation guarantees one target, not a particular document.
  // Page.url reads location.href independently of Page.getFrameTree.
  // Require two complete samples on the same root and loader. Only an
  // observed commit can authorize a transition between documents.
  const entryDeadline = Date.now() + 2000;
  const reject = kind => check(false, status, 'INITIAL_PAGE', { ...rootContext, entryKind: kind });
  let previous, stable, ready = false;
  for (let attempt = 0; attempt < 8 && Date.now() < entryDeadline; attempt++) {
    if (attempt && !stable) await sleep(75);
    const snapshot = await tree();
    const frame = snapshot?.frame;
    check(rootFrame(frame), status, 'ROOT_MISSING', rootContext);
    root ??= frame.id;
    check(root === frame.id, status, 'ROOT_CHANGED', rootContext);
    if (frame.urlFragment) reject('fragment');
    if (frame.unreachableUrl) reject('unknown');
    const href = await step(() => p.url());
    const from = entryKind(frame.url), to = entryKind(href);
    for (const kind of [from, to]) {
      if (!['about_blank', 'chrome_newtab', 'flow_home', 'empty'].includes(kind)) reject(kind);
    }
    const kind = to === 'empty' ? from : to;
    const transition = from === 'about_blank' && to === 'chrome_newtab';
    if (from !== 'empty' && from !== kind && !transition) reject('mismatch');
    if (entry && entry !== kind && !(entry === 'about_blank' && kind === 'chrome_newtab')) reject('mismatch');
    const changedKind = entry && entry !== kind;
    if (kind !== 'empty') entry = kind;
    checkTree(snapshot, root, status, 'bootstrap');
    consume(await step(() => p.events()), true);
    check(!started && !scheduled, status, 'NAVIGATION_PENDING', { ...rootContext, event: started || scheduled });
    if ((transition || changedKind) && entryCommit?.kind !== kind) reject('mismatch');
    if (previous && previous.loaderId !== frame.loaderId) {
      check(entryCommit?.loader === frame.loaderId && previous.url !== frame.url,
        status, 'LOADER_CHANGED', rootContext);
    }
    if (from === 'empty' || to === 'empty' || !id(frame.loaderId)) {
      if (stable) reject('mismatch');
      continue;
    }
    previous = { url: frame.url, loaderId: frame.loaderId };
    if (transition || changedKind || (entryCommit && entryCommit.loader !== frame.loaderId)) {
      stable = undefined;
      continue;
    }
    if (stable === frame.loaderId && Date.now() < entryDeadline) {
      ready = true;
      break;
    }
    stable = frame.loaderId;
  }
  check(ready, status, 'INITIAL_PAGE', { ...rootContext, entryKind: entry ?? 'empty' });
  await step(() => p.goto(FLOW));
  await step(() => p.snapshot());
  const deadline = Date.now() + 8000;
  let candidate, idle;
  for (let attempt = 0; attempt < 25 && Date.now() < deadline; attempt++) {
    if (attempt) await sleep(150);
    const snapshot = await tree();
    const frame = snapshot?.frame;
    check(rootFrame(frame) && frame.id === root, status, 'ROOT_CHANGED', rootContext);
    checkTree(snapshot, root, status, 'bootstrap');
    const href = flowHref(await step(() => p.url()));
    const outgoing = !observed && !committed && entryKind(frame.url) === entry &&
      (entry === 'chrome_newtab' || entry === 'about_blank');
    if (outgoing) check(frame.loaderId === stable, status, 'LOADER_CHANGED', rootContext);
    check(!frame.urlFragment && !frame.unreachableUrl &&
      [frame.url, href].every(url => isFlowHome(url) || (outgoing && entryKind(url) === entry)),
      status, 'INITIAL_DESTINATION', rootContext);
    const changed = consume(await step(() => p.events()));
    if (changed || started || scheduled) candidate = undefined;
    if (outgoing) continue;
    check(href === flowHref(frame.url) && id(frame.loaderId), status, 'INITIAL_DESTINATION', rootContext);
    observed ??= { loader: frame.loaderId, href };
    check([observed, committed].every(doc => !doc || (doc.loader === frame.loaderId && flowHref(doc.href) === href)),
      status, 'LOADER_CHANGED', rootContext);
    if (started || scheduled) continue;
    idle = await step(() => p.evaluate(flowIdle, [scope.account]));
    check(idle !== 'ACCOUNT_MISMATCH', 'ACCOUNT_MISMATCH');
    check(idle !== 'VISIBLE_FRAME', status, 'IDLE_CONDITION', { phase: 'bootstrap', idle });
    if (candidate === frame.loaderId && (idle === true ||
        !['LOADING', 'BUSY', 'ACCOUNT_HEADER', 'NEW_PROJECT'].includes(idle) || attempt === 24)) {
      const fence = navigationFence(href, status, true);
      fence.observe(snapshot);
      return { fence, href, idleError: idleFailure(scope.account ? idle : 'BINDING_REQUIRED', 'bootstrap') };
    }
    candidate = frame.loaderId;
  }
  check(!started && !scheduled, status, 'NAVIGATION_PENDING', { ...rootContext, event: started || scheduled });
  check(false, status, 'INITIAL_UNSTABLE', rootContext);
}

function requireBinding(account, phase) {
  check(account && binding() === account, 'EGO_SPACE_UNVERIFIED', 'BINDING_CHANGED', { phase });
}

// Only digests of the bound Space and document cross rounds. Never
// persist page.targetId, a URL, an account, page text or browser credentials.
export async function idleDocument(scope) {
  requireBinding(scope.account, 'idle');
  const p = scope.page;
  let fence;
  const inspect = async () => {
    const { frameTree } = await scope.step(p, () => p.cdp('Page.getFrameTree', {}));
    const { id, loaderId } = frameTree?.frame ?? {};
    const url = flowHref(frameTree?.frame?.url);
    check(id && loaderId, 'EGO_SPACE_UNVERIFIED', 'ROOT_MISSING', { phase: 'idle', frame: 'root' });
    check(isFlowDocument(url) &&
      url === flowHref(await scope.step(p, () => p.url())), 'EGO_SPACE_UNVERIFIED', 'URL_CHANGED', { phase: 'idle', frame: 'root' });
    fence ??= scope.document?.fence ?? navigationFence(url, 'EGO_SPACE_UNVERIFIED');
    fence.observe(frameTree);
    return digest([flowName, scope.id, id, loaderId, url]);
  };
  const before = await inspect();
  const idle = await scope.step(p, () => p.evaluate(flowIdle, [scope.account]));
  const failure = idleFailure(idle, 'idle');
  if (failure) throw failure;
  check(before === await inspect(), 'EGO_SPACE_UNVERIFIED', 'DOCUMENT_IDENTITY', { phase: 'idle' });
  if (scope.document) await scope.document.verify();
  else {
    scope.resumeFence = fence;
    fence.drain(await scope.step(p, () => p.events()));
    // Retain this same fence until the resumed goto / finish. An event
    // arriving just after the idle read must not become startup history.
    scope.resumeBarrier = async () => {
      await inspect();
      fence.drain(await scope.step(p, () => p.events()));
      await scope.guard(p);
    };
  }
  requireBinding(scope.account, 'idle');
  return before;
}

export async function rememberIdle(scope, expectedHash) {
  requireBinding(scope.account, 'idle');
  const href = flowHref(await scope.step(scope.page, () => scope.page.url()));
  check(scope.project ? flowProject(href) === scope.project : isFlowHome(href), 'EGO_SPACE_UNVERIFIED', 'UNEXPECTED_DOCUMENT');
  const hash = await idleDocument(scope);
  check(!expectedHash || expectedHash === hash, 'EGO_SPACE_UNVERIFIED', 'DOCUMENT_IDENTITY', { phase: 'idle' });
  check(href === flowHref(await scope.step(scope.page, () => scope.page.url())), 'EGO_SPACE_UNVERIFIED', 'URL_CHANGED');
  await scope.document?.verify();
  await scope.guard(scope.page);
  plainDirectory(FLOW_HOME, true);
  mkdirSync(FLOW_HOME, { recursive: true });
  plainDirectory(FLOW_HOME);
  const file = join(FLOW_HOME, randomUUID() + '.tmp');
  writeFileSync(file, digest([flowName, scope.id, scope.account]) + ':' + hash, { flag: 'wx', mode: 0o600 });
  try {
    requireBinding(scope.account, 'idle');
    renameSync(file, marker);
  } catch (e) { unlinkSync(file); throw e; }
}

export function knownSpace(id, account) {
  checkUnresolved();
  const text = localText(marker);
  check(text, 'EGO_SPACE_UNVERIFIED', 'MARKER_MISSING', { phase: 'resume' });
  check(/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(text), 'EGO_SPACE_UNVERIFIED', 'MARKER_INVALID', { phase: 'resume' });
  const [identity, hash] = text.split(':');
  requireBinding(account, 'resume');
  check(identity === digest([flowName, id, account]), 'EGO_SPACE_UNVERIFIED', 'SPACE_IDENTITY', { phase: 'resume' });
  return hash;
}

export async function verifyIdle(scope) {
  const hash = knownSpace(scope.id, scope.account);
  check(hash === await idleDocument(scope), 'EGO_SPACE_UNVERIFIED', 'DOCUMENT_IDENTITY', { phase: 'resume' });
  check(hash === knownSpace(scope.id, scope.account), 'EGO_SPACE_UNVERIFIED', 'DOCUMENT_IDENTITY', { phase: 'resume' });
}
