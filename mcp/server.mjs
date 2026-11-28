import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  askGeminiWeb,
  closeGeminiChrome,
  getGeminiWebStatus,
  openGeminiWeb,
} from './chrome-cdp.mjs';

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
  return '1.2.0';
}

const TOOLS = [
  {
    name: 'gemini_web_open',
    description:
      '打开或聚焦停靠在右半屏的独立 Chrome 窗口并加载 Gemini 网页版（自动检测登录状态，必要时暂停交由用户手动登录；已登录时默认切换至 Neon High）。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '可选自定义网址，默认使用 storage.config.json 中的 chrome.url' },
        newChat: { type: 'boolean', description: '是否新建对话（导航回初始网址）' },
        model: { type: 'string', description: '目标模型名，默认 Neon High' },
      },
    },
  },
  {
    name: 'gemini_web_status',
    description:
      '只读检查专用 Chrome 窗口运行状态、Gemini 登录就绪状态、当前模型与 storage.config.json 归档目录配置（不会主动弹窗启动浏览器）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'gemini_web_ask',
    description:
      '通过本地 Chrome CDP 单次调用 Gemini 网页版（自动切至 Neon High、本地静默等待生成、提取干净 Markdown 并按 storage.config.json 自动留存笔记与素材）。支持通过 contextFiles / gitDiff 让 MCP 进程在本地直接读取文件或 diff 并拼入请求（默认 >12KB 自动打包为 .md 附件原生上传，最高 ~150 万字符彻底避免截断），也支持 uploadFiles 直传本地文件及 returnMode ("summary" / "path_only") 节省 Antigravity 额度。',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: '发送给 Gemini 网页版的简明指令或问题' },
        title: { type: 'string', description: '用于归档 Markdown 文件名与一级标题的简短主题名' },
        taskType: {
          type: 'string',
          enum: ['qa', 'research', 'design', 'media', 'review'],
          description: '任务类型：qa / research / design / media / review',
        },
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
          description: '上下文投递方式：auto（默认，超过 12,000 字符自动打包为 .md 附件上传避免截断）、file（强制打包 .md 附件上传）、inline（内联文本）',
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
            stat: { type: 'boolean', description: '是否附带 git diff --stat 概览，默认 true' },
            maxChars: { type: 'number', description: 'git diff 最大附加字符数（附件模式默认 1,200,000，内联模式默认 60,000）' },
          },
          required: ['cwd'],
        },
        maxContextChars: {
          type: 'number',
          description: 'contextFiles + gitDiff 合计最大字符预算（附件模式默认 1,500,000，内联模式默认 80,000）',
        },
        returnMode: {
          type: 'string',
          enum: ['full', 'summary', 'path_only'],
          description: '返回给调用方的内容模式：full（默认）、summary（仅返回标题骨架与摘要 + 归档路径）、path_only（强制落盘并仅返回路径与首行预览）',
        },
        maxReturnChars: {
          type: 'number',
          description: '可选限制回传 responseText 的最大字符数（full 默认 6000，summary 默认 900）',
        },
        autoContinue: {
          type: 'boolean',
          description: '超长回复中途暂停时是否自动点击「继续生成」，默认 true',
        },
        model: { type: 'string', description: '覆盖默认模型，默认 Neon High' },
        newChat: { type: 'boolean', description: '是否先开启新对话再发送' },
        saveNote: { type: 'boolean', description: '是否保存 Markdown 笔记，默认 true（path_only 模式下强制为 true）' },
        downloadMedia: { type: 'boolean', description: '是否下载回复中的图片/视频到 mediaArchiveDir' },
        timeoutSeconds: { type: 'number', description: '等待生成超时秒数（15~600，默认 180）' },
      },
    },
  },
  {
    name: 'gemini_web_close',
    description: '关闭由本插件控制的独立 Gemini Chrome 窗口（不会影响用户的日常 Chrome 窗口）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

async function handleToolCall(name, args = {}) {
  let payload;
  if (name === 'gemini_web_open') {
    payload = await openGeminiWeb(args);
  } else if (name === 'gemini_web_status') {
    payload = await getGeminiWebStatus();
  } else if (name === 'gemini_web_ask') {
    payload = await askGeminiWeb(args);
  } else if (name === 'gemini_web_close') {
    payload = await closeGeminiChrome();
  } else {
    throw new Error(`Unknown tool: ${name}`);
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError: payload?.ok === false && payload?.status !== 'AUTH_REQUIRED' && payload?.status !== 'VERIFICATION_REQUIRED',
  };
}

async function handleMessage(msg, serverVersion) {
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
      const toolName = String(msg.params?.name || '');
      const toolArgs = msg.params?.arguments || {};
      const result = await handleToolCall(toolName, toolArgs);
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
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message }, null, 2) }],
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
    queue = queue.then(async () => {
      if (Array.isArray(parsed)) {
        const outs = [];
        for (const item of parsed) {
          const r = await handleMessage(item, serverVersion);
          if (r) outs.push(r);
        }
        if (outs.length > 0) writeFrame(outs, mode);
        return;
      }
      const res = await handleMessage(parsed, serverVersion);
      if (res) writeFrame(res, mode);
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
        } catch (err) {
          process.stderr.write(`[gemini-web-studio] Bad LSP JSON: ${err.message}\n`);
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
      } catch (err) {
        process.stderr.write(`[gemini-web-studio] Bad line JSON: ${err.message}\n`);
      }
    }
  }

  process.stdin.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    rawBuffer = rawBuffer.length === 0 ? buf : Buffer.concat([rawBuffer, buf]);
    drainBuffer();
  });

  const shutdown = () => {
    queue.finally(() => process.exit(0));
  };
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.resume();
}

startStdioServer();
