# Gemini Web Studio

[![Version](https://img.shields.io/badge/version-1.3.4-2563EB?style=flat-square)](plugin.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0%20npm%20packages-10B981?style=flat-square)](mcp/server.mjs)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D%2022-339933?style=flat-square)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-6366F1?style=flat-square)](LICENSE)

适用于 **Codex** 和 **Google Antigravity 2.0** 的本地 Chrome MCP 插件。按需打开独立的 Gemini 网页版，默认选择 `Neon High`，可将回复和素材归档到本地。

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
- **独立对话标签页**：`newChat: true` 在新标签页打开 Gemini 并发送，可以保留其他对话和正在生成的回复。续聊时用 `chatUrl` 指定上次调用返回的 `url`。
- **语言无关的 SPA 自动选型**：通过 `button[data-test-id="bard-mode-menu-button"]`、`bard-mode-switcher` 等结构化选择器定位，默认请求 **`Neon High`**。
- **防自动翻译污染**：冷启动前自动写入 `chrome-profile` 禁用翻译并附加 `--disable-features=Translate`，避免浏览器自动翻译篡改中文输出或模型选择器。
- **短提示词、附件直传和精简回执**：
  - `prompt` 写目标、范围和交付要求。已授权的文件或 diff 用 `contextFiles`、`gitDiff`，原始附件用 `uploadFiles`。续聊只补充本轮变化。
  - 默认 `contextMode: "auto"`。提示词和材料合计超过 `12,000` 字符时转为 Markdown 附件，`file` 可主动打包材料。`inline` 超出该上限时停止发送。附件未就绪或输入框内容不完整时，插件会提示原因并停止发送。
  - 代码审阅默认 `summary`，回传结论和要点。其他任务默认 `full`。长文档用 `path_only`，只回传归档路径和短预览。输出缩短时，`truncated` 标记回执状态，`savedNotePath` 指向本次捕获的正文。
  - `autoContinue` 可在网页暂停时自动点击「继续生成」。到达等待上限或网页仍提示继续时，已读取的内容会标为 `PARTIAL`。
- **干净 Markdown 提取**：支持代码围栏语言识别、GFM 表格转换，以及 KaTeX 公式读取 `<annotation encoding="application/x-tex">` 输出标准 `$...$` / `$$...$$`（避免 `.katex-mathml` 与 `.katex-html` 双份重复文本）。
- **人工接管安全守则**：遇登录页、二次验证或人机验证（CAPTCHA）立即暂停返回 `AUTH_REQUIRED` / `VERIFICATION_REQUIRED`，绝不自动填密或绕过验证。

---

## 快速安装

### 环境要求
- **Node.js `>= 22.0`**（需内置全局 `WebSocket` 与 `fetch`）
- 本机已安装 **Google Chrome**（支持 Windows / macOS / Linux 自动探测，也可在配置中手动指定）

### Codex

在 Codex 中打开并信任本仓库，开启新会话。仓库内的 [项目配置](.codex/config.toml) 会启用本地插件。输入 `$gemini-web-studio:gemini-web 检查 Gemini 登录状态` 查看连接状态，或把后半句换成「打开 Gemini」打开专用 Chrome。首次使用时在该窗口手动登录。

如需在其他项目中也能调用，可从本仓库目录显式安装到用户级：

```sh
codex plugin marketplace add .
codex plugin add gemini-web-studio@gemini-web-studio-local
```

用户级安装后，可在 Codex 的插件设置中启用或停用。默认使用技能按需调用。如需在某个项目或所有项目中使用自动协作规则，可把 [协作模板](examples/AGENTS.auto.md) 的内容追加到项目的 `AGENTS.md` 或用户级 `~/.codex/AGENTS.md`。移除这段规则即可恢复按需调用。

Codex 的专用 Chrome 配置保存在 `~/.gemini-web-studio/codex/chrome-profile/`，默认使用本机端口 `9334`。如需改动窗口、模型或归档设置，将 `storage.config.example.json` 复制到 `~/.gemini-web-studio/codex/storage.config.json`，并将模板中的 `chrome.debugPort` 改成 `9334` 或另一个闲置端口。

### Antigravity 安装命令

```bash
# Windows PowerShell
git clone https://github.com/YYU666/gemini-web-studio.git "$env:USERPROFILE\.gemini\config\plugins\gemini-web-studio"

# macOS / Linux
git clone https://github.com/YYU666/gemini-web-studio.git ~/.gemini/config/plugins/gemini-web-studio
```

> 通过 `/gemini-web` 按需调用。安装后在 Antigravity 的 **Customizations** 页面启用 `Gemini Web Studio` 并刷新 MCP。
>
> 如需开启**全局自动协作规则**（在所有新会话自动启用协作路由），可将模板复制为 `rules/AGENTS.md`：
> - Windows (PowerShell)：`New-Item -ItemType Directory -Force rules | Out-Null; Copy-Item examples/AGENTS.auto.md rules/AGENTS.md`
> - macOS / Linux：`mkdir -p rules && cp examples/AGENTS.auto.md rules/AGENTS.md`

### Antigravity 首次登录
1. 在对话中发送：**“打开 Chrome 登录测试一下”**（触发 `gemini_web_open`）。
2. 插件会在屏幕右半侧拉起独立 Chrome 窗口（数据保存在插件目录 `chrome-profile/`，不会影响你的日常 Chrome）。
3. 在弹出的 Chrome 窗口中**手动登录一次** Google 账号与二次验证。之后登录态会持久保存，后续调用自动复用。

---

## MCP 工具一览

| 工具名 | 作用说明 |
| :--- | :--- |
| `gemini_web_open` | 启动或聚焦独立 Chrome，检查登录状态，支持打开新对话或指定对话 |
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

开始独立任务时用 `newChat: true`。跨 Codex 线程续聊时，把原来的 Gemini 对话链接交给新线程，作为 `chatUrl` 传入。打开多个 Gemini 标签页时，发送任务需要指定其中一个对话，或新开对话。

---

## 自定义配置与知识库绑定

插件默认将笔记保存到 `~/GeminiWebAssets/notes/`，图片和视频保存到 `~/GeminiWebAssets/media/`。Codex 的配置路径见上方。Antigravity 可在其插件目录复制模板：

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
