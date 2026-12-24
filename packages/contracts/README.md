# @hi-harness/contracts

`AttentionItem.key` 标识同一条消息的已读状态。可选的 `outputOffer` 是同一输出请求被撤回后再次开放提醒的编号，缺省表示首次投递。客户端按消息键与编号一起去重，仍以 `outputChannels` 判断可用渠道。

`PluginView.installationId` 是 Runtime 签发的当前操作目标，换装、撤权或重启后失效。桌面确认、保存配置和启停时原样传回。新安装明确传入 `null` 表示预期当前没有安装该包。无预览的单步 CLI 命令可省略此字段。

`PluginView.details` 提供可选的包信息、历史版本、权限变化、已撤权限和本次会话的诊断事件。`PluginTrialInput` 接受单个压缩包或相对路径文件集，`PluginTrialReview` 描述执行前可核对的声明。`developmentTrial.removable` 标识可在桌面结束的试装。

`PluginInstallFailure` 描述可展示的安装失败原因，`PluginUpdateResult.reason` 细分更新失败。`pluginUninstallOptions` 在终端和主聊共用目标选择与数据清理参数。

[DesktopAnalytics](src/desktop-analytics.ts) 定义桌面启动、页面展示和用户主动发送的通知。发行层通过 `DesktopAnalyticsFactory` 接收平台与启动标识并创建适配器。页面标识只允许语义名称，消息正文、账号、目标和会话 ID 留在宿主内。

服务端通过 `@hi-harness/contracts/event-id` 的 `eventIdFromRequestId` 从渠道 request_id 得到持久化事件 ID；同一 ID 用于入库、回查和 Goal 模型输入。

`ContextPack.backgroundBudgetStage` 保存当前冻结输入的预算提醒档位，供 Run 内已确认追加的基线比较；它不是额度预占、扣款或模型配置。

后台预算契约包含账户周期配置、来源用量覆盖、合并窗口、主动性阶段和用户暂停开关。`BackgroundBudgetService` 只读取快照或修改额度、时区和暂停状态，不提供运行中扣款或预占接口。`BackgroundPause` 的 `background_paused_by_user` 表示用户暂停自动工作；兼容字段 `pauseReason`、`backgroundPauseReason` 仍只表示额度耗尽。

`BackgroundRunPolicy` 仅供可信宿主入队，包含 fresh/reuse 和可选的最迟开始时刻 latestStartAt；不扩展前端消息 Schema。ContextPack.latestStartAt 由会话队列冻结，RuntimeFailureReason.background_start_expired 表示原生提交前窗口已过期，不是运行超时或已提交执行的取消证明。

`BackgroundRunTarget` 是可信后台入队的预期会话身份：Main 仅含 purpose，Goal 还需 goalId。会话队列原子验证该身份，明确不匹配返回 background_target_mismatch；不复用 not_found 冒充授权或存储错误。

Schedule 沿用 once/interval/cron 与原 CRUD，执行字段为 target、sessionPolicy 和可选 startWindowSeconds。创建输入可省略 target 或传 null，由可信来源补齐原始发起会话和 reuse；更新 target 为 null 恢复原始发起会话。显式 `{type:'decision'}` 选择 Event → Decision，不保证精准投递，不接受会话策略和启动窗口。持久旧记录可缺省字段，兼容路由由 Scheduler 处理，不能把 Event.target 当作绕过 Decision 的接口。

RuntimeEvent 的 tool_completed 可携带执行器明确提供的 errorCode；缺省表示未分类，不从 output 文本推断，不改变 failed 或 Run 终态。

聚合入口导出 `ConversationArtifactInputSchema`、`SaveConversationArtifactsInputSchema` 及对应输入和保存结果类型，描述会话产物批量上报的公共契约；数据校验不代替会话归属鉴权。持久化行为和 HTTP 接口见[会话产物上报](../../docs/api/conversation-artifacts.md)。

Pet 的声明式 `PetPluginManifest`、`PetDefinition`、目录与资源元数据，以及边界 Schema 和纯帧定位函数在公开入口导出。协议见 [Pet 插件指南](../../docs/development/pet-plugins.md)。

`PetDefinition.clips.sleeping` 是宠物的可选睡眠动作，未提供时宿主使用现有 `working`；其帧与时长遵循同一边界校验。

RuntimeUserInputRequest / RuntimeUserInputAnswers 描述原生提问和按题号回答；RuntimeEvent 保存请求与失效事件。ChatSnapshot.userInputRequests 是当前可回答的问题，MessageView / ChatMessage 的 userInputRequest、userInputReply 关联原 Run 与请求；回答带持久交付回执。空答案数组表示明确跳过。

模块间公共数据结构、协议和 Schema；不依赖业务包。`AccountScope={tenantId,accountId}`，`DataScope` 增加必填 agentId。principalId 表示操作主体，AgentDefinition.workspace 为上层 PA Runtime Service 的绝对磁盘路径，与底层 Runtime 的 cwd/workspace 独立。

| 公开子入口        | 内容                                                            |
| ----------------- | --------------------------------------------------------------- |
| common            | 身份、分页、JSON 和通用错误                                     |
| domain            | Conversation、Run、ContextPack、Schedule，以及 Goal/Task 转导出 |
| goal / task       | Goal、GoalSession、Progress、Task 和编辑类型                    |
| event / decision  | Event、Decision 批次及 Zod 校验 Schema                          |
| channel / runtime | 渠道连接、RuntimeAdapter、控制、审批和执行事件                  |
| plugin            | manifest、capabilities、管理视图和预留 Goal/Run hooks           |

RuntimeHistoryPage 可携带原生历史中记录的模型和服务方。缺省表示原生来源未报告。

聚合入口还提供主聊客户端 DTO、WS v1、ChatSnapshot/Run 记录、AgentDefinition/Provider、错误类型及作用域校验。校验函数只校验形状，不能代替授权。Goal 唯一定义在 goal.ts，Task 在 task.ts；不复制领域模型。

Task.worker 区分主要交付责任，不按每一步是否都能由 Agent 独立完成分类。human 可由 Agent 在授权内准备和协助，但本人必须完成的审批、决定等关键动作不能被代替；agent 可接受阶段性指导与 review，用户要求创建时仍需反馈。checkAt 表达复核/提醒时机，dueAt 表达实际硬期限；模型暂定复核不能冒充用户承诺的截止日。

AccountView / AccountSessionView 为桌面公开账号及选中 PA 的元数据，username 是稳定登录名，displayName 是可修改的显示昵称，avatarDataUrl 为可选的账号头像 data URL；AccountLoginResult 额外含登录 Token，仅交给可信原生传输或开发代理，不直接进入页面。账号创建与会话实现属于 Identity，见桌面账号协议。

MessageView.origin 保存入队时的 event/session 触发来源，Run 尚未建立时也可区分消息与任务；普通外部通知不设置该字段。

DecisionProvider 可接收宿主传入的 DecisionInvocation（可信 RequestContext、判断批次 ID 和业务会话 ID），用于按账号解析凭据及归因。业务会话取宿主路由中的主聊，未提供主聊时取第一个目标会话；身份与归因元数据独立于模型正文和持久判断输入，不写入凭据。无身份的独立判断调用可以省略，要求账号凭据的 Provider 必须明确拒绝缺失身份。

ChatSnapshot.status 的 queued 表示尚未派发，与 starting/running 区分；客户端可以展示等待状态，并按既有队列语义提交人工消息。

ContextPack 保存服务端 Agent 定义和 Prompt transforms，必须与派发 scope 一致。ModelProviderConfig/Resolver 只供后端配置接入，可能含密钥，禁止放入客户端或 ContextPack。

已使用的接口见 [API 索引](../../docs/api/README.md)。其他 Schedule、完整 Context 等声明仍为草案，不能仅凭类型报告已实现业务能力。

Event.body 保存本次新事实；可选 context 保存来源提供的背景材料，其内部结构由来源插件定义。背景随事件持久化，Decision 和主聊可以使用。Goal 会话只接收事件 ID 和正文。旧事件无需补充该字段。

来源可在 client.detail.source_conversation_id 提供字符串会话标识；Event Service 将其与宿主 connection_id、client.app 及存储作用域共同定位来源会话。DecisionInput.last_advancement 由事件模块在判断前补入该会话最近一次 do 的原始事件正文、目标和判断时间，不包含递归背景，也不表示执行完成。DecisionSnapshot 仍只提供当前目标和用户状态。

FollowGoalInput 是显式保存持续关注目标的客户端输入，仅包含 title、description、rules；类型、归属与主聊由服务绑定。

RuntimeApprovalDecision 的 allow-always 只供支持持久化的 Computer Use 请求使用。ComputerUseApprovalDetails 与其解析函数统一运行时和桌面之间的应用访问说明；ComputerUseAppGrant 是不含主体凭据的授权展示数据。RuntimeAdapter.respondApproval 可异步完成授权保存，调用方须等待。

`RuntimeApproval.kind` 包含 `resource`，与 Harness 的资源审批事件保持一致；`details` 保留原设备、资源目标、读写权限及递归范围。允许或拒绝仍交由原 Run 的审批流程处理，资源审批不因此获得 `allow-always` 能力。

RuntimeEvent 区分 accepted 与 started，ConversationRun 的 starting 表示尚未收到原生开始证据；不声明远端持久派发、事件 ACK 或恢复协议。

来源原文只用于 Agent 取证上下文，界面展示业务方案；GoalUpdate 不等于原始 Event 或 GoalProgress。

网络失败后重试保留该值，新的操作使用新值。它与长期复用的跟进草稿身份分开。

PrepareFollowup 必须包含 tracking：来源位置、实际读到的事实、可用的后续读取路径、跟踪方式和未解决缺口。旧持久方案可缺此字段以供读取，但不能据此发起新确认；是否可确认由 Goals 按准备状态校验。这些字段是 Agent 的取数记录，不等于宿主自动验证的数据访问凭证。

ChannelAdapter 可通过可选 queryHttp 声明不修改检查点或渠道设置的 GET 查询；宿主并行执行只读查询并跟踪其生命周期，可选 updateHttp 接收允许与采集并发的 POST 更新，由适配器保证自身状态写入的一致性。未声明该方法的写操作仍由 handleHttp 串行执行。

消息的可选 displayText 是 UI 展示文案；text 保留完整执行输入。displayText 不作为授权或模型输入。

AttentionItem / AttentionSnapshot 是桌面伙伴的只读提醒 DTO，包括稳定事项键、来源会话、旁聊用途、来源名称、runId / approvalId 及 Goal 汇报的 messageId、操作需求及系统通知候选资格。来源标识用于匹配实际可见内容，不能授予审批或执行权限。候选资格不代表已经投送、用户已读或业务处理完成；投影规则属于 Notifications，系统权限和交付属于原生桌面。

AttentionSnapshot.activeWork 列出当前准备、运行或结束中的工作，以稳定 Turn ID、Goal 名称及可选 goalId 区分 Goal 与主聊；它是只读状态，不代表任务完成。

RuntimeModelSelection / RuntimeModel 是客户端可见的模型身份与目录，不包含 URL、API Key。ConversationView.runtimeModel 保存选择，ChatSnapshot.model 展示选择，ConversationSession.model 标记实际原生会话配置；RuntimeSessionConfiguration.model 参与绑定一致性校验。

RuntimeModelConfiguration / SaveRuntimeModelConfiguration / RuntimeModelSettings 定义页面配置协议；读取仅返回 hasApiKey。RuntimeModelSelection.configurationId 是 hi harness 配置引用，编译时解析到当前版本的原生身份，不传给独立 SDK。可选的 iconUrl、catalogSource、分组、档位、厂商和消耗文案供选择器展示；available 与不可用原因/跳转、budgetLabel 供目录展示，服务端再次检查可选性。

ChatSnapshot.model 读取当前选择的配置版本；ConversationSession.model 保留原生会话实际冻结的模型，编辑配置不回写历史执行。

PetCatalogItem.source 标记用户导入项，未标记项为发行资源。二进制 Pet ZIP 和解包后素材的大小上限为 20 MiB。

RuntimeEvent.token_usage 为替换快照，ConversationRun/ConversationRunSummary.tokenUsage 可缺失。不把缺失当零，不承诺完整账单；子集字段不能重复求和。

`CardPayload` / `CardResponse` / `ChatCard` 定义宿主卡片及其提交关联。`parseCardResult` 只处理 `request_output` 返回的 `{status: "delivered", card}`，支持执行器的结构化结果和 JSON 文本包装。仅含旧供应方专用回执的历史工具记录不再投影为交互卡片。Runtime tool_completed 与聊天 tool_result 的可选 result 保存完整结构化结果，content 仍供文本详情展示。ChatMessage.card 由持久工具结果投影，cardResponse 记录提交；ConversationSnapshot.cardResponses 独立于消息分页，供历史卡片恢复只读状态。解析形状不替代会话和 Run 授权。

MessageQuoteInput 区分 message（整条）与 selection（选中文本）；MessageQuote 保存当前会话原消息标识、作者角色、时间和文字快照。ChatMessage.quote 用于展示；MessageView.displayText 与 quote 保留用户可见正文，text 保留已编译的模型输入。历史字段可缺省，不迁移旧记录。

RunTrigger / MessageView.origin 的 platform 表示 hi harness 产生的状态补充，例如用户在目标页面已提交的修改；它不是人工新消息或事件中心批次，不赋予新的操作授权。

DecisionModelSettings 定义按 PA/主体隔离的判断配置、保存与连接测试接口；客户端仅收到 hasApiKey，凭据由宿主保管。

ChatProfile.modelProtocols 提供当前执行器支持的自定义模型协议；RuntimeModelProvider.runtimes 提供账号来源已适配的组合，RuntimeModel.sourceName 用于显示模型来源。

RuntimeModelSelection 的 accountProviderId 表示直接选择注册的账号模型，configurationId 表示手动服务配置，两者互斥。来源身份随 PA 配置和执行快照保存。

DecisionRequest 保存实际发送的请求正文。`body` 是首批正文，可选 `additionalBodies` 按发送顺序保存后续目标批次；DecisionRequestRecorder 在每次发送前调用。

RoutingRule 可携带宿主提供的目标 `title`，用于前批判断结果展示；目标身份与路由继续使用 `target`。

ChannelAdapter 的可选 updateHttp 接收可与采集并发的 POST 更新；适配器负责状态持久化的一致性，宿主负责连接身份与在途调用生命周期。默认 handleHttp 仍与采集串行。

ChannelPresentation.sources 可用 eventApp 明确关联 Event.client.app；来源展示 ID 不隐含事件映射。ChannelConnectionView 的 sourcePolling 保存最近成功轮询时间，sourceLatestEventAt 独立提供各来源已入库事件中最新的发生时间，空轮询不会改变事件时间。

桌面端和服务端通过 `stripSidechatSystemText` 去除旁聊中的系统上下文，按同一段可见 Markdown 定位文件链接。

SidechatCommandSchema 定义 hi harness 旁聊改名、移动、归档及逻辑文件夹创建、改名、移动、删除的严格输入。SidechatWorkspace 返回 hi harness 会话、含父级关系的文件夹、可创建来源和待核验旧绑定数量。见 [旁聊 API](../../docs/api/sidechats.md)。

PluginPrompt.recallInput 是宿主选定的外层会话输入（messageId、text），涵盖主聊/旁聊用户文本与按目标过滤后的事件正文；Goal/任务会话和 runtime.system 不提供。ContextPack.nativeInstruction 保留旁聊经过插件转换的本轮输入，避免原生续聊覆盖召回内容。

资源 Memory 的写入、召回、分块选项、索引状态、来源与图谱证据 DTO 由 `src/memory.ts` 通过根 exports 共享。它们不包含数据库连接、模型凭据或文件路径；服务实现属于 @hi-harness/memory。

RuntimeEvent 的 terminal 与 RuntimeAdapter.reconcile 结果可携带已脱敏的 failureDetails，供诊断记录使用；聊天错误提示仍按 failureReason 分类。

ConversationArtifact 增加服务端 Run/callId 关联与 createdAt，ChatSnapshot.artifacts 用于按轮次展示。ArtifactPreview 区分文本、Markdown、静态 HTML、图片、外部链接与不可预览状态。ContextPack.artifactRoot / ToolOrigin.artifactRoot 为可信宿主本机材料目录，与原生 Runtime cwd 独立，不接受模型填写。

MessageEventReference 保存聊天中的事件编号、展示标题和可选 decisionBatchId。指定判断批次时，主聊执行与引用查看读取该次判断的完整原文，后续重判不改变引用内容。读取沿当前账号与 Agent 的权限。

`DiagnosticUpload` / `DiagnosticUploadStatus` 定义后台反馈的阶段、字节进度和结果，不含凭据、本机路径或签名 URL。

Task 增加 awaiting_confirmation 和 confirmation（具体问题、材料、建议、确认后动作及版本身份）。worker 保持主要交付责任。TaskConfirmationReply 绑定确认 ID 与 Task revision；仅认证用户入口可以回答，普通模型任务编辑不能解除待确认。

Task 的五种状态依次为 awaiting_confirmation、open、in_progress、done、closed。in_progress 是业务推进状态，不是瞬时 Run 状态；closed 表示取消，worker 始终独立。

TaskConfirmationInput.inputPrompt 可声明确认前必须填写的必要输入，沿原确认材料与回执持久化；未设置的旧方案保持原直接确认行为。

`SourceConversationSchema` / `SourceConversation` 描述原始渠道会话定位：app、可选 connectionId、id、可选 kind=group/direct、title 和 messages 中的消息/话题/根消息 ID。它不是 hi harness 会话身份或授权。来源可在 Event.client.detail.source_conversation 提供该结构，并保留 source_conversation_id 供既有路由使用；记忆接入边界校验两者及 app 一致性。MemorySource.sourceConversations 可保存一份整理结果涉及的全部来源会话，不替代原始引文。

ModelUsage 契约统一五类用途、规范化 Token 子项、观测覆盖数与日期聚合 DTO。缺失为 null/省略，与已确认的 0 区分。Runtime 的 token_usage 是当前 Run 的累计快照，不是增量。

PetReleaseReference 及 petReleaseReferenceSchema 定义固定宠物/发布 UUID 引用，拒绝额外字段；不承载 URL 或凭据。

ModelUsageSource 以 trigger 分类 user/background/unknown，独立于会话用途；ModelUsageQuery.source 可选筛选。

Schedule.pauseReason 可标记 background_budget_exhausted；这是自动交付等待预算，计划仍保持 active，不是取消或执行失败。

`ChatSnapshot.backgroundPauseReason` 显式标记仍在排队的后台预算暂停，不属于 RuntimeFailureReason，且不改变 canSend。

`DesktopDiagnosticReport` 定义桌面脱敏的自动崩溃与性能报告，采集设备提供稳定报告 ID、原始时间、设备系统和材料。`DesktopDiagnosticSubmission` 可附上旧版文件与通知的交付状态。账号与 PA 归属来自接收请求的认证上下文。

跟进契约描述方案、版本化确认与目标动态。

`pluginPackageSpec` 校验 npm 包名及可选精确版本，`pluginInstallCommand` 识别整条主聊安装指令。`PluginInstallation` 返回实际包名、版本、插件 ID 和已启用状态。

`pluginUpdateCommand` 与 CLI 共用 `pluginUpdateOptions`，支持可选包名和 `--check`。`pluginInstallOptions` 和指定包的更新命令支持 `--allow=权限1,权限2`。`pluginPermissionsSchema` 拒绝通配符、重复权限和插件注册表访问。清单最多声明 32 项权限。命令用 `pluginGrantsSchema` 校验完整授权集合，可另含仅在 JavaScript 清单中声明的 5 种基础能力。`PluginUpdateResult` 按包返回操作前版本、查询到的最新版本及处理状态。

`ChatSnapshot.sidechatRuntimeIds` 列出当前身份可在原旁聊中选择的 Runtime 配置。缺省时仅允许调整当前配置的模型与推理强度。跨配置选择保留 conversationId，下一轮使用新的原生会话。
