# OpenCode 手机桥接

## 它做什么

这个插件让 DeepSeek Harness（DSH）在电脑上扮演一台兼容的 **OpenCode V2 服务器**。官方 OpenCode Mobile 通过扫描插件生成的二维码完成一次性配对，随后用手机查看和操控 DSH 里的会话，也能处理 DSH 的权限审批和提问。

它不是把 DSH 的网页简单套壳：会话、模型调用和工具执行仍由本机 DSH 完成，插件只负责协议转换。开启手机通知后，通知标题和内容会经 OpenCode 官方通知中继与 Apple / Google 推送服务送达手机；完整会话不会上传到这些服务。配对二维码直接显示在 DSH 的插件详情页中；旧的独立配对页只保留为本机备用入口。

## 开始使用

1. 启用插件后，Host 默认监听 `0.0.0.0:4196`。
2. 在 DeepSeek Harness 中打开 **Plugins（插件）**，进入 **OpenCode 手机桥接** 的详情页。页面中的 **手机配对** 区域会显示二维码、配对状态、有效期倒计时、可复制的配对链接，以及刷新和断开按钮。
3. 手机和电脑需要在同一 Wi‑Fi，**或**你已在配置中填写一个手机可达的 `publicUrl`。
4. 在手机打开官方 OpenCode Mobile，扫描 DSH 页面里的二维码或粘贴配对链接。二维码内容是一次性配对码和可达地址，不含长期凭据。
5. 配对成功后，手机端会列出本机 DSH 的非空根会话。打开会话后可查看历史、发送文字或图片、实时看回答并点停止。

旧的独立配对页 `http://127.0.0.1:4196/` 仍可使用，但只允许从本机回环地址打开，且不会显示在 DSH 窗口内。

## 手机端能做什么

- 列出、搜索和打开 DSH 根会话。
- 读取最近历史，并向上翻页加载更早消息。
- 显示用户消息（含图片）、助手回答、思考过程、工具调用（含参数、运行状态、输出或错误）以及工具结果中的图片。
- 发送文字，或发送内联 PNG / JPEG / WebP / GIF 图片；支持 OpenCode Mobile 的“发送 / 排队”两种投递方式。
- 实时接收运行开始 / 结束、回答文本、思考内容和工具参数的增量更新。
- 停止正在运行的回合、重命名会话、切换 DSH 已提供的模型。
- 在指定目录下新建会话。
- 归档 / 取消归档会话、查看归档列表、分叉会话；压缩会话（需要 DSH 启用 `compaction` 服务）；删除未在当前 DSH 进程中打开的会话。
- 查看待发送队列，把排队消息改为立即转向或撤回；停止运行时会请求 DSH 恢复挂起的队列消息。
- 读取当前会话的 goal、列出并取消当前会话的后台 job、列出可用技能。
- 浏览电脑上的文件夹，用于选择新会话的起始目录。
- 上传文本、PDF 等文件，或发送内联附件。普通文件通过 DSH 的会话文件回执交给模型，历史消息显示文件名。
- 在当前会话的项目目录和额外授权目录内搜索和读取文件、浏览本机目录、按字节范围下载。支持授权目录内的 `file:///` 文件提及。
- 查询并运行 DSH 斜杠命令，切换可用的主 Agent 预设。命令列表取自同目录已打开的根会话。
- 查询同目录已打开根会话的 Bash 和 PowerShell 任务，分页读取输出、停止任务、将当前会话可分离的前台任务移到后台。
- 显示 DSH 提供的推理档位，切换后可从会话读取所选档位。iOS 可通过 `/api/config` 获取默认模型。
- 处理 DSH 的权限审批和 `ask_user_question` 提问。
- 在回合完成、失败或中断时接收 OpenCode Mobile 原生通知；可在会话菜单开启 Always Notify。
- 在手机端的 **Settings → Developer → Server Details** 查看 DSH 的 MCP 服务器状态与已保存的 Accounts；支持 MCP 重连、OAuth 登录和 OAuth 断开。
- 将会话导出为 Markdown 或 JSON。

### 附件和文件访问

在插件配置中设置 `fileRoots`，例如 `fileRoots: ['D:/Projects/example']`。默认空列表表示不额外授权。直接文件读取按请求中的 `location[directory]` 校验：仅当某个未归档根会话已关联 DSH 工作区，且其会话目录位于该工作区内时，才自动允许读取该会话目录。自动授权不取决于手机最近打开的会话。盘符根目录和用户主目录不会自动开放。手机新建会话、选择文件夹或传入目录参数均不会授予权限。请仅加入允许所有已配对设备读取的项目目录。此选项只约束桥接的直接文件读取，DSH 工具仍使用自身的权限机制。

- 搜索限制为 8 层、扫描 10000 项、最多返回 500 项。默认同时返回文件和目录，目录以 `/` 结尾。`type=file` 只返回文件，仍会搜索子目录。跳过点开头的文件或目录、符号链接、目录联接、`node_modules` 和 `vendor`。机器路径前缀仅用作本机路径标签。
- 单次读取或上传上限 64 MiB。支持单个 HTTP Range。临时文件写入本次进程的独立目录，最多保留 32 项，运行期间一小时后清理。进程异常退出可能留下临时文件。
- 每条消息最多 16 个附件或引用，普通文件合计上限 64 MiB。JSON 请求体另受 64 MiB 限制，内联 Base64 会占用额外空间。

## 审批与提问

桥接在 Host 侧优先接管 DSH 的 `approval/request` 和 `user-questions/request` 两个 waterfall。只有同时满足以下条件时才交给手机：

- 请求属于根会话，而不是子代理；
- 至少有一个手机 App 保持着 `/api/event` 的 SSE 实时连接。

不满足条件时，请求直接交给 DSH 桌面端。手机在线期间由手机接管的那次请求不会同时出现在桌面端；如果手机中途断开 SSE，所有尚未处理的请求会自动交还 DSH 桌面端。手机只是配对过、但 App 在后台或 SSE 已断开，不算在线。

**权限审批。** 手机通过 `GET /api/permission/request` 获取待处理请求，通过 `POST /api/session/<sid>/permission/<id>/reply` 回复。桥接把 DSH 的工具名映射为 `action`，把本地化后的审批理由放在 `resources`，并在能定位到来源时附带 assistant 消息和工具调用 id。`once` 和 `always` 都映射为 DSH 的 `allowed-once`，`reject` 映射为 `rejected`。桥接不提供可持久保存的授权范围，因此手机端不会显示 “Always Allow”。新请求还会通过 `permission.asked` / `permission.replied` SSE 事件通知手机。

**问答。** `ask_user_question` 的每个问题会变成一个表单字段：单选用 `string`，多选用 `multiselect`，并允许自定义答案。桥接会去掉选项末尾的 `(Recommended)` / `（推荐）` 后缀，同时在 `description` 中保留问题正文。手机通过 `GET /api/form` 获取表单，通过 `POST /api/session/<sid>/form/<id>/reply` 提交 `{answer: {key: value}}`。桥接再把答案映射回 DSH 的 `{answers: [{id, selected, custom?}]}`。表单状态可通过 `GET /api/session/<sid>/form/<id>` 读取；`DELETE` 取消表单会让问题按未选择处理。相关 SSE 事件为 `form.created` / `form.replied` / `form.cancelled`。

## 图片

**从电脑到手机。** DSH 会话中用户消息里的图片会被转换成 OpenCode Mobile 的 `files` 数据（包含 MIME、base64、名称和尺寸）。工具结果里的图片会被转换成工具状态的 `content` 项 `{type: 'file', uri: 'data:image/...;base64,...'}`。真实 DSH 的 `read_image` 工具结果已经按此路径验证。

**从手机到电脑。** 图片使用内联 `data:image/png|jpeg|jpg|webp|gif;base64,...`。桥接把它转换成 DSH 内容块 `{type: 'image', mediaType, data, name?}`。可以只发图片，也可以图文一起发送；请求体上限为 64 MB。

图片要让模型真正理解，所选的 DSH 模型需要支持图片输入；插件会把模型能力通过 `/api/model` 提供给手机，模型是否可用由 DSH 配置决定。

## 手机通知

桥接实现了 OpenCode Mobile 当前使用的回合结束通知协议（服务端对应 `opencode-mobile-notifications` 插件），对根会话的完成、失败和中断发送通知。

- 手机开启通知权限后，App 会向 OpenCode 官方通知中继注册 APNs / FCM 设备令牌，获得有效期最长 30 天的 `/v2/notify/...` 回调地址。从手机发送消息时，该地址放在 `metadata.notification.callbackURL` 中。
- 桥接按会话保存最近一次的回调地址，在回合结束时向该地址发送一次通知。通知标题取会话标题（缺失时用 `OpenCode`），正文是固定的 `Finished.`、`Stopped before finishing.` 或 `Stopped because of an error.`。
- **Always Notify** 对应会话 metadata 中的 `notification: { always: true, callbackURL }`。开启后，即使回合由电脑端发起，只要该会话有新消息并在之后结束，也会向保存的手机回调推送。桥接在 `GET /api/session`、`GET /api/session/<id>` 的 `metadata` 中返回该状态，并通过 `PATCH /api/session/<id>` 接收 App 的更新。
- 加密配对：App 只在连接包含 HTTPS 地址时调用 `POST /api/rpc/mobile-notifications/pair`，传入回调地址、随机 `ref` 和 P-256 公钥。桥接返回自己的公钥，双方以 ECDH + HKDF-SHA256 派生 32 字节密钥；通知以 AES-256-GCM 加密后再 POST 给回调地址。设备令牌从不出现在通知服务器或本插件中。
- 仅 HTTP 连接无法完成加密密钥交换，桥接退化为向回调地址发送 `{}`，由中继发送通用的 “OpenCode / New activity” 提醒。回调地址只接受 `https://opencode-notify-relay.anomalyco.workers.dev` 上的 `/v2/notify/<token>`，其他地址和畸形路径会被拒绝。
- `/api/plugin` 会把 `opencode-notify-callback` 报告为 active，因此 App 的 **Settings → Notifications** 页面会将 Notify Plugin 显示为已安装。
- 投递遇到网络错误或 5xx 时最多重试三次；404 / 410 会删除该回调绑定。所有绑定、待发送回调、Always Notify 与会话输入标记都只保存在内存中，重启后会丢失；手机会在后续发送或重新校验时再次注册通知密钥，Always Notify 需要重新开启。
- 当前不发送权限审批或提问的独立推送，也不实现自定义 `notify_phone` 工具；这些不属于当前 App 使用的回合结束通知协议。

## 服务器详情

手机的 **Settings → Developer → Server Details** 页面并发请求 `GET /api/mcp`、`GET /api/skill` 和 `GET /api/integration`，分别填充 MCP Servers、Skills 和 Accounts。Skills 直接来自 DSH 的 `skills` 服务；MCP 和 Accounts 由桥接从 DSH 服务映射。

- MCP：读取 `ctx.get('mcpManager').list()`，跳过 `configured === false` 的残留清理记录，返回 `{ name, status: { status, error? }, integrationID? }`。状态映射为 `connected` → `connected`；`connecting` / `reconnecting` → `pending`；`waiting-credentials` / `waiting-authorization` → `needs_auth`；`disabled` / `closed` → `disabled`；`failed` → `failed` 并附带 `lastError` 或清理错误。处于 `waiting-authorization` 的服务附带 `integrationID: mcp:<name>`。
- MCP 操作：`POST /api/experimental/mcp/<name>/connect` 调用 `mcpManager.restart()`；`disconnect` 调用 `mcpManager.signOut()`（仅对配置了 OAuth 的服务有效）。被 DSH 设为 disabled 的服务无法从手机启用，缺少凭据的服务需要先在 DSH 设置里补全凭据。
- OAuth 登录：桥接实现了 `/api/integration/<id>` 的 HTTP 方法列表、`POST /api/integration/<id>/connect/oauth` 启动、`GET .../connect/oauth/<attemptID>` 状态查询和 `DELETE` 取消，分别调用 `mcpManager.startAuthorization`、`list` 和 `cancelAuthorization`。App 用这些接口在系统浏览器打开授权地址，完成后调用 connect 重连；需要人工输入 `code` 的模式不支持。
- Accounts：`GET /api/integration` 由 `credentials.listRecords()`（`grant` 映射为 `oauth`，`api-key` 映射为 `key`）、`deepseekAccount.getState()`、`llm.listConfigurableProviders()` 中声明的 `nativeAuth.env` 环境变量经 `credentials.describe(ref)` 检查后的结果，以及默认的 `DEEPSEEK_API_KEY` 生成。provider 显示名来自 `llm.listProviders()` 和 `listConfigurableProviders()`。
- 限制：Accounts 仅能展示 DSH 能枚举的凭据；自定义 provider 若只通过未声明的环境变量提供密钥，可能不会出现。`type: 'env'` 的连接会在 App 中显示为 Environment。Accounts 中出现记录只代表凭据已保存，不代表模型调用一定可用。

## 会话导出

`GET /api/experimental/session/<id>/export` 返回 `{ data: { info, messages } }`。`info` 来自会话详情（`id`、`title`、`time`、`location` 等，并尽量补充 `time.created`）；`messages` 按从旧到新排列，从当前会话历史映射而来：

- 用户消息保留文本、时间和图片字段。
- 助手消息保留 `text`、`reasoning` 和 `tool` 内容块；工具状态中的 `running` 转为 App Markdown 生成器识别的 `streaming`，`completed` / `error` 保持不变。
- 导出前会移除会话 metadata 中通知配置的 `callbackURL`，避免导出文件包含通知能力地址。

手机 App 收到响应后，在本地把 JSON 转为文件：Markdown 由 App 的 `SessionExport` 根据 `messages` 生成，包含用户消息、助手文本、工具调用及其输出，不包含思考过程；JSON 则直接格式化传输对象 `data`（`info` + `messages`）。文件交给系统分享面板保存或发送。JSON 结构按 OpenCode `SessionTransfer` 的形状构造，但字段来自 DSH 映射，不保证可被上游 `opencode import` 无损导入。包含大量图片或工具输出的会话可能产生较大的导出文件。

## 手机端暂不能做什么

- 在手机上移动或撤销 / 重做会话。
- 不直接启动新 Shell。DSH 任务注册接口本身不执行工具审批和沙箱检查，直接启动及没有可分离任务时的后台操作返回 501。
- 不支持 Agent / Skill 提及、运行中排队执行斜杠命令、跨机器文件访问。文件能否解析取决于 DSH 和模型。
- 把已经转向的消息改回排队；或在后台 job 列表中查看子会话的任务。
- 删除当前 DSH 进程中已经打开（live）的会话；DSH 会以写句柄占用拒绝，需要重启 DSH 后、在打开之前删除。当前 profile 未启用 `compaction` 服务时，压缩返回 501。
- 获得永久授权。审批只能“允许一次”或“拒绝”，不会产生 “Always Allow”。
- 在手机不在线时接收审批或提问。此时请求由 DSH 桌面端处理；如果手机中途断线，尚未处理的请求也会交还桌面端。
- 语音通话、MCP 应用。
- 不能从手机启用被 DSH 设为 disabled 的 MCP 服务，也不能断开非 OAuth 的 MCP 服务；需要 `code` 的人工 OAuth 模式不支持。
- 审批和提问没有单独的推送通知；通知只覆盖回合完成、失败或中断。
- 通知密钥绑定、待发送回调和 Always Notify 状态不持久化；重启 DSH 或重载插件后需要重新开启 Always Notify。
- 在 DeepSeek Harness 重启后保持登录。凭据只保存在内存，重启后请重新扫码。

## 配置

- `host`（默认 `0.0.0.0`）：监听地址。设为 `127.0.0.1` 后手机无法直接连接，只适合你自己把端口转发到公网。
- `port`（默认 `4196`）：监听端口。若被占用，启用插件会失败并显示原因；修改端口后重新启用。
- `publicUrl`（默认空）：手机可达的入口 origin，例如一个 HTTPS 反向代理或隧道。填写后，二维码会优先使用它。
- `tokenTtlHours`（默认 `720`）：配对后 token 的有效小时数。
- `pairingTtlSeconds`（默认 `300`）：一次性配对码的有效秒数。

修改后可重新生成二维码。切换配置需要插件重新加载，旧的配对凭据会失效。

## 网络与安全

- 只有手机能访问到电脑的监听端口时，配对和扫码才有意义。Windows 首次监听非回环地址时可能弹出防火墙提示，需要允许“专用网络”；也可以手动放行所用端口。切勿在不受信任的公共 Wi‑Fi 上开放该端口。
- DSH 插件详情页里的配对区域调用 DSH 同源路由 `/opencode-mobile-bridge/pairing/new|status|revoke`。这些路由需要 DSH 登录态；`new` 和 `revoke` 的 POST 还要求自定义请求头 `X-Requested-With: dsh-opencode-mobile-bridge-ui`，降低其他站点跨站触发的风险。
- 旧的独立配对页 `/` 和 `/pairing/*` 只接受本机回环来源，并要求回环 `Host` 头、拒绝转发头；`/pairing/new` 和 `/pairing/revoke` 还要求自定义请求头 `X-Requested-With: dsh-opencode-mobile-bridge`。
- 配对采用“一次性短时配对码 → token”的方式。token 是手机后续 HTTP / SSE 请求的 Basic Auth 密码，用户名固定为 `opencode`。
- DSH 插件页的“断开所有手机”和旧配对页的对应按钮都会清除全部进程内 token、作废未使用配对码并关闭现有 SSE 连接；也可通过重启 DSH 达到同样效果。
- 默认是明文 HTTP。token 会以 Basic Auth 形式在局域网内传输；敏感环境请使用自己控制的 HTTPS 入口（`publicUrl`）。
- 使用反向代理或隧道时，代理必须保留原始 `Host`（或附带 `X-Forwarded-For`/`Forwarded`）；不要把 `Host` 改写成 `127.0.0.1` 并剥离转发头。更稳妥的是只代理 `/auth/connect/*` 和 `/api/*`，不要代理 `/` 与 `/pairing/*`。
- 手机端得到的是对 DSH 会话的读写能力，并能在手机在线时代你在 DSH 中批准权限。请像保护电脑一样保护已配对的手机和二维码。

## 常见问题

**DSH 插件详情页里没有二维码 / 提示没有手机可达的地址**
确认插件已启用且详情页是本插件的页面。若显示没有可达地址，电脑可能正在监听 `127.0.0.1`，或没有任何非回环 IPv4 地址；把 `host` 改为 `0.0.0.0` 并重新启用插件，或配置 `publicUrl`。也可以临时打开本机备用页 `http://127.0.0.1:4196/` 排查。

**手机扫码后连接超时**
确认电脑和手机在同一网络；确认手机输入的是二维码里的电脑局域网 IP 而不是 `127.0.0.1`；放行防火墙端口；检查电脑是否有多个虚拟网卡导致选错地址。

**配对成功但马上 401 / 重启 DSH 后打不开**
配对凭据只存在于当前 DSH 进程。重启后请在 DSH 插件详情页重新生成二维码并扫码。

**手机预览文件提示“服务器未接受此设备的密码”**
OpenCode Mobile 会把 401 和 403 都显示成这句话。若聊天正常，通常是文件读取返回了 403：确认文件位于已关联 DSH 工作区的未归档根会话目录内，其他目录需加入 `fileRoots`。重启或重载 DSH 后凭据会失效，需要重新扫码。

**手机收不到通知**
确认 App 已允许通知。普通回合需要在手机端发送消息启动；电脑端发起的回合要在会话菜单打开 **Always Notify**。只用 HTTP 局域网地址时只能收到通用提醒；使用 HTTPS 入口才能出现加密的标题和结果并可点击直达会话。重启或重载 DSH 后请重新扫码，并重新开启 Always Notify。

**Server Details 的 Accounts 不完整**
Accounts 只映射 DSH 凭据库中的记录、DeepSeek 登录状态和 DSH 已声明的 provider 环境变量。通过其他方式配置的自定义凭据可能不会显示。MCP 被设为 disabled 或缺少凭据时，仍需要在电脑端 DSH 设置中处理。

**会话导出失败**
确认插件已加载 0.4.0 且会话仍可打开；导出文件由 App 生成并通过系统分享面板保存。若导出的 Markdown / JSON 内容异常，请提供会话规模和出错提示。

**审批或提问没有出现在手机上**
确认手机 App 仍在实时连接桥接（保持 App 在前台，并尝试重新打开）。请求到达时若手机 SSE 不在线，DSH 会直接把它交给桌面端；如果手机中途断线，待处理请求也会转为桌面端，已转交的请求不会因为手机重新上线而恢复。

**手机发了图片但模型没理解**
确认当前选择的 DSH 模型支持图片输入。手机上的图片显示和“发送给模型后能否看懂”是两件事。

**提示不支持某个附件或提及**
请检查附件大小、临时文件是否过期、引用路径是否在当前项目或 fileRoots 内。Agent / Skill 提及暂不支持。

## 验证范围

### 离线测试

运行 npm test，依次执行以下测试。它们使用临时目录、模拟服务和回环 HTTP，不需要配对手机。

- mobile.test.mjs 验证鉴权、目录授权、附件、文件搜索与读取、命令、预设、任务和模型配置。
- push-unit.mjs 验证通知配对、密钥派生、加密内容、通用提醒、Always Notify、失败重试边界和过期回调处理。
- details-export-unit.mjs 验证 MCP 状态映射、Accounts 凭据映射、MCP 操作 / OAuth 轮询和会话导出响应。
- static-checks.mjs 检查配对页面脚本、资源引用、图标和配置格式。
- interaction-unit.mjs 验证审批、提问、断线回退和图片转换。
- management-unit.mjs 验证会话管理、消息队列、目标、任务和技能。

### 实际联调范围

独立 DSH 实例已验证文本附件读取、目录搜索、命令执行、预设切换、推理档位回读、PowerShell 输出分页、转后台和停止。此前 Android 真机已验证基础配对、图片显示、单选提问和一次性审批。0.3.1 在 iOS 27 真机上验证了 JS 与 Markdown 文件预览正常。0.4.0 在 iOS 27 真机上验证了通知接收、Server Details 显示以及 Markdown / JSON 会话导出正常；Android 上的对应功能仍需完整验证。

更多限制和未覆盖场景见[已知问题](../KNOWN_ISSUES.md)。

## 兼容性说明

目标客户端是 `anomalyco/opencode-mobile` 仓库当前公开版本（MIT）实现的 OpenCode V2 协议，包含 `/auth/connect/<code>`、Basic Auth、`/api/info`、`/api/session*`、`/api/event`、`/api/permission/*`、`/api/form`、`/api/mcp`、`/api/integration`、`/api/rpc/mobile-notifications/pair` 和 `/api/experimental/session/<id>/export` 等接口。OpenCode 协议仍在演进，本插件基于 DSH `0.4.0-rc.1` 的 Host API；升级 DSH 或 OpenCode Mobile 后如出现兼容问题需要更新插件。
