---
name: gemini-web
description: Use Gemini Web Studio when the user asks to use Gemini 网页版 or names this skill for a second opinion, research, or media generation.
---

# Gemini Web Studio

通过 Gemini Web Studio 提供的 `gemini_web_*` MCP 工具，在独立 Chrome 中使用 Gemini 网页版。Codex 中使用 `$gemini-web-studio:gemini-web`，Antigravity 中使用 `/gemini-web`。其他本地 MCP 客户端可直接调用同名工具。

- 只检查浏览器和登录状态时，调用 `gemini_web_status`。需要打开专用窗口时，调用 `gemini_web_open`。
- 用户要求清理旧 Gemini 标签页时，调用 `gemini_web_cleanup_tabs`，通过 `keepRecent` 设置保留数量。只问能清理多少时使用 `dryRun: true`。
- 收到 `AUTH_REQUIRED` 或 `VERIFICATION_REQUIRED` 时，请用户在专用窗口手动完成登录或验证。用户完成后再重试。
- 收到 `BREAK_REMINDER` 时，请让用户在 Gemini 网页点「Got it」。`submitted: false` 表示提示词还没发送，确认后可以继续。`submitted: true` 时使用回执里的对话链接查看已有请求，避免重发。
- 使用 `gemini_web_ask` 发送任务。默认在专用 Chrome 的固定 Gemini 页内开启新对话。续聊时使用上次结果返回的 `url` 作为 `chatUrl`，在同一标签页内恢复指定对话。默认模型是 `Neon High`。收到 `CHAT_BUSY` 时等当前任务结束，收到 `UNSENT_DRAFT` 时请用户处理草稿。默认页缺失或有多个候选时，根据工具回执恢复已装扩展的默认页。
- `prompt` 写目标、范围、关键约束和所需输出。用 `contextFiles` 或 `gitDiff` 传已授权的文件路径或变更范围，用 `uploadFiles` 直传已有附件。只打开任务需要的材料，避免为了转发而把全文读入 Codex 再贴进提示词。上一轮内容已在同一个 Gemini 对话里时，续聊只补本轮新增信息。
- `contextFiles` 和 `gitDiff` 默认走 Markdown 附件。收到 `CONTEXT_BUDGET_EXCEEDED` 时按文件或 `gitDiff.paths` 分批缩小范围。收到 `CONTEXT_UNAVAILABLE`、`ATTACHMENT_NOT_READY` 或 `INPUT_INCOMPLETE` 时，根据原因修复后再发送。
- 审计、代码审查和设计二审使用 `taskType: "review"`，请 Gemini 按章节写出发现、证据和影响。用户说「简短回执」或要节省 Agent 额度时，用 `summary` 或 `path_only`。只有用户明确要求限制 Gemini 正文的字数或条数时才把限制写进 `prompt`，并设置 `allowOutputLimits: true`。收到 `PROMPT_OUTPUT_LIMIT` 时，删除 Agent 自行添加的限制后再发送。旧对话已被要求压缩正文时，新任务用新对话。
- `summary` 默认回传短回执，`path_only` 适合由用户直接阅读的长成品。根据 `savedNotePath` 用 `gemini_web_read_note` 查看目录，再用 `section` 读取所需章节。历史结果可用 `gemini_web_search_notes` 按关键词或 `project` 查找。
- `PARTIAL` 表示只归档了已捕获的内容，`ARCHIVE_FAILED` 表示需要通过回执里的 Gemini 链接恢复正文。媒体任务可用 `taskType: "media"` 和 `downloadMedia: true`。
- 本地变更和验证由当前客户端执行。用户要求二审时，对照本地结果核实 Gemini 给出的发现。
- 知识库绑定通过 `storage.config.json` 的 `knowledgeBase.enabled`、`root`、`notesSubdir` 设置。已有绑定不可用时，回执会报告本地归档及原因。
