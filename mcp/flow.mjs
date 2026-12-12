import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { FLOW, FLOW_HOME, check, flowPage, localText, plainDirectory } from './flow-browser.mjs';
import { DEFAULT_DIR, downloadOriginal, outputDirectory } from './flow-download.mjs';
import { flowUI } from './flow-ui.mjs';

const ratios = ['1:1', '9:16', '16:9'];
const inputs = {
  prompt: { type: 'string', minLength: 1, maxLength: 4000 },
  aspectRatio: { type: 'string', enum: ratios, default: '1:1' },
  mode: { type: 'string', enum: ['image', 'video'], default: 'image', description: '视频尚未支持，不会提交。' },
  outputDir: { type: 'string', default: DEFAULT_DIR },
  timeoutSeconds: { type: 'integer', minimum: 30, maximum: 300, default: 120 },
};
export const flowTools = ['status', 'open', 'generate_image'].map((action, index) => ({
  name: 'gemini_flow_' + action,
  description: [
    '只读检查 Flow 专属 Chrome 状态。已登录不代表通过 mu Ultra 核验。',
    '在独立 Flow Chrome 打开 https://flow.google.com，供主人手动登录 mu Ultra。禁止使用 Gemini 或日常 Chrome。',
    '仅经授权在已绑定的 mu Ultra 新项目中生成一张零积分图片并下载原图。submitted 为 true 或状态不明时禁止重试。',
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
  return () => unlinkSync(file);
}

export async function runFlow(action, args = {}, {
  connect = flowPage, readBinding = binding, lock = reserve, output = outputDirectory,
  download = downloadOriginal, delay = sleep, now = Date.now,
} = {}) {
  const generate = action === 'generate_image';
  const base = { url: FLOW, backend: 'flow-chrome' };
  let session, release, submission = 'not_sent', stage = 'validate';
  try {
    check(args && typeof args === 'object' && !Array.isArray(args), 'INVALID_ARGUMENT');
    if (generate && args.mode === 'video') check(false, 'VIDEO_UNSUPPORTED');
    check(Object.keys(args).every(k => generate && Object.hasOwn(inputs, k)), 'INVALID_ARGUMENT');
    const { mode = 'image', aspectRatio = '1:1', timeoutSeconds = 120, outputDir = DEFAULT_DIR } = args;
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (generate) {
      check(mode === 'image' && prompt && prompt.length <= 4000 && ratios.includes(aspectRatio) &&
        Number.isInteger(timeoutSeconds) && timeoutSeconds >= 30 && timeoutSeconds <= 300, 'INVALID_ARGUMENT');
    }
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
    const state = { account, aspectRatio };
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
    await steps('account', 'verify');
    const dir = output(outputDir);
    const { existing } = await perform('new');
    state.project = (await perform('project', ['LOADING'], 18000)).project;
    check(state.project && !existing.includes(state.project), 'PROJECT_CHANGED');
    await steps('sidebar', 'standard', 'settings', 'image', 'resolution', 'count', 'ratio', 'choose', 'check');
    await steps('account', 'verify');
    state.prompt = prompt;
    await steps('insert', 'settings', 'check');
    check(readBinding() === account, 'ACCOUNT_UNCONFIRMED');
    remaining();
    // A lost CDP reply can mean the click succeeded. No click is ever polled.
    submission = 'unknown';
    const sent = await ui('submit');
    if (sent.status !== 'OK') {
      submission = 'not_sent';
      check(false, sent.status);
    }
    const result = await perform('result', ['PENDING'], deadline - now());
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
    session?.page?.close();
    session?.browser?.close();
    if (submission === 'not_sent' && release) {
      try { release(); } catch { /* A remaining lock safely blocks the next operation. */ }
    }
  }
}
