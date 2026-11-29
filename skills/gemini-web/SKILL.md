---
name: gemini-web
description: Use Gemini Web Studio when the user asks to use Gemini 网页版 or names this skill for a second opinion, research, or media generation.
---

# Gemini Web Studio

通过 Gemini Web Studio 提供的 `gemini_web_*` MCP 工具，在独立 Chrome 中使用 Gemini 网页版。Codex 中使用 `$gemini-web-studio:gemini-web`，Antigravity 中使用 `/gemini-web`。其他本地 MCP 客户端可直接调用同名工具。

- 只检查浏览器和登录状态时，调用 `gemini_web_status`。需要打开专用窗口时，调用 `gemini_web_open`。
- 用户要求清理旧 Gemini 标签页时，调用 `gemini_web_cleanup_tabs`，通过 `keepRecent` 设置保留数量。只问能清理多少时使用 `dryRun: true`。
- 收到 `AUTH_REQUIRED` 或 `VERIFICATION_REQUIRED` 时，请用户在专用窗口手动完成登录或验证。用户完成后再重试。
- 使用 `gemini_web_ask` 发送任务。独立任务设 `newChat: true`，在新标签页发送。续聊时使用上次结果返回的 `url` 作为 `chatUrl`。如果有多个标签页且缺少续聊链接，按用户意图新开对话或询问要继续哪一个。默认模型是 `Neon High`。同一 Gemini 对话一次处理一个请求。
- `prompt` 写目标、范围、关键约束和所需输出。用 `contextFiles` 或 `gitDiff` 传已授权的文件路径或变更范围，用 `uploadFiles` 直传已有附件。只打开任务需要的材料，避免为了转发而把全文读入 Codex 再贴进提示词。上一轮内容已在同一个 Gemini 对话里时，续聊只补本轮新增信息。
- `contextFiles` 和 `gitDiff` 默认走 Markdown 附件。收到 `CONTEXT_BUDGET_EXCEEDED` 时按文件或 `gitDiff.paths` 分批缩小范围。收到 `CONTEXT_UNAVAILABLE`、`ATTACHMENT_NOT_READY` 或 `INPUT_INCOMPLETE` 时，根据原因修复后再发送。
- `summary` 默认回传短回执，`path_only` 适合由用户直接阅读的长成品。提示词可要求 Gemini 给出完整分析。根据 `savedNotePath` 用 `gemini_web_read_note` 查看目录，再用 `section` 读取所需章节。历史结果可用 `gemini_web_search_notes` 按关键词或 `project` 查找。
- `PARTIAL` 表示只归档了已捕获的内容，`ARCHIVE_FAILED` 表示需要通过回执里的 Gemini 链接恢复正文。媒体任务可用 `taskType: "media"` 和 `downloadMedia: true`。
- 本地变更和验证由当前客户端执行。用户要求二审时，对照本地结果核实 Gemini 给出的发现。
- 知识库绑定通过 `storage.config.json` 的 `knowledgeBase.enabled`、`root`、`notesSubdir` 设置。已有绑定不可用时，回执会报告本地归档及原因。
