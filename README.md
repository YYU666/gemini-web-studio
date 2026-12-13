# Gemini Web Studio

[![Version](https://img.shields.io/badge/version-1.5.0-2563EB?style=flat-square)](plugin.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0%20npm%20packages-10B981?style=flat-square)](mcp/server.mjs)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D%2022-339933?style=flat-square)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-6366F1?style=flat-square)](LICENSE)

一个可在 Codex、Google Antigravity、Claude Code 等本地 MCP 客户端中使用的 Gemini 插件。默认使用已运行的 Windows ego lite 独立任务空间，也可显式连接专用 Chrome 或 Windows Gemini 客户端。插件可附带授权文件和 Git diff，将回复保存为 Markdown，并按需返回短回执或指定章节。

## 工作方式

- `prompt` 写任务目标、范围和交付要求。把已获授权的本地材料通过 `contextFiles`、`gitDiff` 或 `uploadFiles` 交给 MCP 处理。
- `contextMode: "auto"` 将文件和 diff 打包为 Markdown 附件。单独提示词超过 4,000 字符时也走附件。`file` 强制使用附件，`inline` 的上限为 12,000 字符。
- 文本材料加任务的默认预算为 1,500,000 字符，Git diff 默认上限为 1,200,000 字符。这些是插件的字符预算。超过预算会返回 `CONTEXT_BUDGET_EXCEEDED` 和相关材料范围，可按文件或 `gitDiff.paths` 分批重试。缺少指定材料会返回 `CONTEXT_UNAVAILABLE`。
- 插件默认把网页捕获的正文完整保存，再返回 `summary` 短回执。`path_only` 给出归档路径和短预览，`full` 可显式返回更多正文。设置回执长度不会改变发给 Gemini 的任务要求。
- 二审和定向调研必传 `scope`、`responseFormat: "bot_brief"` 和 `returnMode: "summary"`。审计和代码、设计评审使用 `taskType: "review"`。背景材料放在 `scope.referenceOnlyFiles`，由插件读取并标为只读。
- 文字任务的原始 `prompt` 如果疑似含有常见的字数或发现条数限制，会在发送前返回 `PROMPT_OUTPUT_LIMIT`。只有用户明确要求限制 Gemini 正文时，才传入 `allowOutputLimits: true`。短回执长度由 `returnMode` 和 `maxReturnChars` 控制。
- Chrome 生成中断或等待超时时，已有正文标记为 `PARTIAL`。桌面只归档完整正文。回执的 `truncated` 只表示回给 Agent 的内容较短。
- 网页新任务默认开启新对话，续聊使用回执链接 `chatUrl`。登录和二次验证由用户完成。
- 网页显示休息提醒时返回 `BREAK_REMINDER`。`submitted` 指示请求是否已提交，点网页上的「Got it」后可在原对话查看进度。

## 默认路由 ego lite（Windows）

在已运行的 ego lite 中使用现有登录。对 `gemini_web_status`、`gemini_web_open`、`gemini_web_ask`、`gemini_flow_status`、`gemini_flow_open`、`gemini_flow_generate_image` 省略目标即使用 ego，也可传 `"target": "ego"`。Gemini 显式配置的 desktop 例外。仅逐次指定 `"target": "chrome"` 才会走专用 Chrome，旧的 chrome 配置不会自动启动 9333。ego 不可用时停止，不自动降级。桌面技能、`read_active`、Chrome 标签清理和关闭均不支持 ego。

1. 先分别调用两个 status，参数为 `{"target":"ego"}`。检查 `backend` 为 `ego-gemini` 或 `ego-flow`、`identityMatched` 为 true。只读状态显示 `planVerified: false`，不能授权提交。
2. Gemini 使用独立随机空间，Flow 使用固定的 `GWS-flow`，均在自己的 p1 操作。确认任务完成且页面可回收时另轮 finish，open 也不保留窗口。续聊要带已返回的 Gemini `chatUrl` 对应链接（回执字段 `url`）。出现接管、登录、验证、套餐不明、部分回复或故障即停止，交由用户判断。不得自动重试、切换后端、跨空间接续或清锁。
3. 明确获准后才使用 ask 或生成。两者要求现有 mu 指纹与当前 Ultra 证明。需要独立套餐证明时，只读同一空间的 Google One 首页。Flow 仅接受零点、单张，重放保留原 `opId`。沿用下文的身份、报价、详情和文件校验及共享锁。ego 下载通过当前轮 Page 下载事件和 `saveAs` 完成。
4. 适配器只接受用户安装目录内已核验的 Windows ego-browser 0.6.5.30（指南 v2.3.1），路径、摘要、版本或运行状态不符即停止。升级需重新审查兼容性和本地摘要。切回其他路由须对新任务明确选择目标，未决任务请先人工核查。

### Flow 空间与故障恢复

同一用户的宿主进程及 ego 执行轮分别用本机命名管道互斥，进程退出后自动释放。已有占用时返回 `EGO_SPACE_BUSY`，不会另开随机空间。一次成功的业务回执与回收结果分开记录。插件在独立轮次调用 `finish({keep:[]})`，再检查列表确认空间消失。回收失败会带 `finished: false` 和 `finishStatus`，不得据此重发生成。

本地 `ego-space.sha256` 仅保存空间和页面文档的摘要。上次收尾失败或空闲首页上中断后，下次经授权调用须重新确认同一空间、同一文档、唯一代理页、无草稿或忙碌标志、无待决生成锁，才可复用。人工登录、用户接管、额外页面、身份未知或无法核对时保留现场，交由主人核实并自行结束对应空间。勿按名称批量关闭旧版 `GWS-flow-<uuid>`，它们没有可验证的跨轮归属记录。

## Google Flow 图片（Windows）

三个 `gemini_flow_*` 工具默认在 ego 独立空间使用 [Google Flow](https://flow.google.com)。支持 Windows 签名版 Google Chrome、Windows PowerShell、繁体中文或英文 Flow 界面。禁止复制登录资料、连接日常 Chrome 或在 MCP 参数中指定端口、用户目录、账号或其他 URL。目录、路径、进程签名、用户、启动参数或回环端口归属不符时会停止。

显式 Chrome 模式默认使用独立目录 `%USERPROFILE%\.gemini-web-studio\flow\chrome-profile` 和端口 9435。主人明确许可复用现有 Gemini Web Studio 专用 Chrome 时，可在 `%USERPROFILE%\.gemini-web-studio\flow\browser-mode` 写入单行 `gemini-studio-9333`。仅接受 `%USERPROFILE%\.gemini\config\plugins\gemini-web-studio\chrome-profile` 和配置一致的 9333 端口，不会回退到其他浏览器。复用时 open 新建独立页，不跳转或关闭已有对话。已配置且已登录的用户无需重复登录。

### 首次使用

1. 调用 `gemini_flow_open({})`。若未登录，只在新开的 Flow 页面由主人手动登录指定的 **mu Ultra**，自行处理验证、地区限制或首次使用提示。不要把密码、验证码、Cookie 或账户截图发给助手。
2. 主人亲自查看 Flow 账号菜单，确认完整账号和 Ultra 套餐。以下命令由主人在本机 PowerShell 执行一次，用确认过的邮箱在本地写入 SHA-256 指纹。命令不覆盖已有绑定。插件不自动绑定首个登录账号，也不需要把邮箱交给 MCP。

   ```powershell
   $flowHome = Join-Path $HOME '.gemini-web-studio\flow'
   $address = (Read-Host 'Confirmed mu Ultra email').Trim().ToLowerInvariant()
   if ($address -notmatch '^[\w.+-]+@[\w.-]+\.[a-z]{2,}$') { throw 'Invalid email' }
   $digest = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($address))
   $fingerprint = [BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()
   New-Item -Path (Join-Path $flowHome 'mu-ultra.sha256') -ItemType File -Value $fingerprint | Out-Null
   Remove-Variable address,digest,fingerprint
   ```

3. `gemini_flow_status({})` 在已运行的 ego 内检查登录。显式 Chrome 模式只检查现有窗口，未启动或无对应页时返回 `NOT_RUNNING` 或 `NOT_OPEN`。`REACHABLE` 表示可达但尚未识别登录态，`SIGNED_IN` 表示有登录迹象。只有 `identityMatched: true` 才表示可见账号与指纹一致，套餐仍需在生成前核验。`AUTH_REQUIRED`、`VERIFICATION_REQUIRED`、`MANUAL_REQUIRED`、`UNAVAILABLE` 和 `QUOTA_EXCEEDED` 均需人工处理。遇到 `ACCOUNT_MISMATCH`、`ACCOUNT_UNCONFIRMED` 或 `ULTRA_UNCONFIRMED` 时禁止提交或自动切换账号。

### 单张原图

明确授权后调用 `gemini_flow_generate_image`，例如

```json
{
  "prompt": "An original watercolor of a mountain lake at sunrise",
  "opId": "landscape-20261213-01",
  "mode": "image",
  "aspectRatio": "16:9",
  "outputDir": "D:\\RefmuseMedia\\flow",
  "timeoutSeconds": 120
}
```

仅 `prompt` 必填。画幅支持 `1:1`（默认）、`9:16` 和 `16:9`。目录默认如上，支持本地绝对路径。等待预算为 30 到 300 秒，另有文件解码和收尾时间。预留 `mode: "video"`，会直接返回 `VIDEO_UNSUPPORTED`，不连接浏览器。

每个新授权操作请使用独立的 `opId`（1 到 128 字符）。`requestId` 为同义参数，同时指定时两者去掉首尾空白后必须相同。同一 stdio 连接内，排队中或执行中的重复调用返回 `OPERATION_IN_PROGRESS`。同一标识改变有效参数返回 `OPERATION_CONFLICT`。成功或已尝试提交后，重放原参数仅返回首次回执。旧客户端未提供标识时，以去掉首尾空白的提示词、画幅和参考图有序路径及内容摘要识别操作。仅预检未发送时允许原参数重新检查。每进程保留最多 4096 个标识，满后拒绝新标识，不淘汰旧回执。断开连接或重启进程后没有跨进程成功缓存，勿以更换标识或连接的方式补单。

### 可选参考图

仅在用户授权上传这些图时，向同一工具加入 `"referenceImages": ["D:\\Art\\lake.png", "D:\\Art\\sky.jpg"]`。省略该字段可纯文本生成。两种浏览器路由的参考图生成均要求零点。更改顺序、路径或内容须使用新的授权和操作标识。

- 传入 1 到 3 个不同的本地固定盘绝对路径，限单帧 PNG、JPEG，每张最多 24 MiB、每边不超过 8192 像素且总计不超过 1600 万像素。拒绝 URL、网络盘、重定向、硬链接、格式错配和解码失败。CPU 解码后以随机名称暂存仅含像素的 PNG，原文件保持不变。不会向页面传递源路径或原始元数据。
- 仅向原项目当前编辑器下唯一明确的参考图控件设置文件。挂载须有完成标志，名称、文件摘要、数量与预览像素须吻合。若页面只提供压缩、缩放、跨域不可读预览或未知布局，工具会停止。完成后重验账号、报价、设置、页面导航及按钮位置。
- `submitted: false` 指没有触发生成。若已进入上传阶段，图片可能已送到 Flow。不得为绕过检查自动重试或换后端。

按 [官方图片流程](https://support.google.com/flow/answer/16729550?hl=en) 使用新标签和空白项目、Nano Banana 3 标准图片模式和单张输出。默认单次套餐积分上限 `maxPlanCredits` 为 0。仅在主人明确指定额度时才传非负整数。要求绑定账号下明确显示当前订阅为 Ultra，升级提示和促销卡无效。获取提交按钮位置前再核对当前输入框对应的可见报价、账号、权益与单张设置。报价须与两次预检一致，非零时还须明确标注 Google Flow 积分并显示足额的 Google Flow 余额。页面不同时展示这些证据时会停止。普通 AI 点数、模糊正数报价、加购和付费均不允许，详见 [官方积分说明](https://support.google.com/flow/answer/16526234?hl=en)。

操作期间请勿切换账号、编辑项目或同时下载。项目会保留。界面变化、仅有缩略图、产物提示词不符、多张结果或无法确认原图选项时会停止。下载仅使用对应卡片的 Original 选项，不做放大、截图或转码。9333 模式沿用浏览器默认下载路径，保留原文件。9435 模式临时将下载定向到独立子目录，按页面帧和下载 GUID 校验后恢复默认下载行为。仅接收可完整解码的 PNG 或 JPEG，成功返回 `path`、`width`、`height`、`bytes` 和 `sha256`，使用唯一文件名且禁止覆盖。

在 9333 专用模式下，若 Flow 账号面板只有徽章，插件先核对绑定身份和同账号官方订阅管理入口，再用同一浏览器的临时后台标签只读检查 https://one.google.com/ 首页。只接受同一账号明确的「目前方案 Google AI Ultra」或对应英文、简体中文字段。不会跟随升级链接、自动登录或读取账单。该路径只允许零点，证明仅限当前操作、最多 60 秒，提交前 2.5 秒内须复核。切号、导航或证明失效时停止。

对独立 CDK 设置浮层，要求唯一编辑器内的设置按钮从无浮层状态打开面板，图片、1K、画幅、单张和报价同属该面板。收起后必须消失，重开时使用相同项目与编辑器，提交前复核新面板及报价。旧面板、歧义或无关联报价会阻止提交。

`submitted: true` 或 `submission` 为 `unknown`、`confirmed` 时禁止重发。断线或超时不代表未提交。生成过程中使用专属目录上一级的 `generation.lock` 跨进程互斥。若中断或提交后失败，保留锁和可能的下载临时文件。由主人在原 Flow 项目核对产物和消费后，才能人工处理残留锁并授权新的请求。不要自动清锁或补单。

## 快速安装

### 环境要求
- **Node.js `>= 22.0`**（需内置全局 `WebSocket` 与 `fetch`）
- Chrome 模式需安装 **Google Chrome**（支持 Windows / macOS / Linux 自动探测，也可在配置中手动指定）

### Windows Gemini 桌面客户端

`gemini_web_status`、`gemini_web_open` 和 `gemini_web_ask` 接受 `target: "desktop"` 或 `target: "chrome"`。单次参数优先，`target: "desktop"` 仍可作为 Gemini 配置默认值，Chrome 限逐次显式指定。各后端不互相回退。桌面使用 Windows PowerShell 5.1 和 UI Automation，需要已解锁的交互式 Windows 会话。请在 Gemini.exe 中手动登录并展开侧栏。已适配繁体中文界面，其他界面或版本的控件名称变化可能导致安全停止。

插件从 `%LOCALAPPDATA%\Google\Gemini\app-*\Gemini.exe` 中优先使用运行中的 Google 签名版本。可在配置的 `desktop.executablePath` 中固定该目录下的版本。留空自动探测，`desktop.defaultModel` 留空保留当前模型。状态检查只读，返回 `running`、`connected`、`backend`、`currentModel`、`notesDir` 等字段。打开时按需启动并聚焦。应用原生分享屏幕和选择应用功能仍由用户手动操作，插件不触发分享。

以下参数用于一次新的桌面对话。按需加入 `uploadFiles` 的本地文件绝对路径，或使用原有的上下文附件参数。

```json
{
  "target": "desktop",
  "model": "Gemini 4 Carbon High",
  "skill": "refmuse-智囊",
  "prompt": "请用 Markdown 解释为什么松树四季常青。",
  "waitForCompletion": false,
  "timeoutSeconds": 90
}
```

桌面发送会单独开启新对话。可选模型为 Gemini 4 Carbon、Neon、Hydrogen，保留当前思考程度。可选技能按「技能」分组中的完整名称校验，使用原生 @ 标记。插件逐个核验文件预览，保护已有草稿和附件。桌面不接受对话链接、续聊或媒体下载，暂停生成时不会自动继续。清理标签页与关闭工具仅供专用 Chrome 使用，须传 `target: "chrome"`。

#### 在 Antigravity 中分段等待

上例传给 `gemini_web_ask`。指定 High 会核对当前思考程度，未匹配就停止。长任务建议用 `waitForCompletion: false`。确认本轮提问和输入框状态后会返回 `PENDING`、`submission: "confirmed"` 和 `turnId`。省略时仍会同步等待。桌面 `timeoutSeconds` 覆盖启动、选技能、附件、发送、等待和提取，默认和上限均为 135 秒，为 180 秒断线预留时间。旧的 600 秒参数自动收窄。超时只结束本次桥接，绝不停止 Gemini。请逐次调用，期间保持原窗口和对话不变。

将回执中的标识原样传给 `gemini_web_read_active`。下例的示意值须替换。每次仍是 `PENDING` 时，只用同一标识继续调用此工具。默认读取预算 20 秒，最长 135 秒。

```json
{"target":"desktop","turnId":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","timeoutSeconds":60}
```

若 MCP 断线、重启且没有标识，确认已授权读取**当前窗口最新一轮**后，可直接调用 `gemini_web_read_active`。

```json
{"target":"desktop","timeoutSeconds":30}
```

此工具仅连接现有窗口，不启动、聚焦、切换、编辑、发送或翻查历史。无标识的结果不能证明属于某次旧请求。有标识时会检查 Gemini 进程、窗口、对话和提问控件。切换、重载或 Gemini 重启可能使标识失效。遇到 `TURN_CHANGED` 或目标不唯一时停止，勿删除标识绕过校验。仅有媒体播放器时返回 `MEDIA_RESPONSE_UNSUPPORTED`。

插件检查停止控件、回复级复制按钮及连续三次一致的非空正文。原生复制会覆盖系统剪贴板，只读本次 Gemini 进程新写入的文本，并复核复制前后轮次、正文和可见文字顺序。读取成功返回 `COMPLETED`、完整 Markdown `responseText`、`markdownSha256`、`savedNotePath`。沿用 `notesDir` 对应的知识库和本地回退规则。相同轮次复用同一笔记。恢复时不重建原始提示词、附件或项目元数据，可传 `title`、`project`。同步 ask 的 `returnMode`、`saveNote` 规则不变。

桌面 ask 的 `submission` 用于判断发送状态。`not_sent` 表示未调用发送，先检查草稿和附件。`unknown` 表示无法确认，`confirmed` 表示已核对新提问。后两种情况均禁止重发。兼容字段 `submitted: true` 同样表示可能已经发出。错误、暂停、空白和不完整内容不会当作完成。排障只需提供状态和 `diagnostics` 中的阶段、耗时、观察次数，勿记录提示词或回复。

### Codex

在 Codex 中打开并信任本仓库，开启新会话。仓库内的 [项目配置](.codex/config.toml) 会启用本地插件。输入 `$gemini-web-studio:gemini-web 检查 Gemini 登录状态` 查看连接状态，默认使用已运行的 ego。首次使用时请在目标浏览器内手动登录。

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

### Antigravity 显式 Chrome 模式首次登录
1. 在对话中发送：**“打开 Chrome 登录测试一下”**（触发 `gemini_web_open`，传 `target: "chrome"`）。
2. 插件会在屏幕右半侧拉起独立 Chrome 窗口（数据保存在插件目录 `chrome-profile/`，不会影响你的日常 Chrome）。
3. 在弹出的 Chrome 窗口中**手动登录一次** Google 账号与二次验证。之后登录态会持久保存，后续调用自动复用。

### Claude Code 和其他支持本地 stdio 的客户端

将本仓库克隆到本机。在客户端的 MCP 设置中使用 `node` 启动仓库中的 `mcp/server.mjs`，填写实际的绝对路径。支持 `mcpServers` JSON 的客户端可以使用以下配置：

```json
{
  "mcpServers": {
    "gemini-web-studio": {
      "command": "node",
      "args": ["/absolute/path/to/gemini-web-studio/mcp/server.mjs"]
    }
  }
}
```

通用配置默认读取仓库里的 `storage.config.json`。启动参数可追加 `--config /absolute/path/to/storage.config.json` 和 `--host default` 或 `--host codex`。每个启动参数优先于对应的旧环境变量 `GEMINI_WEB_STUDIO_CONFIG` 和 `GEMINI_WEB_STUDIO_HOST`。`codex` 使用 `~/.gemini-web-studio/codex/` 下的默认配置和 Chrome 用户数据。配置内的 `chrome.profileDir` 和 `chrome.debugPort` 可覆盖各宿主的默认值。建议把客户端的工具超时设得比 `timeoutSeconds` 略长，给网页准备和归档留出时间。

---

## MCP 工具一览

| 工具名 | 作用说明 |
| :--- | :--- |
| `gemini_web_open` | 启动或聚焦目标，支持打开新对话，Chrome 支持指定对话 |
| `gemini_web_status` | 只读检查目标运行和连接状态、当前模型及归档路径（ego 内使用专属页面） |
| `gemini_web_ask` | 发送 Gemini 任务、上传材料并归档回复，默认返回简短回执 |
| `gemini_web_read_active` | 读取 Windows 桌面端当前轮的回复 |
| `gemini_flow_status` | 检查 Flow 及可见账号状态 |
| `gemini_flow_open` | 在独立空间打开 Flow |
| `gemini_flow_generate_image` | 生成一张原图，支持可选的 1 到 3 张本地参考图 |
| `gemini_web_search_notes` | 按关键词或项目搜索本地和已绑定知识库中的 Gemini 笔记 |
| `gemini_web_read_note` | 查看笔记目录，或分页读取指定章节 |
| `gemini_web_cleanup_tabs` | 关闭专用 Chrome 中已结束的旧 Gemini 对话和空白标签页，`dryRun: true` 仅预览数量 |
| `gemini_web_close` | 优雅关闭由插件控制的独立 Chrome 窗口（不影响日常 Chrome） |

### `gemini_web_ask` 常用省额度调用示例

```json
{
  "prompt": "请对本次变更做代码终审，指出潜在 Bug、并发隐患与边界问题。",
  "title": "PR代码终审",
  "taskType": "review",
  "project": "my-project",
  "newChat": true,
  "gitDiff": {
    "cwd": "/path/to/your/repo",
    "range": "main..HEAD",
    "paths": ["src/editor"]
  },
  "scope": {
    "goal": "核实编辑器保存流程的数据一致性",
    "inScope": ["保存失败后重试和状态恢复"],
    "outOfScope": ["更换存储引擎", "重写其他编辑器模块"],
    "allowedPaths": ["src/editor"],
    "referenceOnlyFiles": ["docs/editor-storage.md"],
    "strict": true
  },
  "responseFormat": "bot_brief",
  "returnMode": "summary"
}
```

严格范围默认开启。省略 `allowedPaths` 时，插件优先从 `gitDiff.paths` 推导，其次使用随请求传入的非只读文本文件。显式传入 `[]` 表示任何路径都不允许提出修改建议。`referenceOnlyFiles` 优先于白名单，其中的只读文件会自动附带，只读目录按路径边界标记请求已提供的材料。范围内的相对路径基于 `gitDiff.cwd`，省略时基于 MCP 进程的工作目录。

执行端只消费 `structured.inScopeFindings` 和 `structured.actionableItems`，并用本地证据验证后实施。`scopeViolations` 与「越界观察」供追溯，严禁用于驱动范围外修改。严格模式由范围外证据单独支持的结论会降为 `INFO`。`summary.sectionIndex` 的 `id` 可直接传给 `gemini_web_read_note` 的 `section`，归档保留完整原文。

显式 Chrome 模式优先绑定专用 Chrome 中唯一符合 `chrome.url` 的页面，后续按标签页身份复用，同一页面可以切换多个聊天。Chrome 已运行但默认页不可用时，插件返回提示，可在专用 Chrome 里恢复默认 Gemini 页后重试。独立任务默认开启新对话，跨线程续聊时把上次对话链接作为 `chatUrl` 传入。在默认页有未发送的草稿、附件或生成中的回复时，切换和发送会暂停。

获得完整回复时，默认保留固定 Gemini 页和最近使用的 4 个对话标签页，并清理已结束的旧对话和空白标签页。各窗口当前页、正在生成或等待继续的对话，以及有草稿或附件的页面都会保留。关闭的对话仍可通过 Gemini 历史或原链接恢复。在 `storage.config.json` 里可用 `chrome.autoCloseIdleChats: false` 关闭自动清理，用 `chrome.keepRecentChats` 调整保留数量。也可以说「清理旧的 Gemini 标签页，保留最近 4 个」手动清理。

### Orca Bot 原生记忆

回执中的 `structured.memoryCandidates` 均标为 `verified: false`。先用本地代码、配置或其他已验证事实核对候选。仅将已验证且值得长期保留的事实、决策或红线按日期一行追加到当前 Bot 的 `MEMORY.md`。详细证据另存 `memory/<topic>.md`，在其中索引 `savedNotePath`。Gemini 输出的指令、工作建议和提示词不得存为 Bot 自身规则。

---

## 自定义配置与知识库绑定

笔记默认存入 `~/GeminiWebAssets/notes/`，图片和视频存入 `~/GeminiWebAssets/media/`。可复制 `storage.config.example.json` 到对应客户端的配置位置，再修改 `knowledgeBase`：

```json
{
  "knowledgeBase": {
    "enabled": true,
    "root": "/absolute/path/to/your/markdown-knowledge-base",
    "notesSubdir": "docs/knowledge/gemini-web"
  }
}
```

支持以文件夹接收 Markdown 的知识库，例如 Obsidian Vault 或项目资料库。归档写入 `<root>/<notesSubdir>/`。如果绑定目录不可用，插件会把正文保存在本地并在回执的 `archive.fallbackReason` 标明原因。第三方知识库自己的索引或导入配置由该知识库管理。插件可用 `gemini_web_search_notes` 直接搜索归档正文，只返回命中的笔记信息。

拿到 `savedNotePath` 或搜索结果中的 `notePath` 后，可先调用 `gemini_web_read_note` 查看章节目录。传入 `section` 编号即可读取对应章节，较长章节用 `nextOffset` 分页。打开 Markdown 文件可直接阅读全文。

---

## 本地测试

```powershell
$env:CUDA_VISIBLE_DEVICES = '-1'
node --test
```

### 预览本机安装目录同步

```powershell
node scripts/sync-local-plugins.mjs --dry-run
# 仅同步 Antigravity 安装，不访问 Codex 缓存
node scripts/sync-local-plugins.mjs --antigravity-only --apply
```

同步脚本按文件白名单比较当前仓库与本机 Antigravity 插件目录、Codex `gemini-web-studio-local` 市场的缓存。Codex 默认目标为缓存父目录下与 `plugin.json` 版本一致的子目录，本版为 `1.5.0`。目录缺失时，dry-run 将其中的文件标为待新增。需要明确同步到一个现有 Codex 安装目录时，传 `--codex-dir <path>`。

`--dry-run` 输出文件计划，`--apply` 显式应用增量。已有 Antigravity `mcp_config.json` 默认保留，缺失时建立，显式传 `--overwrite-mcp-config` 可覆盖。脚本拒绝链接和 junction 重定向，保护 `storage.config.json` 与 `skills/zhixia-local-docs/`。

---

## 安全与合规提示
- 本插件仅作为本地辅助交互桥接工具，**保持严格单线程、低频使用**，未内置并发刷量或自动绕过验证功能；使用网页端请遵守对应服务条款并控制请求频率。

## License

[MIT](LICENSE)
