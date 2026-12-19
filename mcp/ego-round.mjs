import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { lstatSync, mkdtempSync, readFileSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs';
import { askGeminiWeb, ensureModelSelected, geminiChatUrl, readGeminiWebActive, waitForGeminiReady, inspectGeminiState } from './chrome-cdp.mjs';
import { buildMediaReceipt, detectMediaFormat, resolveNotesDir, todayStr } from './archive.mjs';
import { check, FLOW, flowProject, pageDiagnostic, pageOperation, plainDirectory, publicPageResult } from './flow-browser.mjs';
import { flowUI, onePlan } from './flow-ui.mjs';
import { saveOriginal, outputDirectory } from './flow-download.mjs';
import { bootstrapHome, checkUnresolved, flowHref, flowIdle, flowLease, flowName, forgetSpace, idleDocument, isFlowDocument,
  isFlowHome, knownSpace, navigationFence, oneHome, rememberIdle, verifyIdle } from './ego-space.mjs';
import { binding, runOnce } from './flow.mjs';

const gemini = 'https://gemini.google.com';
const GEMINI_APP_PATH = /^\/(?:u\/\d+\/)?app(?:\/[\w-]+)?\/?$/;
const GEMINI_TOOL_PATH = /^\/(?:u\/\d+\/)?(?:image|video|music|canvas|deep-research)\/?$/;
const one = 'https://one.google.com';
const authenticated = 'https://accounts.google.com';

// Capabilities live only within the round. No caller-supplied Space, Page,
// profile, targetId or script is accepted. Never claim or take over a space.
export async function ownSpace(api, { name, site, spaceId, action }) {
  const finishing = action === 'finish';
  const flow = site === 'flow';
  check(flow ? name === flowName : site === 'gemini' && /^GWS-gemini-[0-9a-f-]{36}$/.test(name), 'EGO_SPACE_MISMATCH');
  const account = flow ? binding() : undefined;
  if (flow) {
    checkUnresolved();
    if (action === 'generate_image') check(account, 'ACCOUNT_UNCONFIRMED');
  }
  const match = async () => (await api.listTaskSpaces()).filter(s => s.name === name);
  const entries = await match();
  const resume = entries.length === 1;
  check(!entries.length ? !finishing : resume && entries[0].ownership === 'agent' &&
    (finishing ? entries[0].id === spaceId : flow), 'EGO_SPACE_MISMATCH');
  if (flow && resume) knownSpace(entries[0].id, account);
  if (flow && !resume) forgetSpace();
  const task = resume ? await api.useTaskSpace(name) : await api.createTaskSpace(name);
  const id = task.spaceId;
  check(Number.isSafeInteger(id) && (!resume || id === entries[0].id) && task.name === name, 'EGO_SPACE_MISMATCH');
  const page = task.page('p1');
  const labels = new Map([['p1', page]]);
  // Tab identities are meaningful only within this generation round.
  const targets = new Map();
  let stopped;
  async function guard(page) {
    if (stopped) throw stopped;
    try {
      check(!api.disconnected?.(), 'EGO_DISCONNECTED');
      const list = await match();
      check(list.length === 1 && list[0].id === id && task.spaceId === id && page.spaceId === id &&
        labels.get(page.label) === page, 'EGO_SPACE_MISMATCH');
      check(task.ownership === 'agent' && list[0].ownership === 'agent', 'EGO_USER_CONTROL');
      const tabs = await task.tabs();
      check(tabs.length === labels.size && tabs.every(t => t.openedBy === 'agent' && labels.has(t.label)) &&
        tabs.some(t => t.label === page.label), 'EGO_PAGE_CHANGED', 'TAB_SET');
      if (flow) {
        check(binding() === account, 'EGO_SPACE_UNVERIFIED', 'BINDING_CHANGED');
        const tab = tabs.find(t => t.label === page.label);
        check(new Set(tabs.map(t => t.label)).size === labels.size &&
          new Set(tabs.map(t => t.targetId)).size === labels.size &&
          [...targets].every(([known, target]) => labels.get(known.label) === known &&
            known.spaceId === id && (known.targetId === undefined || known.targetId === target) &&
            tabs.some(t => t.label === known.label && t.targetId === target)) &&
          typeof tab.targetId === 'string' && tab.targetId &&
          (!targets.has(page) || targets.get(page) === tab.targetId) &&
          (page.targetId === undefined || page.targetId === tab.targetId), 'EGO_PAGE_CHANGED');
        targets.set(page, tab.targetId);
      }
    } catch (error) {
      stopped = error;
      throw error;
    }
  }
  await guard(page);
  const scope = {
    id, page, guard, fresh: flow && !resume, account,
    async step(p, fn) {
      await guard(p);
      try { return await fn(); }
      catch (error) {
        stopped = error;
        throw error;
      }
    },
    async proofPage() {
      const p = await scope.step(page, () => task.newPage());
      check(p && p !== page && typeof p.label === 'string' && p.label.trim() &&
        !labels.has(p.label) && labels.size === 1, 'EGO_PAGE_CHANGED', 'PROOF_HANDLE');
      labels.set(p.label, p);
      await guard(p);
      return p;
    },
    async closeProof(p) {
      check(p !== page && labels.get(p.label) === p, 'EGO_PAGE_CHANGED', 'PROOF_HANDLE');
      await scope.step(p, () => p.close());
      targets.delete(p);
      labels.delete(p.label);
      await guard(page);
    },
  };
  if (flow && resume && !finishing) await verifyIdle(scope);
  if (finishing) {
    await siteCheck(scope, page, site === 'flow' ? FLOW : gemini);
    await guard(page);
    if (flow) {
      await verifyIdle(scope);
      await scope.resumeBarrier();
      knownSpace(id, account);
    }
    await task.finish({ keep: [] });
    if (flow) {
      check(!(await api.listTaskSpaces()).some(s => s.id === id || s.name === name), 'EGO_FINISH_UNCONFIRMED');
      forgetSpace();
    }
    return { finished: true };
  }
  if (flow && resume) forgetSpace();
  return scope;
}

async function siteCheck(scope, p, origin, exact = false) {
  const raw = await scope.step(p, () => p.url());
  check(typeof raw === 'string' && URL.canParse(raw), 'PAGE_CHANGED', 'SITE_CHANGED');
  const url = new URL(raw);
  if (url.origin === authenticated) check(false, /challenge|verify/i.test(url.pathname) ? 'VERIFICATION_REQUIRED' : 'AUTH_REQUIRED');
  if (origin === FLOW) {
    check(isFlowDocument(raw), 'PAGE_CHANGED', 'SITE_CHANGED');
    return flowHref(raw);
  }
  check(url.protocol === 'https:' && url.origin === origin && !url.username && !url.password, 'PAGE_CHANGED', 'SITE_CHANGED');
  if (origin === gemini) check(GEMINI_APP_PATH.test(url.pathname) || GEMINI_TOOL_PATH.test(url.pathname), 'PAGE_CHANGED', 'URL_CHANGED');
  return exact ? url.href : url.origin + url.pathname;
}

// Keep the evidence from before the authorized click/goto. A later tree
// describes the destination and must never establish its own source.
function sourceDocument({ href, root, loader }) {
  return Object.freeze({ href, root, loader });
}

async function watchDocument(scope, p, initial, destinations, previous) {
  const fence = navigationFence(initial);
  // Begin after the expected goto / new-project commit. Pending main-frame
  // loads in the initial batch must not disappear with that transition.
  let prior = await scope.step(p, () => p.events());
  await scope.step(p, async () => fence.observe((await p.cdp('Page.getFrameTree', {})).frameTree));
  if (p === scope.page && isFlowDocument(initial)) {
    check(fence.root === previous?.root, 'PAGE_CHANGED', 'ROOT_CHANGED',
      { frame: 'root', phase: 'operation' });
    // A snapshot can split the source normalization from the SPA target.
    // Read the queued tail before sealing the one authorized transition.
    if (isFlowHome(initial) !== isFlowHome(previous.href) && fence.loader === previous.loader) {
      const tail = await scope.step(p, () => p.events());
      check(Array.isArray(prior) && Array.isArray(tail), 'PAGE_CHANGED', 'EVENT_BATCH', { phase: 'operation' });
      prior = [...prior, ...tail];
      if (fence.needsTail(tail, true)) {
        const next = await scope.step(p, () => p.events());
        check(Array.isArray(next), 'PAGE_CHANGED', 'EVENT_BATCH', { phase: 'operation' });
        prior.push(...next);
      }
    }
  }
  fence.begin(prior, destinations, previous);
  return pinnedDocument(scope, p, initial, fence);
}

function pinnedDocument(scope, p, initial, fence) {
  // A failed drain is terminal, even when a CDP object disposal catches it.
  const drain = () => scope.step(p, async () => {
    const events = await p.events();
    if (!fence.needsTail(events)) return fence.drain(events);
    // No UI operation between the signal and its evidence. A missing
    // match in the next batch remains pending and fails closed.
    const tail = await scope.step(p, () => p.events());
    check(Array.isArray(tail), 'PAGE_CHANGED', 'EVENT_BATCH', { phase: 'operation' });
    fence.drain([...events, ...tail]);
    await scope.step(p, async () => fence.observe((await p.cdp('Page.getFrameTree', {})).frameTree));
    await scope.step(p, async () => check(flowHref(await p.url()) === initial, 'PAGE_CHANGED', 'URL_CHANGED', { frame: 'root' }));
  });
  return {
    drain, initial, fence,
    async verify() {
      if (oneHome.includes(initial)) await checkOverlay(scope, p);
      await scope.step(p, async () => fence.observe((await p.cdp('Page.getFrameTree', {})).frameTree));
      await scope.step(p, async () => check(flowHref(await p.url()) === initial, 'PAGE_CHANGED', 'URL_CHANGED', { frame: 'root' }));
      await drain();
    },
  };
}

async function checkOverlay(scope, page = scope.page) {
  const result = await scope.step(page, () => page.evaluate(flowIdle, [null, true]));
  check(result === true, 'PAGE_CHANGED', 'IDLE_CONDITION', { phase: 'operation', idle: result });
}

// A retained object is needed for strict DOM node identity across the two
// submit checks. Only Page-bound Runtime methods are used for this purpose.
async function operation(scope, p, origin, fn, watched) {
  const adapter = new EventEmitter();
  const step = f => scope.step(p, f);
  const initial = await siteCheck(scope, p, origin, true);
  const navigation = watched ?? await watchDocument(scope, p, initial, origin === one ? oneHome : undefined);
  check(initial === navigation.initial, 'PAGE_CHANGED', 'URL_CHANGED');
  if (watched) await navigation.verify();
  adapter.send = async (method, data, timeout = 8000) => {
    const upload = method === 'DOM.setFileInputFiles' && origin === FLOW && p === scope.page && fn === flowUI;
    check(upload || ['Page.enable', 'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.releaseObject'].includes(method));
    if (method === 'Page.enable' && watched) return {}; // Enabled before the owned goto.
    check(await siteCheck(scope, p, origin, true) === initial, 'PAGE_CHANGED', 'URL_CHANGED');
    if (origin === FLOW && (upload || data.arguments?.length)) {
      await checkOverlay(scope);
      await navigation.verify();
    }
    const reply = await step(() => p.cdp(method, data, { timeout }));
    await navigation.drain();
    return reply;
  };
  const invoke = await pageOperation(adapter, fn);
  invoke.finalCheck = async project => {
    check(invoke.valid() && (origin === FLOW ? !!project && flowProject(initial) === project : oneHome.includes(initial)),
      origin === FLOW ? 'PROJECT_CHANGED' : 'ULTRA_UNCONFIRMED');
    await navigation.verify();
  };
  return invoke;
}

// Only Gemini ask uses a separate One proof. Flow owns p1 throughout.
async function openProof(scope, account) {
  const p = await scope.proofPage();
  await scope.step(p, () => p.goto(one + '/'));
  check(oneHome.includes(await siteCheck(scope, p, one, true)), 'ULTRA_UNCONFIRMED');
  const inspect = await operation(scope, p, one, onePlan);
  const started = Date.now();
  const valid = () => inspect.valid() && Date.now() - started <= 60000;
  return {
    valid,
    finalCheck: inspect.finalCheck,
    async verify() {
      check(valid(), 'ULTRA_UNCONFIRMED');
      const status = await inspect([account]);
      const checkedAt = Date.now();
      check(valid() && status === 'OK', status === 'ACCOUNT_MISMATCH' ? status : 'ULTRA_UNCONFIRMED');
      return checkedAt;
    },
    async close() {
      await inspect.dispose();
      await scope.closeProof(p);
    },
  };
}

// saveAs must run before the ego script ends. Never use the browser filename,
// browser download directory or a temporary path supplied by the page.
export async function capture(scope, dir, click, ms, consume) {
  check(ms > 0, 'DOWNLOAD_TIMEOUT');
  plainDirectory(dir);
  const stage = mkdtempSync(join(dir, '.ego-'));
  const source = join(stage, randomUUID());
  const p = scope.page;
  try {
    await scope.guard(p);
    const pending = p.waitForEvent('download', { timeout: Math.min(30000, ms) });
    pending.catch(() => {});
    await click();
    const download = await pending;
    await scope.step(p, () => download.saveAs(source));
    plainDirectory(stage);
    await scope.guard(p);
    return await consume(source);
  } finally {
    try { unlinkSync(source); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    rmdirSync(stage);
  }
}

// Keep the verified home in memory until the read completes. A negative
// identity result must never race a published checkpoint, even briefly.
async function checkpointHome(scope) {
  check(scope.home && !scope.identityDenied, 'EGO_SPACE_UNVERIFIED', 'IDLE_UNVERIFIED');
  checkUnresolved();
  await rememberIdle(scope, scope.home);
  try { await verifyIdle(scope); }
  catch (error) { forgetSpace(); throw error; }
  scope.checkpoint = true;
}

export function flowRuntime(scope) {
  const p = scope.page;
  let creating, statusOnly = false;
  async function currentDocument() {
    if (creating) {
      const href = await siteCheck(scope, p, FLOW, true);
      check(flowProject(href), 'PROJECT_CHANGED');
      scope.document = await watchDocument(scope, p, href, [href], creating);
      creating = undefined;
    }
    check(scope.document, 'PAGE_CHANGED', 'UNEXPECTED_DOCUMENT');
    return scope.document;
  }
  const step = async fn => {
    await siteCheck(scope, p, FLOW);
    return scope.step(p, fn);
  };
  const session = {
    targetId: 'ego:' + scope.id, shared: true, launched: false,
    page: {
      close() {},
      async send(method, event) {
        await checkOverlay(scope);
        await scope.document.verify();
        if (method === 'Input.dispatchMouseEvent' && event.type === 'mouseMoved') {
          return step(() => p.mouse.move(event.x, event.y, { label: 'Inspect generated image details' }));
        }
        check(method === 'Input.dispatchKeyEvent' && event.key === 'Escape');
        if (event.type === 'keyDown') await step(() => p.keyboard.press('Escape'));
      },
    },
    async ui(action, state) {
      if (scope.idleError && action !== 'status') throw scope.idleError;
      const statusDocument = scope.document ?? scope.readOnly;
      let source;
      if (action === 'status') await statusDocument.verify();
      if (action === 'new') {
        await checkOverlay(scope);
        await scope.document.verify();
        source = sourceDocument(scope.document.fence);
        check(isFlowHome(source.href), 'PAGE_CHANGED', 'UNEXPECTED_DOCUMENT');
        state = { ...state, sourceHome: source.href };
      }
      const result = await step(async () => {
        try { return await p.evaluate(flowUI, [action, state]); }
        catch (error) {
          // Retain a timeout checkpoint only if the same document still
          // has no queued navigation after the failed read.
          if (action === 'status' && ['TIMEOUT', 'EGO_DISCONNECTED'].includes(error.status)) {
            await statusDocument.verify();
            if (scope.home && !state.preparing && !scope.identityDenied &&
                error.bound !== false && error.identityMatched !== false) await checkpointHome(scope);
          }
          throw error;
        }
      });
      if (action === 'new' && result.status === 'OK') creating = source;
      if (action === 'status') {
        await statusDocument.verify();
        if (result.submitted === true || ![undefined, 'not_sent'].includes(result.submission)) scope.identityDenied = true;
        if (result.bound === false || result.identityMatched === false) scope.identityDenied = true;
        if (result.status === 'SIGNED_IN') {
          scope.matched = !scope.identityDenied && !!scope.account && state.account === scope.account &&
            result.bound === true && result.identityMatched === true;
          if (state.preparing) check(scope.matched, 'ACCOUNT_UNCONFIRMED');
          else if (scope.matched && scope.home) await checkpointHome(scope);
        } else if (statusOnly && scope.home && !scope.identityDenied && result.status === 'QUOTA_EXCEEDED') {
          // A quota screen may omit identity flags. Independently verify
          // the same header, binding, idle DOM and document again.
          await checkpointHome(scope);
        }
        if (scope.idleError && state.preparing && result.status === 'SIGNED_IN') throw scope.idleError;
      }
      if (action === 'project' && result.status === 'OK') {
        const { initial: href } = await currentDocument();
        check(result.project && flowProject(href) === result.project &&
          (result.href === undefined || flowHref(result.href) === href), 'PROJECT_CHANGED');
      }
      return result;
    },
    operation: async fn => operation(scope, p, FLOW, fn, await currentDocument()),
    async submit(x, y, operation, state, validate) {
      const hit = await operation(['confirmSubmit', { ...state, x, y }]);
      check(hit?.status === 'OK', 'SUBMIT_CHANGED');
      const project = state.project;
      await operation.finalCheck(project);
      check(typeof p.mouse?.click === 'function', 'SUBMIT_DISABLED');
      scope.project = project;
      validate(hit);
      return p.mouse.click(x, y, { label: 'Submit one verified image' });
    },
  };
  return {
    ego: true,
    async connect(action) {
      statusOnly = action === 'status';
      if (scope.fresh) {
        const { fence, href, idleError } = await bootstrapHome(scope);
        const document = pinnedDocument(scope, p, href, fence);
        await document.verify();
        if (idleError) {
          // Report a login or quota screen without allowing any page action,
          // creating a checkpoint or authorizing a later round.
          scope.readOnly = document;
          scope.idleError = idleError;
          return session;
        }
        scope.document = document;
      } else {
        // Subscribe before navigating. A startup batch is evaluated against
        // the committed home once, never drained as if it followed status.
        if (action === 'generate_image') await scope.step(p, () => p.cdp('Page.enable', {}));
        await scope.resumeBarrier();
        const source = sourceDocument(scope.resumeFence);
        await scope.step(p, () => p.goto(FLOW));
        await step(() => p.snapshot());
        const href = await siteCheck(scope, p, FLOW, true);
        check(isFlowHome(href), 'PAGE_CHANGED', 'INITIAL_DESTINATION');
        scope.document = await watchDocument(scope, p, href, [FLOW, FLOW + '/', href], source);
      }
      scope.home = await idleDocument(scope);
      scope.document.fence.activate();
      if (action !== 'generate_image') checkUnresolved();
      return session;
    },
    download: (_, dir, ratio, click, deadline) => capture(scope, dir, click, deadline - Date.now(),
      source => saveOriginal(source, dir, ratio)),
  };
}

export async function geminiIdentity(account) {
  const prefix = /^Google (Account|帐号|账号|帳戶|账户)/i;
  function readLabel(node) {
    if (prefix.test(node.ariaLabel)) return node.ariaLabel;
    if (!node.closest('sidenav-mavatar-footer')) return '';
    const fields = (node.getAttribute('aria-labelledby') || '').split(/\s+/)
      .map(id => document.getElementById(id))
      .filter(e => e && node.contains(e) && prefix.test(e.textContent.trim()));
    return fields.length === 1 ? fields[0].textContent.trim() : '';
  }
  const visible = e => e.getClientRects().length && e.checkVisibility({ opacityProperty: true }) &&
    !e.closest('[hidden],[inert],[aria-hidden=true]');
  const nodes = [...document.querySelectorAll('a[aria-label],sidenav-mavatar-footer a[aria-labelledby]')]
    .filter(e => e.origin === 'https://accounts.google.com' && visible(e) && readLabel(e));
  const label = nodes.length === 1 ? readLabel(nodes[0]) : '';
  const ids = label.toLowerCase().match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/g);
  if (!account || nodes.length !== 1 || ids?.length !== 1 ||
      !/\bmu\b/i.test(label.toLowerCase().replace(ids[0], ''))) return 'ACCOUNT_UNCONFIRMED';
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(ids[0]))), n => n.toString(16).padStart(2, '0')).join('');
  if (!nodes[0].isConnected || !visible(nodes[0]) || readLabel(nodes[0]) !== label || hash !== account) return 'ACCOUNT_MISMATCH';
  return 'OK';
}

export function archiveVerifiedMedia(output, bytes, hintMime = '', seenHashes = new Set()) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  check(buf.length > 0 && buf.length <= 256 * 1024 * 1024, 'INVALID_MEDIA');
  const format = detectMediaFormat(buf, hintMime);
  check(format, 'INVALID_MEDIA');
  const destination = join(output, randomUUID() + '.' + format.ext);
  const receipt = buildMediaReceipt(destination, buf, format);
  if (seenHashes.has(receipt.sha256)) return null;
  writeFileSync(destination, buf, { flag: 'wx' });
  seenHashes.add(receipt.sha256);
  return receipt;
}

async function captureMediaAction(scope, ensureOutput, clickFn, seenHashes, timeoutMs = 30000) {
  const p = scope.page;
  const hasNetwork = typeof p.cdp === 'function' && typeof p.events === 'function';
  if (hasNetwork) {
    await scope.step(p, () => p.cdp('Network.enable', {})).catch(() => {});
    await scope.step(p, () => p.events()).catch(() => []);
  }

  let downloadResult = null;
  let downloadSettled = false;
  const pendingDl = typeof p.waitForEvent === 'function'
    ? p.waitForEvent('download', { timeout: timeoutMs }).then(
        dl => { downloadResult = dl; downloadSettled = true; },
        () => { downloadSettled = true; },
      )
    : Promise.resolve();
  pendingDl.catch(() => {});

  await clickFn();

  const deadline = Date.now() + timeoutMs;
  const candidates = new Map(); // requestId -> { url, mime, finished }
  while (Date.now() < deadline) {
    if (downloadResult) {
      const output = ensureOutput();
      plainDirectory(output);
      const stage = mkdtempSync(join(output, '.ego-'));
      const source = join(stage, randomUUID());
      try {
        await scope.step(p, () => downloadResult.saveAs(source));
        plainDirectory(stage);
        await scope.guard(p);
        const info = lstatSync(source);
        check(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= 256 * 1024 * 1024, 'INVALID_MEDIA');
        const bytes = readFileSync(source);
        return archiveVerifiedMedia(output, bytes, '', seenHashes);
      } finally {
        try { unlinkSync(source); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        rmdirSync(stage);
      }
    }

    if (hasNetwork) {
      const evs = await scope.step(p, () => p.events()).catch(() => []);
      for (const ev of evs || []) {
        if (ev.method === 'Network.responseReceived') {
          const r = ev.params?.response;
          const mime = String(r?.mimeType || '').toLowerCase();
          const cd = String(r?.headers?.['content-disposition'] || r?.headers?.['Content-Disposition'] || '');
          const isMediaMime = /^(?:image\/(?!svg|x-icon|vnd\.microsoft\.icon)|video\/|audio\/)/i.test(mime);
          const isMediaAttachment = /attachment/i.test(cd) && /\.(?:png|jpe?g|webp|mp4|webm|mp3|wav|m4a|ogg|flac)(?:["'\s;]|$)/i.test(cd);
          if (r?.status === 200 && (isMediaMime || isMediaAttachment)) {
            candidates.set(ev.params.requestId, { url: r.url, mime, finished: false });
          }
        } else if (ev.method === 'Network.loadingFinished' && candidates.has(ev.params?.requestId)) {
          candidates.get(ev.params.requestId).finished = true;
        }
      }

      for (const [requestId, info] of candidates) {
        if (!info.finished) continue;
        candidates.delete(requestId);
        let buf = null;
        try {
          const body = await scope.step(p, () => p.cdp('Network.getResponseBody', { requestId }));
          if (body?.body) buf = Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8');
        } catch {
          // fallback to authenticated in-page fetch of the exact signed media URL
          const fetched = await scope.step(p, () => p.evaluate(async u => {
            try {
              const res = await fetch(u, { credentials: 'include' });
              if (!res.ok) return null;
              const ab = await res.arrayBuffer();
              if (!ab.byteLength || ab.byteLength > 64 * 1024 * 1024) return null;
              const arr = new Uint8Array(ab);
              let bin = '';
              for (let i = 0; i < arr.length; i += 0x8000) bin += String.fromCharCode(...arr.subarray(i, i + 0x8000));
              return { base64: btoa(bin), mime: res.headers.get('content-type') || '' };
            } catch {
              return null;
            }
          }, info.url)).catch(() => null);
          if (fetched?.base64) buf = Buffer.from(fetched.base64, 'base64');
        }
        if (buf && buf.length > 0 && detectMediaFormat(buf, info.mime)) {
          return archiveVerifiedMedia(ensureOutput(), buf, info.mime, seenHashes);
        }
      }
    }

    if (downloadSettled && !hasNetwork) break;
    await new Promise(r => setTimeout(r, 300));
  }
  return null;
}

export async function media(scope, dir, slug) {
  const p = scope.page;
  const inspectButtons = index => scope.step(p, () => p.evaluate(i => {
    const isVisible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    const latest = [...document.querySelectorAll('model-response,.response-container,[data-message-author-role=model]')].at(-1);
    const hasDownloadIcon = el => [...el.querySelectorAll('mat-icon')].some(ic => {
      const icon = (ic.getAttribute('data-mat-icon-name') || ic.getAttribute('fonticon') || ic.innerText || '').trim().toLowerCase();
      return icon === 'download' || icon === 'file_download' || icon === 'save_alt';
    });
    const buttons = [...latest?.querySelectorAll('button,a') || []].filter(b =>
      isVisible(b) && (/download|下载|下載/i.test((b.ariaLabel || '') + ' ' + (b.title || '') + ' ' + (b.innerText || '')) || hasDownloadIcon(b)));
    if (i < 0) return buttons.length;
    if (!buttons[i]) return false;
    buttons[i].click();
    return true;
  }, index));

  const clickDownloadSubmenuIfOpen = () => scope.step(p, () => p.evaluate(() => {
    const isVisible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    };
    const items = [...document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button, .cdk-overlay-pane a')].filter(isVisible);
    const hit = items.find(el => /full size|original|原始|原图|原圖|download|下载|下載|mp3|wav|mp4/i.test(
      (el.ariaLabel || '') + ' ' + (el.innerText || '')
    ));
    if (!hit) return false;
    hit.click();
    return true;
  }));

  const count = await inspectButtons(-1);
  const assets = [];
  const seenHashes = new Set();
  let output = null;
  const ensureOutput = () => {
    if (!output) output = outputDirectory(join(dir, todayStr(), slug));
    return output;
  };

  for (let i = 0; i < count; i++) {
    try {
      const receipt = await captureMediaAction(scope, ensureOutput, async () => {
        await siteCheck(scope, p, gemini);
        check(await inspectButtons(i), 'DOWNLOAD_UNAVAILABLE');
        await new Promise(r => setTimeout(r, 250));
        await clickDownloadSubmenuIfOpen().catch(() => false);
      }, seenHashes, 35000);
      if (receipt) assets.push(receipt);
    } catch (err) {
      if (err?.status === 'INVALID_MEDIA') throw err;
    }
  }

  // Step B: Inspect media-card overflow menus ("更多選項" / "More options") for Download items
  const inspectOverflow = index => scope.step(p, () => p.evaluate(i => {
    const isVisible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    const latest = [...document.querySelectorAll('model-response,.response-container,[data-message-author-role=model]')].at(-1);
    const hasMoreIcon = el => [...el.querySelectorAll('mat-icon')].some(ic => {
      const icon = (ic.getAttribute('data-mat-icon-name') || ic.getAttribute('fonticon') || ic.innerText || '').trim().toLowerCase();
      return icon === 'more_horiz' || icon === 'more_vert';
    });
    const buttons = [...latest?.querySelectorAll('button') || []].filter(b => {
      if (!isVisible(b)) return false;
      const aria = (b.getAttribute('aria-label') || '').trim();
      if (/顯示更多選項|显示更多选项|show more/i.test(aria)) return false;
      return hasMoreIcon(b) || /more options|更多選項|更多选项/i.test(aria);
    });
    if (i < 0) return buttons.length;
    if (!buttons[i]) return false;
    buttons[i].click();
    return true;
  }, index));

  const findOverlayDownload = clickIt => scope.step(p, () => p.evaluate(doClick => {
    const isVisible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    };
    const items = [...document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button, .cdk-overlay-pane a')].filter(isVisible);
    const hit = items.find(el => {
      const hasIcon = [...el.querySelectorAll('mat-icon')].some(ic => {
        const icon = (ic.getAttribute('data-mat-icon-name') || ic.getAttribute('fonticon') || ic.innerText || '').trim().toLowerCase();
        return icon === 'download' || icon === 'file_download' || icon === 'save_alt';
      });
      if (hasIcon) return true;
      return /download|下载|下載/i.test((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || ''));
    });
    if (!hit) return false;
    if (doClick) hit.click();
    return true;
  }, clickIt));

  const overflowCount = assets.length === 0 ? await inspectOverflow(-1) : 0;
  for (let i = 0; i < overflowCount; i++) {
    try {
      await siteCheck(scope, p, gemini);
      if (!(await inspectOverflow(i))) continue;
      await new Promise(r => setTimeout(r, 350));
      const hasDownload = await findOverlayDownload(false);
      if (!hasDownload) {
        await scope.step(p, () => p.keyboard.press('Escape')).catch(() => {});
        await new Promise(r => setTimeout(r, 150));
        continue;
      }
      const receipt = await captureMediaAction(scope, ensureOutput, async () => {
        await siteCheck(scope, p, gemini);
        check(await findOverlayDownload(true), 'DOWNLOAD_UNAVAILABLE');
      }, seenHashes, 35000);
      if (receipt) assets.push(receipt);
    } catch (err) {
      if (err?.status === 'INVALID_MEDIA') throw err;
      await scope.step(p, () => p.keyboard.press('Escape')).catch(() => {});
    }
  }

  // Direct fallback/complement capture for <audio>, <video>, and generated <img> elements
  const directSources = await scope.step(p, () => p.evaluate(() => {
    const isVisible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    const latest = [...document.querySelectorAll('model-response,.response-container,[data-message-author-role=model]')].at(-1);
    if (!latest) return [];
    const results = [];
    const seen = new Set();
    const push = (kind, src, mime = '') => {
      if (!src || seen.has(src)) return;
      if (!/^(?:blob:|data:|https:\/\/)/i.test(src)) return;
      seen.add(src);
      results.push({ kind, src, mime });
    };
    for (const el of latest.querySelectorAll('audio, video')) {
      const src = el.currentSrc || el.getAttribute('src') || el.querySelector('source')?.getAttribute('src') || '';
      const mime = el.querySelector('source')?.getAttribute('type') || (el.tagName === 'AUDIO' ? 'audio/' : 'video/');
      push(el.tagName.toLowerCase(), src, mime);
    }
    for (const img of latest.querySelectorAll('img')) {
      if (!isVisible(img)) continue;
      const src = img.currentSrc || img.getAttribute('src') || '';
      if (!src || src.startsWith('data:image/svg')) continue;
      const r = img.getBoundingClientRect();
      if ((img.naturalWidth >= 128 && img.naturalHeight >= 128) || (r.width >= 128 && r.height >= 128)) {
        push('image', src, 'image/');
      }
    }
    return results;
  }));

  const needDirect = assets.length === 0
    ? directSources
    : directSources.filter(s => s.kind === 'audio' || s.kind === 'video');

  for (const item of needDirect) {
    await siteCheck(scope, p, gemini);
    const fetched = await scope.step(p, () => p.evaluate(async ({ src }) => {
      try {
        const res = await fetch(src, { credentials: 'include' });
        if (!res.ok) return null;
        const mime = res.headers.get('content-type') || '';
        const buf = await res.arrayBuffer();
        if (!buf.byteLength || buf.byteLength > 64 * 1024 * 1024) return null;
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        return { base64: btoa(binary), mime };
      } catch {
        return null;
      }
    }, { src: item.src }));
    if (!fetched?.base64) continue;
    const bytes = Buffer.from(fetched.base64, 'base64');
    const hint = fetched.mime || item.mime || '';
    const format = detectMediaFormat(bytes, hint);
    if (!format) continue;
    const receipt = archiveVerifiedMedia(ensureOutput(), bytes, hint, seenHashes);
    if (receipt) assets.push(receipt);
  }

  return assets;
}

const INTERACTION_MODES = Object.freeze(['chat', 'task']);

export function normalizeInteractionMode(rawMode) {
  if (rawMode === undefined || rawMode === null) return null;
  if (typeof rawMode !== 'string') return { invalid: true, requested: rawMode };
  const normalized = rawMode.trim().toLowerCase();
  if (INTERACTION_MODES.includes(normalized)) {
    return { mode: normalized, requested: rawMode };
  }
  return { invalid: true, requested: rawMode };
}

function interactionModeError(status, message, details = {}) {
  return Object.assign(new Error(message), {
    name: 'InteractionModeError',
    status,
    submitted: false,
    ...details,
  });
}

// Live DOM verified on logged-in Gemini web (ego-browser):
// <chat-spark-toggle> -> <gem-segmented-button-row role="group"> ->
//   <gem-segmented-button class="... gem-segmented-button-selected" data-value="0|40">
//     <button class="mat-ripple gem-segmented-button-action" aria-pressed="true|false">
//       <span class="gem-segmented-button-content"><span class="gds-body-m">對話|任務</span></span>
//     </button>
//   </gem-segmented-button>
export async function ensureInteractionModeSelected(
  cdp,
  requestedMode,
  { retryWaitMs = 200, maxVerifyAttempts = 8 } = {},
) {
  const spec = normalizeInteractionMode(requestedMode);
  if (!spec) return { ok: true, selected: false, actualMode: null, switched: false, verified: false };
  if (spec.invalid) {
    throw interactionModeError(
      'INVALID_INTERACTION_MODE',
      `不支持的 interactionMode 参数「${String(spec.requested)}」，仅支持：${INTERACTION_MODES.join(', ')}。`,
      { requestedMode: spec.requested, actualMode: null, availableModes: [] },
    );
  }

  const targetMode = spec.mode;
  const evalFn = (fn, value) => {
    if (typeof cdp.evaluateValue === 'function') return cdp.evaluateValue(fn, value);
    return cdp.evalJs(`(${fn.toString()})(${JSON.stringify(value)})`, { awaitPromise: false });
  };

  const inspectAndMaybeClick = (action) => evalFn(({ mode, doClick }) => {
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };

    const classify = (text, aria) => {
      const candidates = [text, aria]
        .map((s) => String(s || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      for (const label of candidates) {
        if (/^(?:chat|對話|对话|聊天)$/i.test(label)) return 'chat';
        if (/^(?:task|tasks|任務|任务)$/i.test(label)) return 'task';
      }
      return null;
    };

    const containerSelectors = [
      'chat-spark-toggle',
      '.input-area-container gem-segmented-button-row[role="group"]',
      'input-container gem-segmented-button-row[role="group"]',
      'input-area-v2 gem-segmented-button-row[role="group"]',
    ];

    let container = null;
    for (const sel of containerSelectors) {
      const candidate = document.querySelector(sel);
      if (isVisible(candidate)) {
        container = candidate;
        break;
      }
    }

    if (!container) {
      return { foundContainer: false, options: [], availableModes: [], currentMode: null, clicked: false };
    }

    const segHosts = Array.from(container.querySelectorAll('gem-segmented-button')).filter(isVisible);
    const items = [];
    if (segHosts.length > 0) {
      for (const host of segHosts) {
        const btn = host.querySelector('button.gem-segmented-button-action, button') || host;
        if (!isVisible(btn)) continue;
        items.push({ host, btn });
      }
    } else {
      for (const btn of Array.from(container.querySelectorAll('button[aria-pressed], [role="tab"], [role="radio"], button')).filter(isVisible)) {
        items.push({ host: btn.closest('gem-segmented-button') || btn, btn });
      }
    }

    const options = [];
    let targetBtn = null;
    for (const { host, btn } of items) {
      const text = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
      const aria = (btn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const detected = classify(text, aria);
      if (!detected) continue;

      const ariaPressed = btn.getAttribute('aria-pressed');
      const ariaSelected = btn.getAttribute('aria-selected');
      const ariaChecked = btn.getAttribute('aria-checked');
      let selected = false;
      if (ariaPressed !== null) {
        selected = ariaPressed === 'true';
      } else if (ariaSelected !== null) {
        selected = ariaSelected === 'true';
      } else if (ariaChecked !== null) {
        selected = ariaChecked === 'true';
      } else {
        selected = Boolean(host.classList?.contains('gem-segmented-button-selected'));
      }

      const disabled = Boolean(btn.disabled || btn.getAttribute('aria-disabled') === 'true');
      const dataValue = host.getAttribute('data-value') ?? btn.getAttribute('data-value') ?? null;
      options.push({ mode: detected, label: text || aria, selected, disabled, dataValue });
      if (detected === mode && !targetBtn) targetBtn = btn;
    }

    const availableModes = [...new Set(options.map((o) => o.mode))];
    const selectedModes = [...new Set(options.filter((o) => o.selected).map((o) => o.mode))];
    const currentMode = selectedModes.length === 1 ? selectedModes[0] : null;
    const ambiguous = selectedModes.length > 1;

    let clicked = false;
    if (doClick && targetBtn && !targetBtn.disabled && targetBtn.getAttribute('aria-disabled') !== 'true') {
      targetBtn.click();
      clicked = true;
    }

    return { foundContainer: true, options, availableModes, currentMode, ambiguous, clicked };
  }, action);

  const initial = await inspectAndMaybeClick({ mode: targetMode, doClick: false });
  const targetOpt = initial?.options?.find((o) => o.mode === targetMode);
  if (!initial?.foundContainer || !targetOpt) {
    throw interactionModeError(
      'INTERACTION_MODE_NOT_FOUND',
      `未在当前 Gemini 页面找到「${targetMode}」交互模式切换控件（当前可用：${initial?.availableModes?.join(', ') || '无'}），已中止发送。`,
      {
        requestedMode: targetMode,
        actualMode: initial?.currentMode ?? null,
        availableModes: initial?.availableModes || [],
      },
    );
  }
  if (targetOpt.disabled) {
    throw interactionModeError(
      'INTERACTION_MODE_MISMATCH',
      `当前页面的「${targetMode}」交互模式控件处于禁用状态，已中止发送。`,
      {
        requestedMode: targetMode,
        actualMode: initial.currentMode ?? null,
        availableModes: initial.availableModes || [],
      },
    );
  }
  if (!initial.ambiguous && initial.currentMode === targetMode && targetOpt.selected) {
    return {
      ok: true,
      status: 'OK',
      requestedMode: targetMode,
      actualMode: targetMode,
      availableModes: initial.availableModes,
      switched: false,
      verified: true,
    };
  }

  const clickedState = await inspectAndMaybeClick({ mode: targetMode, doClick: true });
  if (!clickedState?.clicked) {
    throw interactionModeError(
      'INTERACTION_MODE_MISMATCH',
      `未能点击「${targetMode}」交互模式切换控件，已中止发送。`,
      {
        requestedMode: targetMode,
        actualMode: clickedState?.currentMode ?? null,
        availableModes: clickedState?.availableModes || [],
      },
    );
  }

  let lastState = clickedState;
  const attempts = Math.max(1, Number(maxVerifyAttempts) || 1);
  for (let i = 0; i < attempts; i++) {
    if (retryWaitMs > 0) await new Promise((r) => setTimeout(r, retryWaitMs));
    lastState = await inspectAndMaybeClick({ mode: targetMode, doClick: false });
    const afterOpt = lastState?.options?.find((o) => o.mode === targetMode);
    if (lastState?.foundContainer && !lastState.ambiguous && lastState.currentMode === targetMode && afterOpt?.selected) {
      return {
        ok: true,
        status: 'OK',
        requestedMode: targetMode,
        actualMode: targetMode,
        availableModes: lastState.availableModes,
        switched: true,
        verified: true,
      };
    }
  }

  throw interactionModeError(
    'INTERACTION_MODE_MISMATCH',
    `切换至「${targetMode}」交互模式后复核未生效（当前状态：${lastState?.currentMode || '未知'}），已中止发送。`,
    {
      requestedMode: targetMode,
      actualMode: lastState?.currentMode ?? null,
      availableModes: lastState?.availableModes || [],
    },
  );
}

async function web(scope, request, receipt) {
  const { cfg, args, action, url } = request;
  const readOnlyAction = action === 'read_active';
  const p = scope.page;
  const account = binding();
  let chat;
  let allowingToolRoute = false;
  const step = async fn => {
    const current = await siteCheck(scope, p, gemini, true);
    if (chat && !receipt.submitted && current !== chat.initial) {
      const parsed = new URL(current);
      check(allowingToolRoute && GEMINI_TOOL_PATH.test(parsed.pathname), 'PAGE_CHANGED', 'URL_CHANGED');
    }
    return scope.step(p, fn);
  };
  const evaluate = (fn, value) => step(() => p.evaluate(fn, value));
  const identity = () => evaluate(geminiIdentity, account);
  let proof;
  const cdp = {
    ego: true, close() {},
    evalJs: code => code === 'location.href' ? siteCheck(scope, p, gemini) : step(() => p.evaluate(code)),
    evaluateValue: evaluate,
    async send(method, event) {
      check(!readOnlyAction, 'READ_ONLY_VIOLATION');
      if (method === 'Input.insertText') return step(() => p.keyboard.insertText(event.text));
      check(method === 'Input.dispatchKeyEvent' && event.key === 'Escape');
      if (event.type === 'keyDown') await step(() => p.keyboard.press('Escape'));
    },
    async upload({ x, y }, files) {
      check(!readOnlyAction, 'READ_ONLY_VIOLATION');
      await this.verify();
      const pending = p.waitForFileChooser({ timeout: 9000 });
      pending.catch(() => {});
      await step(() => p.mouse.click(x, y, { label: 'Choose local Gemini files' }));
      const chooser = await pending;
      await step(() => chooser.setFiles(files));
    },
    async verify() {
      check(account && binding() === account, 'ACCOUNT_UNCONFIRMED');
      await chat.verify();
      const status = await identity();
      check(status === 'OK', status);
      proof ??= await openProof(scope, account);
      return proof.verify();
    },
    async sendPrompt(expected, code) {
      check(!readOnlyAction, 'READ_ONLY_VIOLATION');
      const verified = await this.verify();
      const current = await inspectGeminiState(this);
      check(current.status === 'READY', current.status);
      check(await evaluate(text => {
        const e = document.activeElement;
        const normalize = s => s.replace(/\u200B/g, '').replace(/\s+/g, ' ').trim();
        return (e?.isContentEditable || e?.tagName === 'TEXTAREA') &&
          normalize(e.value ?? e.innerText ?? '') === normalize(text);
      }, expected), 'INPUT_INCOMPLETE');
      await Promise.all([chat.verify(), proof.finalCheck()]);
      check(proof.valid() && Date.now() - verified <= 2500 && binding() === account, 'ULTRA_UNCONFIRMED');
      receipt.submitted = true;
      const sent = await p.evaluate(code);
      if (sent === true && proof) {
        const activeProof = proof;
        proof = null;
        await activeProof.close();
      }
      return sent;
    },
    async withToolSelection(fn) {
      allowingToolRoute = true;
      try {
        const res = await fn();
        if (chat && !receipt.submitted) {
          const current = await siteCheck(scope, p, gemini, true);
          if (current !== chat.initial) {
            const parsed = new URL(current);
            check(GEMINI_TOOL_PATH.test(parsed.pathname), 'PAGE_CHANGED', 'URL_CHANGED');
            const { frameTree } = await scope.step(p, () => p.cdp('Page.getFrameTree', {}));
            const root = frameTree?.frame;
            check(root?.id === chat.fence.root && root?.loaderId === chat.fence.loader && root?.url === current,
              'PAGE_CHANGED', 'LOADER_CHANGED');
            const prior = await scope.step(p, () => p.events());
            for (const ev of prior || []) {
              const params = ev?.params ?? ev;
              const fid = params?.frame?.id ?? params?.frameId;
              if (fid !== root.id) continue;
              if (ev.method === 'Page.frameStartedLoading') continue;
              if (ev.method === 'Page.navigatedWithinDocument') {
                check(params?.url === current || params?.url === chat.initial, 'PAGE_CHANGED', 'NAVIGATION_COMMITTED');
                continue;
              }
              check(!/^Page\.(frameScheduledNavigation|frameRequestedNavigation|frameStartedNavigating|frameNavigated|documentOpened|frameDetached)$/.test(ev.method),
                'PAGE_CHANGED', 'NAVIGATION_COMMITTED');
            }
            chat = await watchDocument(scope, p, current);
          }
        }
        return res;
      } finally {
        allowingToolRoute = false;
      }
    },
    media: (config, slug) => media(scope, config.mediaArchiveDir, slug),
  };
  await scope.step(p, () => p.goto(url));
  await step(() => p.snapshot());
  const state = await waitForGeminiReady(cdp, 10000);
  const href = await siteCheck(scope, p, gemini);
  check(state?.status === 'READY', state?.status || 'UNAVAILABLE');
  check(href.replace(/\/$/, '') === url.replace(/\/$/, ''), 'CHAT_UNAVAILABLE');
  if (action === 'ask') {
    await scope.step(p, () => p.cdp('Page.enable', {}));
    const hasEmptyChild = node => (node?.childFrames || []).some(c => c?.frame?.url === '' || hasEmptyChild(c));
    const settleDeadline = Date.now() + 3000;
    while (Date.now() < settleDeadline) {
      const { frameTree } = await scope.step(p, () => p.cdp('Page.getFrameTree', {}));
      if (!hasEmptyChild(frameTree)) break;
      await new Promise(r => setTimeout(r, 250));
    }
    const initial = await siteCheck(scope, p, gemini, true);
    const current = new URL(initial);
    check(current.origin + current.pathname === href, 'PAGE_CHANGED', 'URL_CHANGED');
    chat = await watchDocument(scope, p, initial);
  }
  const status = await identity();
  const data = { href, hasInput: state.hasInput, currentModel: state.currentModel, bound: !!account,
    identityMatched: status === 'OK', planVerified: false, notesDir: resolveNotesDir(cfg),
    mediaArchiveDir: cfg.mediaArchiveDir, defaultModel: cfg.chrome.defaultModel };
  if (action === 'status' || action === 'open') {
    if (action === 'open' && status === 'OK' && (args.model || !args.chatUrl)) {
      const { availableOptions, ...model } = await ensureModelSelected(cdp, args.model || cfg.chrome.defaultModel, { strict: Boolean(args.model) });
      data.modelResult = model;
      if (model.ok === false) {
        return { ...data, ok: false, status: model.status || 'MODEL_MISMATCH', submitted: false, message: model.message };
      }
    }
    return { ...data, ok: status === 'OK', status: status === 'OK' ? 'READY' : status, submitted: false };
  }
  if (action === 'read_active') {
    if (status !== 'OK') {
      return { ...data, ok: false, status, submitted: false, submission: 'read_only' };
    }
    const readResult = await readGeminiWebActive(args, { ...request, cdp });
    if (readResult.url) readResult.url = await siteCheck(scope, p, gemini);
    if (readResult.href) readResult.href = await siteCheck(scope, p, gemini);
    if (readResult.url && geminiChatUrl(readResult.url)) {
      readResult.chatUrl = geminiChatUrl(readResult.url);
    }
    return { ...readResult, submitted: false, submission: 'read_only' };
  }
  check(action === 'ask', 'INVALID_ARGUMENT');
  check(status === 'OK', status);
  await cdp.verify();
  let interactionMode;
  if (args.interactionMode !== undefined) {
    try {
      const modeResult = await ensureInteractionModeSelected(cdp, args.interactionMode);
      interactionMode = modeResult.actualMode;
    } catch (modeErr) {
      if (proof) {
        const activeProof = proof;
        proof = null;
        await activeProof.close().catch(() => {});
      }
      return {
        ok: false,
        status: modeErr.status || 'INTERACTION_MODE_MISMATCH',
        submitted: false,
        submission: 'not_sent',
        href,
        requestedInteractionMode: modeErr.requestedMode ?? args.interactionMode,
        actualInteractionMode: modeErr.actualMode ?? null,
        availableInteractionModes: modeErr.availableModes || [],
        message: modeErr.message || '目标交互模式控件不可用或切换核验失败，已中止发送。',
      };
    }
  }
  const result = await askGeminiWeb(args, { ...request, cdp, ...(interactionMode ? { interactionMode } : {}) });
  if (result.ok && proof) {
    const activeProof = proof;
    proof = null;
    await activeProof.close();
  } else if (proof && ['MODEL_NOT_FOUND', 'MODEL_MISMATCH', 'TOOL_NOT_FOUND', 'TOOL_NOT_ACTIVE',
    'INVALID_TOOL', 'SUBMISSION_UNCONFIRMED', 'CHAT_URL_UNAVAILABLE'].includes(result.status)) {
    const activeProof = proof;
    proof = null;
    await activeProof.close().catch(() => {});
  }
  if (result.url) result.url = await siteCheck(scope, p, gemini);
  if (result.href) result.href = await siteCheck(scope, p, gemini);
  if (Object.hasOwn(result, 'chatUrl')) {
    result.chatUrl = result.url ? geminiChatUrl(result.url) : null;
  }
  if (args.waitForCompletion === false && result.ok && result.status === 'PENDING' && !result.chatUrl) {
    result.ok = false;
    result.status = 'CHAT_URL_UNAVAILABLE';
    result.submitted = true;
    result.doNotResend = true;
    result.chatUrl = null;
    result.message = '已确认本轮提交并检测到生成活动，但未能获取可续查的对话链接（仍停留在裸 /app），无法自动续查，禁止重复发送。';
  }
  return {
    ...result,
    ...(interactionMode ? { interactionMode } : {}),
    submitted: result.submitted ?? receipt.submitted,
  };
}

export async function execute(api, request) {
  const receipt = { submitted: false };
  let scope, release;
  try {
    if (request.site === 'flow') release = await flowLease('round');
    scope = await ownSpace(api, request);
    if (request.action === 'finish') return scope;
    const result = request.site === 'flow' ?
      await runOnce(request.action, request.args, flowRuntime(scope)) : await web(scope, request, receipt);
    const reply = { spaceId: scope.id, result };
    if (request.site === 'flow' && result.ok) {
      try {
        if (scope.idleError) throw scope.idleError;
        check(scope.matched, 'EGO_SPACE_UNVERIFIED', 'IDENTITY_UNCONFIRMED');
        if (request.action === 'generate_image') await rememberIdle(scope);
        else check(scope.checkpoint, 'EGO_SPACE_UNVERIFIED', 'IDLE_UNVERIFIED');
        reply.idle = true;
      } catch (error) {
        reply.idle = false; // Never obscure a successful submission.
        reply.idleDiagnostic = pageDiagnostic(error, 'EGO_SPACE_UNVERIFIED');
      }
    }
    return reply;
  } catch (err) {
    return { spaceId: scope?.id, result: publicPageResult({ ok: false, status: err.status || 'EGO_STOPPED',
      diagnostic: pageDiagnostic(err), submitted: receipt.submitted,
      submission: request.action === 'read_active' ? 'read_only' : (receipt.submitted ? 'unknown' : 'not_sent') },
    request.site === 'flow') };
  } finally { release?.(); }
}

export async function serve(pipe, token, api) {
  const socket = connect(pipe);
  const lines = createInterface({ input: socket });
  socket.write(token + '\n');
  try {
    const { value } = await lines[Symbol.asyncIterator]().next();
    const response = await execute({ ...api, disconnected: () => socket.destroyed || socket.readableEnded }, JSON.parse(value));
    socket.end(JSON.stringify(response) + '\n');
  } finally { lines.close(); }
}
