import { appendFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { FLOW, FLOW_HOME, check, disconnectFlow, flowPage, localText, plainDirectory } from './flow-browser.mjs';
import { DEFAULT_DIR, downloadOriginal, outputDirectory } from './flow-download.mjs';
import { flowUI } from './flow-ui.mjs';

const ratios = ['1:1', '9:16', '16:9'];
const identifier = { type: 'string', minLength: 1, maxLength: 128,
  description: '同一连接内一次生成的稳定标识。opId 和 requestId 是别名，重放时保留原值。' };
const inputs = {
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
    '只读检查 Flow 专属 Chrome 状态。已登录不代表通过 mu Ultra 核验。',
    '在本地指定的专用 Chrome 中使用独立页面打开 https://flow.google.com。禁止使用日常 Chrome。',
    '仅经授权在已绑定的 mu Ultra 新项目中用 Nano Banana 3 生成一张图片并下载原图。积分上限默认 0。submitted 为 true 或状态不明时禁止重试。',
  ][index],
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: index === 2 ? inputs : {}, ...(index === 2 && { required: ['prompt'] }),
  },
}));

function binding() {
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
  return release;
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
  return { opId, params: { mode, prompt, aspectRatio, timeoutSeconds, outputDir, maxPlanCredits } };
}

function refused(status) {
  return { url: FLOW, backend: 'flow-chrome', ok: false, status, stage: 'validate',
    submission: 'not_sent', submitted: false, retryAutomatically: false };
}

// One backend per stdio process. Admission must be synchronous: a request
// waiting behind another tool already owns its key. Store no raw prompts.
export function prepareGeneration(args, backend = defaultBackend) {
  try {
    const { opId, params } = generationArgs(args);
    const key = opId ? 'id:' + opId : 'legacy:' + fingerprint([params.prompt, params.aspectRatio]);
    const signature = fingerprint(params);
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
      try {
        const result = await runOnce('generate_image', params, backend);
        if (result.ok || result.submitted) record.receipt = structuredClone(result);
        return result;
      } catch {
        record.receipt = { ...refused('FLOW_ERROR'), stage: 'execution', submitted: true, submission: 'unknown' };
        return structuredClone(record.receipt);
      } finally {
        record.pending = false;
      }
    };
    return { run: () => execution ??= execute() };
  } catch (err) {
    return { immediate: refused(err.status || 'INVALID_ARGUMENT') };
  }
}

export async function runFlow(action, args = {}, backend = defaultBackend) {
  if (action !== 'generate_image') return runOnce(action, args, backend);
  const admission = prepareGeneration(args, backend);
  return admission.immediate ?? admission.run();
}

async function runOnce(action, args, {
  connect = flowPage, readBinding = binding, lock = reserve, output = outputDirectory,
  download = downloadOriginal, delay = sleep, now = Date.now,
} = {}) {
  const generate = action === 'generate_image';
  const base = { url: FLOW, backend: 'flow-chrome' };
  let session, release, submission = 'not_sent', stage = 'validate';
  try {
    check(args && typeof args === 'object' && !Array.isArray(args), 'INVALID_ARGUMENT');
    check(generate || Object.keys(args).length === 0, 'INVALID_ARGUMENT');
    const { prompt, aspectRatio, timeoutSeconds, outputDir, maxPlanCredits } = args;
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
    const state = { account, aspectRatio, maxPlanCredits, shared: session.shared, preparing: generate };
    base.profile = session.shared ? 'studio-9333' : 'flow-9435';
    const remaining = () => {
      check(now() < deadline, 'TIMEOUT');
      return Math.min(8000, deadline - now());
    };
    async function ui(step, waitFor = [], limit = 10000) {
      stage = step;
      const end = Math.min(now() + limit, deadline);
      for (;;) {
        const result = await page.evalJs('(' + flowUI.toString() + ')(' + JSON.stringify(step) + ',' +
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
    if (!generate) return { ...base, ...status, ok: ['SIGNED_IN', 'REACHABLE'].includes(status.status), submitted: false };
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
      state.planBalance = (await perform('verify', ['ACCOUNT_LOADING'], 20000)).planBalance;
      await delay(500);
    }
    await verifyAccount();
    const dir = output(outputDir);
    const { existing } = await perform('new');
    await delay(1100);
    state.project = (await perform('project', ['LOADING'], 18000)).project;
    check(state.project && !existing.includes(state.project), 'PROJECT_CHANGED');
    await steps('sidebar', 'standard', 'settings', 'image', 'resolution', 'count', 'ratio', 'choose');
    const quote = await perform('check');
    state.cost = quote.credits;
    state.expectedQuote = quote.quote;
    await delay(500);
    await verifyAccount();
    state.prompt = prompt;
    await steps('insert', 'settings', 'check');
    Object.assign(base, { model: 'Nano Banana 3', outputs: 1, quotedCredits: state.cost, aspectRatio });
    check(readBinding() === account, 'ACCOUNT_UNCONFIRMED');
    const { x, y } = await perform('submit');
    check(Number.isFinite(x) && Number.isFinite(y), 'SUBMIT_DISABLED');
    release.correlate?.(session.targetId, state.project, prompt);
    const timeout = remaining();
    // The composer can leave a draft after HTMLElement.click(). Perform one
    // normal mouse gesture on the verified button, with no fallback or retry.
    const pointer = { x, y, button: 'left', clickCount: 1 };
    submission = 'unknown';
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...pointer }, timeout);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...pointer }, timeout);
    const result = await perform('result', ['PENDING'], deadline - now());
    delete base.lastObservation;
    state.asset = result.asset;
    submission = 'confirmed';
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: result.x, y: result.y }, remaining());
    await delay(400);
    await steps('more', 'download');
    const image = await download(session, dir, aspectRatio, () => perform('original'), deadline);
    release();
    return { ...base, ok: true, status: 'COMPLETED', submitted: true, submission, aspectRatio, ...image };
  } catch (err) {
    return { ...base, ok: false, status: err.status || 'FLOW_ERROR', stage, submission,
      submitted: submission !== 'not_sent', retryAutomatically: false };
  } finally {
    await disconnectFlow(session);
    if (submission === 'not_sent' && release) {
      try { release(); } catch { /* A remaining lock safely blocks the next operation. */ }
    }
  }
}
