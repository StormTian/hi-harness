# @hi-harness/gateway

`POST /v1/plugins/install` 的 `reviewPermissions: true` 请求返回受限的审批或失败信息，不返回 npm 输出或插件异常。`POST /v1/plugins/uninstall` 接受 `{ target, by?, purge? }`，其中 `by` 可为 `id` 或 `package`。两个入口都要求插件管理和 Runtime 安装权限。

桌面针对 npm 插件和试装的配置保存、启停，以及安装、升级、回退、撤权、结束试装和卸载确认均附带 `installationId`。首次安装传 `null`，过期目标返回 HTTP 409。重新授权使用 `POST /v1/plugins/update` 的独立命令 `{ reapprove, installationId, permissions }`，仅对匹配的实例和完整撤权集合生效。

同一安装入口接受 `{ spec, rollback: true, reviewPermissions: true, allow? }` 回退历史版本，或 `{ trial, inspect?: true }` 检查与试装本地包。检查时不执行插件。试装请求体上限 12 MiB，文件解码后及解压后各限 8 MiB、512 项。卸载入口接受 `{ trialId }` 结束当前会话的桌面试装。`POST /v1/plugins/update` 接受 `{ revoke, permissions }` 撤销指定插件权限并停用。上述操作均复用安装授权。

`GET /v1/background-budget` 返回当前账号跨 Agent 的本机预算快照；`POST` 接受 `{limit?, timezone?}`（limit 为 1/2/5/10 亿或 null），不接受客户端指定主体。复用账号鉴权；原生工具专用凭据不可访问。配置校验和周期策略由后台预算服务负责，不受历史统计日期过滤影响。

成功登录或恢复已验证的桌面账号会话后，通知 Runtime Service 后台预热当前 PA 的技能目录。登录、会话响应和鉴权不等待预热。

`POST /v1/conversations/:id/artifacts` 在账号与 PA 鉴权后委托 Conversations 批量保存产物，返回 HTTP 200 和按顺序回填 id 的数组。沿用 JSON 128 KiB 上限、错误格式及请求排空；不接受原生工具专用凭据。字段和追加语义见[会话产物上报](../../docs/api/conversation-artifacts.md)。

`GET /v1/pets?petApiVersion=1` 和按版本/digest 定位的 Pet 素材接口使用普通账号鉴权，拒绝 Runtime extension 凭据；Pet 端口由 Runtime 合并发行目录与账号导入目录后注入。资源响应为 `no-store` / `nosniff`，不暴露模块或文件系统路径。

`POST /v1/chat/conversations/:id/user-input` 接受 `{runId,requestId,answers}`，answers 按题号映射到 `{answers:string[]}`。绑定原问题返回 ChatSnapshot，校验、去重和失效处理归 Conversations，复用账号认证、同步及路由日志。

唯一 NestJS HTTP/WS 入口，只绑定 loopback。核心 API 用 Controller/Guard/Filter，原生 WebSocket 由 WebSocketGateway + WsAdapter 提供；release Runtime/Goal/Event/Channel 路由作为同一 Nest 应用的中间件接入，共用认证、Origin、日志、RT 与 drain。

POST /v1/diagnostics/export 接受 from/to 时间范围，以当前账号和 Agent 导出诊断 ZIP（JSON 返回文件名、Base64、字节数和缺失项提示）。与渠道配置解耦，仅接受账号认证；不接受原生扩展凭据、客户端指定路径或作用域。超限返回 413，重复导出返回 409。筛选与容量约束见 @hi-harness/diagnostics。

GET /v1/diagnostics/upload 返回当前身份的上传能力和最近任务；POST 同路径接受 from/to，以 202 返回后台任务。沿用账号认证、Agent 隔离和标准错误，不接受原生扩展凭据。任务不随 HTTP 请求或页面关闭取消；进度由 GET 获取，界面只在任务运行期间继续查询。

`startGateway(options, dependencies)` 注入主聊队列、认证、Agent 目录、PA 插件和可选 services。无依赖时只提供健康检查。HTTP Bearer token 与 X-Agent-Id、WS auth 帧 token/agentId 经可信认证返回 tenant/account/Agent；WS 固定作用域，换身份需重连并重新获取快照。

`POST /v1/auth/session/reopen` 用已认证的账号和 PA 通知发行版原生窗口已重新打开；不执行重新登录，也不等待后台刷新完成。未接入该生命周期的发行忽略通知。

`/v1/conversations` 保留队列/202 MessageReceipt 协议；`/v1/chat/conversations` 返回桌面 ChatSnapshot，最终进入同一队列。Runtime profiles、Goal/Task/Progress、Event、渠道接口保留。原生扩展的 runtime-extension、runtime-tools/invoke、runtime-hook 可接受只绑定一个 Agent 的专用凭据；它不能访问桌面或账号 API。

GET /v1/chat/conversations/main 返回主聊元数据及已选 Runtime，POST 同路径打开指定 Runtime 的主聊；完整应用与独立采集服务共用这组桌面接口。

`POST /v1/chat/conversations/:id/messages?response=receipt` 与默认发送接口共用身份、请求体和交付语义，仅返回 `messageId` 和可选的 `steering`；省略该查询参数时返回 ChatSnapshot。

POST /v1/chat/conversations/:id/reconcile 请求核对该会话结果未知的执行并返回当前 ChatSnapshot；受理不代表结果已确定，最终状态沿已有同步更新。没有未知执行时返回 409，不创建新消息或执行。

POST /v1/chat/conversations/:id/steer 接受 runId/clientMessageId/text，沿可信身份调用会话服务及 Execution，返回含持久交付回执的 ChatSnapshot；原执行已结束或身份不匹配拒绝，不降级到 messages。该路由与现有聊天 API 共用认证、日志模板及同步。

GET /v1/goals/:id/conversation 校验目标归属后读取或创建会话元数据，返回已选或最后实际使用的 Runtime，不开启原生会话；POST 同路径打开指定 Runtime。两种部署共用目标归属校验与路由。

插件管理有独立授权；catalog 列出 PA/channel/runtime 注册元数据，PA 实例支持配置/启停和 namespaced HTTP。渠道通过 connections 控制生命周期，Runtime 原生安装由原生宿主管理。

功能路由的 HTTP 401 区分连接认证失败 `unauthenticated` 与来源授权失败 `unauthorized`；客户端按错误码提示检查连接配置或重新授权来源。

通过 @hi-harness/observability 记录 HTTP 结束/中断与 rtMs、WS 连接/认证/关闭/错误。记录身份和路由模板，不写 token、请求正文或查询串。HTTP/WS 有大小、Origin、心跳、慢消费者与关闭控制。WS 同步落库后的消息、Turn 和 run.updated 过程事件，不是独立业务执行通道。

WS 默认保留完整事件模式。桌面原生桥和开发代理在 auth 中指定 `mode: "invalidate"`，服务只发送持久游标及受影响的 conversationIds，避免传送 Agent 全部历史和 Run 明细；首次无游标时要求重读当前投影。两种模式共用认证复核、游标过期和补齐规则。

Controller 与功能中间件统一沿用入口生成的 requestId/traceId，响应 X-Request-Id 可关联业务上下文和访问日志。功能路由有独立模板表，保留外部 `/v1/chat` 前缀；新增功能路由须同步模板与日志验收。已识别接口的认证失败、参数错误和对象不存在仍使用该模板，未知路径使用 unmatched。

AccountController 提供本机注册、登录、退出与登录状态；注册使用 username 字段传递邮箱，可附带 displayName 和 agentName，先校验，再为新账号保存昵称及首个 PA 名称，随后启动会话恢复；POST /v1/auth/profile 修改当前账号的显示昵称，POST /v1/auth/password 验证旧密码并返回轮换后的登录凭据。两者均经过账号认证，正文不能指定目标账号；创建 Agent 时确保唯一主聊。POST /v1/agents/:agentId/name 通过 Identity 校验账号归属并持久改名，不改变已有会话绑定。认证入口使用 Identity 的持久会话，正文不能指定归属。见 [桌面账号与 PA](../../docs/api/desktop-accounts.md)。

[HTTP/WS 协议](../../docs/api/gateway-conversations-mvp.md) · [插件](../../docs/api/plugins-mvp.md) · [身份与日志](../../docs/api/logging-and-isolation.md)。云端登录、远程配对、TLS、跨机器服务尚未实现。

插件 UI 发现 `/v1/plugins/ui` 和版本化资源路由沿普通账号认证，独立于管理授权；仅当前 Agent 已启用项可下发资源，清单路径白名单、SHA-256 与 activationId 共同控制有效资源。协议见 [插件装载与 UI](../../docs/api/plugin-loading-ui.md)。

POST /v1/goals/:goalId/edit 接受 title、description、完整 rules 数组和 expectedRevision，一次保存进行中或已暂停的目标，空数组清空规则。冲突或目标已结束返回 409。保存成功后若 notificationUnconfirmed 非空，保留新版本并提示对应会话尚未确认收到变更。

POST /v1/goals/:goalId/state 接受 state（active/paused）和 expectedRevision，复用 goals_edit 的主体归属、版本及状态流转校验。直接暂停／恢复，不创建会话或调用模型；不存在返回 404，版本冲突和非法流转返回 409。暂停不终止在途执行。

POST /v1/goals 只接受 title、description、rules，复用绑定当前主体和主聊的 goals_create，直接保存 ongoing Goal，不调用模型或创建执行。拒绝客户端指定归属或类型；未知结果不得直接重试。

Computer Use 应用授权的列表与撤销接口在完整应用和独立功能服务中均经当前账号认证接入；不提供直接创建授权的 HTTP 接口。相关回归见[persistent-grants.integration.test.mjs](../../tests/policy/persistent-grants.integration.test.mjs)。
目标动态通过 GET /v1/goal-updates 查询，沿普通账号和 PA 鉴权。动态没有客户端写入接口。

`GET /v1/chat/conversations/:id/approvals?runId=…` 只返回当前身份在该会话、该执行中尚未处理的审批。向同一路径 POST 决定时可附带 `runId`，执行已变化时返回 409。

GET /v1/notifications 在账号与 PA 认证后，通过 Notifications 包从已提交的会话变化更新提醒投影，包含持久游标、运行／排队数和提醒候选；不发送通知、不审批或重试。桌面以同作用域 WS 变化刷新它，通知权限、静音和原生交付属于桌面宿主。

`GET /v1/runtime-profiles` 返回已授权执行器的连接状态，可用 `?kind=<runtimeKind>` 仅探测指定类型。
桌面主聊已选定执行器时，使用 `?view=main&profileId=<profileId>` 只读取该 Profile。`view=main` 对内置 Codex 默认连接只返回当前状态。

新建 Codex 项目旁聊时，`GET /v1/runtime-profiles/:profileId/sidechat-permission` 读取当前助手为该执行器保存的权限。空结果表示沿用原生配置。

`GET /v1/runtime-profiles/:profileId/models` 返回授权 Harness 的安全模型目录。`POST /v1/chat/conversations/:conversationId/runtime` 接受 `{profileId,model?:{id,provider?,configurationId?}|null}` 并返回 ChatSnapshot；拒绝端点、凭据及其他未知字段。切换受会话归属和待处理队列约束。

页面模型管理：GET/POST /v1/model-configurations、POST /v1/model-configurations/:id/delete（expectedRevision）、GET /v1/model-providers、GET /v1/model-providers/:id/models。配置归当前账号/PA/主体；客户端不能提交账号鉴权 Header。保存/删除使用 revision 防止覆盖并发修改，原生插件凭据不能访问这些页面接口。

Pet 目录支持账号级导入。POST /v1/pets/archive/inspect、/archive/import 接收最大 20 MiB 的 ZIP，/:id/delete 根据摘要删除，/archive/:id/export 返回 ZIP 字节。详见[二进制 ZIP 和预览传输](../../docs/development/pet-plugins.md#用户导入更新与导出)。

会话引用使用 `GET /v1/chat/references`、`POST /v1/chat/references/list` 和 `/prepare`，共用账号及 Agent 认证。prepare 只接受来源 ID 和会话 ID/URL 二选一，拒绝客户端覆盖身份。材料随人工消息 text 进入队列，displayText 仅控制气泡展示；重复投递同时核对两者。

`POST /v1/chat/references/projects` 读取支持项目分组的来源。首次请求携带来源和可选搜索词，返回每个项目的最近五条及各自游标。追加时同时传 `projectId` 和 `cursor`，只返回该项目的下一页。未分组使用 `projectId: null`。

GET /v1/chat/references/:referenceId 返回当前主体作用域内的引用快照正文，供发送前和历史消息的只读预览。消息 references 是独立展示元数据，与正文共同持久化和幂等核对。

`POST /v1/chat/conversations/:id/card-response` 接受 `{runId,callId,cardId,action,data}` 并返回 ChatSnapshot；action 为 submit / skip。边界验证共享 Schema，会话归属、卡片存在性和幂等由 Conversations 处理。它与原生 user-input 续接接口独立，使用现有认证、日志及同步。

`onHttpError(context, { method, route, status, error })` 在已认证请求完成且状态为 5xx 时通知发行层，核心 Controller、插件 HTTP 和功能中间件共享入口。一次请求仅通知一次，主动中断和普通 4xx 不通知；route 使用模板，不传递原始路径、查询串或正文。回调异常不影响 HTTP 响应，网关不依赖上报插件。

`GET /v1/schedules?goalId=...` 可按计划创建来源的 Goal 筛选，并保留当前主体隔离、全部状态与分页；不把指令正文当作绑定关系。

POST /v1/chat/conversations/:id/messages 和 steer 支持可选 quote；入口校验整条／选区结构，实际消息归属与资格由会话层检查。正文必须非空，即使携带引用也不例外，未知交付仍按原幂等语义核对。

POST /v1/goals/:goalId/rules 接受 number（从 1 开始）、text 和 expectedRevision，通过 goals_edit 替换单条规则；删除时以 remove: true 代替 text，二者不可同时提供；沿用主体归属、参数及版本校验，冲突返回 409，不创建模型执行。

`GET /v1/tasks` 按当前作用域分页读取 Task，支持可选 worker 与五种 state 筛选，包含目标内和会话内的事项。`POST /v1/tasks/:taskId/complete` 仅完成会话内 human Task，服务端从 Task 记录解析归属并校验 expectedRevision。

POST /v1/goals/:goalId/rules 新增时传 append: true、text、expectedRevision。POST /v1/goals/:goalId/tasks 接受 action=create/update/delete 及对应 tasks 工具参数（goalId 只取路径）；严格校验字段、作用域和版本。桌面成功结果可携带 notificationWarnings，表示保存成功但部分会话同步未确认，不应重放写入。

仅装配 tools 的旧 Gateway 仍可使用原有 state 接口；规则／任务页面写入要求 goalEdits 装配，避免保存成功却静默漏发通知。完整 Runtime 中 state 同样通过 goalEdits 同步状态。

判断设置使用 GET/POST /v1/decision-settings、GET /v1/decision-settings/providers 和 POST /v1/decision-settings/test，按当前认证账号/PA/主体隔离。test 只发送合成样例，不保存设置或创建事件；凭据不返回客户端。

GET /v1/chat/sidechats 与 POST /v1/chat/sidechats 使用既有账号/Agent 认证，写入通过 SidechatCommandSchema 校验。旧 codex-workspace、history-sessions/list 和 history-sessions/open 路由已移除；history-sessions/create 保留 hi harness 草稿创建。见 [旁聊 API](../../docs/api/sidechats.md)。

本地资源 Memory 使用 POST /v1/memories、POST /v1/memories/recall、GET /v1/memories/:id、POST /v1/memories/:id/delete 和 GET /v1/memory-store/status。仅在装配 memoryStore 时提供，共用账号/Agent 鉴权，不接受原生插件专用凭据。写入返回 202，删除返回墓碑版本；上限 128 KiB，错误返回安全的 code/message/requestId。现有 AGENT.md/USER.md 路由保持独立。见 [Memory Store](../../docs/api/memory-store.md)。

本地 Memory 增加只读 POST /v1/memories/list、/graph，以及 GET /v1/memories/:memoryId/conflicts，全部复用产品认证和 Agent 归属。详见 [Memory 接入指南](../../docs/api/memory-store-integration.md)。

`POST /v1/memory-store/maintenance` 发起一次 Memory 图谱整理并返回 202；`GET /v1/memory-store/maintenance` 返回最近一次的状态，`trigger` 区分手动请求和新事实入库后的每日自动整理。
`GET /v1/me/workspace` 按已认证的当前 Agent 返回其定义中的绝对 workspace，供本机原生附件桥保存及读取文件；不接受客户端指定目录或作用域。未配置 Agent 定义服务时明确不可用，不影响原有 `/v1/me` 身份接口。

`GET /v1/chat/conversations/:id/file-roots` 供桌面宿主核验目录。打开、定位、下载文件或添加到聊天时，从 `messageId`、`artifactId` 和 `runId` 中只传一个。执行详情使用 `runId`。服务端按来源检查归属，找不到可信目录时返回空列表。无参数请求仍返回会话目录。设备直连无权访问。

`POST /v1/chat/conversations/:id/preview-file` 供桌面预览助手回复中的文件。请求仅接受 `messageId` 与可见 Markdown 中链接起点的 UTF-16 偏移量 `offset`，沿用产物预览响应，拒绝设备直连和客户端自选路径。

`GET /v1/conversations/:id/artifacts` 读取会话产物，`GET /v1/conversations/:id/artifacts/:artifactId/preview` 读取受权预览；沿用账号/Agent 认证，不接受原生工具专用凭据。预览按 ID 解析保存记录，不接受客户端任意路径。

`GET /v1/events/:eventId/request?batchId=...` 可读取指定判断的原文。服务检查批次包含该事件且属于当前账号/Agent；没有匹配原文返回 null，缺省 batchId 读取最新判断。

GET /v1/chat/references/:referenceId 返回当前主体作用域内的引用快照正文，供发送前和历史消息的只读预览。消息 references 是独立展示元数据，与正文共同持久化和幂等核对。

POST /v1/tasks/:taskId/confirm 为认证用户的确认入口，接受 confirmationId、expectedRevision、decision（approve/revise）和 feedback；revise 必须有反馈。拒绝客户端传身份、旧方案和冲突答复；不提供模型工具入口。GET /v1/tasks 支持 state=awaiting_confirmation，保留 agent 归属。

`POST /v1/tasks/:taskId/state` 接受 state（open/in_progress/done/closed）和 expectedRevision，按认证身份查 Task 并绑定实际归属，Goal 变更通过已有用户编辑通知链路。待确认不能通过此接口放行；确认答复后原任务恢复 in_progress。

`GET /v1/model-usage?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD&utcOffsetMinutes=480` 在现有认证账号和 Agent 下只读查询模型用量，日期范围最多 366 天；不接收客户端用量写入。

`GET /v1/debug/traces` 调用可选 `debugTraces.list(context)`，沿用桌面账号认证及可信作用域，服务未装配返回 404，不接受原生扩展凭据。仅供本地 Runtime Trace 面板读取已结束 span 的内存快照，不提供导出或上报。

模型设置通过 `POST /v1/model-configurations/discover-gpt` 查询 OpenAI 模型 ID，通过 `POST /v1/model-configurations/import-gpt` 原子导入选中的模型。两者沿用模型设置的账号与 Agent 鉴权，支持输入 API Key 或引用当前用户已有的 OpenAI 配置。

POST /v1/pets/resolve 接受 PetReleaseReference（petId、releaseId UUID），仅账号认证可用；调用发行注入的 resolvePetArchive，复用 Pet 预检并核对包内 ID/版本，返回原始 ZIP 字节，不安装。未装配返回 not_implemented。

统一输出使用 /v1/outputs 下的渠道、设置、结果、领取和回执接口，复用账号 / Agent 鉴权。/v1/notifications 合入输出账本，新消息以账本决定可展示渠道。完整契约见 [统一输出](../../docs/architecture/runtime/output.md)。

桌面 Goal / Task 的读写可由 desktopGoals 独立装配；GET /v1/goals-tasks/version 返回已认证主体的两个不透明集合版本。列表使用自己的 version 与 nextCursor。旧工具宿主可沿用原端口。

GET /v1/tasks/:taskId 按认证范围读取单条 Task，未找到或无权查看返回 404。GET /v1/tasks/counts 继续返回分组计数。

模型用量查询支持可选 `&source=user|background|unknown`；非法值返回 400，不传保持全部来源。

桌面自动异常使用独立的账号接口 `/v1/diagnostics/reports`。GET 返回 `{available, scope, principalId}`，桌面核对采集时的账号与 PA 后 POST 已脱敏的 JSON，正文限 5 MiB。旧队列可以附带文件或通知的已有回执。持久接收后返回 HTTP 202 和 `{reportId}`；未注册后端 hook 时 GET 返回不可用，POST 返回 404。账号归属由网关建立，客户端不可覆盖。

技能路由按当前发行注册的来源 ID 校验读取、删除和同步请求。同步入口沿用 `POST /v1/skills/<来源 ID>-sync` 和桌面 `/v1/chat/skills/` 别名。无注册来源时仅接受内置和个人来源，内置技能只读。

本机桌面宿主持配置凭据读取登录方式时也能取得当前未登录空间的标识。邮箱认证提交 transferGuest 表示主动转入，网关重新核实设备凭据；匿名注册、其他账号会话及公网部署均不能凭空间标识认领本机数据。

`POST /v1/plugins/install` 要求账号认证、插件管理及 Runtime 安装权限。接收 `{spec, allow?}` 或主聊的 `{conversationId, clientMessageId, text}`。本机桌面可用独立设备凭据授权安装，目标账号和助手始终由会话认证确定。原生工具凭据不能安装代码。

桌面安装请求可加 `reviewPermissions: true`。需要新增权限时返回 `{state: "approval_required", version, requiredPermissions}`，确认后用精确版本和 `allow` 重试。普通安装请求继续通过 HTTP 403 报告缺少权限。更新确认使用 `POST /v1/plugins/update` 的 `{name, version, allow}`，保留插件的启停状态。两个入口都要求调用者原有的管理权限。

`POST /v1/plugins/update` 使用相同权限，接收 `{name?, checkOnly?, allow?}` 或相同格式的主聊请求。空对象更新当前助手的全部 npm 插件，`checkOnly: true` 只检查。主聊文本必须匹配更新命令。

`allow` 是具体权限字符串数组，只允许在安装或指定包的更新中使用。`--check` 和批量更新都不能授权。主聊的权限必须写入用户直接提交的命令，由 Runtime 再次解析。
