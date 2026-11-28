---
name: gemini-web
description: Use Gemini Web Studio when the user asks to use Gemini 网页版 or names this skill for a second opinion, research, or media generation.
---

# Gemini Web Studio

通过 Gemini Web Studio 提供的 `gemini_web_*` MCP 工具，在独立 Chrome 中使用 Gemini 网页版。Codex 中使用 `$gemini-web-studio:gemini-web`，Antigravity 中使用 `/gemini-web`。用户启用的协作模板可以约定额外触发场景。

- 只检查浏览器和登录状态时，调用 `gemini_web_status`。需要打开专用窗口时，调用 `gemini_web_open`。
- 收到 `AUTH_REQUIRED` 或 `VERIFICATION_REQUIRED` 时，请用户在专用窗口手动完成登录或验证。用户完成后再重试。
- 使用 `gemini_web_ask` 发送任务。独立任务设 `newChat: true`，沿用前文时保留当前对话。默认模型是 `Neon High`。同一浏览器窗口一次处理一个请求。
- `prompt`、`contextFiles`、`attachFiles`、`gitDiff` 和 `uploadFiles` 的内容会发送到 Gemini。只发送用户已授权分享的内容。需要代码审阅时，优先限定具体文件或 diff 范围，结果可用 `returnMode: "summary"`。
- 长文本可用 `contextMode: "file"` 作为 Markdown 附件发送。用户需要完整归档时，可用 `returnMode: "path_only"`，并反馈 `savedNotePath` 或 `mediaFiles`。原始媒体文件可用 `taskType: "media"` 和 `downloadMedia: true` 归档。
- 本地变更和验证由当前客户端执行。用户要求二审时，对照本地结果核实 Gemini 给出的发现。
- 用户要求配置知识库时，更新对应客户端的 `storage.config.json`，设置 `knowledgeBase.enabled`、`root` 和 `notesSubdir`。Codex 配置位于 `~/.gemini-web-studio/codex/`，Antigravity 配置位于其插件目录。
