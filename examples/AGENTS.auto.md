# Gemini Web Studio 可选协作规则

这段规则在你主动加入宿主的 `AGENTS.md` 后生效。可加到单个项目，也可加到用户级规则。

- 深度调研、架构设计、创意素材或独立二审时，可以调用 `gemini_web_ask`。其他工作沿用当前客户端的工作流。用户明确指定执行方式时，以用户要求为准。
- 仅发送用户已授权分享给 Gemini 的提示词、文件和 Git diff。需要代码二审时，限定已获授权的文件或 diff 范围。
- 每次只让专用浏览器处理一个请求。遇到 `AUTH_REQUIRED` 或 `VERIFICATION_REQUIRED` 时，由用户在浏览器中手动完成。
- 使用 `returnMode: "summary"` 获取简短二审结果，核实发现后再决定是否修改代码。
