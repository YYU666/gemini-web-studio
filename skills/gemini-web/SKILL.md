---
name: gemini-web
description: >-
  当任务涉及深度问答、方案调研、架构设计、长文案/提示词起草、生图、生视频，或非琐碎任务本地制作完成后的最终审核时激活此技能；默认优先通过本地 Chrome MCP 工具（gemini_web_open / gemini_web_ask / gemini_web_status）单次调用完成交互并按 storage.config.json 留存产出。
---

# Gemini Web 网页版联动工作流（Chrome MCP 主路径）

优先使用本插件内置的本地 **Chrome MCP 工具**（`gemini_web_open`、`gemini_web_ask`、`gemini_web_status`、`gemini_web_close`）驱动独立可见的 Chrome 窗口：单次工具调用即可自动切至 `Neon High`、在本地静默等待生成完毕并提取干净 Markdown 留存，**零截屏视觉消耗**。

## 前置配置常量

- **配置文件**：`~/.gemini/config/plugins/gemini-web-studio/storage.config.json`（可从 `storage.config.example.json` 复制定制；未创建或留空时均自动采用安全默认值）
  - 独立 Chrome 配置：使用隔离的用户数据目录 `chrome-profile/`（不干扰日常 Chrome），默认停靠屏幕右半侧并禁用网页自动翻译，目标网址 `chrome.url`（默认 `https://gemini.google.com/app`），默认模型 `Neon High`。
  - 默认本地笔记目录（`localNotesDir`）：`~/GeminiWebAssets/notes/`
  - 默认多媒体素材目录（`mediaArchiveDir`）：`~/GeminiWebAssets/media/`
  - 可选知识库配置（`knowledgeBase`）：未配置时 `enabled: false`，所有 `.md` 均保存在 `localNotesDir`。

## 执行步骤

### 步骤 1：优先使用 Chrome MCP 工具（单次调用 + 直传省额度）
1. **检查或拉起窗口**：当只需要打开、检查登录或对准窗口时，调用 `gemini_web_open`；若只需只读查询状态且不想弹窗，调用 `gemini_web_status`。
2. **发送任务并获取结果**：直接调用 `gemini_web_ask`：
   - **代码终审 / 仓库审计 / 长文件分析（省额度 + 防截断核心用法）**：**不要**把完整文件内容或大段 `git diff` 先读进主代理上下文再拼进 `prompt`！直接把路径数组传给 `contextFiles`（或 `attachFiles`），和/或把 `{ cwd, range, paths, staged }` 传给 `gitDiff`，让本地 MCP 进程直接处理。当上下文超过 `12,000` 字符（或显式传 `contextMode: "file"`）时，MCP 会**自动将其打包为完整 `.md` 附件原生上传**（最高支持约 `150 万` 字符，彻底解决长文件被截断问题）；也可通过 `uploadFiles` 直接上传 `.md`、`.pdf`、图片或源码文件。
   - **精简回执省输出 Token（与防二次回灌规则）**：代码审阅与仓库审计默认使用 `gitDiff` / `contextFiles` + `returnMode: "summary"`（MCP 会自动追加结论置顶格式约定，并优先抽取开头结论与 P0/P1 阻断清单）；仅给外部或用户阅读的长文档使用 `returnMode: "path_only"`。**若 `summary` 已明确“可合并 / 无阻断”且满足决策需求，禁止再 `read_file` 读回全文浪费额度**。
   - `gemini_web_ask` 会自动确保独立 Chrome 已开启并停靠右半屏、自动切换模型为 **`Neon High`**（`newChat: true` 时也会等待 SPA 挂载完成后再切模型）、本地静默等待生成结束，并自动按配置写入 `.md` 笔记。
   - **严禁同时发起多个并发 `gemini_web_ask`**，保持严格单线程低频使用以降低风控概率。

### 步骤 2：登录态检测与人工接管守则（安全红线）
1. 若 `gemini_web_open` 或 `gemini_web_ask` 返回 `AUTH_REQUIRED`（跳转至 `accounts.google.com` 或页面出现登录按钮）或 `VERIFICATION_REQUIRED`（出现 CAPTCHA / 2FA）：
   - **立即停止自动化操作**，提示用户在弹出的独立 Chrome 窗口中手动完成登录、密码/二级密码或验证。
   - 由于使用了独立的持久化 `chrome-profile`，只需手动登录一次，后续自动打开即可直接复用登录态。
2. 用户确认登录完成后，再次调用 `gemini_web_ask` 或 `gemini_web_open` 即可继续。

### 步骤 3：本地落地执行与终审闭环
1. **Antigravity 落地制作**：当方案/调研/文案/素材已由 `gemini_web_ask` 写入 `savedNotePath`（或 `mediaFiles`）后，直接读取本地落盘文件路径在工作区编写代码、集成素材并运行构建与测试。
2. **成品最终审核（Final Review）**：非琐碎任务在本地验证完成后，整理精简目标与测试结果，配合 `gitDiff` / `contextFiles` 参数调用一次 `gemini_web_ask`（`taskType: "review"`）请 Chrome 中的 `Neon High` 进行独立终审；若指出实质缺陷，由 Antigravity 本地修复并复测。

### 步骤 4：降级兜底方案（仅当 MCP 工具未加载或用户明确要求时）
- 只有当当前会话尚未加载 `gemini_web_*` MCP 工具，或用户明确要求改用客户端内置右侧标签页时，才退回到内置 `browser` 子代理（`Model: "flash"`）并复用同一子代理 `conversationId`。

## 知识库地址配置流程（当用户告知知识库路径时）

当用户提供本地知识库或项目知识库路径（例如 Obsidian Vault 或任意本地 Markdown 知识库目录）并希望联动时：
1. 验证该路径确实存在。
2. 更新 `~/.gemini/config/plugins/gemini-web-studio/storage.config.json`（若不存在则先从 `storage.config.example.json` 复制创建），将 `knowledgeBase.enabled` 设为 `true` 并写入 `root` 与 `notesSubdir`，同时创建目标笔记子目录。
3. 后续通过 `gemini_web_ask` 留存的 `.md` 文件将自动写入 `<root>/<notesSubdir>/`。
