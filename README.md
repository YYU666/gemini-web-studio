# Gemini Web Studio

[![Version](https://img.shields.io/badge/version-1.3.1-2563EB?style=flat-square)](plugin.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0%20npm%20packages-10B981?style=flat-square)](mcp/server.mjs)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D%2022-339933?style=flat-square)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-6366F1?style=flat-square)](LICENSE)

专为 **Google Antigravity 2.0** 打造的零依赖本地 Chrome MCP 插件：将可见、停靠右半屏的独立 Chrome 窗口（`gemini.google.com`）与 Antigravity 结合，**默认自动切换至 `Neon High`**，在 **1 次 MCP 工具调用**内完成问答、调研、架构设计、代码审计、生图/生视频与成品终审，并自动将 Markdown 笔记与多媒体素材留存到本地。

---

## 为什么做这个插件？（相比内置视觉 `browser` 子代理）

| 对比维度 | 内置视觉 `browser` 子代理 | Gemini Web Studio（Chrome CDP MCP） |
| :--- | :--- | :--- |
| **调用开销** | 每次交互需 **15 ~ 25 步**截屏看图决策 | **仅 1 次 MCP 工具调用**，**0 截屏、0 视觉 Token** |
| **等待生成** | 生图 / 生视频期间需反复轮询截屏 | 本地 Node 静默轮询，等待期间 **0 Token 消耗** |
| **代码终审省流** | Agent 须先把大段 diff 读入上下文再转发 | 支持 `contextFiles` 与只读 `gitDiff` 由本地 MCP 进程直传，配合 `returnMode: "summary" \| "path_only"` 省下双倍上下文 |
| **同屏观察** | 内置右侧栏 | 独立 Chrome 窗口自动停靠屏幕右半侧，与左侧 Antigravity 并排实时可见 |
| **登录隔离与稳定性** | 独立隔离会话 | 使用独立持久化 `chrome-profile/`（不传入 `--enable-automation`），一次手动登录后长期复用，且禁用自动翻译防 DOM 错词 |

---

## 核心特性

- **零依赖纯 Node.js ESM**：仅依赖 Node 22+ 原生 `fetch`、`WebSocket`、`execFileSync`，**无需 `npm install` 或 Playwright**。
- **语言无关的 SPA 自动选型**：通过 `button[data-test-id="bard-mode-menu-button"]`、`bard-mode-switcher` 等结构化选择器定位，即使在 `newChat: true` 跳转后也能等待 Angular 挂载完成并精准切至 **`Neon High`**。
- **防自动翻译污染**：冷启动前自动写入 `chrome-profile` 禁用翻译并附加 `--disable-features=Translate`，避免浏览器自动翻译篡改中文输出或模型选择器。
- **大上下文自动 `.md` 附件上传（零截断） + 精简回执**：
  - `contextFiles` / `attachFiles` + `gitDiff`：默认 `contextMode: "auto"`，当总上下文不超过 `12,000` 字符时直接内联发送；**超过 `12,000` 字符（或设 `contextMode: "file"`）时自动打包为完整 `.md` 附件通过 Chrome CDP 原生上传**（最高支持约 `150 万` 字符，彻底告别输入框截断）；
  - `uploadFiles`：支持直接原生上传 `.md`、`.pdf`、图片或代码文件；
  - `autoContinue`：超长回复中途暂停时自动点击「继续生成」；
  - `returnMode`：`full` / `summary`（结论置顶 + 标题骨架 + 阻断要点摘录 + 归档路径）/ `path_only`（强制落盘仅回传文件路径与单行预览）。
- **干净 Markdown 提取**：支持代码围栏语言识别、GFM 表格转换，以及 KaTeX 公式读取 `<annotation encoding="application/x-tex">` 输出标准 `$...$` / `$$...$$`（避免 `.katex-mathml` 与 `.katex-html` 双份重复文本）。
- **人工接管安全守则**：遇登录页、二次验证或人机验证（CAPTCHA）立即暂停返回 `AUTH_REQUIRED` / `VERIFICATION_REQUIRED`，绝不自动填密或绕过验证。

---

## 快速安装

### 环境要求
- **Node.js `>= 22.0`**（需内置全局 `WebSocket` 与 `fetch`）
- 本机已安装 **Google Chrome**（支持 Windows / macOS / Linux 自动探测，也可在配置中手动指定）

### 安装命令

```bash
# Windows PowerShell
git clone https://github.com/YYU666/gemini-web-studio.git "$env:USERPROFILE\.gemini\config\plugins\gemini-web-studio"

# macOS / Linux
git clone https://github.com/YYU666/gemini-web-studio.git ~/.gemini/config/plugins/gemini-web-studio
```

> 插件默认采用**按需触发模式**（已自带 `plugin.json`、`mcp_config.json` 与 `skills/gemini-web/SKILL.md`，可通过 `/gemini-web` 或明确要求时调用，不会在所有对话中默认自动接管）。安装后在 Antigravity 的 **Customizations** 页面确认 `Gemini Web Studio` 已开启并刷新加载 MCP 即可。
>
> 如需开启**全局自动协作规则**（在所有新会话自动启用协作路由），可将模板复制为 `rules/AGENTS.md`：
> - Windows (PowerShell)：`New-Item -ItemType Directory -Force rules | Out-Null; Copy-Item examples/AGENTS.auto.md rules/AGENTS.md`
> - macOS / Linux：`mkdir -p rules && cp examples/AGENTS.auto.md rules/AGENTS.md`

### 首次登录（仅需一次）
1. 在对话中发送：**“打开 Chrome 登录测试一下”**（触发 `gemini_web_open`）。
2. 插件会在屏幕右半侧拉起独立 Chrome 窗口（数据保存在插件目录 `chrome-profile/`，不会影响你的日常 Chrome）。
3. 在弹出的 Chrome 窗口中**手动登录一次** Google 账号与二次验证。之后登录态会持久保存，后续调用自动复用。

---

## MCP 工具一览

| 工具名 | 作用说明 |
| :--- | :--- |
| `gemini_web_open` | 启动或聚焦右半屏独立 Chrome，检测登录态并自动切换至 `Neon High` |
| `gemini_web_status` | 只读检查 Chrome 运行状态、登录状态、当前模型及归档路径（不弹窗） |
| `gemini_web_ask` | 单次调用 Gemini 网页版：支持 `contextFiles`、`gitDiff`、`returnMode`、媒体下载与自动保存 `.md` |
| `gemini_web_close` | 优雅关闭由插件控制的独立 Chrome 窗口（不影响日常 Chrome） |

### `gemini_web_ask` 常用省额度调用示例

```json
{
  "prompt": "请对本次变更做代码终审，指出潜在 Bug、并发隐患与边界问题。",
  "title": "PR代码终审",
  "taskType": "review",
  "newChat": true,
  "gitDiff": {
    "cwd": "/path/to/your/repo",
    "range": "main..HEAD"
  },
  "returnMode": "summary"
}
```

---

## 自定义配置与知识库绑定

插件默认零配置即可工作（笔记存 `~/GeminiWebAssets/notes/`，图片/视频存 `~/GeminiWebAssets/media/`）。如需自定义窗口位置、Chrome 路径或绑定本地知识库（如 Obsidian / 本地 Markdown 仓库），可复制模板创建个人配置（该文件已被 `.gitignore` 忽略）：

```bash
cp storage.config.example.json storage.config.json
```

也可直接把你的本地知识库目录路径发给 Antigravity，让它帮你写入 `storage.config.json` 的 `knowledgeBase` 字段（开启后 `enabled: true`，所有 `.md` 笔记将自动归档至 `<root>/<notesSubdir>/`）。

---

## 本地测试

```bash
node --test tests/smoke.test.mjs
```

---

## 安全与合规提示
- 本插件仅作为本地辅助交互桥接工具，**保持严格单线程、低频使用**，未内置并发刷量或自动绕过验证功能；使用网页端请遵守对应服务条款并控制请求频率。

## License

[MIT](LICENSE)
