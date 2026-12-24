# @hi-harness/client-sdk

`hh plugin create @example/hello-harness` 在当前目录新建 `hello-harness/`。也可省略 npm 作用域。目录名和插件 ID 相同，支持小写字母开头、最多 64 位的小写字母、数字和连字符。路径已存在时拒绝写入。生成的扩展包含可配置的问候语、双语设置页和测试，无需安装依赖或连接 Runtime。

```sh
cd hello-harness
npm test
hh plugin validate .
npm pack
hh plugin validate example-hello-harness-0.1.0.tgz
```

修改 `ui/index.js` 后运行 `npm run build` 重算 UI 文件摘要，再验证和打包。修改版本时同步更新 `package.json` 和 `index.js`。

`hh plugin list` 列出当前助手的插件实例。`hh plugin info <id>` 显示身份、授权、兼容性和诊断等信息。`hh plugin disable <id>` 和 `hh plugin enable <id>` 按清单 ID 停用和启用插件。四个命令使用 `HH_URL`、`HH_API_TOKEN` 和可选的 `HH_AGENT_ID`，输出不包含插件配置。

`hh plugin validate [directory|file.tgz]` 在 CLI 所在机器上离线检查编译目录或 npm 压缩包。省略路径时检查当前目录，无需 Gateway 凭据。成功输出 JSON，失败返回非零退出码。详见[插件开发指南](../../docs/zh/developers/plugin.md)。

`createIngestionClient` 支持本机 Gateway 连接参数，也可使用桌面宿主已有的请求通道，在当前账号和 PA 范围内查询活动记录及投递状态。
`backgroundBudget()` 与 `saveBackgroundBudget({limit?, timezone?})` 读取/修改当前账号后台预算；快照包含全部助理的本周期来源用量，与 `modelUsage` 历史查询独立。

`createChatClient().send` 的可选 displayText 用于简短消息展示，text 保留完整模型输入。

需要确认发送、无需刷新会话的客户端可调用 `send(id, text, clientMessageId, { response: 'receipt', displayText })`。它复用同一个发送接口，返回持久消息 ID 和已有的追加交付状态。不传该选项时返回聊天快照。结果未知时保留原消息 ID，客户端不自动重发。

浏览器通过 `get(id, limit, { paged: true })` 与 `watch(..., { paged: true })` 按窗口读取会话。旧页沿用服务端返回的消息序号或原生游标。混合旁聊也可通过 `source: "conversation" | "native"` 单独读取会话记录或原生助手回复。只展示聊天的客户端可设置 `includeEvents: false`，此时初次读取及订阅刷新的 `events` 均返回空数组。

`createChatClient(...).pets()` 读取版本化的可用 Pet 目录；应用本机选择属于桌面原生桥，不是账号 API。

`respondUserInput(conversationId,runId,requestId,answers)` 回答或跳过原生提问，返回 ChatSnapshot；不发送普通聊天、不自动重试。交付状态以 userInputReply.receipt 为准。

TS 客户端类型化调用、错误转换、重连和游标同步。

`createChatClient(transport).steer(conversationId, runId, text, clientMessageId)` 返回 ChatSnapshot；读取对应消息的 steering.receipt，不将 HTTP 200 当成当前执行已消费。clientMessageId 固定一次提交的身份，不自动重发；message.updated 触发当前会话刷新。协议见 [桌面 API](../../docs/api/gateway-conversations-mvp.md)。

已实现 `createGatewayClient({baseUrl, token, agentId?})`：me/agents/createAgent/main 及类型化主聊请求、结构化错误、WS 首帧认证、事件消费游标、重连退避与游标过期后的快照恢复。回调应用事件成功后才前移游标；认证失败停止重连。客户端复制配置并固定身份，HTTP 自动带 X-Agent-Id，WS auth 带 agentId；省略时使用 default。换账号/Agent 必须新建 client 并丢弃旧 cursor。凭据和连接状态由调用方保管，不写浏览器存储。

`connect({onEvent,onState,onError?,cursor?,reconnect?})` 返回 close/ping/cursor。没有实现离线命令数据库或原生移动 SDK。协议见 [联调文档](../../docs/api/gateway-conversations-mvp.md)。

`createSyncConnection(transport, options)` 共用浏览器和原生桥的重连状态机。onEvent 支持异步应用，断线时先排空已接收事件，处理失败不跳过游标；过期游标重新取快照，认证失败停止重连，close 后旧连接回调不能推进状态。webSocketTransport 提供标准 WebSocket 适配，原生 Transport 自行持有凭据并发送认证帧。

开发服务重启期间，握手失败的 error 与 close 共用一次重连调度；兼容只发 error 的 WebSocket 实现，保留原游标补读，不重发业务请求。显式 close、reconnect=false 和认证失败仍停止重连。 收到协议错误后丢弃同一连接中排在错误之后的事件；可恢复错误从已提交游标继续，游标过期从新快照恢复。

通过包公开入口引用；新增共享类型先判断是否属于 contracts，模块内部类型留在本包。

createChatClient({ request }) 已提供 Profile 查询、主聊创建/读取/发送、审批/停止和 Goal 列表的产品 API 调用。Transport 由原生桥或开发代理提供，不把本机服务 token 放进浏览器。客户端不直接导入 Harness SDK；服务未知状态不自动重发。

`agents()` / `createAgent(name, clientAgentId)` / `renameAgent(agentId, name)` 供桌面管理当前账号的 PA，使用同一可信 Transport；创建和改名返回 AgentView，创建由服务绑定唯一主聊，改名保留原绑定。注册登录的凭据响应由桌面原生桥/开发代理直接处理，ChatClient 不接收或保存登录 Token。

`mainConversation()` 通过 GET /v1/chat/conversations/main 读取主聊元数据及持久的 runtimeProfileId；不存在时创建主聊记录，读取不会切换 Runtime 或打开底层 Session。`main(profileId)` 打开指定 Runtime 的主聊。

`goalConversationInfo(goalId)` 通过 GET /v1/goals/:id/conversation 读取或创建目标会话元数据，返回已选配置或最后实际执行所用配置；未使用过的目标保持未选择。`goalConversation(goalId, profileId)` 打开该目标的指定 Runtime，保留业务历史。

`reconcile(conversationId)` 请求核对同一次未知执行，返回当前 ChatSnapshot；调用成功不代表执行已完成，应继续通过 watch 查看结果。没有未知执行时返回冲突，不自动重发消息。

`goals()` 返回与统一 goals_list 一致的 GoalSummary 分页；详情由 goals_get / GET /v1/goals/:id 提供。

桌面 ChatSnapshot API 位于 /v1/chat/conversations，原队列 /v1/conversations 协议保留；它们访问相同主聊。ChatTransport 负责可信 token 与 X-Agent-Id，createGatewayClient 已内置作用域头和 WS 认证。

ChatTransport 可提供 connect；`client.watch(conversationId, {cursor?,limit?,onSnapshot,onState,onError})` 返回 refresh/close。传入初始 ChatSnapshot.cursor 后，WS 从该水位补齐，快照之后没有变化就不再 GET；没有游标或游标过期时重新对齐投影。支持完整 change 和轻量 invalidate 通知，只在当前会话变化时合并刷新；消息、Turn、Run、审批仍由服务端统一投影。空闲不定时 GET，读取失败退避重试，不重发业务命令。`client.close()` 清理全部订阅和重试，忽略迟到响应；切换账号/Agent 必须销毁旧 client、快照及游标，并使用新的可信 Transport。WS 服务端空闲检查只读取轻量持久游标。 显式调用订阅的 `refresh()` 会丢弃尚未返回的旧投影，并在同一同步连接上读取新投影，供会话切换执行器或模型后使用。`limit` 是每次读取时取值的函数，决定快照包含的最近消息条数（默认 200）；桌面滚到顶部且 `hasEarlier` 时加大 200 后 `refresh()`，并保持滚动位置。

ChatClient 提供 pluginCatalog/plugins/configurePlugin/setPluginEnabled/pluginUi/pluginRequest，复用已有身份 Transport。对已选中的 npm 插件和试装，调用 `configurePlugin(id, config, installationId)` 和 `setPluginEnabled(id, enabled, installationId)` 时传回原列表项的实例 ID。pluginRequest 仅接受字面量相对路由，UI 不接收凭据；操作失败不自动重试。

`setGoalState(goalId, state, expectedRevision)` 直接暂停、恢复或结束关注，返回已保存的 Goal；使用版本校验，不自动重试。

`editGoal(goalId, {title, description, rules}, expectedRevision)` 一次保存完整目标表单。冲突保留草稿，成功返回的 `notificationUnconfirmed` 仅表示相应会话尚未确认收到变更。

`goals(cursor?)` 支持完整分页；`followGoal({title, description, rules})` 经 POST /v1/goals 创建持续关注目标。所有权、ongoing 类型和主聊归属由宿主绑定；调用本身不启动模型或执行，未知结果不自动重试。

respondApproval 支持 allow-always，仅用于支持长期授权的 Computer Use 应用访问请求。computerUseApps / revokeComputerUseApp 读取、撤销当前身份的已保存授权；不提供直接新增授权的接口，不自动重试。
通过相同可信 Transport 访问，客户端不持有渠道 Token、不自动重发开始跟进操作。同次失败重试复用原值，重新开始生成新值。

chat.send 的可选第四参数 displayText 用于界面投影；text 始终携带完整执行输入。

`profiles(kind?)` 读取执行器连接状态，传入类型时只查询该类执行器。

`devicePermission(profileId)` 读取当前绑定的设备和权限。用户选择后，`setDevicePermission(profileId, {deviceId, mode})` 提交此次变更并返回服务确认的权限。

`models(profileId)` 读取 Harness 模型目录。`selectRuntime(conversationId,{profileId,model?,permission?})` 选择执行器和模型，`model: null` 重置模型。Codex Profile 接受会话权限 `ask`、`auto`、`full`，切回时恢复当前 PA 在该 Profile 上的选择，`permission: null` 恢复默认权限。返回快照的 model 是安全引用，不含厂商连接或密钥。

modelConfigurations / saveModelConfiguration / deleteModelConfiguration 管理当前 PA 的自定义模型；modelProviders / providerModels 返回可信安装的账号模型来源。保存支持 apiKey 省略保留、null 移除，读取只返回 hasApiKey。discoverGptModels 和 importGptModels 支持传入新密钥或已保存的 OpenAI 配置 ID，按勾选结果批量新增模型。

宠物目录和删除使用 pets/deletePet，沿当前账号发送请求。桌面宿主通过二进制 ZIP 入口预检、导入和导出。

不自动重试。卡片回复的完整交付回执仍在对应用户消息中，HTTP 成功不表示 Runtime 已消费回答。

`schedules(cursor?, goalId?)` 按一次性、重复、暂停、历史的顺序分页读取计划，每组内按创建时间倒序。继续翻页时原样传回 nextCursor。goalId 按创建该计划的 Goal 筛选，不解析指令正文中的名称或会话标识。

引用随服务端 ChatSnapshot 恢复，不自动补发失败请求。

`updateGoalRule(goalId, number, text, expectedRevision)` 保存单条 Goal 规则；序号从 1 开始，版本取自开始编辑时的 Goal，失败不自动重发。

`deleteGoalRule(goalId, number, expectedRevision)` 删除单条规则，沿用相同版本校验。

addGoalRule、createTask、updateTask、deleteTask 沿桌面专用路由保存并通知相关会话；结果的 notificationWarnings 与写入失败分开。createTask 必须显式提供 worker（human 或 agent），省略会被工具入口拒绝，不再默认 agent；updateTask 未传 worker 时保留原值。tasks 支持 cursor，目标管理页展示时读取首屏，按需续页。

`humanTasks(cursor?, state?)` 按页读取用户待办，可指定五种 Task 状态。分页时沿用同一个状态筛选。

decisionSettings、decisionProviders、saveDecisionSettings 和 testDecisionSettings 管理当前 PA 的事件判断配置，沿用可信 Transport。

侧栏按需调用 `sidechats({limit, before})` 翻页读取未归档旁聊，`nextCursor` 是下一页的锚点；`sidechats({limit: 1, onlyId})` 读取指定旁聊。

sidechats() / manageSidechats(command) 读取及管理 hi harness 旁聊、逻辑文件夹和归档状态。createHistoryDraft 先保存 hi harness 草稿，首轮再绑定原生会话。旧 codexWorkspace、historySessions 和 openHistorySession 产品接口已移除。见 [旁聊 API](../../docs/api/sidechats.md)。

`createMemoryClient(transport)` 提供独立的 upsert/recall/get/remove/status，复用 ChatTransport 的可信账号与 Agent，不自动重试写入或删除。它不调用聊天、采集资料或注入 Prompt。写入使用稳定 operationId 与 expectedRevision；202 只表示接收，get/status 提供各通道索引状态。接口见 [Memory Store](../../docs/api/memory-store.md)。

Memory 客户端提供 upsert/get/recall/remove/status 以及 list/graph/conflicts。共用可信 ChatTransport，不复制认证，不自动重试写入。接入顺序见 [Memory 接入指南](../../docs/api/memory-store-integration.md)。

`createMemoryClient(transport).maintain()` 发起图谱整理并立即返回；`maintenance()` 读取最近一次整理的状态。不自动重试。
桌面端和 Web 的 Markdown 渲染器共用 `numberFootnoteIdentifiers`，将脚注标识按文档内的出现顺序编号，避免重复引用生成的锚点与用户标签冲突。

`previewMessageFile(conversationId, messageId, offset)` 按助手消息和可见 Markdown 中链接起点的 UTF-16 偏移量读取文件预览。旁聊先用 `stripSidechatSystemText` 去除系统上下文。

`previewArtifact(conversationId, artifactId)` 通过当前账号连接读取产物预览。卡片元数据来自 ChatSnapshot.artifacts，沿既有会话同步刷新；客户端不把路径作为预览请求参数。

send 的可选第七参数 eventReference 保存事件引用；event(id) 读取当前账号和 PA 下的原事件。

`createChatClient().eventRequest(eventId, batchId?)` 读取判断请求原文；batchId 固定某次判断，缺省沿用事件最新判断。

`uploadDiagnostics` 提交后台反馈任务；`diagnosticUploadStatus` 读取当前账号与 Agent 的最近上传及进度。沿用可信 Transport，不自动重试提交，接口不返回签名 URL 或本机文件路径。

pendingConfirmations 分页读取 agent 待确认任务；confirmTask 提交版本绑定的答复并返回接续投递状态。答复已保存但 pending 不等于保存失败，不要求用户重新决定。

`humanTasks` 用于事项任务栏的本人任务，`pendingConfirmations` 保留 Agent 的待确认责任；`setTaskState(taskId, state, expectedRevision)` 持久化开始、完成、关闭及重开，保留归属和通知告警。待确认仍只通过 confirmTask 接续。

`agentTasks(cursor?)` 使用既有 GET /v1/tasks 的 worker=agent 过滤，提供当前作用域的分页 Agent 事项；任务状态不代表执行器运行状态。

`allTasks(cursor?, limit?, filter?, group?)` 分页读取当前可信作用域与主体的 Task，复用 GET /v1/tasks。供事项的负责人筛选与状态分组使用，包含独立及 Goal 任务；不改变 worker 或触发执行。按状态分组取页时，每行的 groupCount 是同一筛选条件下、同一归属分组的完整计数。

MemoryEntry.sources 的可选 sourceConversation 使用 @hi-harness/contracts 的来源会话类型，保留群聊/私聊、名称、app/连接、会话和消息/话题定位。它与来源的 hi harness conversationId 分开；旧条目可以缺失，不在客户端猜测补全。

`createChatClient().modelUsage({ startDate, endDate, utcOffsetMinutes })` 读取当前认证账号和 Agent 的用量聚合，保留缺失计数和覆盖数，不自动重试请求。

`listDebugTraces()` 读取 `/v1/debug/traces` 的本地调试快照，返回 unknown，由桌面按观测数据类型解释；SDK 不依赖 observability。

MemoryEntry.importance 返回 value（用户关联与后续价值等权换算为 0–100）、relevance 和 usefulness（各 0–40）、reason。未评分的旧记录/手工记录可缺失；更新后评分由生成端维护，不允许客户端在编辑正文时伪造评分。

goalTaskVersions() 查询当前主体的目标、待办集合版本。goals、tasks 等分页结果可带 version；旧服务缺省此字段时，客户端可直接读取当前页。

taskCounts() 通过 GET /v1/tasks/counts 按当前主体可见范围返回 worker、state 和 count；未出现的组合计数为零。页面只在需要总数时调用，不需要读取所有分页。

task(taskId) 通过 GET /v1/tasks/:taskId 读取单条可见任务及其 revision；任务不可见或不存在时均返回 404。查询始终采用已认证的当前主体范围。

`modelUsage(query)` 转发可选 source=user/background/unknown，保持原日期和账号隔离。

技能客户端用 `syncSkills(sourceId)` 同步发行提供的来源，读取和删除时使用列表中的 `source` 与安装名。

`hh install <package>[@version]` 调用 `chat.installPlugin(spec, allow?)`。主聊直接提交安装命令使用 `installPluginFromChat(conversationId, text, clientMessageId)`。两个入口均不自动重试。权限和包格式见[插件指南](../../docs/zh/developers/plugin.md)。

`chat.reapprovePlugin(id, installationId, permissions)` 重新授权当前安装实例。传入插件列表返回的 `installationId` 和完整的 `details.revoked`。桌面操作发生 409 冲突后刷新列表重新确认，禁止自动重放。

`hh uninstall <target> [--id|--package] [--purge]` 调用 `chat.uninstallPlugin(target, { by, purge })`。包名与另一插件的 ID 重名时须显式指定目标。卸载回执中的 `data` 为 `retained` 或 `purged`。

`hh update [package] [--check]` 调用 `chat.updatePlugins({ name, checkOnly, allow })`，输出逐包结果。主聊使用 `updatePluginsFromChat(conversationId, text, clientMessageId)`。省略包名时处理当前助手的全部 npm 插件，`--check` 只查询版本。

终端和主聊使用 `--allow=权限1,权限2` 显式授予单个包所需的权限。批量更新遇到新增权限会返回 `approval_required` 和 `requiredPermissions`。核对后按包重试。
