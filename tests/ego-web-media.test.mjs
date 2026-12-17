import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildMediaReceipt, detectMediaFormat, saveMarkdownNote } from '../mcp/archive.mjs';
import {
  askGeminiWeb,
  ensureModelSelected,
  ensureToolSelected,
  formatReturnPayload,
  matchesModelLabel,
  normalizeToolSpec,
  parseModelSpec,
} from '../mcp/chrome-cdp.mjs';
import { archiveVerifiedMedia, media } from '../mcp/ego-round.mjs';
import { KNOWN_EGO_DIGESTS, trustedCLI } from '../mcp/ego.mjs';
import { navigationFence, oneHome } from '../mcp/ego-space.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gws-ego-media-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// =========================================================================
// 1. trustedCLI() tests (0.6.5.32, future signed versions, anti-tamper, symlink escape)
// =========================================================================
test('trustedCLI accepts 0.6.5.32, supports Current fallback, verifies future Authenticode versions, and rejects tampering/escapes', async () => {
  const root = 'C:\\Users\\test\\AppData\\Local\\Citro Labs\\ego lite\\Application';
  const exe32 = join(root, '0.6.5.32', 'ego-browser.exe');
  const exe35 = join(root, '0.6.5.35', 'ego-browser.exe');
  const exe29 = join(root, '0.6.5.29', 'ego-browser.exe');
  const activeLink = join('C:\\Users\\test', '.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe');
  const currentLink = join(root, 'Current', 'ego-browser.exe');

  const fakeBytes = Buffer.from('signed-ego-0.6.5.35');
  const baseDeps = (overrides = {}) => ({
    platform: 'win32',
    homedir: 'C:\\Users\\test',
    localAppData: 'C:\\Users\\test\\AppData\\Local',
    realpath: (p) => {
      if (p === root) return root;
      if (p === activeLink) return exe32;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    lstat: () => ({ isFile: () => true, nlink: 1 }),
    readFile: () => fakeBytes,
    execFile: async (_file, argv) => {
      assert.deepEqual(argv, ['--version']);
      return { stdout: 'ego-browser 0.6.5.32\n  chromium 158.0.8127.89\n', stderr: '' };
    },
    verifySignature: async () => true,
    checkRunning: async () => {},
    cache: new Map(),
    ...overrides,
  });

  // 1a. Known 0.6.5.32 binary with valid Authenticode / cache
  let sigCalls = 0;
  const cache = new Map();
  const r1 = await trustedCLI(baseDeps({
    cache,
    verifySignature: async () => { sigCalls++; return true; },
  }));
  assert.equal(r1, exe32);
  assert.equal(sigCalls, 1);
  // Second call hits in-memory verified digest cache without re-running Authenticode
  const r2 = await trustedCLI(baseDeps({
    cache,
    verifySignature: async () => { sigCalls++; return true; },
  }));
  assert.equal(r2, exe32);
  assert.equal(sigCalls, 1);

  // 1b. Known 0.6.5.32 exact SHA-256 whitelist check exists
  assert.equal(KNOWN_EGO_DIGESTS['0.6.5.32'].length, 64);

  // 1c. Fallback to Current junction when active_version_dir is absent + future semver 0.6.5.35
  const r3 = await trustedCLI(baseDeps({
    realpath: (p) => {
      if (p === root) return root;
      if (p === currentLink) return exe35;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    execFile: async () => ({ stdout: 'ego-browser 0.6.5.35\n', stderr: '' }),
  }));
  assert.equal(r3, exe35);

  // 1d. Reject untrusted Authenticode signature (tampered or unsigned future version)
  await assert.rejects(
    trustedCLI(baseDeps({
      realpath: (p) => (p === root ? root : exe35),
      execFile: async () => ({ stdout: 'ego-browser 0.6.5.35\n', stderr: '' }),
      verifySignature: async () => false,
    })),
    (err) => err.status === 'EGO_CLI_UNTRUSTED',
  );

  // 1e. Reject symlink / junction escape outside Application\<semver>\ego-browser.exe
  await assert.rejects(
    trustedCLI(baseDeps({
      realpath: (p) => (p === root ? root : 'C:\\Evil\\0.6.5.32\\ego-browser.exe'),
    })),
    (err) => err.status === 'EGO_CLI_UNTRUSTED',
  );

  // 1f. Reject non-semver directory name or extra nesting
  for (const badPath of [
    join(root, '0.6.5.32-beta', 'ego-browser.exe'),
    join(root, '0.6.5.32', 'nested', 'ego-browser.exe'),
    join(root, '0.6.5.32', 'evil.exe'),
    exe29,
  ]) {
    await assert.rejects(
      trustedCLI(baseDeps({
        realpath: (p) => (p === root ? root : badPath),
      })),
      (err) => err.status === 'EGO_CLI_UNTRUSTED',
      `expected reject for ${badPath}`,
    );
  }

  // 1g. Reject hardlinked executable (nlink !== 1)
  await assert.rejects(
    trustedCLI(baseDeps({ lstat: () => ({ isFile: () => true, nlink: 2 }) })),
    (err) => err.status === 'EGO_CLI_UNTRUSTED',
  );

  // 1h. Reject forged --version output mismatching directory semver
  await assert.rejects(
    trustedCLI(baseDeps({
      execFile: async () => ({ stdout: 'ego-browser 0.6.5.99\n', stderr: '' }),
    })),
    (err) => err.status === 'EGO_CLI_UNTRUSTED',
  );

  // 1i. Reject when ego.exe is not running
  await assert.rejects(
    trustedCLI(baseDeps({
      checkRunning: async () => { throw Object.assign(new Error('EGO_NOT_RUNNING'), { status: 'EGO_NOT_RUNNING' }); },
    })),
    (err) => err.status === 'EGO_NOT_RUNNING',
  );
});

// =========================================================================
// 2. Model parsing, multi-locale matching, switching & fail-closed tests
// =========================================================================
test('parseModelSpec and matchesModelLabel normalize English, Simplified and Traditional Chinese models and thinking levels', () => {
  assert.equal(matchesModelLabel('Neon 高', 'Neon High'), true);
  assert.equal(matchesModelLabel('Carbon 高', 'Gemini 4 Carbon High'), true);
  assert.equal(matchesModelLabel('Carbon 高', '4 Carbon 高'), true);
  assert.equal(matchesModelLabel('Neon 中等', 'Neon Medium'), true);
  assert.equal(matchesModelLabel('Neon 低', 'Neon Low'), true);
  assert.equal(matchesModelLabel('Hydrogen', '4 Hydrogen'), true);
  assert.equal(matchesModelLabel('自動', 'Auto'), true);
  assert.equal(matchesModelLabel('Hydrogen', 'Neon High'), false);
  assert.equal(matchesModelLabel('Neon', 'Neon High'), false);
  assert.equal(matchesModelLabel('Neon 高', 'Carbon High'), false);
  assert.equal(parseModelSpec('NonExistentModel-XYZ').primary, 'nonexistentmodel-xyz');
});

function createSyntheticGeminiDom({ initialModel = 'Hydrogen', models = [], tiers = [], tools = [], moreTools = [], activeToolChip = null, stuckModel = false, failActivateTool = false } = {}) {
  const state = {
    currentModel: initialModel,
    selectedPrimary: initialModel,
    selectedTier: '低',
    pickerOpen: false,
    thinkingSubOpen: false,
    toolsOpen: false,
    moreToolsOpen: false,
    activeTool: activeToolChip,
    sent: false,
    sendCalls: 0,
  };

  const makeIcon = (name) => ({
    getAttribute: (k) => (k === 'data-mat-icon-name' || k === 'fonticon' ? name : null),
    innerText: name,
  });

  const makeEl = ({ text = '', ariaLabel = null, role = null, dataTestId = null, className = '', icons = [], ariaChecked = null, ariaDisabled = 'false', ariaHaspopup = null, onClick = null, inOverlay = false, inComposer = false, deselectChip = false }) => {
    const el = {
      tagName: 'BUTTON',
      innerText: text,
      textContent: text,
      className,
      classList: { contains: (c) => className.split(/\s+/).includes(c) },
      disabled: ariaDisabled === 'true',
      getAttribute: (k) => ({
        'aria-label': ariaLabel,
        role,
        'data-test-id': dataTestId,
        'aria-checked': ariaChecked,
        'aria-disabled': ariaDisabled,
        'aria-haspopup': ariaHaspopup,
      })[k] ?? null,
      hasAttribute: (k) => k === 'disabled' && ariaDisabled === 'true',
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 80, height: 32 }),
      getClientRects: () => [{}],
      querySelectorAll: (sel) => (sel.includes('mat-icon') ? icons.map(makeIcon) : []),
      querySelector: (sel) => {
        if (sel.includes('mat-icon')) {
          return icons.map(makeIcon).find((ic) => sel.includes(`"${ic.innerText}"`)) || null;
        }
        return null;
      },
      closest: (sel) => {
        if (inOverlay && (sel.includes('.cdk-overlay-pane') || sel.includes('[role="menu"]'))) return {};
        if (deselectChip && (sel.includes('deselect-drawer-item-gem-button') || sel.includes('toolbox-drawer-container'))) return {};
        if (inComposer && sel.includes('input-area')) return {};
        return null;
      },
      click() { onClick?.(); },
    };
    return el;
  };

  function buildOverlayItems() {
    const out = [];
    if (state.pickerOpen) {
      for (const m of models) {
        out.push(makeEl({
          text: m.text,
          role: 'menuitemradio',
          dataTestId: m.dataTestId || 'bard-mode-option-x',
          ariaChecked: m.checked ? 'true' : 'false',
          ariaDisabled: m.locked ? 'true' : 'false',
          icons: m.locked ? ['lock'] : (m.checked ? ['check'] : []),
          inOverlay: true,
          onClick: () => {
            if (m.locked) return;
            state.pickerOpen = false;
            if (!stuckModel) {
              state.selectedPrimary = m.shortName;
              state.currentModel = m.shortName;
            }
          },
        }));
      }
      if (tiers.length) {
        out.push(makeEl({
          text: '思考程度',
          role: 'menuitem',
          ariaHaspopup: 'true',
          icons: ['arrow_right'],
          inOverlay: true,
          onClick: () => { state.thinkingSubOpen = true; },
        }));
      }
      if (state.thinkingSubOpen) {
        for (const t of tiers) {
          out.push(makeEl({
            text: t.text,
            role: 'menuitemradio',
            ariaChecked: state.selectedTier === t.shortName ? 'true' : 'false',
            ariaDisabled: t.locked ? 'true' : 'false',
            icons: t.locked ? ['lock'] : [],
            inOverlay: true,
            onClick: () => {
              if (t.locked) return;
              state.thinkingSubOpen = false;
              state.pickerOpen = false;
              if (!stuckModel) {
                state.selectedTier = t.shortName;
                state.currentModel = `${state.selectedPrimary} ${t.shortName}`;
              }
            },
          }));
        }
      }
    }
    if (state.toolsOpen) {
      for (const tl of tools) {
        out.push(makeEl({
          text: tl.text,
          role: 'menuitemcheckbox',
          ariaChecked: state.activeTool?.id === tl.id ? 'true' : 'false',
          ariaDisabled: tl.locked ? 'true' : 'false',
          icons: tl.locked ? ['lock'] : [tl.icon],
          inOverlay: true,
          onClick: () => {
            if (tl.locked) return;
            state.toolsOpen = false;
            if (!failActivateTool) {
              state.activeTool = { id: tl.id, label: tl.chipLabel || tl.text, icon: tl.icon };
            }
          },
        }));
      }
      if (moreTools.length) {
        out.push(makeEl({
          text: '更多工具',
          role: 'menuitem',
          icons: ['more_horiz', 'chevron_right'],
          inOverlay: true,
          onClick: () => { state.moreToolsOpen = true; },
        }));
      }
      if (state.moreToolsOpen) {
        for (const tl of moreTools) {
          out.push(makeEl({
            text: tl.text,
            role: 'menuitemcheckbox',
            ariaChecked: state.activeTool?.id === tl.id ? 'true' : 'false',
            ariaDisabled: tl.locked ? 'true' : 'false',
            icons: [tl.icon],
            inOverlay: true,
            onClick: () => {
              state.moreToolsOpen = false;
              state.toolsOpen = false;
              if (!failActivateTool) {
                state.activeTool = { id: tl.id, label: tl.chipLabel || tl.text, icon: tl.icon };
              }
            },
          }));
        }
      }
    }
    return out;
  }

  function makeDocument() {
    const pickerBtn = makeEl({
      text: state.currentModel,
      ariaLabel: `開啟模式挑選器，目前為「${state.currentModel}」模式`,
      dataTestId: 'bard-mode-menu-button',
      inComposer: true,
      onClick: () => { state.pickerOpen = true; },
    });
    const toolsBtn = makeEl({
      text: '',
      ariaLabel: '上傳與工具',
      icons: ['plus'],
      inComposer: true,
      onClick: () => { state.toolsOpen = true; },
    });
    const chipBtn = state.activeTool
      ? makeEl({
          text: state.activeTool.label,
          ariaLabel: `取消選取「${state.activeTool.label}」`,
          icons: [state.activeTool.icon, 'close'],
          inComposer: true,
          deselectChip: true,
        })
      : null;
    const sendBtn = makeEl({
      ariaLabel: '傳送訊息',
      className: 'send-button',
      inComposer: true,
      onClick: () => { state.sent = true; state.sendCalls += 1; },
    });
    const inputEl = {
      tagName: 'DIV',
      isContentEditable: true,
      innerText: '',
      textContent: '',
      getBoundingClientRect: () => ({ width: 300, height: 40 }),
      querySelector: () => null,
      closest: () => composerEl,
      focus() {},
    };
    const composerBtns = [toolsBtn, pickerBtn, sendBtn, ...(chipBtn ? [chipBtn] : [])];
    const composerEl = {
      querySelectorAll: (sel) => {
        if (sel.includes('deselect-drawer-item-gem-button') || sel.includes('取消選取')) {
          return chipBtn ? [chipBtn] : [];
        }
        if (sel.includes('button')) return composerBtns;
        return [];
      },
      querySelector: () => null,
    };

    return {
      title: 'Google Gemini',
      body: { innerText: '' },
      activeElement: inputEl,
      execCommand: () => true,
      querySelector: (sel) => {
        if (sel.includes('ql-editor') || sel.includes('textbox') || sel === 'textarea') return inputEl;
        if (sel.includes('input-area')) return composerEl;
        if (sel.includes('.cdk-overlay-pane')) {
          const ov = buildOverlayItems();
          if (sel.includes('menuitemradio')) return ov.find((e) => e.getAttribute('role') === 'menuitemradio') || null;
          return ov[0] || null;
        }
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel.includes('bard-mode-menu-button') || sel.includes('bard-mode-switcher')) return [pickerBtn];
        if (sel.includes('deselect-drawer-item-gem-button') || sel.includes('取消選取')) return chipBtn ? [chipBtn] : [];
        if (sel.includes('.cdk-overlay-pane') || sel.includes('[role="menuitem')) return buildOverlayItems();
        if (sel === 'button') return composerBtns;
        return [];
      },
    };
  }

  const cdp = {
    ego: true,
    close() {},
    async send(method, event) {
      if (method === 'Input.dispatchKeyEvent' && event.key === 'Escape') {
        state.thinkingSubOpen = false;
        state.moreToolsOpen = false;
        state.pickerOpen = false;
        state.toolsOpen = false;
      }
    },
    async evalJs(expr) {
      const document = makeDocument();
      return runInNewContext(expr, {
        document,
        location: { href: 'https://gemini.google.com/app', hostname: 'gemini.google.com' },
        getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
        Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
      });
    },
    async evaluateValue(fn, value) {
      const document = makeDocument();
      return runInNewContext(`(${fn.toString()})(val)`, {
        val: value,
        document,
        location: { href: 'https://gemini.google.com/app', hostname: 'gemini.google.com' },
        getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
      });
    },
    async verify() {},
  };
  return { cdp, state };
}

test('ensureModelSelected switches model + thinking level on zh-TW UI and fails closed when explicit model is missing or mismatched', async () => {
  const models = [
    { text: '全天候貼心協助 4 Hydrogen', shortName: 'Hydrogen', checked: true },
    { text: '深入分析 4 Neon', shortName: 'Neon', checked: false },
    { text: '程式編寫與複雜任務 4 Carbon', shortName: 'Carbon', checked: false },
  ];
  const tiers = [
    { text: '低 快速高效', shortName: '低' },
    { text: '中等 適中', shortName: '中等' },
    { text: '高 詳盡', shortName: '高' },
  ];

  // 2a. Switches Hydrogen -> Carbon High (Carbon 高)
  const okFixture = createSyntheticGeminiDom({ initialModel: 'Hydrogen', models, tiers });
  const switched = await ensureModelSelected(okFixture.cdp, 'Carbon High', { strict: true });
  assert.equal(switched.ok, true);
  assert.equal(switched.switched, true);
  assert.equal(switched.actualModel, 'Carbon 高');

  // 2b. Explicit missing model fails closed with MODEL_NOT_FOUND and never sends
  const missingFixture = createSyntheticGeminiDom({ initialModel: 'Hydrogen', models, tiers });
  const missingRes = await askGeminiWeb(
    { prompt: 'hello', model: 'NonExistent Ultra 99' },
    { cdp: missingFixture.cdp, cfg: { chrome: { defaultModel: 'Neon High' } } },
  );
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.status, 'MODEL_NOT_FOUND');
  assert.equal(missingRes.submitted, false);
  assert.equal(missingFixture.state.sendCalls, 0);

  // 2c. Explicit model clicked but page stays stuck on wrong model -> fail closed MODEL_MISMATCH
  const stuckFixture = createSyntheticGeminiDom({ initialModel: 'Hydrogen', models, tiers, stuckModel: true });
  const mismatchRes = await askGeminiWeb(
    { prompt: 'hello', model: 'Carbon High' },
    { cdp: stuckFixture.cdp, cfg: { chrome: { defaultModel: 'Neon High' } } },
  );
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.status, 'MODEL_MISMATCH');
  assert.equal(mismatchRes.submitted, false);
  assert.equal(stuckFixture.state.sendCalls, 0);
});

// =========================================================================
// 3. Tool parameter normalization, top-level & submenu selection, and fail-closed tests
// =========================================================================
test('normalizeToolSpec and ensureToolSelected support image/video/music/deep_research/canvas and fail closed when missing or inactive', async () => {
  assert.equal(normalizeToolSpec('image').id, 'image');
  assert.equal(normalizeToolSpec('生成图片').id, 'image');
  assert.equal(normalizeToolSpec('Create video').id, 'video');
  assert.equal(normalizeToolSpec('創作音樂').id, 'music');
  assert.equal(normalizeToolSpec('Deep Research').id, 'deep_research');
  assert.equal(normalizeToolSpec('画布').id, 'canvas');
  assert.equal(normalizeToolSpec('unknown_magic_tool').invalid, true);

  const tools = [
    { id: 'image', text: '建立圖像', chipLabel: '圖片', icon: 'image_create' },
    { id: 'video', text: '建立影片', chipLabel: '影片', icon: 'movie' },
    { id: 'music', text: '創作音樂', chipLabel: '音樂', icon: 'music' },
    { id: 'canvas', text: 'Canvas', chipLabel: 'Canvas', icon: 'canvas' },
  ];
  const moreTools = [
    { id: 'deep_research', text: 'Deep Research', chipLabel: 'Deep Research', icon: 'deep_research' },
  ];

  // 3a. Top-level tools (image, video, music, canvas)
  for (const [input, expectedId] of [
    ['image', 'image'],
    ['生成视频', 'video'],
    ['music', 'music'],
    ['canvas', 'canvas'],
    ['deep_research', 'deep_research'],
  ]) {
    const f = createSyntheticGeminiDom({ tools, moreTools });
    const res = await ensureToolSelected(f.cdp, input);
    assert.equal(res.ok, true, `expected ${input} to succeed: ${JSON.stringify(res)}`);
    assert.equal(res.tool, expectedId);
    assert.ok(res.activeLabel);
  }

  // 3b. Invalid tool aborts before touching browser
  const invalidRes = await askGeminiWeb(
    { prompt: 'hello', tool: 'teleport' },
    { cdp: { evalJs: () => assert.fail('browser must not be called for INVALID_TOOL') }, cfg: { chrome: {} } },
  );
  assert.equal(invalidRes.ok, false);
  assert.equal(invalidRes.status, 'INVALID_TOOL');
  assert.equal(invalidRes.submitted, false);

  // 3c. Tool not found in menu -> fail closed TOOL_NOT_FOUND, never sends
  const missingToolFixture = createSyntheticGeminiDom({
    initialModel: 'Neon 高',
    tools: [{ id: 'image', text: '建立圖像', chipLabel: '圖片', icon: 'image_create' }],
    moreTools: [],
  });
  const notFoundRes = await askGeminiWeb(
    { prompt: 'make a song', tool: 'music' },
    { cdp: missingToolFixture.cdp, cfg: { chrome: { defaultModel: 'Neon High' } } },
  );
  assert.equal(notFoundRes.ok, false);
  assert.equal(notFoundRes.status, 'TOOL_NOT_FOUND');
  assert.equal(notFoundRes.submitted, false);
  assert.equal(missingToolFixture.state.sendCalls, 0);

  // 3d. Tool clicked but active chip never appears -> fail closed TOOL_NOT_ACTIVE, never sends
  const inactiveFixture = createSyntheticGeminiDom({
    initialModel: 'Neon 高',
    tools,
    failActivateTool: true,
  });
  const inactiveRes = await askGeminiWeb(
    { prompt: 'draw a cat', tool: 'image' },
    { cdp: inactiveFixture.cdp, cfg: { chrome: { defaultModel: 'Neon High' } } },
  );
  assert.equal(inactiveRes.ok, false);
  assert.equal(inactiveRes.status, 'TOOL_NOT_ACTIVE');
  assert.equal(inactiveRes.submitted, false);
  assert.equal(inactiveFixture.state.sendCalls, 0);
});

// =========================================================================
// 4. Audio/video/image magic-byte detection, archival receipt & Markdown note tests
// =========================================================================
test('detectMediaFormat accurately identifies png/jpg/webp/mp4/webm/mp3/wav/m4a/ogg/flac and rejects bad magic', () => {
  const cases = [
    ['png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), '', { ext: 'png', mime: 'image/png', kind: 'image' }],
    ['jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]), '', { ext: 'jpg', mime: 'image/jpeg', kind: 'image' }],
    ['webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]), '', { ext: 'webp', mime: 'image/webp', kind: 'image' }],
    ['wav', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')]), '', { ext: 'wav', mime: 'audio/wav', kind: 'audio' }],
    ['mp4 video', Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom'), Buffer.alloc(8)]), '', { ext: 'mp4', mime: 'video/mp4', kind: 'video' }],
    ['m4a brand', Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypM4A '), Buffer.alloc(8)]), '', { ext: 'm4a', mime: 'audio/mp4', kind: 'audio' }],
    ['m4a hint', Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom'), Buffer.alloc(8)]), 'audio/mp4', { ext: 'm4a', mime: 'audio/mp4', kind: 'audio' }],
    ['webm video', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01]), '', { ext: 'webm', mime: 'video/webm', kind: 'video' }],
    ['webm audio', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01]), 'audio/webm', { ext: 'webm', mime: 'audio/webm', kind: 'audio' }],
    ['mp3 ID3', Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]), '', { ext: 'mp3', mime: 'audio/mpeg', kind: 'audio' }],
    ['mp3 FFFB', Buffer.from([0xff, 0xfb, 0x90, 0x64]), '', { ext: 'mp3', mime: 'audio/mpeg', kind: 'audio' }],
    ['mp3 FFF3', Buffer.from([0xff, 0xf3, 0x48, 0xc4]), '', { ext: 'mp3', mime: 'audio/mpeg', kind: 'audio' }],
    ['mp3 FFF2', Buffer.from([0xff, 0xf2, 0x48, 0xc4]), '', { ext: 'mp3', mime: 'audio/mpeg', kind: 'audio' }],
    ['mp3 FFE3', Buffer.from([0xff, 0xe3, 0x48, 0xc4]), '', { ext: 'mp3', mime: 'audio/mpeg', kind: 'audio' }],
    ['ogg', Buffer.from('OggS\x00\x02\x00\x00'), '', { ext: 'ogg', mime: 'audio/ogg', kind: 'audio' }],
    ['flac', Buffer.from('fLaC\x00\x00\x00\x22'), '', { ext: 'flac', mime: 'audio/flac', kind: 'audio' }],
  ];
  for (const [label, buf, hint, expected] of cases) {
    assert.deepEqual(detectMediaFormat(buf, hint), expected, label);
  }

  for (const bad of [
    Buffer.from('<html>403 Forbidden</html>'),
    Buffer.from('{"error":"not media"}'),
    Buffer.from([0xff, 0xfb, 0xff, 0xff]),
    Buffer.from('RIFF\x00\x00\x00\x00AVI '),
    Buffer.from([0x01, 0x02]),
    Buffer.alloc(0),
  ]) {
    assert.equal(detectMediaFormat(bad), null);
  }
});

test('archiveVerifiedMedia, media(), saveMarkdownNote and formatReturnPayload preserve full media metadata and SHA-256', async (t) => {
  const dir = tempDir(t);
  const mp3Bytes = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.from('synthetic-mp3-audio-payload')]);
  const expectedSha = createHash('sha256').update(mp3Bytes).digest('hex');

  const seen = new Set();
  const receipt = archiveVerifiedMedia(dir, mp3Bytes, 'audio/mpeg', seen);
  assert.ok(receipt);
  assert.equal(receipt.kind, 'audio');
  assert.equal(receipt.mime, 'audio/mpeg');
  assert.equal(receipt.ext, 'mp3');
  assert.equal(receipt.bytes, mp3Bytes.length);
  assert.equal(receipt.sha256, expectedSha);
  assert.equal(existsSync(receipt.path), true);
  assert.equal(statSync(receipt.path).size, mp3Bytes.length);

  // Duplicate SHA-256 is deduplicated
  assert.equal(archiveVerifiedMedia(dir, mp3Bytes, 'audio/mpeg', seen), null);

  // Invalid bytes fail closed
  assert.throws(() => archiveVerifiedMedia(dir, Buffer.from('<html>nope</html>'), '', seen), (err) => err.status === 'INVALID_MEDIA');

  // Direct <audio> fallback capture inside media()
  const wavBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.from('fmt ')]);
  const wavSha = createHash('sha256').update(wavBytes).digest('hex');
  const scope = {
    page: {
      url: async () => 'https://gemini.google.com/app/test123',
      evaluate: async (fn, arg) => {
        if (arg === -1) return 0; // no download buttons
        if (arg && typeof arg === 'object' && arg.src) {
          return { base64: wavBytes.toString('base64'), mime: 'audio/wav' };
        }
        return [{ kind: 'audio', src: 'blob:https://gemini.google.com/abc', mime: 'audio/wav' }];
      },
    },
    guard: async () => {},
    step: async (_p, fn) => fn(),
  };
  const captured = await media(scope, dir, 'lyria-test');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].ext, 'wav');
  assert.equal(captured[0].mime, 'audio/wav');
  assert.equal(captured[0].kind, 'audio');
  assert.equal(captured[0].bytes, wavBytes.length);
  assert.equal(captured[0].sha256, wavSha);
  assert.equal(existsSync(captured[0].path), true);

  // Markdown archive + formatReturnPayload include absolute path, mime, bytes, sha256
  const notesDir = join(dir, 'notes');
  const saved = saveMarkdownNote(
    { localNotesDir: notesDir },
    {
      title: 'Music Gen',
      url: 'https://gemini.google.com/app/test123',
      model: 'Neon 高',
      tool: 'music',
      prompt: 'Generate calm piano music',
      responseText: 'Done.',
      mediaFiles: [captured[0].path],
      mediaAssets: captured,
      complete: true,
    },
  );
  const md = readFileSync(saved.notePath, 'utf8');
  assert.match(md, /启用工具.*music/);
  assert.ok(md.includes(captured[0].path));
  assert.ok(md.includes('audio/wav'));
  assert.ok(md.includes(wavSha));

  const payload = formatReturnPayload({
    returnMode: 'summary',
    savedNotePath: saved.notePath,
    url: 'https://gemini.google.com/app/test123',
    actualModel: 'Neon 高',
    requestedModel: 'Neon High',
    tool: 'music',
    responseText: 'Done.',
    mediaFiles: [captured[0].path],
    mediaAssets: captured,
  });
  assert.equal(payload.tool, 'music');
  assert.deepEqual(payload.mediaFiles, [captured[0].path]);
  assert.deepEqual(payload.mediaAssets, [buildMediaReceipt(captured[0].path, wavBytes, { ext: 'wav', mime: 'audio/wav', kind: 'audio' })]);
});

test('navigationFence allows Gemini RotateCookiesPage child and One same-loader SPA landing while rejecting untrusted destinations', () => {
  const gemUrl = 'https://gemini.google.com/app';
  const gemRoot = { id: 'gem-root', url: gemUrl, loaderId: 'L1' };
  const gemFence = navigationFence(gemUrl);
  gemFence.observe({ frame: gemRoot });
  gemFence.drain([
    { method: 'Page.frameAttached', params: { frameId: 'rot', parentFrameId: 'gem-root' } },
    { method: 'Page.frameRequestedNavigation', params: { frameId: 'rot', url: 'https://accounts.google.com/RotateCookiesPage?og_pid=658' } },
  ]);
  assert.throws(() => gemFence.drain([
    { method: 'Page.frameRequestedNavigation', params: { frameId: 'rot', url: 'https://accounts.google.com/challenge' } },
  ]), { status: 'PAGE_CHANGED' });

  const landing = 'https://one.google.com/?g1_landing_page=1';
  const oneRoot = { id: 'one-root', url: landing, loaderId: 'L2' };
  const oneFence = navigationFence(landing);
  oneFence.observe({ frame: oneRoot });
  oneFence.begin([
    { method: 'Page.frameStartedNavigating', params: { frameId: 'one-root', url: 'https://one.google.com/', loaderId: 'L2' } },
    { method: 'Page.frameNavigated', params: { frame: { id: 'one-root', url: 'https://one.google.com/', loaderId: 'L2' } } },
    { method: 'Page.navigatedWithinDocument', params: { frameId: 'one-root', url: landing, navigationType: 'historyApi' } },
  ], oneHome);
  assert.throws(() => oneFence.begin([
    { method: 'Page.frameNavigated', params: { frame: { id: 'one-root', url: 'https://one.google.com/', loaderId: 'L2' } } },
    { method: 'Page.navigatedWithinDocument', params: { frameId: 'one-root', url: 'https://one.google.com/settings', navigationType: 'historyApi' } },
  ], oneHome), { status: 'PAGE_CHANGED' });
});

test('media() captures original attachment via CDP Network.getResponseBody when overflow Download triggers iframe download', async (t) => {
  const dir = tempDir(t);
  const jpgBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF-full-original-image')]);
  const expectedSha = createHash('sha256').update(jpgBytes).digest('hex');

  let networkEnabled = false;
  let downloadClicked = false;
  let eventsDrained = false;
  let evalStep = 0;

  const scope = {
    page: {
      url: async () => 'https://gemini.google.com/app/test-img',
      cdp: async (method, params) => {
        if (method === 'Network.enable') { networkEnabled = true; return {}; }
        if (method === 'Network.getResponseBody' && params.requestId === 'req-1') {
          return { body: jpgBytes.toString('base64'), base64Encoded: true };
        }
        return {};
      },
      events: async () => {
        if (!downloadClicked || eventsDrained) return [];
        eventsDrained = true;
        return [
          {
            method: 'Network.responseReceived',
            params: {
              requestId: 'req-1',
              response: {
                status: 200,
                mimeType: 'image/jpeg',
                url: 'https://lh3.googleusercontent.com/rd-gg/signed',
                headers: { 'content-disposition': 'attachment;filename="watermarked_img.jpg"' },
              },
            },
          },
          { method: 'Network.loadingFinished', params: { requestId: 'req-1' } },
        ];
      },
      waitForEvent: () => new Promise(() => {}), // never fires for srcdoc iframe download
      evaluate: async (_fn, arg) => {
        evalStep++;
        if (evalStep === 1 && arg === -1) return 0; // direct download buttons = 0
        if (evalStep === 2 && arg === -1) return 1; // overflow buttons = 1
        if (evalStep === 3 && arg === 0) return true; // click overflow
        if (evalStep === 4 && arg === false) return true; // findOverlayDownload(false)
        if (evalStep === 5 && arg === true) { downloadClicked = true; return true; } // findOverlayDownload(true)
        return [];
      },
    },
    guard: async () => {},
    step: async (_p, fn) => fn(),
  };

  const assets = await media(scope, dir, 'img-overflow');
  assert.equal(networkEnabled, true);
  assert.equal(assets.length, 1);
  assert.equal(assets[0].kind, 'image');
  assert.equal(assets[0].mime, 'image/jpeg');
  assert.equal(assets[0].ext, 'jpg');
  assert.equal(assets[0].bytes, jpgBytes.length);
  assert.equal(assets[0].sha256, expectedSha);
  assert.equal(existsSync(assets[0].path), true);
});

