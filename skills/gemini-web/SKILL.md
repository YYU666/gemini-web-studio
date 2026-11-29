---
name: gemini-web
description: Use Gemini Web Studio when the user asks to use Gemini 网页版 or names this skill for a second opinion, research, or media generation.
---

# Gemini Web Studio

通过 Gemini Web Studio 提供的 `gemini_web_*` MCP 工具，在独立 Chrome 中使用 Gemini 网页版。Codex 中使用 `$gemini-web-studio:gemini-web`，Antigravity 中使用 `/gemini-web`。用户启用的协作模板可以约定额外触发场景。

- 只检查浏览器和登录状态时，调用 `gemini_web_status`。需要打开专用窗口时，调用 `gemini_web_open`。
- 收到 `AUTH_REQUIRED` 或 `VERIFICATION_REQUIRED` 时，请用户在专用窗口手动完成登录或验证。用户完成后再重试。
- 使用 `gemini_web_ask` 发送任务。独立任务设 `newChat: true`，在新标签页发送。续聊时使用上次结果返回的 `url` 作为 `chatUrl`。如果有多个标签页且缺少续聊链接，按用户意图新开对话或询问要继续哪一个。默认模型是 `Neon High`。同一 Gemini 对话一次处理一个请求。
- `prompt` 写目标、范围、关键约束和所需输出。用 `contextFiles` 或 `gitDiff` 传已授权的文件路径或变更范围，用 `uploadFiles` 直传已有附件。只打开任务需要的材料，避免为了转发而把全文读入 Codex 再贴进提示词。上一轮内容已在同一个 Gemini 对话里时，续聊只补本轮新增信息。
- 默认 `contextMode: "auto"`，整条消息超过 12,000 字符会转成 Markdown 附件。需要明确上传时用 `contextMode: "file"`。`ATTACHMENT_NOT_READY` 或 `INPUT_INCOMPLETE` 表示未发送，可以在确认原因后缩小范围或重试。
- 代码审阅传 `taskType: "review"`，默认回传 `summary`。用结论和必要证据继续工作，需要核实某条发现时只读对应段落。长文档用 `path_only` 保留成品，向用户提供 `savedNotePath`，需要正文时按需读取。`PARTIAL` 表示归档只覆盖已经生成的内容，先通过原对话链接确认后续结果。媒体任务可用 `taskType: "media"` 和 `downloadMedia: true`，并返回 `mediaFiles`。
- 本地变更和验证由当前客户端执行。用户要求二审时，对照本地结果核实 Gemini 给出的发现。
- 用户要求配置知识库时，更新对应客户端的 `storage.config.json`，设置 `knowledgeBase.enabled`、`root` 和 `notesSubdir`。Codex 配置位于 `~/.gemini-web-studio/codex/`，Antigravity 配置位于其插件目录。
