import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareGeneration, runFlow, flowTools } from '../mcp/flow.mjs';
import { png } from './fixtures/png.mjs';

const windows = { skip: process.platform !== 'win32' };
const prompt = 'private prompt';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'gws-reference-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = [0,1,2].map(i => {
    const p = join(dir, '秘密 name ' + i + '.png');
    writeFileSync(p, png(i));
    return p;
  });
  return { files, dir };
}

test('schema, malformed input, network/device/stream paths and credit overrides stop before routing', async () => {
  assert.ok(!Object.hasOwn(flowTools[2].inputSchema.properties, 'maxPlanCredits'));
  const schema = flowTools[2].inputSchema.properties.referenceImages;
  assert.deepEqual([schema.type, schema.minItems, schema.maxItems, schema.items.type], ['array',1,3,'string']);
  for (const value of [null, undefined, {}, 'file', [], [1], ['a','b','c','d'], ['relative.png'], ['https://example.org/a.png'],
    ['file:///a.png'], ['\\\\server\\x.png'], ['//host/x.png'], ['\\\\?\\C:\\a.png'], ['C:\\foo:alt.png'],
    ['C:\\nul.png'], ['C:\\..\\x.png'], ['C:\\x.svg'], ['C:\\foo\n.png'], ['C:\\x.jpg','c:\\X.JPG']]) {
    const result = prepareGeneration({ prompt, referenceImages: value }).immediate;
    assert.equal(result.status, 'INVALID_REFERENCE_IMAGE');
    assert.equal(result.submitted, false);
    assert.doesNotMatch(JSON.stringify(result), /private prompt|\.png|\.jpg/i);
  }
  for (const target of [undefined, 'chrome']) {
    const result = await runFlow('generate_image', { prompt, target, maxPlanCredits: 1, referenceImages: ['X:\\a.png'] });
    assert.equal(result.status, 'INVALID_ARGUMENT');
  }
});

test('refuses missing, non-image, renamed, corrupted, hardlinked and redirected files before connection', windows, async t => {
  const { files: [image], dir } = fixture(t);
  const path = join(dir, 'private.png'), alias = join(dir, 'redirect');
  symlinkSync(dir, alias, 'junction');
  let invoked = false;
  const reject = async file => {
    const r = await runFlow('generate_image', { prompt, referenceImages: [file] }, { ego: { cli() { invoked = true; } } });
    assert.equal(r.status, 'INVALID_REFERENCE_IMAGE');
    assert.equal(r.submitted, false);
    assert.doesNotMatch(JSON.stringify(r), /private|秘密|reference-/);
  };
  await reject(path);
  await reject(join(alias, '秘密 name 0.png'));
  linkSync(image, path);
  await reject(path);
  unlinkSync(path);
  writeFileSync(path, '<html>'.repeat(20));
  await reject(path);
  const broken = png();
  broken[48] ^= 1;
  writeFileSync(path, broken);
  await reject(path);
  const jpeg = join(dir, 'private.jpg');
  writeFileSync(jpeg, png());
  await reject(jpeg);
  writeFileSync(jpeg, Buffer.concat([Buffer.from('ffd8ff','hex'), Buffer.alloc(250), Buffer.from('ffd9','hex')]));
  await reject(jpeg);
  assert.equal(invoked, false);
});

function chrome(fault) {
  const log = [], paths = [];
  let now = 0;
  const page = Object.assign(new EventEmitter(), {
    close() {},
    async evalJs(code) {
      const action = JSON.parse(code.split(')(').at(-1).split(',')[0]);
      if (action === 'status') return { status: 'SIGNED_IN' };
      return { status: 'OK', existing: [], project: 'new' };
    },
    async send(method, data) {
      if (method === 'Runtime.evaluate') return { result: { objectId: 'operation' } };
      if (method === 'DOM.setFileInputFiles') {
        assert.equal(data.objectId, 'verified-input');
        paths.push(...data.files);
        assert.ok(paths.every(p => existsSync(p) && !p.includes('秘密')));
        log.push('upload');
        if (fault === 'upload') throw Error(paths[0]);
        return {};
      }
      if (method === 'Input.dispatchMouseEvent') { log.push(data.type); return {}; }
      if (data.functionDeclaration?.includes('this.reference?.ready')) {
        if (fault === 'navigation') page.emit('Page.frameScheduledNavigation', {});
        return { result: { objectId: 'verified-input', subtype: fault === 'wrong-input' ? 'object' : 'node' } };
      }
      if (!data.arguments) return {};
      const [action, state] = data.arguments.map(a => a.value);
      assert.ok(!JSON.stringify(state).includes('秘密'));
      assert.ok(!state.references?.some(r => 'path' in r));
      log.push(action);
      let value = { status: 'OK' };
      if (action === 'check' && fault) value.credits = 5;
      if (action === 'references' && fault === 'partial') value.status = 'REFERENCE_PENDING';
      if (action === 'verify' && log.includes('references') && fault === 'identity') value.status = 'ACCOUNT_MISMATCH';
      if (action === 'submit') {
        const second = log.filter(s => s === action).length === 2;
        if (second && fault === 'late') page.emit('Page.frameStartedNavigating', {});
        value = { ...value, x: second && fault === 'moved' ? 2 : 1, y: 1 };
      }
      if (action === 'result') value = { ...value, asset: 'result', x: 1, y: 1 };
      return { result: { value } };
    },
  });
  const backend = { readBinding: () => 'bound', lock: () => () => log.push('released'),
    output: () => 'output', delay(ms) { now += ms; }, now: () => now,
    connect: () => ({ page, browser: { close() {} }, targetId: 'test' }), download: () => ({ width: 512 }) };
  return { backend, log, paths };
}

test('Chrome page-bound CDP upload, completion, post-upload identity and late checks gate one gesture', windows, async t => {
  const { files } = fixture(t);
  for (const fault of ['wrong-input','navigation','upload','partial','identity','late','moved',null]) {
    const { backend, log, paths } = chrome(fault);
    const args = { prompt, target: 'chrome', opId: 'id', referenceImages: files.slice(0,1) };
    const result = await runFlow('generate_image',args,backend);
    assert.equal(result.submitted, !fault, JSON.stringify(result));
    assert.equal(log.filter(s => s === 'mousePressed').length, Number(!fault));
    assert.equal(log.filter(s => s === 'released').length, 1);
    assert.equal(paths.length, ['wrong-input','navigation'].includes(fault) ? 0 : 1);
    assert.ok(paths.every(p => !existsSync(p)));
    assert.doesNotMatch(JSON.stringify(result), /秘密|private prompt|gws-/);
    if (fault === 'partial') assert.equal(result.status, 'TIMEOUT');
    if (!fault) {
      assert.equal(result.status, 'COMPLETED');
      assert.equal(log.filter(s => s === 'submit').length, 2);
      assert.ok(log.indexOf('references') < log.lastIndexOf('verify'));
      assert.deepEqual(await runFlow('generate_image',args,backend), result);
      assert.equal(paths.length, 1);
    }
  }
});

test('image order, replacement at same path and queued changes are distinct from replays', windows, async t => {
  const { files } = fixture(t);
  const { backend, log } = chrome();
  const prepare = (referenceImages, opId) => prepareGeneration({ prompt, target: 'chrome', referenceImages, ...(opId && { opId }) },backend);
  const queued = prepare(files,'id');
  assert.equal(prepare(files,'id').immediate.status, 'OPERATION_IN_PROGRESS');
  assert.equal(prepare(files.toReversed(),'id').immediate.status, 'OPERATION_CONFLICT');
  assert.ok(prepare(files).run);
  assert.ok(prepare(files.slice(0,1)).run);
  writeFileSync(files[0], png(77));
  assert.equal(prepare(files,'id').immediate.status, 'OPERATION_CONFLICT');
  assert.equal((await queued.run()).submitted,false);
  assert.deepEqual(log,[]);
});
