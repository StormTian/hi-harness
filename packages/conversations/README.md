# @hi-harness/conversations

`ContextPack.backgroundBudgetStage` 随已编译请求冻结。当前 Run 仅在追加回执明确 accepted 时更新提醒档位；拒绝不推进，未知交付和上下文压缩清除基线。新 Run 重新判断，冻结请求重试复用原提醒。

会话、消息、轮次、投递回执和同步游标按账号和 Agent 分行保存。划词进度从同一事务取得未结束轮次和同步游标，只查询该会话的活跃工作。主聊和 Goal 的聊天快照返回物理消息序号范围，历史读取可用 `beforeSeq` 在该会话的既有索引上向前翻页。过滤掉整页展示内容时仍可使用该范围继续。浏览器对 Codex 首屏和实时刷新使用原生 turn 分页，对 Pi 按当前分支窗口返回消息；纯原生历史续用源端游标，仅含本地消息时按本地序号翻页。混合历史的本地覆盖记录均已用尽且能确定原生分界时，也续用原生游标。如果两端均有尚未对齐的旧记录，或时间、运行标识不足以判断分界，侧栏可按「会话记录」和「原生执行记录」分别翻完。本地流提供原话、引文及本地结果，原生流展示助手回复。旧版浏览器的本地消息锚按索引查找，超出当前原生窗口的旧标识需要重新选择历史来源。hi harness 创建的原生旁聊使用本地用户原话，避免未匹配的原生回显泄露编译指令。同步游标仅表示实时变更进度。

会话准备在同一存储快照读取 Run 正文和修订号，按相同顺序交给 Context 归档。

Main/Goal 新产生的普通 final 保留原始 text，以 `displayText: ''` 隐藏；补齐检查未过滤的输出记录，并等待 Turn 成功结算，避免终态详情先落库时闪现正文。旧消息沿用原有展示规则，history 旁聊保持原行为。用户请求或当前 Run 已接纳用户追加、正常结束且完全漏调 request_output 时，若冻结工具目录包含 request_output，在结算事务内入队一次隐藏 platform 补答；取消、失败、未知结果及已尝试 request_output 不自动补发。补答仍漏用 request_output 时，Runtime 通过 deliverReplyFallback 将该轮 final 交统一输出；Conversations 保存待交付记录，恢复使用相同身份，不再递归。未装配此宿主端口的独立服务保留原展示行为。工具集和 steer 保持原样。关联由宿主保存并冻结到 ToolOrigin，Goal 补答按平台触发处理。模板与验证见 [验收记录](../../evals/20261115-speak-delivery-prompt.md)。

同一 Run 的多个审批按 approvalRef 分别记录；只答复其中一个时仍保持 awaiting_approval，后到的 started 事件也不会清除其他待审批。全部结清后恢复 running，终态仍以原执行回执为准。

普通聊天交付保存客户端提交 ID，并通过聊天快照返回，供桌面合并本地气泡和已入库消息。确认原执行结束且追加未交给执行器时，同一条消息按原 wake 策略入队或留存。

`saveArtifacts(context, conversationId, input)` 在同一 Storage 事务内验证会话归属并批量追加产物元数据，按输入顺序返回带 UUID id 的产物数组；调用时统一校验字段，整批失败则回滚。产物使用独立 `conversation-artifacts` 记录，不创建消息或 Run。每次调用都新增，结果未知不得自动重试。HTTP 协议、字段映射和范围见[会话产物上报](../../docs/api/conversation-artifacts.md)。相关回归见[artifact-storage.integration.test.mjs](../../tests/storage/artifact-storage.integration.test.mjs)。

原生提问和人工回答写入同一会话消息序列。`respondUserInput` 匹配会话、Run、原生请求和题号，复核原主体；先保存回答与 unknown 回执，再续接原请求。相同回答重复提交返回原记录，不重复交付；不同回答、跨会话或过期请求拒绝。提问期间普通聊天仍走 deliver/steer。同一会话的原生输入交付串行，消息仍即时落库，重复请求即时读取原回执，较慢的 steer 不会被后来的回答超越；此串行不等待 Agent 整轮完成，不占用存储事务或执行 lane。重启不能恢复原生待答 Promise，未确认回答不得自动重发。

`createConversationService` 是持久会话与队列的权威：每个 tenant/account/Agent 一个主聊，每个 Goal 一个关联会话。接收事务保存消息、幂等键和 Turn；同一会话串行派发，不同 Agent 可独立推进。HTTP 接收成功不表示 Runtime 已完成。

`bindConversation(context, { profileId, nativeSessionId, nativeSessionVersion, title, conversationId?, cwd? })` 持久关联产品会话与原生引用，只写业务绑定和元数据，不恢复原生上下文、不创建原生会话或派发 Run。实际续聊由 Adapter 的 `continueConversation` 执行；跨 provider 时先调用 `planContinuation`，Runtime 显式执行 continue / fork 并保存来源。

`createRuntimeConversationService({ storage, runtimes, context?, authorizeDispatch? })` 返回 `{ conversations, chat, execution, close }`。conversations 是上述队列，chat 是 release 桌面接口的投影；二者共用消息、Run 和队列，不创建第二个调度器。execution 桥接 @hi-harness/execution 与 RuntimeHost，保存原生 Session、Run 消息、工具过程和审批事件。Run 的 RecordedMessage.seq 在 Conversation 内递增。

派发时从队列的真实 trigger 冻结 ContextPack.runTrigger，并覆盖编译器同名字段；普通直聊缺省为本条用户消息的 human 来源。该元信息供运行中的工具取得原 Run 触发者，不取决于正文、暂存消息或后来的追加输入，也不参与原生 Session 配置指纹。

`enqueueBackground(context, { ...message, trigger, policy: { sessionPolicy: 'fresh' | 'reuse', latestStartAt? } })` 是可信宿主入口，不属于前端消息 Schema。消息、策略和 Turn 一起持久化；重复身份返回原回执，不能将后台触发 steer 到活动 Run，后台运行中收到的用户消息同样留在普通队列。

可信后台调用可同时提供 expectedTarget（`{ purpose: 'main' }` 或 `{ purpose: 'goal', goalId }`）；会话存在性、Main/Goal 用途和 Goal 归属在入队的同一事务中核对。旧 Main 元数据未写 purpose 时仍按既有 Main 语义识别；旁聊不作为后台目标。不匹配以 background_target_mismatch 拒绝，不创建消息或轮次；鉴权和存储故障仍保留原错误。该字段不进入普通消息入口。

后台编译只传本次 trigger、策略与有界业务材料，不加载完整 Run 历史。fresh 在同一业务工作目录创建独立原生 Session，成功、失败和已知取消后仅释放自己的资源，不覆盖主 Session 绑定、上下文基线和输入水位；reuse 使用既有原生 Session。证据通过 conversations_history 和业务资料工具按需读取。

只有显式提供最迟开始时间时，才在排队、准备后、创建 Session 后以及 Execution 原生提交前检查，到点以 cancelled / background_start_expired 结清；普通定时任务可不设截止。派发准备期间的截止取消不触发 Runtime 错误回调，其他准备错误仍照常报告。结果未知的原生执行不因窗口过期而重放，也不冒充已停止。触发接收端返回 cancelled 只停止源侧继续投递，不撤回此前已持久受理的队列项。SQLite、Execution、Host 与受控原生驱动的验证不等同于真实模型验收。

已实现：消息幂等、原始授权主体复核、编译请求冻结、绑定 epoch 校验、结果去重、取消、WS 持久游标与重启恢复。提交或执行结果未知时，会话轮次以失败结清并继续处理新输入。执行详情保留原始 unknown_outcome；未知轮次的原请求不会重新派发，也不作为待执行输入交给下一轮。通过 Execution 仍可凭原生 Run 回执只读检查结果。服务端持久化业务会话，不持久化 socket。

After a restart, an unfinished user turn first checks the original run. If the runtime has the final answer and delivery was never attempted, the host delivers that answer. If the run was interrupted during shutdown or its outcome is unknown, one separate turn can recover the reply using verifiable results. Explicit cancellation, background work, and previous delivery attempts do not trigger this recovery.

`deliver(context, { conversationId, clientMessageId, text, wake, trigger?, sourceRef? })` 是普通输入的统一交付入口，供桌面、事件和跨会话委派/汇报使用。先保存消息与幂等交付记录；活动 Run 支持可跟踪的当前轮追加时交给 steer，两种 wake 都一样。空闲时 `wake=now` 入队启动，`wake=next` 只保存。原生能力缺失或确认未发送时，now 用同一消息排队、next 只保存；交付未知不重发、不自动改成新轮次。正在启动或取消时不并行派发。Goal 的暂停/终态准入仍由现有领域规则决定。

统一交付的追加异常经 `onError` 提供失败阶段、交付回执、会话/Run/消息标识及请求追踪标识，原始错误保留为 `cause`，不附带消息正文。诊断增强不改变交付策略：执行控制抛错仍记为 unknown，不自动重发；该回执不等同于确认已经发送，实际是否调用执行器以底层错误说明为准。

准备超时保留 `Conversation preparation timed out` 原因，通过 Error cause 提供超时瞬间的步骤、总预算/总耗时/步骤耗时、会话/Turn/消息/已关联 Run 标识、已解析的运行配置及请求追踪标识。预算覆盖整个准备过程，不能将总耗时都归因于当前步骤；该错误发生在本次执行提交或核对前，不据此推断模型响应超时。诊断不包含消息正文。旁聊用户输入在未冻结请求、未创建 Run 时遇到准备超时，原轮次保持 queued 并记录 sidechat_preparation_retry。下一次调度重新鉴权和编译，首次尝试的迟到结果不提交。重试期间不再按相同期限启动新尝试，取消会结束轮次，暂停调度或关闭服务会保留待处理轮次。已结束的历史输入、交付结果未知的请求均不自动重放。

可信宿主通过 `deliver` 的 `sidechatDispatch` 在入队时记下派发轮次。轮询只取该轮自己的回复，之后的追问不会替换原结果。`sidechatResult` 在主聊保存消息的同一事务中记录接收状态，clientMessageId 固定为 `sidechatResultRef(turnId)`。只有写入主聊的输出在 `evidenceRefs` 中明确引用了该轮，才标记已汇报。`sidechatHandoff` 与旁聊列表读取同一条记录，只表示主聊已接收或已写入汇报，不表示桌面送达或用户已读。升级前派发的旁聊没有该记录，不再按标题推断。

事件交付保留完整材料，不应用普通文本消息的 32K 输入上限；来源权限及 Event 入站校验仍由事件链路负责。交付不改变原 Run 的身份、工具或配置；追加要求需通过原主体、scope 和委托校验，消息保留人类、事件或会话来源。原生已接纳不等于模型已经消费。原生调用在事务和执行 lane 外完成，避免跨会话工具汇报持锁等待。历史 Work / steering / external 记录保持原语义；相同旧命令重投返回原回执，不因升级重新交付。新增交付字段可缺省，不增加 SQLite 表结构或批量重写历史；降级至旧程序的执行语义不作保证。

`chat.steer(context, { conversationId, runId, clientMessageId, text })` 校验原会话、执行及主体，经 Execution 公共入口追加要求。消息先持久保存 unknown，再按真实回执更新；重复键只返回原记录，内容或 Run 不一致拒绝。返回 ChatSnapshot，消息的 steering 保留原 Run 与 receipt；不创建 Turn、不排队或重新派发，执行已结束返回 conflict。message.updated 沿现有游标同步；重启后的未确认追加保持 unknown。相关回归见[steering-idempotency.integration.test.mjs](../../tests/conversations/steering-idempotency.integration.test.mjs)。

`chat.append` 复用同一次消息交付。调用方可请求 `receipt`，只读该条消息的持久化 ID 和追加回执，省去会话投影。

调度器从已提交状态维护待处理会话集合，只轮询未结清且未阻塞的会话；空闲 Agent 不读取历史。入队、取消、核对和回执提交后更新集合，重启由 resume 从持久状态重建，暂停 Goal 的排队工作仍检查恢复条件。只读查询不做整份状态的序列化比对；写入仍使用原事务和 revision 校验。

resume 在存储事务内核对会话控制行的修订号。首次恢复或修订号变化时，调度器按索引读取未完成的轮次，提交成功后更新待调度会话。

推进队头、核对取消状态和读取会话元数据时，按所属会话或轮次查询。待执行请求正文以 turnId 单独保存，终态结算时删除。

attentionInput 在同一读取事务里按同步游标定位变动的轮次，读取其输入、回复和相关执行。建立基线或游标过期时读取 Run 正文，仅为等待审批的轮次读取事件。

syncCursor 读取会话控制行的同步游标。changes 按流标识、偏移和保留水位补齐变更。桌面 ChatSnapshot 携带同一事务的游标，供 HTTP 与 WS 衔接。chat.get 默认读取最近 200 条消息，返回相关轮次、未结束轮次及最新轮次，较早历史可继续分页。分页投影仅为本页展示的运行卡片查找跨页回复。 可用 includeRunDetails: false 省略执行正文，事件判断只查询所需会话数据。

Run 正文（run、session、events）存于 conversation-run-details，原生台账 conversation-runs 保存身份、幂等、绑定和原生条目映射。见 [ADR](../../docs/adr/proposed/20261105-conversation-run-body-dedupe.md)。

会话历史与回复投影只提交成功 Run 的最终回答；人工、事件和会话任务触发的回答均保留在所属会话，过程文本保留在 Run 详情。Goal 的最终回答不自动通知主聊，主聊通知由 goals_notify 单独发出。核对恢复的完整回答先持久化，再结清 Run；重复核对不会追加第二条回复或重复过程事件。

桌面端展开旁聊历史时，每次最多读取 200 条原生消息。Pi 会话沿用绑定时的标题。会话服务在本地存储中按账号、主体、委托、会话和版本索引助手链接和图片所在页，保存来源、游标和页大小，不保存正文或授权结果。预览与快照使用相同的历史读取与可见性检查。来自主聊或目标会话的 OpenCode 续聊内容按原会话记录读取，文件沿用原执行目录。常规查找最多读取 8 页。OpenCode 追加消息导致游标失效时，最多从头重试两次，每次最多读取 9 页，以覆盖被新增消息挤到下一页的回复。持续更新导致重试耗尽时返回不可用。桌面文件操作按消息、产物或执行 ID 核验所属会话和原始目录，旁聊本地保存的三类记录均按原执行核验主体与委托。

旁聊快照合并原生历史时，按角色和原生 Run 标识去重，匹配到 hi harness 执行记录的原生消息携带对应 Run 标识，供桌面打开执行详情。

快照补齐旧 Run 的最终回答时使用其完成时间，与已有消息按时间稳定排列；不会把旧回答追加到最新回复之后，同一时间保留原有顺序。

事件与会话任务在入队事务中保存消息来源，排队期间即可正确展示；appendExternalMessage 仍是普通通知。已有 Run 记录继续为缺少来源字段的历史消息提供来源投影。

ContextPack.runtime 的 systemPrompt、toolNames、cwd 随请求冻结。主聊与 Goal 各自绑定原生 Session。配置未变时继续复用。已有成功 Run，且 Runtime 支持原地更新时，仅变更 systemPrompt 会保留 Session 和原生历史；首个成功 Run 之前换用新 Session，避免恢复尚无记录的 Codex 线程。原地更新没有返回成功时，本轮派发失败，后续派发重建 Session 并沿用既有历史恢复规则。其他无法原地更新的配置变化只替换对应 Session。配置解析与产品权限归 Runtime，Driver 声明原子能力，Adapter 计算领域依赖与语义约束；Host 管理连接及环境，不判断领域能力。

Goal 会话的工具列表排除 goals_create 和 goals_advance，适用于默认目录及显式配置；保留 goals_notify 等其他已配置工具。跨目标协作通过 goals_notify 交主聊协调，工具隐藏不替代业务权限校验。相关回归见[conversation-runtime.integration.test.mjs](../../tests/conversations/conversation-runtime.integration.test.mjs)。

Runtime 配置按 PA 统一保存。切换时已准备的请求和运行中的 Run 保留原配置，下一次派发按最新设置重建所需的底层 Session；业务原文保留，不复用私有推理。派发时若绑定的原生会话仍在且会话上下文未变，发送 Context 的 continuation，否则发送完整 instruction；编译输入附带本会话的 Run 记录，供 Context 恢复历史。当前编译器尚无自动摘要、检查点压缩。PA AgentDefinition、Prompt transforms 随请求冻结，Runtime 校验其 scope 与绑定一致；PA workspace 不作为底层会话工作目录的绑定条件。

ChatService.mainConversation 返回同一持久主聊的元数据和已选 Runtime，供桌面在切页或重新打开时恢复选择；该查询不打开底层 Session。

ChatService.get 直接读取历史，不探测原生 Runtime、不编译 Prompt。桌面可先恢复历史，实际发送仍由执行链创建原生 Session；显式打开已有同配置、同主体的 live Session 时跳过重复上下文编译。

ChatService.goalConversation 在调用方校验 Goal 归属后读取或创建其会话元数据。新建和打开会话不会复制主聊设置。没有已选 Runtime 时，可返回最后实际执行的 Session 的 Profile。读取不写回选择，也不打开底层 Session。

打开同一 Runtime 的 Goal 只恢复现有会话及审批。运行中或等待审批时可以修改后续执行设置，当前 Run 保留原 Session 与冻结请求。

快照优先显示实际在途执行。最近一轮结果未知并结清时显示错误，暂停目标中较早的排队事件不会遮住它。

ChatSnapshot 保留 queued，区分等待派发与实际执行；暂停目标的自动任务排队时可接收人工消息，人工轮沿现有队列规则执行，实际在途工作仍串行。

PA 插件推送走 appendExternalMessage 的幂等/同步链；Storage 和 Prompt 拦截在宿主装配，Conversations 不反向依赖 PluginHost。`@hi-harness/conversations/debug` 仅为 Echo fixture。执行详情和未结清轮次的冻结请求各自独立存储（conversation-run-details、conversation-work-requests）；轮次结清即删除冻结请求，只保留指纹和冻结时的绑定，用于迟到回执与过期绑定校验，见 [ADR](../../docs/adr/proposed/20261105-conversation-work-requests.md)。

公开 API 与依赖见 api.ts / chat-api.ts / ports.ts；[HTTP/WS 协议](../../docs/api/gateway-conversations-mvp.md)。相关回归见[conversation-gateway.integration.test.mjs](../../tests/conversations/conversation-gateway.integration.test.mjs)、[conversation-runtime.integration.test.mjs](../../tests/conversations/conversation-runtime.integration.test.mjs)、[release-data-migration.integration.test.mjs](../../tests/storage/release-data-migration.integration.test.mjs)。

ConversationRun 的 starting 保留排队接纳与原生开始的区别；业务事件按现有当前观察序列去重，不维护云端持久交付 ACK。断线后结果未知的 Run 不因新连接就解除阻塞。

普通消息可保存可选 displayText 作为界面展示文案，text 仍是完整模型输入。投影到 ChatSnapshot 时使用展示文案，执行、恢复上下文和运行中追加仍使用完整输入；幂等核对同时包含展示文案，未提供时保持历史键的指纹不变。

主聊和设置维护共享的 `agent-runtime-selection/default`。新 Goal 继承当前执行器、模型、推理强度与权限。用户在 Goal 内显式修改任一项后，`conversation-runtime-selection/<conversationId>` 保存该目标完整的独立选择。主聊变更仅通知并使仍在继承的 Goal 预热失效。Goal 变更只影响自身，后续用户消息、定时检查和事件跟进都读取它的有效选择。旧 `goal-runtime-model/<conversationId>` 在 Profile 匹配时继续覆盖模型，首次显式修改后转为完整选择，切换共享 Profile 时清理仍依赖旧 Profile 的模型记录。

`chat.models(context,profileId)` 读取模型目录。`chat.selectRuntime(context,id,{profileId,model?,permission?})` 校验明确指定的模型和推理强度。省略模型时保留同一 Profile 的值，更换 Profile 时重新解析默认模型。主聊和各 Goal 分别记忆切出 Profile 的权限。Codex 支持 ask、auto、full，Pi 支持 ask、full，其他执行器清除权限。传入 `permission: null` 恢复 Profile 的默认策略。旁聊固定在原 Profile，独立保存模型、推理强度和权限。旁聊首次补选时，优先匹配原生会话记录的模型及服务方，没有可匹配的模型时取当前执行器的可用默认值。补选只写入仍为空的会话，目录恢复后可再次选择。旧安装尚无统一记录时，以主聊的旧配置作为初值；读取不写入，首次修改原子保存统一记录。正在执行或已经冻结的请求保持原配置，后续执行采用新设置。`defaultModel` 由可信宿主提供，首次打开和未指定模型的后台派发都可解析真实目录中的可用模型；不会据此伪造原生推理成功。

可信发行可在队列恢复前调用 `upgradeModels` 一次性更新已有会话的模型选择。模型目录查询在事务外执行，写入前复核本次读取到的选择。新模型、同步事件和完成标记在同一事务提交，权限、会话绑定与已冻结的执行请求保留原记录。

默认模型优先级只在没有可沿用的已保存模型、且本次没有显式指定模型时参与选择。首次打开自动解析的默认模型也按 PA 保存；后续调整默认优先级不会覆盖已有值，手动选择在重新打开、服务重启及 Goal 继承时保持。当前记录不区分自动默认与手动选择，因此旧自动默认同样保留。

页面配置引用 configurationId 随业务会话保存。每轮编译解析配置最新版本，原生 provider 变化时恢复完整业务上下文到新 Session；原执行的连接保持冻结。切换校验同时比较配置引用及模型可用性。

消息可保存 references 展示元数据（来源、标题、图标和引用 ID），与正文/展示文案一起参与幂等核对并投影到历史；可选 sourceUrl 按用户要求保留原始分享链接，仅供复制，不注入模型材料；不包含快照路径或正文。

执行器目录在可用性检查失败时可返回公开的 `unavailableReason`，由桌面接入页展示。执行器正在自动恢复时，目录同时返回 `recovering: true`，供客户端刷新状态。未知异常仍只显示不可用，不透出原始错误。

摘要投影携带同一 tokenUsage。用量与既有 Run 详情共用身份隔离、持久化、同步与重启读取，不新增重复账本。缺失保留 undefined；结果未知及后续核对不清空已有用量。

`onRuntimeSelection(context, runtime)` 在主聊读取已保存选择，以及主聊的共享执行器选择持久化后提供只读通知；类型从所选 Profile 解析，未选择或配置已不存在时为空。Goal 和原生旁聊的独立选择不通知，观察器失败不改变读写结果。

观察者异常不影响业务结果，执行终态与未知语义不变。
可信 ContextPack 显式要求 ask 时优先于 PA 的统一 full/auto 选择，供受限后台会话保持审批边界；不改写用户的统一选择，其他会话继续使用原配置。验收见 runtime-integration 中的后台权限用例。

## 卡片提交

`submitCard(context,{conversationId,runId,callId,cardId,action,data})` 先校验原工具结果、作用域、主体与会话归属，再沿既有 deliver 保存用户输入。wire text 使用 `<!-- a2ui-response:{"cardId":...,"data":...} -->`；action 为 submit 或 skip，服务端复核 disallowSkip。同一卡片使用稳定 clientMessageId，只允许一次提交，不因重试或刷新再次 steer。

卡片存在活跃 Run 时立即尝试 steer，不等待输出结束；若 Runtime 明确不支持则沿既有队列等待下一轮。无活跃 Run 时作为下一条输入派发。unknown 保留交付回执，不自动重发或排队；“已提交”仅代表记录已保存，实际交付看 steering.receipt。接收工具结果即投影 ChatMessage.card，不依赖终态；完整 result 避免展示文本截断破坏模板。历史提交单独随快照返回，分页不能使已提交卡片重新可填。

`onRuntimeError(context, { runtime, scene, error })` 观察会话初始化、上下文准备、追加消息及执行异常。执行器事件在持久化后通知；失败的工具调用和失败/结果未知的终态按已保存事件去重，成功、主动取消、审批等待和模型重试不通知。终态 Error.code 提供 unknown_outcome 或失败原因，消息附带最近一次失败调用的 ID（如有）。工具异常提供工具名、会话 ID、Run ID 和调用 ID，失败输出通过 Error cause 传递，缺少输出时不补造原因；按同一 Run 内的 callId 关联 tool_started 输入，提供实际命令或代码；执行器缺少输入时明确标注未提供，不读取其他调用的输入或结构化 result。上报适配器负责脱敏和长度限制。runtime 取该 Run 保存的 Session 类型；准备阶段取本次选中的 Profile，无法确定时为空字符串。观察器抛错不改变原业务结果，不等待远端上报。

异常 scene 为字符串，按阶段标识 conversation.initialize / prepare / dispatch / reconcile / schedule / steer、tool.execute 或 runtime.execute，不限制调用方扩展其他场景。

执行失败告警保留会话、产品 Run、原生会话和原生 Run 标识，并通过 Error cause 传递 原生回执中已脱敏的 failureDetails。原生错误缺失时只保留分类与定位信息，不推测原因；重试中、恢复成功和取消不触发失败告警。
hi harness 的 Codex 会话使用 RuntimeHost 提供的默认 `auto`（替我审批），Main 与 Goal、人工与后台触发共用该默认值。用户已保存的 `ask`/`auto`/`full` 优先，其次是可信 Context 的显式 permission；未选择时才采用 Profile 的 defaultPermission，清除会话覆盖后恢复默认。生效值随请求冻结并投影到 ChatSnapshot，已接纳的执行不被修改。Profile 显式配置 `approvalPolicy=never` 时，Host 不提供默认覆盖，保留原生策略；界面显示“执行器配置”，不冒充 ask/auto/full。`auto` 将可审查的请求交给原生自动审批，保留 Profile 的 sandbox；它不等于只读沙箱，来源查阅的只读业务规则由产品指令约束。可在空闲会话中选择 `ask` 回到人工审批。

消息可保存 references 展示元数据（来源、标题、图标和引用 ID），与正文/展示文案一起参与幂等核对并投影到历史；可选 sourceUrl 按用户要求保留原始分享链接，仅供复制，不注入模型材料；不包含快照路径或正文。

本轮输入用 `[本轮：用户本人直接发起]` / `[本轮：非用户发起]` 标明原始来源，会话身份与后台交互原则只在会话说明保留。多个 wake=now 输入分别串行执行，不将尚未执行的其他轮次混入当前输入；wake=next 材料在下一轮逐条以用户消息/非用户消息补充，不改变本轮发起者。背景材料按消息顺序排列并共享事件预算，人工待处理输入另列、不受该预算截断；两组不宣称全局交错排序。已接纳/结果未知的在途追加不会作为新输入重放。输入水位包含本次编译交付的较晚 held 消息，避免下一轮重复补发；超过共享预算时交付截断引用，水位不表示正文已完整呈现或已被模型读取。较早但另有排队轮次的输入仍作为其本轮触发正常执行。统一 deliver 的追加同时标明原 Run 发起者、本条追加来源/类型和接收会话，二者不混用；旧显式 chat.steer 入口仍直接发送文本，不经过此编译路径。

动态上下文与 Goal 的基线归当前 live Session，接受成功 Run 的冻结输入，失败/取消清除，结果未知的 Session 不作为新执行的基线。统一 deliver 追加对照活动 Run 最近已发送的快照；仅原生回执明确接纳到当前轮后更新内存基线，允许连续差分和状态撤回，不表示模型已消费或业务已完成。编译失败或明确未发送保留原基线；未知交付、非当前轮接纳及 context_compacted 清除差分基线，下一次补发当前快照。压缩仍保留活动 Run 身份，压缩或终态后的迟到回执不能恢复旧快照。去重复用内存对象引用，不新增数据库读取、JSON 解析/序列化、快照哈希或持久字段；所有执行器共用，不触发原生 fork 或 Session 替换。

统一追加编译分别传递 runTrigger（原 Run 发起者）、inputTrigger（本条消息的可信来源）与 activeRequest（原请求）；事件补读只按本条来源选择批次。固定行为规则留在 system，每个 Run 仅首次追加携带精简提示；逐条保留新增正文与来源，不再重贴原任务。只有确认当前轮已接纳才记录提示已发送；后续未知交付或压缩虽重建状态快照，仍保留这个 Run 的已发送提示标记。activeRequest 仍传给自定义编译器，未改存储结构。追加仍只代表接纳，不自动识别模型遗漏或创建后继任务；延后事项的实际留存与交接须由 Agent 使用现有能力完成。

followupDraftIds 与可压缩的动态上下文基线分离：候选草稿随 Run 输入冻结，submit 选中实际原生 Session 后筛选未介绍条目，追加到实际输入；只有真正发送的 ID 进入 Run ledger，成功终态事务性合并到对应原生 Session 记录；失败不标记，unknown 等原 Run 核对。旧 Session 记录缺字段视为空；新原生 Session 可重新介绍。context_compacted 和 steer 不清除此集合，不依赖额外内存集合或新表。

同 Runtime、同 provider 且仅模型变化时，支持 updateSessionModel 的适配器保留原生 Session 与上下文基线，不重新注入历史；新选择在当前 Run 结束后的下一次派发生效。当前会话视图更新模型，既有 Run 的 session 快照保持原模型。其他配置变更或适配器不支持时仍重建会话；跨 provider 不属于此次原生连续性保证。

切回默认模型时沿用 Profile 明确配置的默认值；原生会话未显式选模型时也可使用创建回执给出的默认值。若原生默认值未知，明确报告不可解析，不猜测或静默重建。跨 provider 仍不作原生历史连续性保证。

`onQuery(context, query)` 在首次持久接纳输入后异步通知，覆盖 deliver、send 与显式 steer；重复消息不再通知，模型重试不新增计数。卡片提交、原生问答及空闲会话的 wake=next 材料不计入。用户输入优先使用 displayText，否则使用 text；后台输入使用本次消息正文，事件正文由宿主从原始批次补齐。所有来源均只传前 500 个 Unicode 码点。queryId 使用持久消息 ID，保留输入自身来源及事件批次标识，运行中的追问不沿用原 Run 来源。观察器失败不改变业务结果；通知为尽力而为，不承诺崩溃恢复后补报。

chat.append / steer 接收当前会话的可选 quote，整条引用从授权后的历史读取，选区使用显式选中文字。服务端与桌面端共用消息引用资格判断，尚未完成的当前轮回复不可引用，已有 Codex 历史回复无需绑定 hi harness Run 即可引用。引用冻结后经版本化 Prompt 与新正文进入既有交付链，quote / displayText 沿消息账本保存，旁聊合并原生历史时也沿用已保存的正文与引用。幂等身份包含引用，旧键换引用拒绝；未知结果不重发。

内部回执可用空 displayText 隐去 ChatSnapshot 中的气泡；完整正文仍留在会话账本与模型输入，不影响唤醒、来源和去重。非空 displayText 仍提供展示文案。

目标页面变更提醒由发送方显式设置 displayText=""，与其它内部回执共用隐藏约定；system/platform 仅表示消息来源，空闲暂存或活动 Run 的 steer 均不自动决定可见性。聊天投影不按来源标识或 system-reminder 正文过滤。旧记录未设置空 displayText 时仍按原展示规则读取，不批量重写历史。

旁聊列表只读取 hi harness 创建的会话，不导入或同步原生历史列表。已绑定的 Codex 旁聊在同一 provider 上续用原线程。切换 provider 时，下一轮从当前绑定线程 fork，保留原线程的消息并将新线程绑定到同一旁聊。hi harness 只派发本轮输入。用户调整的权限从下一轮生效。检测到外部写入者时暂停输入，释放后恢复。

Pi 旁聊复用同一 history 草稿、原生绑定与消息账本。新草稿优先保存当前 PA 在同一 Pi Profile 上已选择的可用模型，否则使用既有默认模型；之后各旁聊独立选模，不改变 Main/Goal。缺少模型时保留草稿，等待用户选择。旁聊保留 nativeInstruction/systemContext 的产品注入，不附加 Main/Goal 职责或 hi harness 工具；新建 Pi 或 Codex 旁聊时，复制当前助手为同一执行器保存的权限。之后在旁聊里改动只对这一条的后续轮次生效。没有显式选择时，Pi 默认询问，Codex 沿用原生设置。

Pi 续聊只发送本轮输入，历史和压缩上下文由原生 SessionManager 恢复；nativeRunId 与 hi harness 执行回执对应，合并原生消息时不重复气泡。与 Codex 一样，Pi 旁聊在已知成功、失败或取消后释放原生会话，避免上下文变化后重复 attach 活跃绑定；结果未知时仍保留原绑定。未发送草稿保存在 hi harness；首轮尚未向 Pi 提交就停止时可能没有原生文件，后续恢复明确报错并保留已取消消息，不自动重建或重发。

ChatService.sidechats / manageSidechats 管理当前账号和 Agent 的 hi harness 旁聊、名称、逻辑文件夹与归档状态。不同 Runtime 的会话可进入同一文件夹；文件夹支持嵌套和移动，事务内验证父级存在及无循环。操作只写 hi harness 存储，不创建目录、不修改底层 Runtime 项目。删除文件夹保留直接包含的会话和子文件夹并上移一级，归档不取消执行。来源识别、迁移和接口见 [旁聊 API](../../docs/api/sidechats.md)。

新建旁聊先保存 hi harness 草稿及来源标记，首条消息创建并绑定原生会话。首条用户正文生成本地标题，之后保留手动名称；底层 Runtime 标题不覆盖 hi harness 名称。未发送草稿可跨重启保留。

旁聊使用宿主提供的 ContextPack.nativeInstruction（如记忆与事件通知）；未提供时沿用原始输入。新建和续接同一原生会话均保留该文本，聊天消息仍保存用户原文。

`presentArtifacts` 是受信任工具入口，以当前主体、会话、Run/callId 在同一事务中保存产物和回执；相同调用返回原 ID，内容变化返回 conflict。它记录真实 Run 关联并发出既有 run.updated 刷新信号，不创建消息或新 Run。ChatSnapshot.artifacts 从独立 collection 投影，即使工具回包丢失也能恢复。listArtifacts/previewArtifact 复核当前作用域和主体，预览只使用工具调用时宿主冻结的目录；普通 POST 元数据不会授予文件读取权限。

消息可保存 eventReference 展示元数据，随消息持久化、幂等核对和 ChatSnapshot 投影；完整模型输入仍为 text。

显式停止会话后，仅同一 Run 的原生结构化中止回执不再上报工具故障；失败工具过程仍保留。无停止上下文、其他工具错误及执行终态异常仍照常上报。

可注入 modelUsage 观测切面：按持久化 Conversation purpose 区分主聊、旁聊、Goal 会话，按冻结 Session 的模型与 Run 开始时间归属；累计快照单调覆盖，不将重放、终态或缓存计数重复相加。

目标会话向 Runtime 传递 goal_run，用于与普通 conversation 分开建立原生会话；其业务 Conversation ID、历史及工具授权边界不变。

Runtime Debug Trace 在实际队列调度处建立 `conversation.turn`，Context 编译、execution port 和桌面 ChatService 方法记录 metadata-only span；包装保持同步方法、this、返回值和业务异常语义。异步上下文贯通到 Harness 的原有工具观测，不记录方法参数、结果或异常文本；观测失败不能影响或重试业务。

ContextPack.memoryContext 保存该会话去重窗口内当前活跃记忆的全文哈希，ContextPack.memoryContextWindow 保存对应的滑动窗口状态（当前轮次与每条记忆实际注入时的轮次及时间戳），均不进入模型正文。窗口按会话持久化到 `conversation-memory-context`：同一会话内跨重启、原生会话替换、旁聊 releaseAfterRun 及运行中追加均按最近 6 轮且 30 分钟内去重；命中去重不续期，任一条件超窗后自动恢复可召回。已确认的当前轮追加仅推进活动 Run 的在途基线与 Run 台账（并校验压缩代次），仅在 Run 成功终态时提交到持久窗口；失败、取消或结果未知（含中途追加过的未完成 Run）均不污染持久窗口；context_compacted 同步清空内存与持久窗口，压缩后的迟到追加回执不能恢复压缩前的窗口。

自动注入预算为每个 query 合计不超过 3000 token：最终包装、来源、相对引用和正文一起用 UTF-8 字节保守上界检查，另留32 token框架余量，不冒充模型精确分词。短正文完整展开，长正文只附精简片段，使用 memory_get 的 local/<memoryId> 或 remote/memory/<file>.md 相对引用按需读取。两路合并全文去重后统一取置信度 >0.7 的 Top3，不各取三条。

会话准备超时报告冻结当时的动作耗时与状态，子动作覆盖本地记忆召回、已纳入计时的上下文读操作、运行工作区和模型配置解析。动作名称来自代码，耗时采用单调时钟。

普通主聊和 Goal 续轮在确认活跃会话、投递绑定与上下文基线可用时，仅提供游标后的可见输入和召回所需的上一条消息，不读取历史 Run 正文或更新恢复归档。支持增量输入的编译器显式声明该能力。提交前重新检查实际会话与配置；若基线已失效且执行账本确认尚未提交，同一 Turn 按恢复上限重新准备历史。已提交或结果未知的请求沿用原有核对流程。

原生会话重建最多恢复最近 10,000 条可见历史消息。当前输入和待投递消息单独保留，超过窗口时只加载相关 Run，并将本次恢复记录写入独立的 .recent.jsonl 文件。引用和浏览旧消息仍使用持久历史。

Goal 的平台补答轮保留原用户问题的最终正文兜底；需要新的用户输入时通过 goals_notify 交主聊。

本地旁聊从宿主取得发行版已授权的旁聊工具。后台执行把原任务指令与会话复用策略绑定到工具来源，供异步回执接续。 异步结果可指定独立回合排队，避免插入正在处理其他输入的回合。

`outputMessages` 按来源会话、Main 和关联 Goal 返回有界的可见消息摘录。宿主按消息归属过滤，隐藏回执不进入门控上下文。按消息索引读取摘录。

模型用量按 Run.trigger 归因（human/session 用户，event/platform 后台），使用 startedAt；上下文编译及追加消息的记忆操作继承当前输入来源。

后台准入在新 event/platform Run 编译前检查，拒绝时保留 queued 并记录存储升级等待、预算耗尽或预算读取失败。human/session 可越过尚未派发的后台队首，已派发 Run 继续完成。**版本行为变更**：event/platform 不再追加到运行中的 human/session Run（不限量同样适用）；后台之间仍可追加，但新追加也受预算准入控制。预算查询故障阻止新后台执行，不阻止用户输入或读取已知交付回执。

Event receiver 使用 eventDeliveryAdmission 只读判断目标是否空闲或当前后台 Run 可追加；同目标最多允许一个未完成运行，已有排队输入时不再接收新批次。eventAdmission.runId 在 deliver 事务内再次核对，竞态返回 event_target_busy 且不写新输入。已持久化的同身份 deliveryId 返回已接收，预算变化不影响旧回执；用户 Run、不可追加 Run 和准备中的 Run 保持延期。

聊天投影从 queued Turn 中提取 `backgroundPause`。实际耗尽时包含当次判定快照。用户请求完成后仍可看到等待说明，也可继续发送。

`wake: next` 的 held 状态通知不会自动启动 Run，也不能追加到运行中的用户 Run；后续请求仍可读取已保存状态作为历史上下文。真正需要执行的后台事件使用 `wake: now`，独立调度并接受后台预算检查。

预算提醒的最近已接纳阶段持久化到会话作用域，跨Run/重启保留。初次输入以 started（或无 started 的成功终态）为依据，追加以 accepted 回执为依据；拒绝或未知回执不推进状态，用户输入不覆盖后台状态。恢复输入被接纳后记为 abundant，后续不重复解除提醒。
