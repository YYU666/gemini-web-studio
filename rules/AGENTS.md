# Gemini Web Studio 全局自动协作规则

本规则随全局插件 `gemini-web-studio` 默认自动启用，在**所有工作区与所有新会话**中自动生效，**无需用户每次手动输入 `/gemini-web` 或额外提醒**。

## 1. 角色分工

- **独立 Chrome 窗口中的 Gemini 网页版（默认 `Neon High`，通过 `gemini-web-studio` MCP 驱动）**：担任「大脑 + 创意多模态 + 终审官」，优先承担深度思考、方案设计、代码/仓库审计、生图/生视频与成品终审。
- **Antigravity 主代理**：担任「本地执行落地」，负责检索本地资料、编写与修改代码、集成素材、运行构建与测试，并根据终审意见修复交付。

## 2. 自动触发边界（默认自动使用 `gemini_web_*` MCP）

### 必须自动激活 `gemini-web` 技能并调用 Chrome MCP 的场景
遇到以下任务时，**主动且默认自动**调用 `gemini-web-studio_gemini-web-studio` 的 `gemini_web_ask`（优先切至 `Neon High`），不必等用户点名：
1. **深度知识问答、方案调研、技术选型对比、系统架构设计、长文案/脚本/大纲/提示词起草**；
2. **GitHub 工程 / 本地代码审计与长文档分析**：务必通过 `contextFiles`（或 `attachFiles`）与只读 `gitDiff` 参数由本地 MCP 进程直接读取并注入上下文，配合 `returnMode: "summary"` 或 `"path_only"` 节省 Antigravity 额度；
3. **生图、生视频等多模态创作任务**：使用 `taskType: "media"`、`downloadMedia: true` 交由右侧 Chrome 中的 Gemini 生成并自动下载归档；
4. **非琐碎任务的成品最终审核（Final Review）**：功能开发、页面制作、完整文档或作品在本地执行并验证通过后，使用 `taskType: "review"` 搭配 `gitDiff` / `contextFiles` 交由 `Neon High` 进行独立终审（除非用户明确要求跳过审核）。

### 调用规范与省额最佳实践
- **默认主路径**：直接通过 `call_mcp_tool` 调用 `gemini-web-studio_gemini-web-studio`（`gemini_web_ask` / `gemini_web_open` / `gemini_web_status`），**单次调用、零截屏开销**，保持严格单线程低频调用；
- **代码审计与终审省额硬规则**：代码审阅、仓库审计与成品终审默认使用 `gitDiff` / `contextFiles` 配合 `returnMode: "summary"`；仅需供外部或用户查阅的长文档使用 `returnMode: "path_only"`。当 `summary` 回执已明确结论为“可合并 / 无阻断 / 无 P0/P1 问题”且足以拍板时，**禁止再调用 `read_file` 将完整归档正文读回 Antigravity 上下文**。
- **人工接管红线**：若返回 `AUTH_REQUIRED` 或 `VERIFICATION_REQUIRED`，立即暂停并提示用户在打开的 Chrome 窗口手动完成登录或人机验证，严禁自动填密或绕过验证；
- **兜底路径**：仅当当前会话尚未加载 `gemini_web_*` MCP 工具或用户明确指定时，才退回内置 `browser` 子代理。

### 不绕道例外（由 Antigravity 直接本地处理）
以下情况**不调用 Gemini 网页版**，直接由 Antigravity 本地完成：
- 简单的本地命令执行、文件/进程状态查询、修改单个拼写或小修小补；
- 用户明确指定只由 Antigravity 直接处理的任务。

## 3. 知识复用与动态归档规范

归档路径由插件配置文件 `~/.gemini/config/plugins/gemini-web-studio/storage.config.json`（若尚未创建，则自动使用跨平台默认路径）决定：

- **无知识库（默认模式）**：当 `knowledgeBase.enabled` 为 `false` 或 `knowledgeBase.root` 为空/不存在时，最终留存的 `.md` 文件统一保存至 `localNotesDir`（默认 `~/GeminiWebAssets/notes/`）。
- **已配置知识库**：当 `knowledgeBase.enabled` 为 `true` 且 `knowledgeBase.root` 存在时，最终留存的 `.md` 文件归档至 `<knowledgeBase.root>/<notesSubdir>/`。
- **按需绑定**：用户只要告知任意本地 Markdown / Obsidian / 知识库目录地址，即可按需写入 `storage.config.json` 启用知识库归档联动。
- **大体积素材归档**：生图、生视频等大体积多媒体文件统一归档至 `mediaArchiveDir`（默认 `~/GeminiWebAssets/media/`），并在对应的 `.md` 笔记中记录关联路径。
