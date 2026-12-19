import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  cleanupGeminiTabs,
  closeGeminiChrome,
  configureRuntime,
  loadConfig,
} from './chrome-cdp.mjs';
import { closeWarmUIA, routeGemini } from './desktop.mjs';
import { flowTools, prepareGeneration, runFlow } from './flow.mjs';
import { pageDiagnostic, publicPageResult } from './flow-browser.mjs';
import { readArchiveNote, searchArchiveNotes } from './archive.mjs';

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = join(PLUGIN_ROOT, 'plugin.json');
const SUPPORTED_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_VERSION = '2025-03-26';

function getServerVersion() {
  try {
    if (existsSync(MANIFEST_PATH)) {
      const m = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
      if (typeof m?.version === 'string' && m.version.trim()) return m.version.trim();
    }
  } catch {
    // ignore
  }
  return '1.5.0';
}

const stringList = { type: 'array', items: { type: 'string' } };
const target = { type: 'string', enum: ['chrome', 'desktop', 'ego'], description: '覆盖配置 target。默认 ego，Chrome 须逐次指定，desktop 仅连接 Windows Gemini.exe，不回退到网页。ego 仅使用已运行的 ego 专用任务空间。' };
const chromeOnly = { type: 'string', enum: ['chrome'] };
const model = { type: 'string', description: '模型与推理强度（如 Neon High、Carbon High、Hydrogen、Auto、4 Neon 高等）。网页端显式指定时未命中或复核未生效将立即报错中止；桌面默认保留当前模型。' };

const TOOLS = [
  {
    name: 'gemini_web_open',
    description:
      '启动或聚焦 Gemini。默认独立 ego 任务空间，desktop 使用 Windows 客户端，Chrome 和 ego 支持续聊链接。',
    inputSchema: {
      type: 'object',
      properties: {
        target,
        url: { type: 'string', description: '可选，使用配置的默认 Gemini 主页或已有 Gemini 对话链接。续聊推荐使用 chatUrl。' },
        newChat: { type: 'boolean', description: '在目标窗口内开启新对话' },
        chatUrl: { type: 'string', description: '在固定的 Gemini 标签页内打开指定的已有对话。与 newChat 二选一' },
        model,
      },
    },
  },
  {
    name: 'gemini_web_status',
    description:
      '只读检查 Gemini 目标、后端、运行及连接状态、当前模型和归档目录，不启动或聚焦窗口。',
    inputSchema: {
      type: 'object',
      properties: { target },
    },
  },
  {
    name: 'gemini_web_ask',
    description:
      '在专用 Chrome、ego 或 Windows Gemini 新对话中执行任务，保存回复并默认返回简短回执。仅附带已获授权的材料。',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        target,
        skill: { type: 'string', description: '仅桌面，按完整名称选择已有技能，例如 refmuse-智囊。' },
        prompt: { type: 'string', description: '写明目标、范围和交付物。用户未明确要求时，请勿限制 Gemini 正文的字数或发现条数。用 returnMode 控制回执长度；文件正文或 diff 用对应参数传入。' },
        title: { type: 'string', description: '用于归档 Markdown 文件名与一级标题的简短主题名' },
        project: { type: 'string', description: '归档的项目标识，便于检索。未填写时可从 gitDiff.cwd 取得。' },
        taskType: {
          type: 'string',
          enum: ['qa', 'research', 'design', 'media', 'review'],
          description: '审计、代码审查和设计二审使用 review，默认要求完整评审。其他类型：qa / research / design / media',
        },
        allowOutputLimits: {
          type: 'boolean',
          description: '仅当用户明确要求限制 Gemini 正文的字数或条数时设为 true。默认 false；简短回执请使用 returnMode。',
        },
        scope: {
          type: 'object',
          description: '二审和定向调研的范围锁。严格模式下，未提供 allowedPaths 时优先使用 gitDiff.paths，其次使用非只读 contextFiles。',
          properties: {
            goal: { type: 'string' },
            inScope: stringList,
            outOfScope: stringList,
            allowedPaths: { ...stringList, description: '可提出修改建议的文件或目录。空数组表示禁止对任何路径提修改建议。' },
            referenceOnlyFiles: { ...stringList, description: '自动附带的只读 UTF-8 背景文件，目录路径用于标记请求已提供的只读材料。' },
            strict: { type: 'boolean', default: true },
          },
        },
        responseFormat: { type: 'string', enum: ['markdown', 'bot_brief'], default: 'markdown' },
        contextFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '本地代码/文档路径列表，由 MCP 进程直接读取并附带给 Gemini（绕开 Agent 上下文）',
        },
        attachFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'contextFiles 的别名，同样由本地 MCP 进程直接读取附带',
        },
        uploadFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '直接通过网页 "+" 上传按钮作为原生附件上传的本地文件路径列表（如 .md/.pdf/图片/代码）',
        },
        contextMode: {
          type: 'string',
          enum: ['auto', 'file', 'inline'],
          description: 'auto 默认。文件和 diff 直接打包为 Markdown 附件，单独提示词超过 4,000 字符也使用附件。file 强制使用附件。inline 上限 12,000 字符。',
        },
        gitDiff: {
          type: 'object',
          description: '由 MCP 进程在本地只读执行 git diff 并附带给 Gemini，省去 Agent 读取/拼接 diff 的 Token 消耗',
          properties: {
            cwd: { type: 'string', description: 'Git 仓库根目录绝对路径' },
            range: { type: 'string', description: '可选比较范围（如 main..HEAD 或 HEAD~1）；禁止以 - 开头' },
            paths: {
              type: 'array',
              items: { type: 'string' },
              description: '可选限定文件/目录路径列表',
            },
            staged: { type: 'boolean', description: '是否改为读取 git diff --cached' },
            stat: { type: 'boolean', description: '是否在回执附带 git diff --stat 概览，默认 true' },
            maxChars: { type: 'number', description: 'git diff 字符预算，默认 1,200,000。超出预算会提示缩小范围并停止发送。' },
          },
          required: ['cwd'],
        },
        maxContextChars: {
          type: 'number',
          description: '任务和文本材料的合计字符预算，默认 1,500,000，上限 2,000,000。超出预算时停止发送。',
        },
        returnMode: {
          type: 'string',
          enum: ['full', 'summary', 'path_only'],
          description: '默认 summary，回传简短摘录和归档路径。path_only 回传路径和短预览。full 显式回传更多正文。此设置独立于 Gemini 的输出要求。',
        },
        maxReturnChars: {
          type: 'number',
          description: '可选限制回传 responseText 的最大字符数（full 默认 6000，summary 默认 900）',
        },
        autoContinue: {
          type: 'boolean',
          description: 'Chrome 超长回复中途暂停时是否自动点击「继续生成」，默认 true。桌面暂停时直接报错。',
        },
        model,
        interactionMode: {
          type: 'string',
          enum: ['chat', 'task'],
          description: '可选，发送前在 ego 网页端切换并核验交互模式：chat（對話/对话）或 task（任務/任务）。控件缺失或切换核验失败时立即中止发送。',
        },
        tool: {
          type: 'string',
          description: '可选，发送前在网页端「工具 / Tools」菜单中勾选并核验生效的工具：image | video | music | deep_research | canvas（兼容中英文别名，如「生成图片」「建立圖像」「創作音樂」「Deep Research」等）。未找到或未生效时立即报错中止。',
        },
        newChat: { type: 'boolean', description: '无 chatUrl 时默认 true。桌面仅支持新对话。' },
        chatUrl: { type: 'string', description: '在固定的 Gemini 标签页中恢复上次结果的对话。与 newChat 二选一' },
        saveNote: { type: 'boolean', description: '默认保存 Markdown 正文。summary、path_only 始终保存。显式 full 可选择不保存。' },
        downloadMedia: { type: 'boolean', description: '是否下载回复中的图片/视频/音频到 mediaArchiveDir 并返回路径、类型、大小与 SHA-256' },
        waitForCompletion: { type: 'boolean', default: true, description: '桌面与 ego 长任务支持设为 false。确认新提问后立即返回 PENDING（desktop 附带 turnId，ego 附带 chatUrl），仅用 gemini_web_read_active 续查，禁止重发。' },
        timeoutSeconds: { type: 'number', description: 'Chrome 等待 15~600 秒，默认 180。桌面整次调用最多 135 秒，超时后已确认轮次返回 PENDING。' },
      },
    },
  },
  {
    name: 'gemini_web_read_active',
    description: '只读续查进行中或已完成的对话（绝不发送任何提示词）。默认连接 Windows Gemini.exe（使用 turnId）；当 target="ego" 且提供 chatUrl 时，导航至该 Gemini 网页对话只读检查：生成中返回 GENERATING，完成后自动归档并返回 summary 回执。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: { type: 'string', enum: ['desktop', 'ego'], default: 'desktop', description: '默认 desktop；传 ego 并提供 chatUrl 时对已有 ego 网页对话执行只读非阻塞续查。' },
        turnId: { type: 'string', pattern: '^[a-f0-9]{64}$', description: '仅 desktop 使用：原回执中的标识。仅在明确授权读取当前最新轮且没有标识时省略。' },
        chatUrl: { type: 'string', description: '仅 ego 使用（必填）：gemini_web_ask(waitForCompletion: false) 返回的 Gemini 对话链接。' },
        timeoutSeconds: { type: 'number', exclusiveMinimum: 0, maximum: 135, default: 20 },
        returnMode: { type: 'string', enum: ['full', 'summary', 'path_only'], description: '仅 ego 使用：默认 summary。' },
        maxReturnChars: { type: 'number', description: '仅 ego 使用：限制回传正文最大字符数。' },
        saveNote: { type: 'boolean', description: '仅 ego 使用：默认保存归档。' },
        downloadMedia: { type: 'boolean', description: '仅 ego 使用：完成后是否下载回复中的媒体文件。' },
        responseFormat: { type: 'string', enum: ['markdown', 'bot_brief'], description: '仅 ego 使用。' },
        taskType: { type: 'string', enum: ['qa', 'research', 'design', 'media', 'review'], description: '仅 ego 使用。' },
        title: { type: 'string' },
        project: { type: 'string' },
      },
    },
    annotations: { destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'gemini_web_search_notes',
    description: '按项目或关键词搜索本地和已绑定知识库中的 Gemini 归档，只返回匹配的笔记信息与路径。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '用空格分隔关键词，匹配标题、项目和正文' },
        project: { type: 'string', description: '按项目名称或仓库路径过滤' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '最多返回的笔记数，默认 6' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'gemini_web_read_note',
    description: '按上次回执或搜索结果的绝对路径读取归档。首次返回章节目录，传入 section 可分页读取该节正文。',
    inputSchema: {
      type: 'object',
      required: ['notePath'],
      properties: {
        notePath: { type: 'string', description: 'Gemini Markdown 归档绝对路径' },
        section: { type: 'integer', minimum: 1, description: '章节编号。省略时只返回目录。' },
        offset: { type: 'integer', minimum: 0, description: '分页位置，使用上次返回的 nextOffset' },
        maxChars: { type: 'integer', minimum: 2, maximum: 6000, description: '读取正文时本页字符上限，默认 2400' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'gemini_web_cleanup_tabs',
    description: '清理专用 Chrome 中已完成的旧对话和空白 Gemini 标签页。保留各窗口当前页、最近对话、正在生成或有草稿的页面。dryRun 仅预览。',
    inputSchema: {
      type: 'object',
      properties: {
        target: chromeOnly,
        keepRecent: { type: 'integer', minimum: 1, description: '保留最近使用的对话数量，默认 4，可在 storage.config.json 配置' },
        dryRun: { type: 'boolean', description: '只报告可关闭数量，不关闭标签页' },
      },
    },
  },
  {
    name: 'gemini_web_close',
    description: '关闭由本插件控制的独立 Gemini Chrome 窗口（不会影响用户的日常 Chrome 窗口）。',
    inputSchema: {
      type: 'object',
      properties: { target: chromeOnly },
    },
  },
  ...flowTools,
];

async function handleToolCall(name, args = {}, started) {
  let payload;
  if (flowTools.some(tool => tool.name === name)) {
    payload = await runFlow(name.slice('gemini_flow_'.length), args);
  } else if (['gemini_web_open', 'gemini_web_status', 'gemini_web_ask', 'gemini_web_read_active'].includes(name)) {
    payload = await routeGemini(name.slice('gemini_web_'.length), args, loadConfig(), { started });
  } else if (name === 'gemini_web_search_notes') {
    payload = searchArchiveNotes(loadConfig(), args);
  } else if (name === 'gemini_web_read_note') {
    payload = readArchiveNote(loadConfig(), args);
  } else if (name === 'gemini_web_cleanup_tabs') {
    if (args.target !== 'chrome') throw new Error('仅支持 Chrome');
    payload = await cleanupGeminiTabs(args);
  } else if (name === 'gemini_web_close') {
    if (args.target !== 'chrome') throw new Error('仅支持 Chrome');
    payload = await closeGeminiChrome();
  } else {
    throw new Error(`Unknown tool: ${name}`);
  }
  return toolResult(payload);
}

function toolResult(payload) {
  payload = publicPageResult(payload);
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError: payload?.ok === false && !['AUTH_REQUIRED', 'VERIFICATION_REQUIRED', 'BREAK_REMINDER'].includes(payload?.status),
  };
}

async function handleMessage(msg, serverVersion, started, generation) {
  if (!msg || typeof msg !== 'object') return null;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  if (!hasId) return null;

  const id = msg.id;
  const method = String(msg.method || '');

  try {
    if (method === 'initialize') {
      const requested = String(msg.params?.protocolVersion || '').trim();
      const protocolVersion = SUPPORTED_VERSIONS.has(requested) ? requested : DEFAULT_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'gemini-web-studio', version: serverVersion },
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }
    if (method === 'tools/call') {
      const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
      const toolArgs = msg.params?.arguments || {};
      const result = generation
        ? toolResult(generation.immediate ?? await generation.run())
        : await handleToolCall(toolName, toolArgs, started);
      return { jsonrpc: '2.0', id, result };
    }
    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    }
    if (method === 'resources/templates/list') {
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    }
    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    if (pageDiagnostic(err)) return { jsonrpc: '2.0', id, result: toolResult(err) };
    if (typeof msg.params?.name === 'string' && msg.params.name.startsWith('gemini_flow_')) {
      return { jsonrpc: '2.0', id, result: toolResult({ ok: false, status: 'FLOW_ERROR', retryAutomatically: false }) };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, status: 'TOOL_ERROR' }, null, 2) }],
        isError: true,
      },
    };
  }
}

function startStdioServer() {
  const serverVersion = getServerVersion();
  let framingMode = 'line';
  let rawBuffer = Buffer.alloc(0);
  let queue = Promise.resolve();

  function writeFrame(payload, mode) {
    const json = JSON.stringify(payload);
    if (mode === 'lsp') {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  function enqueuePayload(parsed, mode) {
    const started = Date.now();
    const batch = Array.isArray(parsed);
    const requests = (batch ? parsed : [parsed]).map(msg => {
      const isGeneration = msg?.id !== undefined && msg.method === 'tools/call' &&
        msg.params?.name === 'gemini_flow_generate_image';
      const generation = isGeneration ? prepareGeneration(msg.params.arguments) : null;
      return { msg, generation };
    });
    // Independent responses can return immediately, even while the original
    // operation is still running. Preserve batch framing and input order.
    if (!batch && requests[0].generation?.immediate) {
      writeFrame({ jsonrpc: '2.0', id: parsed.id, result: toolResult(requests[0].generation.immediate) }, mode);
      return;
    }
    queue = queue.then(async () => {
      const outs = [];
      for (const { msg, generation } of requests) {
        const result = await handleMessage(msg, serverVersion, started, generation);
        if (result) outs.push(result);
      }
      if (outs.length) writeFrame(batch ? outs : outs[0], mode);
    });
  }

  function drainBuffer() {
    while (rawBuffer.length > 0) {
      const preview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString('utf8');
      if (/^Content-Length:/i.test(preview.trimStart())) {
        framingMode = 'lsp';
        const crlfIdx = rawBuffer.indexOf('\r\n\r\n');
        const lfIdx = crlfIdx < 0 ? rawBuffer.indexOf('\n\n') : -1;
        const headerEnd = crlfIdx >= 0 ? crlfIdx : lfIdx;
        const sepLen = crlfIdx >= 0 ? 4 : 2;
        if (headerEnd < 0) return;

        const header = rawBuffer.subarray(0, headerEnd).toString('utf8');
        const match = header.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          rawBuffer = rawBuffer.subarray(headerEnd + sepLen);
          continue;
        }
        const len = Number(match[1]);
        const total = headerEnd + sepLen + len;
        if (rawBuffer.length < total) return;

        const body = rawBuffer.subarray(headerEnd + sepLen, total).toString('utf8');
        rawBuffer = rawBuffer.subarray(total);
        try {
          enqueuePayload(JSON.parse(body), 'lsp');
        } catch {
          process.stderr.write('[gemini-web-studio] Bad LSP JSON\n');
        }
        continue;
      }

      const nlIdx = rawBuffer.indexOf(0x0a);
      if (nlIdx < 0) return;
      const line = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
      rawBuffer = rawBuffer.subarray(nlIdx + 1);
      if (!line) continue;
      try {
        enqueuePayload(JSON.parse(line), framingMode);
      } catch {
        process.stderr.write('[gemini-web-studio] Bad line JSON\n');
      }
    }
  }

  process.stdin.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    rawBuffer = rawBuffer.length === 0 ? buf : Buffer.concat([rawBuffer, buf]);
    drainBuffer();
  });

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    queue.finally(() => {
      closeWarmUIA();
      process.stdin.pause();
      process.stdout.end();
      // Give outstanding Chrome sockets time to drain on Windows.
      setTimeout(() => process.exit(0), 2500).unref();
    });
  };
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.resume();
}

const { values } = parseArgs({ options: { config: { type: 'string' }, host: { type: 'string' } } });
configureRuntime({ configPath: values.config, host: values.host });
startStdioServer();
