import { appendFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { FLOW, FLOW_HOME, check, disconnectFlow, flowPage, localText, plainDirectory, pageOperation, openPlanProof, pageDiagnostic, publicPageResult } from './flow-browser.mjs';
import { DEFAULT_DIR, downloadOriginal, outputDirectory } from './flow-download.mjs';
import { referenceInputs, stageReferences, uploadPaths } from './flow-references.mjs';
import { flowUI } from './flow-ui.mjs';

const ratios = ['1:1', '9:16', '16:9'];
const identifier = { type: 'string', minLength: 1, maxLength: 128,
  description: '同一连接内一次生成的稳定标识。opId 和 requestId 是别名，重放时保留原值。' };
const target = { type: 'string', enum: ['chrome', 'ego'], default: 'ego', description: '默认 ego，不回退。ego 仅用已运行的独立任务空间，强制零点。' };
const inputs = {
  target,
  referenceImages: { type: 'array', minItems: 1, maxItems: 3, uniqueItems: true,
    items: { type: 'string', minLength: 1, maxLength: 1024 },
    description: '仅限授权上传的本地 PNG/JPEG 绝对路径。使用参考图必须为零点。' },
  opId: identifier,
  requestId: identifier,
  prompt: { type: 'string', minLength: 1, maxLength: 4000 },
  aspectRatio: { type: 'string', enum: ratios, default: '1:1' },
  mode: { type: 'string', enum: ['image', 'video'], default: 'image', description: '视频尚未支持，不会提交。' },
  outputDir: { type: 'string', default: DEFAULT_DIR },
  maxPlanCredits: { type: 'integer', minimum: 0, default: 0, description: '仅主人明确指定时可提高单次套餐内 Google Flow 点数上限。禁止使用另购 AI 点数。' },
  timeoutSeconds: { type: 'integer', minimum: 30, maximum: 300, default: 120 },
};
export const flowTools = ['status', 'open', 'generate_image'].map((action, index) => ({
  name: 'gemini_flow_' + action,
  description: [
    '只读检查 Flow 专属 Chrome 或 ego 状态。已登录不代表通过 mu Ultra 核验。',
    '在本地指定的专用 Chrome 或 ego 中使用独立页面打开 https://flow.google.com。禁止使用日常 Chrome。',
    '仅经授权在已绑定的 mu Ultra 新项目中用 Nano Banana 3 生成一张图片并下载原图。积分上限默认 0。submitted 为 true 或状态不明时禁止重试。',
  ][index],
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: index === 2 ? inputs : { target }, ...(index === 2 && { required: ['prompt'] }),
  },
}));

export function binding() {
  plainDirectory(FLOW_HOME, true);
  const hash = localText(join(FLOW_HOME, 'mu-ultra.sha256'));
  return /^[a-f0-9]{64}$/.test(hash) ? hash : '';
}

function reserve() {
  const file = join(FLOW_HOME, 'generation.lock');
  try { writeFileSync(file, new Date().toISOString(), { flag: 'wx' }); }
  catch { check(false, 'PRIOR_ATTEMPT_UNRESOLVED'); }
  const release = () => unlinkSync(file);
  // A disconnected caller can identify this exact project and request without
  // persisting a URL, target id, account identifier or the prompt itself.
  release.correlate = (target, project, prompt) => appendFileSync(file, '\n' +
    createHash('sha256').update(JSON.stringify([target, project, prompt])).digest('hex'));
  release.receipt = () => fingerprint(localText(file));
  return release;
}

export function settleGeneration(receipt) {
  const file = join(FLOW_HOME, 'generation.lock');
  plainDirectory(FLOW_HOME);
  const marker = localText(file);
  check(marker && fingerprint(marker) === receipt, 'PRIOR_ATTEMPT_UNRESOLVED');
  unlinkSync(file);
}

const defaultBackend = {};
const operations = new WeakMap();
const fingerprint = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');

function generationArgs(args) {
  check(args && typeof args === 'object' && !Array.isArray(args), 'INVALID_ARGUMENT');
  check(args.mode !== 'video', 'VIDEO_UNSUPPORTED');
  check(Object.keys(args).every(k => Object.hasOwn(inputs, k)), 'INVALID_ARGUMENT');
  const ids = ['opId', 'requestId'].filter(k => Object.hasOwn(args, k)).map(k => args[k]);
  check(ids.every(id => typeof id === 'string' && id.length <= 128 && id.trim() && !/[\x00-\x1f\x7f]/.test(id)),
    'INVALID_ARGUMENT');
  const [opId, alias] = ids.map(id => id.trim());
  check(!alias || opId === alias, 'OPERATION_CONFLICT');
  const { mode = 'image', aspectRatio = '1:1', timeoutSeconds = 120, outputDir = DEFAULT_DIR, maxPlanCredits = 0 } = args;
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  check(mode === 'image' && prompt && prompt.length <= 4000 && ratios.includes(aspectRatio) &&
    typeof outputDir === 'string' && outputDir.trim() && Number.isSafeInteger(maxPlanCredits) && maxPlanCredits >= 0 &&
    Number.isInteger(timeoutSeconds) && timeoutSeconds >= 30 && timeoutSeconds <= 300, 'INVALID_ARGUMENT');
  check(args.target === undefined || ['chrome', 'ego'].includes(args.target), 'INVALID_ARGUMENT');
  const target = args.target ?? 'ego';
  const withImages = Object.hasOwn(args, 'referenceImages');
  check((target === 'chrome' && !withImages) || maxPlanCredits === 0, 'CREDIT_LIMIT_EXCEEDED');
  const images = withImages ? referenceInputs(args.referenceImages) : undefined;
  return { opId, images, params: { target, mode, prompt, aspectRatio, timeoutSeconds, outputDir, maxPlanCredits } };
}

function refused(status, target) {
  return { url: FLOW, backend: target === 'chrome' ? 'flow-chrome' : 'ego-flow', ok: false, status, stage: 'validate',
    submission: 'not_sent', submitted: false, retryAutomatically: false };
}

// One backend per stdio process. Admission must be synchronous: a request
// waiting behind another tool already owns its key. Store no raw prompts.
export function prepareGeneration(args, backend = defaultBackend) {
  try {
    const { opId, params, images } = generationArgs(args);
    const key = opId ? 'id:' + opId : 'legacy:' + fingerprint([params.prompt, params.aspectRatio, images]);
    const signature = fingerprint([params, images]);
    if (!operations.has(backend)) operations.set(backend, new Map());
    const records = operations.get(backend);
    const prior = records.get(key);
    if (prior) {
      check(prior.signature === signature, 'OPERATION_CONFLICT');
      if (prior.receipt) return { immediate: structuredClone(prior.receipt) };
      check(!prior.pending, 'OPERATION_IN_PROGRESS');
    }
    // Do not silently expire an old success and turn a replay into a new job.
    check(prior || records.size < 4096, 'OPERATION_CACHE_FULL');
    const record = { signature, pending: true };
    records.set(key, record);
    let execution;
    const execute = async () => {
      let staged;
      try {
        if (images) {
          try { staged = stageReferences(images); }
          catch { return refused('INVALID_REFERENCE_IMAGE', params.target); }
        }
        const result = await dispatch('generate_image', staged ? { ...params, references: staged.references } : params, backend);
        if (result.ok || result.submitted) record.receipt = structuredClone(result);
        return result;
      } catch {
        record.receipt = { ...refused('FLOW_ERROR', params.target), stage: 'execution', submitted: true, submission: 'unknown' };
        return structuredClone(record.receipt);
      } finally {
        staged?.dispose();
        record.pending = false;
      }
    };
    return { run: () => execution ??= execute() };
  } catch (err) {
    return { immediate: refused(err.status || 'INVALID_ARGUMENT', args?.target) };
  }
}

export async function runFlow(action, args = {}, backend = defaultBackend) {
  if (action !== 'generate_image') {
    if (!['status', 'open'].includes(action) || !args || typeof args !== 'object' || Array.isArray(args) ||
        Object.keys(args).some(key => key !== 'target') ||
        (args.target !== undefined && !['chrome', 'ego'].includes(args.target))) return refused('INVALID_ARGUMENT', args?.target);
    return dispatch(action, args, backend);
  }
  const admission = prepareGeneration(args, backend);
  return admission.immediate ?? admission.run();
}

async function dispatch(action, { target, ...args }, backend) {
  if (target === 'chrome') return runOnce(action, args, backend);
  const { runEgo } = await import('./ego.mjs');
  return runEgo('flow', action, args, undefined, backend.ego);
}

export async function runOnce(action, args, {
  ego = false,
  connect = flowPage, readBinding = binding, lock = reserve, output = outputDirectory,
  download = downloadOriginal, delay = sleep, now = Date.now,
} = {}) {
  const generate = action === 'generate_image';
  const base = { url: FLOW, backend: ego ? 'ego-flow' : 'flow-chrome' };
  let session, release, operation, proof, state, submission = 'not_sent', stage = 'validate';
  try {
    check(args && typeof args === 'object' && !Array.isArray(args), 'INVALID_ARGUMENT');
    check(generate || Object.keys(args).length === 0, 'INVALID_ARGUMENT');
    const { prompt, aspectRatio, timeoutSeconds, outputDir, maxPlanCredits, references } = args;
    if ((ego || references) && generate) check(maxPlanCredits === 0, 'CREDIT_LIMIT_EXCEEDED');
    const account = readBinding();
    if (generate) {
      check(account, 'ACCOUNT_UNCONFIRMED');
      release = lock();
    }
    const deadline = now() + (generate ? timeoutSeconds : 60) * 1000;
    stage = 'connect';
    session = await connect(action);
    const { page, launched } = session;
    if (!page) return { ...base, ok: false, status: session.status, submitted: false, submission };
    base.launched = launched;
    state = { ego, account, aspectRatio, maxPlanCredits, shared: session.shared, preparing: generate };
    base.profile = ego ? 'ego-task' : session.shared ? 'studio-9333' : 'flow-9435';
    const remaining = () => {
      check(now() < deadline, 'TIMEOUT');
      return Math.min(8000, deadline - now());
    };
    async function ui(step, waitFor = [], limit = 10000) {
      stage = step;
      const end = Math.min(now() + limit, deadline);
      for (;;) {
        const result = operation ? await operation([step, state], remaining()) :
          session.ui ? await session.ui(step, state, remaining()) :
          await page.evalJs('(' + flowUI.toString() + ')(' + JSON.stringify(step) + ',' +
          JSON.stringify(state) + ')', { timeoutMs: remaining() });
        if (!waitFor.includes(result.status)) return result;
        if (step === 'result') base.lastObservation = { draftStillVisible: result.draftStillVisible, emptyGallery: result.emptyGallery };
        if (now() >= end) {
          if (step === 'status') return { status: result.status === 'LOADING' ? 'LOAD_TIMEOUT' : 'REACHABLE' };
          check(false, 'TIMEOUT');
        }
        await delay(step === 'result' ? 1000 : 350);
      }
    }
    const status = await ui('status', ['LOADING', 'REACHABLE'], action === 'status' ? 1500 : 12000);
    if (!generate) {
      const { loggedIn, bound, identityMatched } = status;
      return publicPageResult({ ...base, status: status.status, loggedIn: loggedIn === true, bound: bound === true,
        identityMatched: identityMatched === true, ...(ego && { planVerified: false }),
        ...(status.submission !== undefined && { submission: status.submission === 'not_sent' ? 'not_sent' : 'unknown' }),
        ok: ['SIGNED_IN', 'REACHABLE'].includes(status.status), submitted: false }, true);
    }
    check(status.status === 'SIGNED_IN', status.status);
    async function perform(step, wait, limit) {
      const result = await ui(step, wait, limit);
      check(result.status === 'OK', result.status);
      return result;
    }
    async function steps(...names) {
      for (const name of names) {
        await perform(name);
        await delay(400);
      }
    }
    async function verifyAccount() {
      await perform('account');
      await delay(900);
      delete state.oneCheckedAt;
      let result = await ui('verify', ['ACCOUNT_LOADING'], 20000);
      if (result.status === 'ONE_REQUIRED') {
        check(!state.inlinePlan, 'ULTRA_UNCONFIRMED');
        proof ??= await (session.openProof || openPlanProof)(session, account, remaining);
        state.oneCheckedAt = await proof.verify();
        result = await perform('verify');
        check(result.oneVerified, 'ULTRA_UNCONFIRMED');
      } else check(result.status === 'OK' && (!proof || state.inlinePlan), proof ? 'ULTRA_UNCONFIRMED' : result.status);
      state.planBalance = result.planBalance;
      await delay(500);
    }
    if (ego) operation = await session.operation(flowUI);
    else if (session.browser && session.targetId) operation = await pageOperation(page, flowUI);
    await verifyAccount();
    await operation?.dispose();
    operation = undefined;
    const dir = output(outputDir);
    const { existing } = await perform('new');
    await delay(1100);
    state.project = (await perform('project', ['LOADING'], 18000)).project;
    check(state.project && !existing.includes(state.project), 'PROJECT_CHANGED');
    if (ego) operation = await session.operation(flowUI);
    else if (session.browser && session.targetId) operation = await pageOperation(page, flowUI);
    await steps('sidebar', 'standard', 'settings', 'image', 'resolution', 'count', 'ratio', 'choose');
    const quote = await perform('check');
    state.cost = quote.credits;
    state.expectedQuote = quote.quote;
    await delay(500);
    if (references) {
      stage = 'references';
      check(operation?.upload && quote.credits === 0 && quote.quote, 'REFERENCE_UNVERIFIED');
      state.references = references.map(({ name, hash, bytes }) => ({ name, hash, bytes }));
      await verifyAccount();
      const files = uploadPaths(references);
      if (ego && !proof) {
        // Retain the independent One proof without changing the inline
        // entitlement route selected by verifyAccount.
        state.inlinePlan = true;
        proof = await session.openProof(session, account);
      }
      if (proof) state.oneCheckedAt = await proof.verify();
      await perform('referenceInput');
      if (ego) await Promise.all([operation.finalCheck(state.project), proof.finalCheck()]);
      await operation.upload(files, remaining, () => {
        check(readBinding() === account, 'ACCOUNT_UNCONFIRMED');
        check(!proof || (proof.valid() && Date.now() - state.oneCheckedAt <= 2500), 'ULTRA_UNCONFIRMED');
      });
      await perform('references', ['REFERENCE_PENDING'], 30000);
    }
    await verifyAccount();
    state.prompt = prompt;
    await steps('insert', 'settings', 'check');
    Object.assign(base, { model: 'Nano Banana 3', outputs: 1, quotedCredits: state.cost, aspectRatio });
    if (ego) proof ??= await session.openProof(session, account);
    if (proof) state.oneCheckedAt = await proof.verify();
    check(readBinding() === account, 'ACCOUNT_UNCONFIRMED');
    const { x, y } = await perform('submit');
    check(Number.isFinite(x) && Number.isFinite(y), 'SUBMIT_DISABLED');
    check(!proof || (operation.valid() && proof.valid() && Date.now() - state.oneCheckedAt <= 2500), 'ULTRA_UNCONFIRMED');
    release.correlate?.(session.targetId, state.project,
      references ? [prompt, ...references.map(r => r.hash)] : prompt);
    const timeout = remaining();
    // The composer can leave a draft after HTMLElement.click(). Perform one
    // normal mouse gesture on the verified button, with no fallback or retry.
    const pointer = { x, y, button: 'left', clickCount: 1 };
    if (ego || references) {
      // Re-read both retained objects after locating. A moved target is not
      // permission to click at either the old or the new position.
      if (proof) state.oneCheckedAt = await proof.verify();
      const fresh = await perform('submit');
      check(fresh.x === x && fresh.y === y && state.cost === 0, 'SUBMIT_CHANGED');
      const validate = () => {
        remaining();
        check(readBinding() === account, 'ACCOUNT_UNCONFIRMED');
        const age = Date.now() - state.oneCheckedAt;
        check(operation.valid() && (!proof || (proof.valid() && age >= 0 && age <= 2500)), 'ULTRA_UNCONFIRMED');
        submission = 'unknown';
      };
      if (ego) await session.submit(fresh.x, fresh.y, operation, proof, state.project, validate);
      else validate();
    }
    if (!ego) {
      submission = 'unknown';
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...pointer }, timeout);
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...pointer }, timeout);
    }
    // Retain the exact verified thumbnails if Flow leaves the draft visible.
    // A different image in the editor must never be treated as a result.
    delete state.references;
    if (!references) {
      await operation?.dispose();
      operation = undefined;
    }
    await proof?.close();
    proof = undefined;
    if (!operation && ego) operation = await session.operation(flowUI);
    else if (!operation && session.browser && session.targetId) operation = await pageOperation(page, flowUI);
    const result = await perform('result', ['PENDING'], deadline - now());
    delete base.lastObservation;
    state.asset = result.asset;
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: result.x, y: result.y }, remaining());
    await delay(400);
    if (result.needsDetails) {
      await steps('info', 'details');
      for (const type of ['keyDown', 'keyUp']) {
        await page.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, remaining());
      }
      await delay(400);
    }
    submission = 'confirmed';
    await steps('more');
    // CDK may attach the menu after the transition. Only wait on an absent
    // menu, never repeat a click or retry a failed browser download.
    await perform('download', ['MENU_LOADING'], 3500);
    await delay(400);
    const image = await download(session, dir, aspectRatio, () => perform('original', ['MENU_LOADING'], 3500), deadline);
    // Keep the shared lock until the host actually receives the completed
    // round. Losing the pipe after the click must not make replay possible.
    if (ego && release.receipt) base.lockReceipt = release.receipt();
    else release();
    return { ...base, ok: true, status: 'COMPLETED', submitted: true, submission, aspectRatio, ...image };
  } catch (err) {
    if (ego && proof && submission === 'not_sent') {
      try {
        await proof.close();
        if (stage === 'verify' && err.status === 'ULTRA_UNCONFIRMED' && !state.oneCheckedAt) {
          await session.dismissAccount(operation, state);
        }
      } catch (cleanup) {
        base.cleanupStatus = cleanup.status || 'EGO_CLEANUP_FAILED';
        base.cleanupDiagnostic = pageDiagnostic(cleanup);
      }
    }
    return publicPageResult({ ...base, ok: false, status: err.status || 'FLOW_ERROR', diagnostic: pageDiagnostic(err),
      stage, submission, submitted: submission !== 'not_sent', retryAutomatically: false }, true);
  } finally {
    await operation?.dispose().catch(() => {});
    if (!ego) await proof?.close().catch(() => {});
    await disconnectFlow(session);
    if (submission === 'not_sent' && release) {
      try { release(); } catch { /* A remaining lock safely blocks the next operation. */ }
    }
  }
}
