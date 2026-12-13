import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
import { FLOW_HOME } from '../../mcp/flow-browser.mjs';
import { routeGemini } from '../../mcp/desktop.mjs';
import { runFlow } from '../../mcp/flow.mjs';
import { execute } from '../../mcp/ego-round.mjs';

const home = process.argv[2];
assert.equal(FLOW_HOME, join(home, '.gemini-web-studio', 'flow'));
const lock = join(FLOW_HOME, 'generation.lock');
mkdirSync(FLOW_HOME, { recursive: true });
writeFileSync(join(FLOW_HOME, 'mu-ultra.sha256'), 'a'.repeat(64), { flag: 'wx' });
globalThis.fetch = globalThis.WebSocket = () => assert.fail('network forbidden');
timers.setTimeout = async () => {};
syncBuiltinESMExports();
const sleep = globalThis.setTimeout;
globalThis.setTimeout = fn => sleep(fn, 1);

const prompt = '中文"); throw Error("injection"); // $env:SECRET';
const log = [];
const spaces = new Map();
let scenario = '', sent = false;

function makeSpace(name) {
  const spaceId = spaces.size + 1;
  const tabs = [];
  function page(label) {
    let url;
    tabs.push({ label, openedBy: 'agent' });
    return {
      label, spaceId, url: () => url,
      goto(target) { url = target; },
      snapshot: () => '', events: () => [],
      close() { assert.equal(label, 'p2'); tabs.pop(); },
      keyboard: {
        press: key => log.push(key),
        insertText(text) { assert.ok(text.includes(prompt)); log.push('insert'); },
      },
      mouse: {
        click() {
          log.push('click');
          if (scenario === 'disconnect') throw Error('lost');
        },
        move() { log.push('move'); },
      },
      async waitForEvent(type) {
        log.push(type);
        return { saveAs(path) { log.push('saveAs'); writeFileSync(path, png()); } };
      },
      evaluate(fn, data) {
        if (fn.name === 'flowUI') {
          const [action] = data;
          log.push(action);
          if (action === 'status') return { status: scenario === 'login' ? 'AUTH_REQUIRED' : 'SIGNED_IN' };
          if (action === 'new') return { status: 'OK', existing: [] };
          if (action === 'project') return { status: 'OK', project: 'new' };
          assert.fail(action);
        }
        if (fn.name === 'geminiIdentity') return 'OK';
        if (typeof fn === 'function') return data.includes(prompt);
        assert.ok(!fn.includes(prompt));
        if (fn.includes('return { status, href, title')) return { status: 'READY', href: url, hasInput: true, currentModel: 'Neon High' };
        if (fn.includes('UNSENT_DRAFT')) return null;
        if (fn.includes('function toMd')) return sent ?
          { count: 1, text: '| A | B |\n|---|---|\n| 1 | 2 |', isGenerating: false } : { count: 0, text: '' };
        if (fn.includes('el.focus()')) return true;
        if (fn.includes('sendBtn.click()')) { sent = true; log.push('send'); return true; }
        if (fn.includes("return 'continued'")) return 'none';
        if (fn === 'location.href') return url;
        assert.fail('unexpected evaluation');
      },
      cdp(method, params) {
        if (method === 'Runtime.evaluate') return { result: { objectId: 'test' } };
        if (!params.arguments) return {};
        assert.ok(!params.functionDeclaration.includes(prompt));
        if (label === 'p2') return { result: { value: scenario === 'badplan' ? 'ULTRA_UNCONFIRMED' : 'OK' } };
        const [action, state] = params.arguments.map(a => a.value);
        log.push(action);
        let value = { status: 'OK' };
        if (action === 'verify') value = state.oneCheckedAt ? { ...value, oneVerified: true } : { status: 'ONE_REQUIRED' };
        if (action === 'check') value = { ...value, credits: 0, quote: '0 credits' };
        if (action === 'submit') {
          assert.equal(state.expectedQuote, '0 credits');
          assert.equal(state.prompt, prompt);
          value = scenario === 'changed' ? { status: 'COST_CHANGED' } : { ...value, x: 5, y: 10 };
        }
        if (action === 'result') value = { ...value, asset: 'image', needsDetails: true, x: 2, y: 3 };
        return { result: { value } };
      },
    };
  }
  const p = page('p1');
  const task = {
    name, spaceId, ownership: 'agent', tabs: () => tabs, page: () => p, newPage: () => page('p2'),
    finish({ keep }) { assert.deepEqual(keep, []); log.push('finish'); },
  };
  spaces.set(name, task);
  return task;
}
const api = {
  listTaskSpaces: () => [...spaces.values()].map(t => ({ name: t.name, id: t.spaceId, ownership: 'agent' })),
  createTaskSpace: makeSpace, useTaskSpace: key => spaces.get(key),
};
const backend = { connect: () => assert.fail('Chrome forbidden'), ego: { cli: () => 'fake', invoke: (_, request) => execute(api, structuredClone(request)) } };
const cfg = { chrome: { defaultModel: 'Neon High' }, localNotesDir: join(home, 'notes') };
const ask = () => routeGemini('ask', { target: 'ego', prompt, returnMode: 'full' }, cfg, backend);
scenario = 'badplan';
assert.equal((await ask()).status, 'ULTRA_UNCONFIRMED');
assert.deepEqual(log, []);
scenario = 'ask';
const reply = await ask();
assert.equal(reply.status, 'COMPLETED', JSON.stringify(reply));
assert.equal(reply.finished, true);
assert.match(readFileSync(reply.savedNotePath, 'utf8'), /\| 1 \| 2 \|/);
assert.deepEqual(log, ['insert', 'send', 'finish']);
const generate = (opId, target = 'ego') => runFlow('generate_image', { target, prompt, opId, outputDir: home }, backend);
if (process.platform === 'win32') {
  for (const [key, status] of [['login', 'AUTH_REQUIRED'], ['badplan', 'ULTRA_UNCONFIRMED'], ['changed', 'COST_CHANGED']]) {
    scenario = key;
    log.length = 0;
    const result = await generate(key);
    assert.equal(result.status, status, JSON.stringify(result));
    assert.equal(result.submitted, false);
    assert.ok(!log.includes('click') && !log.includes('finish') && !existsSync(lock));
    if (key === 'changed') assert.equal(log.filter(x => x === 'check').length, 2);
  }
  scenario = 'success';
  log.length = 0;
  const success = await generate('once');
  assert.equal(success.status, 'COMPLETED', JSON.stringify(success));
  assert.ok(success.finished && !existsSync(lock));
  assert.equal(success.width, 512);
  assert.deepEqual(readFileSync(success.path), png());
  assert.deepEqual(await generate('once'), success);
  assert.equal(log.filter(x => x === 'click').length, 1);
  assert.ok(log.indexOf('details') < log.indexOf('original'));
  assert.deepEqual(log.slice(-4), ['download', 'original', 'saveAs', 'finish']);
  scenario = 'disconnect';
  log.length = 0;
  const unknown = await generate('lost');
  assert.equal(unknown.submission, 'unknown');
  assert.deepEqual(await generate('lost'), unknown);
  assert.ok(existsSync(lock));
  assert.ok(!readFileSync(lock, 'utf8').includes(prompt));
  assert.equal((await generate('different', 'chrome')).status, 'PRIOR_ATTEMPT_UNRESOLVED');
  assert.equal((await generate('again')).status, 'PRIOR_ATTEMPT_UNRESOLVED');
  assert.equal(log.filter(x => x === 'click').length, 1);
}
console.log('offline passed', process.platform);

function png() {
  function chunk(name, data) {
    const bytes = Buffer.concat([Buffer.from(name), data]);
    const block = Buffer.alloc(bytes.length + 8);
    block.writeUInt32BE(data.length);
    bytes.copy(block, 4);
    block.writeUInt32BE(crc32(bytes), bytes.length + 4);
    return block;
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000200000002000802000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.alloc(512 * (512 * 3 + 1)))), chunk('IEND', Buffer.alloc(0))]);
}
