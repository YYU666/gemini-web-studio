import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { lstatSync, mkdtempSync, readFileSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs';
import { askGeminiWeb, ensureModelSelected, waitForGeminiReady, inspectGeminiState } from './chrome-cdp.mjs';
import { resolveNotesDir, todayStr } from './archive.mjs';
import { check, entryKind, FLOW, flowStatus, pageDiagnostic, pageOperation, plainDirectory, publicPageResult } from './flow-browser.mjs';
import { flowUI, onePlan } from './flow-ui.mjs';
import { saveOriginal, outputDirectory } from './flow-download.mjs';
import { bootstrapHome, checkUnresolved, flowHref, flowIdle, flowLease, flowName, forgetSpace, idleDocument, isFlowDocument,
  isFlowHome, knownSpace, navigationFence, oneHome, rememberIdle, verifyIdle } from './ego-space.mjs';
import { binding, runOnce } from './flow.mjs';

const gemini = 'https://gemini.google.com';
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
  if (origin === gemini) check(/^\/(?:u\/\d+\/)?app(?:\/[\w-]+)?\/?$/.test(url.pathname), 'PAGE_CHANGED', 'URL_CHANGED');
  return exact ? url.href : url.origin + url.pathname;
}

async function watchDocument(scope, p, initial, destinations) {
  const fence = navigationFence(initial);
  // Begin after the expected goto / new-project commit. Pending main-frame
  // loads in the initial batch must not disappear with that transition.
  const prior = await scope.step(p, () => p.events());
  await scope.step(p, async () => fence.observe((await p.cdp('Page.getFrameTree', {})).frameTree));
  if (p === scope.page && isFlowDocument(initial)) {
    check(fence.root === (scope.document?.fence.root ?? scope.resumeRoot), 'PAGE_CHANGED', 'ROOT_CHANGED',
      { frame: 'root', phase: 'operation' });
  }
  fence.begin(prior, destinations);
  return pinnedDocument(scope, p, initial, fence);
}

function pinnedDocument(scope, p, initial, fence) {
  // A failed drain is terminal, even when a CDP object disposal catches it.
  const drain = () => scope.step(p, async () => fence.drain(await p.events()));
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
// quote checks. Only Page-bound Runtime methods are used for this purpose.
async function operation(scope, p, origin, fn, watched) {
  const adapter = new EventEmitter();
  const step = f => scope.step(p, f);
  const initial = await siteCheck(scope, p, origin, true);
  const navigation = watched ?? await watchDocument(scope, p, initial);
  check(initial === navigation.initial, 'PAGE_CHANGED', 'URL_CHANGED');
  if (watched) await navigation.verify();
  adapter.send = async (method, data, timeout = 8000) => {
    const upload = method === 'DOM.setFileInputFiles' && origin === FLOW && p === scope.page && fn === flowUI;
    check(upload || ['Page.enable', 'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.releaseObject'].includes(method));
    if (method === 'Page.enable' && watched) return {}; // Enabled before the owned goto.
    check(await siteCheck(scope, p, origin, true) === initial, 'PAGE_CHANGED', 'URL_CHANGED');
    if (origin === FLOW && data.arguments?.[0]?.value === 'verify' && scope.proofNavigation) {
      // The verify callback may click the panel's Close button.
      await Promise.all([navigation.verify(), scope.proofNavigation.verify()]);
    }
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
    const allowed = origin === FLOW ? [FLOW + '/project/' + project, FLOW + '/project/' + project + '/'] :
      oneHome;
    check(invoke.valid() && allowed.includes(initial),
      origin === FLOW ? 'PROJECT_CHANGED' : 'ULTRA_UNCONFIRMED');
    await navigation.verify();
  };
  return invoke;
}

async function openProof(scope, account, flowDocument) {
  await flowDocument?.verify();
  const p = await scope.proofPage();
  if (flowDocument) {
    const kind = entryKind(await scope.step(p, () => p.url()));
    check(kind === 'about_blank', 'EGO_PAGE_CHANGED', 'INITIAL_PAGE', { entryKind: kind });
    await scope.step(p, () => p.cdp('Page.enable', {}));
  }
  await scope.step(p, () => p.goto(one + '/'));
  const href = await siteCheck(scope, p, one, true);
  check(oneHome.includes(href), 'ULTRA_UNCONFIRMED');
  const navigation = flowDocument && await watchDocument(scope, p, href, oneHome);
  const inspect = await operation(scope, p, one, onePlan, navigation);
  if (navigation) scope.proofNavigation = navigation;
  const started = Date.now();
  const valid = () => inspect.valid() && Date.now() - started <= 60000;
  let restore = !!flowDocument, identified = false;
  async function activateFlow(document) {
    await document.verify();
    await scope.step(scope.page, () => scope.page.cdp('Page.bringToFront', {}));
    await document.verify();
  }
  return {
    valid,
    finalCheck: inspect.finalCheck,
    async verify() {
      check(valid(), 'ULTRA_UNCONFIRMED');
      identified = false;
      let status = await inspect([account]);
      // A newly opened One tab can still be loading. Wait only for its
      // first document, never retry a negative account or plan decision.
      for (let i = 0; navigation && restore && status === 'LOADING' && i < 15; i++) {
        await sleep(250);
        await navigation.verify();
        status = await inspect([account]);
      }
      identified = status === 'OK' || status === 'PLAN_UNCONFIRMED';
      const checkedAt = Date.now();
      if (restore && identified) {
        await navigation.verify();
        await activateFlow(flowDocument);
        restore = false;
      }
      if (navigation) await Promise.all([navigation.verify(), scope.document.verify()]);
      check(valid() && status === 'OK', status === 'ACCOUNT_MISMATCH' ? status : 'ULTRA_UNCONFIRMED');
      return checkedAt;
    },
    async close() {
      if (navigation) {
        check(identified, 'ACCOUNT_UNCONFIRMED');
        await scope.document.verify();
        await navigation.verify();
      }
      await inspect.dispose();
      await navigation?.verify();
      await scope.closeProof(p);
      if (navigation) {
        scope.proofNavigation = undefined;
        await activateFlow(scope.document);
      }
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
  let creating = false, statusOnly = false;
  async function currentDocument() {
    if (creating) {
      const href = await siteCheck(scope, p, FLOW, true);
      check(/^https:\/\/flow\.google\.com\/project\/[\w-]+\/?$/.test(href), 'PROJECT_CHANGED');
      scope.document = await watchDocument(scope, p, href, [href]);
      creating = false;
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
      if (action === 'status') await statusDocument.verify();
      if (action === 'new') {
        await checkOverlay(scope);
        await Promise.all([scope.document.verify(), scope.proofNavigation?.verify()]);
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
      if (action === 'new' && result.status === 'OK') creating = true;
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
        const expected = FLOW + '/project/' + result.project;
        check(href === expected || href === expected + '/', 'PROJECT_CHANGED');
      }
      return result;
    },
    operation: async fn => operation(scope, p, FLOW, fn, await currentDocument()),
    openProof: async (_, account) => openProof(scope, account, await currentDocument()),
    async dismissAccount(operation, state) {
      await scope.document.verify();
      const result = await operation(['dismissAccount', state]);
      check(result.status === 'OK', result.status);
      await scope.document.verify();
      scope.dismissed = true;
    },
    async submit(x, y, operation, proof, project, validate) {
      // Drain both Page queues after the last DOM reads. No more asynchronous
      // work between this barrier and dispatching the single gesture.
      const hit = await operation(['confirmSubmit', { ego: true, x, y }]);
      check(hit?.status === 'OK', 'SUBMIT_CHANGED');
      await Promise.all([operation.finalCheck(project), proof.finalCheck()]);
      check(typeof p.mouse?.click === 'function', 'SUBMIT_DISABLED');
      scope.project = project;
      validate();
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
        await scope.step(p, () => p.goto(FLOW));
        await step(() => p.snapshot());
        const href = await siteCheck(scope, p, FLOW, true);
        check(isFlowHome(href), 'PAGE_CHANGED', 'INITIAL_DESTINATION');
        scope.document = await watchDocument(scope, p, href, [FLOW, FLOW + '/', href]);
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

async function media(scope, dir, slug) {
  const p = scope.page;
  const inspect = index => scope.step(p, () => p.evaluate(i => {
    const latest = [...document.querySelectorAll('model-response,.response-container,[data-message-author-role=model]')].at(-1);
    const buttons = [...latest?.querySelectorAll('button,a') || []].filter(b =>
      b.getClientRects().length && /download|下载|下載/i.test(b.ariaLabel || b.title || b.innerText));
    if (i < 0) return buttons.length;
    if (!buttons[i]) return false;
    buttons[i].click();
    return true;
  }, index));
  const count = await inspect(-1);
  const files = [];
  if (!count) return files;
  const output = outputDirectory(join(dir, todayStr(), slug));
  for (let i = 0; i < count; i++) {
    const path = await capture(scope, output, async () => {
      await siteCheck(scope, p, gemini);
      check(await inspect(i), 'DOWNLOAD_UNAVAILABLE');
    }, 30000, file => {
      const info = lstatSync(file);
      check(info.isFile() && info.nlink === 1 && info.size <= 256 * 1024 * 1024, 'INVALID_MEDIA');
      const bytes = readFileSync(file);
      const head = bytes.subarray(0, 16).toString('hex');
      const ext = head.startsWith('89504e470d0a1a0a') ? 'png' : head.startsWith('ffd8ff') ? 'jpg' :
        /^52494646.{8}57454250/.test(head) ? 'webp' : /^.{8}66747970/.test(head) ? 'mp4' :
        head.startsWith('1a45dfa3') ? 'webm' : '';
      check(ext, 'INVALID_MEDIA');
      const destination = join(output, randomUUID() + '.' + ext);
      writeFileSync(destination, bytes, { flag: 'wx' });
      return destination;
    });
    files.push(path);
  }
  return files;
}

async function web(scope, request, receipt) {
  const { cfg, args, action, url } = request;
  const p = scope.page;
  const account = binding();
  let chat;
  const step = async fn => {
    const current = await siteCheck(scope, p, gemini, true);
    if (chat && !receipt.submitted) check(current === chat.initial, 'PAGE_CHANGED', 'URL_CHANGED');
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
      if (method === 'Input.insertText') return step(() => p.keyboard.insertText(event.text));
      check(method === 'Input.dispatchKeyEvent' && event.key === 'Escape');
      if (event.type === 'keyDown') await step(() => p.keyboard.press('Escape'));
    },
    async upload({ x, y }, files) {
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
      return p.evaluate(code);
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
      const { availableOptions, ...model } = await ensureModelSelected(cdp, args.model || cfg.chrome.defaultModel);
      data.modelResult = model;
    }
    return { ...data, ok: status === 'OK', status: status === 'OK' ? 'READY' : status, submitted: false };
  }
  check(action === 'ask', 'INVALID_ARGUMENT');
  check(status === 'OK', status);
  await cdp.verify();
  const result = await askGeminiWeb(args, { ...request, cdp });
  if (result.ok) await proof.close();
  if (result.url) result.url = await siteCheck(scope, p, gemini);
  if (result.href) result.href = await siteCheck(scope, p, gemini);
  return { ...result, submitted: result.submitted ?? receipt.submitted };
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
    if (request.site === 'flow' && scope.dismissed && result.status === 'ULTRA_UNCONFIRMED' &&
        !result.submitted && result.submission === 'not_sent' && isFlowHome(scope.document.initial)) {
      // Recheck the original in-memory home after the lock is released.
      try {
        check(scope.matched, 'ACCOUNT_UNCONFIRMED');
        await checkpointHome(scope);
      } catch (error) {
        result.cleanupStatus = flowStatus(error.status, 'EGO_SPACE_UNVERIFIED');
        result.cleanupDiagnostic = pageDiagnostic(error, result.cleanupStatus);
      }
    }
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
      diagnostic: pageDiagnostic(err), submitted: receipt.submitted, submission: receipt.submitted ? 'unknown' : 'not_sent' },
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
