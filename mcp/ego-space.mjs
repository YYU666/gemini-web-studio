import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { check, entryKind, FLOW, FLOW_HOME, guardError, localText, plainDirectory } from './flow-browser.mjs';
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
const committed = /^Page\.(frameNavigated|navigatedWithinDocument|frameDetached|documentOpened)$/;
const id = value => typeof value === 'string' && value.trim().length > 0;

// Match the serialized WebUI paths literally, before any URL normalization.
// The query is opaque data. Never use it, a frame name or a title as proof.
function frameKind(url) {
  if (url === undefined) return 'missing';
  if (url === '') return 'empty';
  if (typeof url !== 'string') return 'unknown';
  if (url === 'chrome-error://chromewebdata/') return 'unreachable';
  if (url === 'about:blank') return 'about_blank';
  if (url === 'about:srcdoc') return 'about_srcdoc';
  if (/^https?:/i.test(url)) return 'other_origin';
  if (!/^(?:chrome(?:-untrusted|-error|-search)?|ego):/i.test(url)) return 'other_scheme';
  if (!/[\\#\x00-\x20\x7f]/.test(url)) {
    const path = url.split('?', 1)[0];
    if (path === 'chrome-untrusted://new-tab-page/background_image' ||
        path === 'chrome-untrusted://new-tab-page/custom_background_image') return 'ntp_background';
    if (path === 'chrome-untrusted://new-tab-page/one-google-bar') return 'ntp_one_google_bar';
  }
  return 'other_internal';
}

function validateDetach(event, key, parent, details) {
  // Page.events() preserves the CDP envelope, including its sessionId.
  // Only the envelope may carry routing fields. Check flat events too.
  const params = Object.hasOwn(event, 'params') ? event.params : event;
  const matches = source => Object.entries(source).every(([field, value]) => {
    if (field === 'frameId' || field === 'id') return value === key;
    if (field === 'parentId' || field === 'parentFrameId') return value === parent;
    if (field === 'reason') return value === params.reason;
    return source === event && (field === 'method' || field === 'params' || (field === 'sessionId' && id(value)));
  });
  check(params && typeof params === 'object' && !Array.isArray(params) && params.frameId === key &&
    ['remove', 'swap'].includes(params.reason) && matches(event) && (params === event || matches(params)),
  'PAGE_CHANGED', 'FRAME_CONFLICT', details);
}

// Outside the outgoing Chrome document, even a transient empty child is
// not a placeholder. Check every snapshot, including those before pinning.
function checkDocumentChildren(tree, retired, phase, status = 'PAGE_CHANGED') {
  for (const node of tree.childFrames || []) {
    check(!retired?.has(node.frame?.id) && !retired?.has(node.frame?.parentId), status, 'FRAME_UNKNOWN',
      { phase, frame: 'unknown', frameState: 'retired' });
    check(id(node.frame?.url), status, 'FRAME_DESTINATION',
      { phase, frame: 'child', frameKind: frameKind(node.frame?.url) });
    checkDocumentChildren(node, retired, phase, status);
  }
}

// Frame IDs are scoped to one Page, not to a TaskSpace. Never infer a child
// from the destination alone: the main frame could navigate to that same URL.
export function navigationFence(href, status = 'PAGE_CHANGED', retired) {
  const origin = new URL(href).origin;
  const children = new Map();
  let root, loader;
  const phase = status === 'EGO_SPACE_UNVERIFIED' ? 'idle' : 'operation';
  const rootDetails = { phase, frame: 'root' };
  function details(e, key) {
    return { phase, event: e?.method, frame: key === root ? 'root' : children.has(key) ? 'child' : 'unknown' };
  }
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
    check(id(frame?.id) && !frame.parentId && id(frame.loaderId), status, 'ROOT_MISSING', rootDetails);
    check(!root || root === frame.id, status, 'ROOT_CHANGED', rootDetails);
    check(!root || loader === frame.loaderId, status, 'LOADER_CHANGED', rootDetails);
    check(frame.url + (frame.urlFragment || '') === href, status, 'URL_CHANGED', rootDetails);
    root = frame.id;
    loader = frame.loaderId;
    checkDocumentChildren(tree, retired, phase, status);
    function visit(node) {
      for (const child of node.childFrames || []) {
        const f = child.frame;
        check(id(f?.id) && f.id !== root && f.parentId === node.frame.id, status, 'FRAME_INVALID', { phase, frame: 'child' });
        if (trusted(f.url)) {
          check(!children.has(f.id) || children.get(f.id) === f.parentId, status, 'FRAME_CONFLICT', { phase, frame: 'child' });
          children.set(f.id, f.parentId);
          visit(child);
        } else detach(f.id);
      }
    }
    visit(tree);
  }
  function drain(events, pendingOnly = false) {
    check(root && Array.isArray(events), status, 'EVENT_BATCH', { phase });
    for (const event of events) {
      check(typeof event?.method === 'string', status, 'EVENT_INVALID', { phase });
      const { method, params = event } = event;
      if (retired && (pending.test(method) || committed.test(method) || method === 'Page.frameAttached')) {
        const reused = [params, event].some(source =>
          [source?.frameId, source?.frame?.id, source?.parentFrameId, source?.parentId, source?.frame?.parentId]
            .some(key => retired.has(key)));
        check(!reused, status, 'FRAME_UNKNOWN', { phase, frame: 'unknown', event: method, frameState: 'retired' });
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
      if (!pending.test(method) && (pendingOnly || !committed.test(method))) continue;
      const full = method === 'Page.frameNavigated' || method === 'Page.documentOpened';
      const frame = full ? params?.frame : null;
      const key = full ? frame?.id : params?.frameId;
      const context = details(event, key);
      check(id(key), status, 'FRAME_INVALID', context);
      check(key !== root, status, pending.test(method) ? 'NAVIGATION_PENDING' : 'NAVIGATION_COMMITTED', context);
      check([params.frameId, params.frame?.id, event.frameId, event.frame?.id]
        .every(value => value === undefined || value === key), status, 'FRAME_CONFLICT', context);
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
  }
  function begin(events, destinations) {
    check(Array.isArray(events), status, 'EVENT_BATCH', { phase });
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
          if (committed.test(e.method) && index !== committedAt) {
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
  return { observe, drain, begin };
}

// Serialized for Page.evaluate. Return no DOM text or account identifiers.
async function flowIdle([account] = []) {
  const visible = el => el.getClientRects().length && el.checkVisibility({ opacityProperty: true });
  const active = selector => [...document.querySelectorAll(selector)].filter(visible);
  if (document.readyState !== 'complete' || !document.body) return 'LOADING';
  if (document.hasFocus() && document.activeElement?.isContentEditable) return 'FOCUSED_EDITOR';
  if (active('[role=dialog],[role=alertdialog],[role=progressbar],[aria-busy=true],progress,iframe,flow-reference-image,[data-reference-image]').length) return 'BUSY';
  if (document.querySelector('input[type=file]')?.files?.length) return 'FILE_SELECTED';
  if (active('textarea,input,[contenteditable=true]').some(el => (el.value || el.textContent || '').trim())) return 'DRAFT';
  if (/sign in|log in|captcha|verify (you|your)|登录|登入|驗證您|验证您/i.test(document.body.innerText)) return 'AUTH_SCREEN';
  const headers = active('button,[role=button],a').filter(el => /^Google (Account|帐号|帳戶|账号)/i.test(el.ariaLabel || ''));
  if (headers.length !== 1) return 'ACCOUNT_HEADER';
  if (!account) return 'BINDING_REQUIRED';
  const label = headers[0].ariaLabel;
  const ids = label.toLowerCase().match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/g);
  if (ids?.length !== 1) return 'ACCOUNT_HEADER';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ids[0]));
  if (headers[0].ariaLabel !== label || !headers[0].isConnected || !visible(headers[0]) ||
      Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('') !== account) {
    return 'ACCOUNT_MISMATCH';
  }
  if (location.pathname !== '/') return active('flow-prompt-box').length === 1 || 'PROMPT_BOX';
  return active('button,[role=button]').some(el => /^(add\s+)?(New project|新建项目|新增專案)$/i.test(el.innerText.trim())) || 'NEW_PROJECT';
}

function idleFailure(idle, phase) {
  if (idle === true) return;
  if (idle === 'ACCOUNT_MISMATCH') return guardError('ACCOUNT_MISMATCH');
  return guardError('EGO_SPACE_UNVERIFIED', 'IDLE_CONDITION', { idle: idle || 'UNKNOWN', phase });
}

// Native new-tab frames can still be navigating when goto starts.
// Only the outgoing document can use the Chrome destinations.
// Repeated detach notifications can only confirm the original parent.
// They cannot extend teardown or restore the revoked child's rights.
function bootstrapChildren(root, loader) {
  const parents = new Map();
  const seen = new Set();
  const slots = new Set();
  const late = new Set();
  const teardown = new Map();
  const consumed = new Set();
  let retired;
  let sampled = false;
  const valid = kind => ['about_blank', 'ntp_background', 'ntp_one_google_bar'].includes(kind);
  const context = { phase: 'bootstrap', frame: 'child' };
  function classify(url, sources, onFlow = false) {
    const present = value => value !== undefined && value !== '';
    if (sources.some(s => present(s?.unreachableUrl))) return 'unreachable';
    if (sources.some(s => s?.url !== undefined && s.url !== url)) return 'mismatch';
    if (!onFlow && sources.some(s => present(s?.urlFragment))) return 'fragment';
    return frameKind(url);
  }
  function attach(key, parent, details) {
    check(id(key) && key !== root && key !== parent && !slots.has(parent) && (parent === root || parents.has(parent)) &&
      (!parents.has(key) || parents.get(key) === parent), 'PAGE_CHANGED', 'FRAME_CONFLICT', details);
    parents.set(key, parent);
    seen.add(key);
  }
  function detach(key) {
    // Descendants lose all navigation rights with their parent, but
    // Chromium can report their individual removals later.
    if (!retired && !late.has(key)) teardown.set(key, parents.get(key));
    parents.delete(key);
    // Removal revokes the ID but does not prove what document loaded.
    // An unresolved slot still requires the actual home commit.
    for (const [child, parent] of parents) if (parent === key) detach(child);
  }
  function observe(node, ids = new Set()) {
    for (const child of node.childFrames || []) {
      const f = child?.frame;
      check(f && f.parentId === node.frame.id && !ids.has(f.id), 'PAGE_CHANGED', 'FRAME_INVALID', context);
      ids.add(f.id);
      check(!seen.has(f.id) || parents.has(f.id), 'PAGE_CHANGED', 'FRAME_UNKNOWN', context);
      // Only the first tree seeds the queue. Later snapshots may have
      // overtaken events which were already waiting to be drained.
      if (sampled && !seen.has(f.id)) late.add(f.id);
      attach(f.id, f.parentId, context);
      const kind = classify(f.url, [f]);
      // A loader can be allocated before the URL is populated. Its opaque
      // value never establishes a destination or a right to parent frames.
      const placeholder = kind === 'empty' && (f.loaderId === '' || id(f.loaderId)) &&
        (child.childFrames === undefined || (Array.isArray(child.childFrames) && !child.childFrames.length)) &&
        ![...parents.values()].includes(f.id);
      check(placeholder || valid(kind), 'PAGE_CHANGED', 'FRAME_DESTINATION', { ...context, frameKind: kind });
      if (placeholder) slots.add(f.id);
      observe(child, ids);
    }
    if (node.frame.id === root) sampled = true;
  }
  function consume(event, key, full, onFlow) {
    const { method } = event;
    const params = event.params ?? event;
    const details = { ...context, event: method };
    const frame = params.frame;
    const unknown = { ...details, frame: 'unknown', frameState: consumed.has(key) ? 'consumed' :
      late.has(key) ? 'unconfirmed' : seen.has(key) ? 'retired' : 'unseen' };
    if (method === 'Page.frameDetached' && (!onFlow || teardown.has(key))) {
      const parent = teardown.get(key) ?? parents.get(key);
      check(parent && !late.has(key) && !late.has(parent), 'PAGE_CHANGED', 'FRAME_UNKNOWN', unknown);
      validateDetach(event, key, parent, details);
      if (parents.has(key)) detach(key);
      // Keep the original edge until the same teardown window expires.
      // consumed is diagnostic history, never evidence for another event.
      consumed.add(key);
      return true;
    }
    if (seen.has(key) && (method !== 'Page.frameAttached' || !onFlow || retired.has(key))) {
      check(parents.has(key) && (!late.has(key) || full || method === 'Page.frameAttached'),
        'PAGE_CHANGED', 'FRAME_UNKNOWN', unknown);
    }
    const parent = full ? frame.parentId : method === 'Page.frameAttached' ? params.parentFrameId : parents.get(key);
    check(parent && !late.has(parent), 'PAGE_CHANGED', 'FRAME_UNKNOWN', unknown);
    check([params.parentFrameId, params.parentId, frame?.parentId, event.parentFrameId, event.parentId, event.frame?.parentId]
      .every(value => value === undefined || value === parent), 'PAGE_CHANGED', 'FRAME_CONFLICT', details);
    attach(key, parent, details);
    late.delete(key);
    const url = full ? frame.url : params.url;
    const optional = ['Page.frameAttached', 'Page.frameDetached', 'Page.frameStartedLoading',
      'Page.frameClearedScheduledNavigation'].includes(method);
    const kind = classify(url, [frame, params, event.frame, event], onFlow);
    // Flow destinations go straight through navigationFence below. Do not
    // admit addresses on bookkeeping events that fence does not inspect.
    const allowed = onFlow
      ? pending.test(method) || committed.test(method)
      : valid(kind);
    check((optional && kind === 'missing') ||
      (allowed && !['unreachable', 'mismatch', 'missing', 'empty'].includes(kind)),
    'PAGE_CHANGED', 'FRAME_DESTINATION', { ...details, frameKind: kind });
    if (full) slots.delete(key);
    if (method === 'Page.frameDetached') detach(key);
  }
  function retire() {
    // Only the first home commit can carry over NTP teardown. A second
    // commit ends that window. Never retire Flow children as NTP children.
    if (retired) teardown.clear();
    else {
      for (const [key, parent] of parents) if (!late.has(key)) teardown.set(key, parent);
      retired = new Set(seen);
    }
    parents.clear();
    slots.clear();
    late.clear();
    return retired;
  }
  function handoff(fence) {
    // The final bootstrap snapshot and the first pinned verification
    // straddle one queue boundary. Expire even on an empty first drain.
    if (!teardown.size) return fence;
    let remaining = teardown;
    return { ...fence, drain(events) {
      const once = remaining;
      remaining = undefined;
      if (!once || !Array.isArray(events)) return fence.drain(events);
      for (const event of events) {
        const key = (event?.params ?? event)?.frameId;
        if (event?.method === 'Page.frameDetached' && once.has(key)) {
          validateDetach(event, key, once.get(key), { event: event.method, frame: 'child', phase: 'operation' });
        } else fence.drain([event]);
      }
    } };
  }
  return { loader, observe, consume, drained: () => late.clear(), retire, handoff, hasSlots: () => slots.size > 0,
    retiredIds: () => retired ?? seen };
}

// Only the caller that just created p1 may enter this one-shot bootstrap.
// No page action runs here. Consume each event in order, including events
// preceding the last home commit. History cannot discharge a pending load.
export async function bootstrapHome(scope) {
  const p = scope.page;
  const step = fn => scope.step(p, fn);
  const home = FLOW + '/';
  const blank = 'about:blank';
  const status = 'PAGE_CHANGED';
  const rootContext = { phase: 'bootstrap', frame: 'root' };
  check(scope.fresh && !scope.document, status, 'INITIAL_PAGE', rootContext);
  scope.fresh = false;
  await step(() => p.cdp('Page.enable', {}));
  const tree = async () => (await step(() => p.cdp('Page.getFrameTree', {})))?.frameTree;
  let root, entry, entryCommit, lineage, flowFence, needHomeCommit = false;
  const childEvents = [];
  function verifyChildren(fence) {
    try { fence.drain(childEvents); }
    catch (error) {
      if (error.diagnostic) error.diagnostic.phase = 'bootstrap';
      throw error;
    }
    childEvents.length = 0;
  }
  let started, scheduled, committedLoader, homeCommit = false, expectedLoader;
  function consume(events, beforeGoto = false) {
    check(Array.isArray(events), status, 'EVENT_BATCH', rootContext);
    let changed = false;
    for (const event of events) {
      const method = event?.method;
      const params = event?.params ?? event;
      check(typeof method === 'string', status, 'EVENT_INVALID', rootContext);
      if (!pending.test(method) && !committed.test(method) &&
          method !== 'Page.frameClearedScheduledNavigation' && method !== 'Page.frameAttached') continue;
      const full = method === 'Page.frameNavigated' || method === 'Page.documentOpened';
      const frame = params.frame;
      const key = full ? frame?.id : params.frameId;
      const context = { phase: 'bootstrap', frame: key === root ? 'root' : 'unknown', event: method };
      check(id(key), status, 'FRAME_INVALID', context);
      check([params.frameId, frame?.id, event.frameId, event.frame?.id].every(v => v === undefined || v === key),
        status, 'FRAME_CONFLICT', context);
      if (key !== root) {
        check(!full || frame.parentId, status, 'ROOT_CHANGED', context);
        const cleaned = lineage?.consume(event, key, full, homeCommit);
        if (lineage && !homeCommit) {
          // A Flow snapshot may precede delivery of the commit event.
          // Never grant trust on a guessed boundary between documents.
          if (!beforeGoto) needHomeCommit = true;
        } else if (!cleaned) {
          childEvents.push(event);
          if (flowFence) verifyChildren(flowFence);
        }
        continue;
      }
      changed = true;
      const url = full ? frame.url : params.url;
      const allowed = beforeGoto ? entry && entryKind(url) === entry : url === home || url === FLOW ||
        (url === blank && entry === 'about_blank' && !homeCommit);
      check(!frame?.parentId && !frame?.urlFragment && !frame?.unreachableUrl &&
        !event.frame?.parentId && !event.frame?.urlFragment && !event.frame?.unreachableUrl &&
        [params.url, frame?.url, event.url, event.frame?.url].every(v => v === undefined || v === url) &&
        (allowed || (url === undefined && ['Page.frameStartedLoading', 'Page.frameClearedScheduledNavigation'].includes(method))),
        status, 'INITIAL_DESTINATION', context);
      check(!['reload', 'reloadBypassingCache', 'restore', 'historyDifferentDocument'].includes(params.navigationType),
        status, 'NAVIGATION_COMMITTED', context);
      if (method === 'Page.frameNavigated') {
        check(id(frame.loaderId) && (!expectedLoader || frame.loaderId === expectedLoader),
          status, 'INITIAL_COMMIT', context);
        if (beforeGoto) {
          check(!entryCommit, status, 'INITIAL_COMMIT', context);
          entryCommit = { kind: entry, loader: frame.loaderId };
          if (entry === 'chrome_newtab' && lineage?.loader !== frame.loaderId) {
            lineage = bootstrapChildren(root, frame.loaderId);
          }
        } else if (url !== blank) {
          if (lineage) {
            // Process the next child against this commit, even in the same
            // batch. A later frame tree cannot vouch for an earlier event.
            flowFence = navigationFence(home, status, lineage.retire());
            flowFence.observe({ frame: { ...frame, url: home } });
          }
          homeCommit = true;
          committedLoader = frame.loaderId;
        }
        scheduled = started = expectedLoader = undefined;
      } else if (method === 'Page.frameClearedScheduledNavigation') scheduled = undefined;
      else if (method === 'Page.frameScheduledNavigation') scheduled = method;
      else if (pending.test(method)) {
        if (params.loaderId !== undefined) {
          check(id(params.loaderId) && (!beforeGoto || !expectedLoader || params.loaderId === expectedLoader),
            status, 'INITIAL_COMMIT', context);
          expectedLoader = params.loaderId;
        }
        started = method;
      }
      else check(method === 'Page.navigatedWithinDocument', status, 'NAVIGATION_COMMITTED', context);
    }
    lineage?.drained();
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
    check(id(frame?.id) && !frame.parentId, status, 'ROOT_MISSING', rootContext);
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
    if (from === 'chrome_newtab' && id(frame.loaderId)) {
      lineage ??= bootstrapChildren(root, frame.loaderId);
      if (lineage.loader === frame.loaderId) lineage.observe(snapshot);
    } else checkDocumentChildren(snapshot, undefined, 'bootstrap');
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
      if (childEvents.length) {
        const fence = navigationFence(frame.url);
        fence.observe(snapshot);
        verifyChildren(fence);
      }
      ready = true;
      break;
    }
    stable = frame.loaderId;
  }
  check(ready, status, 'INITIAL_PAGE', { ...rootContext, entryKind: entry ?? 'empty' });
  await step(() => p.goto(FLOW));
  await step(() => p.snapshot());
  const deadline = Date.now() + 8000;
  let candidate, observed, landed = false, idle;
  for (let attempt = 0; attempt < 25 && Date.now() < deadline; attempt++) {
    if (attempt) await sleep(150);
    const snapshot = await tree();
    const frame = snapshot?.frame;
    check(frame?.id === root && !frame.parentId, status, 'ROOT_CHANGED', rootContext);
    const href = await step(() => p.url());
    const outgoing = !landed && !homeCommit && lineage && lineage.loader === frame.loaderId &&
      entryKind(frame.url) === 'chrome_newtab';
    check(!frame.urlFragment && !frame.unreachableUrl &&
      [frame.url, href].every(url => url === home || (!landed && entry === 'about_blank' && url === blank) ||
        (outgoing && entryKind(url) === 'chrome_newtab')),
      status, 'INITIAL_DESTINATION', rootContext);
    if (outgoing) lineage.observe(snapshot);
    const changed = consume(await step(() => p.events()));
    if (!outgoing) checkDocumentChildren(snapshot, lineage?.retiredIds(), 'bootstrap');
    if (changed || started || scheduled) candidate = undefined;
    if (href !== home || frame.url !== home || !id(frame.loaderId) || started || scheduled) continue;
    landed = true;
    if (!homeCommit && (needHomeCommit || lineage?.hasSlots())) continue;
    // Snapshot and events can arrive in either order. A subsequent loader
    // needs an explicit matching home commit, not merely the same URL.
    observed ??= frame.loaderId;
    if ((committedLoader ?? observed) !== frame.loaderId) { candidate = undefined; continue; }
    idle = await step(() => p.evaluate(flowIdle, [scope.account]));
    check(idle !== 'ACCOUNT_MISMATCH', 'ACCOUNT_MISMATCH');
    if (candidate === frame.loaderId && (idle === true ||
        !['LOADING', 'BUSY', 'ACCOUNT_HEADER', 'NEW_PROJECT'].includes(idle) || attempt === 24)) {
      const fence = flowFence ?? navigationFence(home, status, lineage?.retire());
      fence.observe(snapshot);
      verifyChildren(fence);
      return { fence: flowFence ? lineage.handoff(fence) : fence,
        idleError: idleFailure(scope.account ? idle : 'BINDING_REQUIRED', 'bootstrap') };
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
    const { id, loaderId, url } = frameTree?.frame ?? {};
    check(id && loaderId, 'EGO_SPACE_UNVERIFIED', 'ROOT_MISSING', { phase: 'idle', frame: 'root' });
    check(/^https:\/\/flow\.google\.com\/(?:project\/[\w-]+\/?)?$/.test(url) &&
      url === await scope.step(p, () => p.url()), 'EGO_SPACE_UNVERIFIED', 'URL_CHANGED', { phase: 'idle', frame: 'root' });
    fence ??= navigationFence(url, 'EGO_SPACE_UNVERIFIED');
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
  const href = await scope.step(scope.page, () => scope.page.url());
  const expected = 'https://flow.google.com/' + (scope.project ? 'project/' + scope.project : '');
  check(href === expected || (scope.project && href === expected + '/'), 'EGO_SPACE_UNVERIFIED', 'UNEXPECTED_DOCUMENT');
  const hash = await idleDocument(scope);
  check(!expectedHash || expectedHash === hash, 'EGO_SPACE_UNVERIFIED', 'DOCUMENT_IDENTITY', { phase: 'idle' });
  check(href === await scope.step(scope.page, () => scope.page.url()), 'EGO_SPACE_UNVERIFIED', 'URL_CHANGED');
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
