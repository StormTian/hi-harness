# @hi-harness/context

An explicit communication-language choice occupies a dedicated line in USER.md. AGENT.md points to that preference. The host updates both with the same per-file locks used by profile settings and memory projection. Changes preserve user-authored content and the system-managed memory block. Clearing the choice removes only these lines.

会话准备告警按基础编译起点记录消息筛选、历史摘要、活跃 Goal、任务看板、快照差分、排队消息、事件材料、各提醒和最终组装的起始偏移及持续时间。消息、Run、Goal、任务和事件仅记录数量。

会话记录按 Run 的落库顺序与修订号复用已发布的 JSONL 前缀。历史不变时不写文件，只增加 Run 时只序列化新增行；历史被修订、重排、缩短或文件被外部改动时重建。重启或缺少修订信息后首次归档走完整快照。完整快照和追加内容均按块写入。写入计时包含 JSON 编码，同时记录编码耗时和实际字节数。

会话编译并行准备工作区上下文、本轮输入和历史。技能与记忆读取等待工作区就绪，Goal 的 USER.md 与空白模板同时读取。独立分支完成后按固定顺序组装 instruction 和 continuation。

Goal 超过 6 小时未发布进展的兜底提醒（原 `goal.progress-reminder`）已移除，不再因空窗期催发进展。Goal 上下文快照与 `goal.md` 的「最近进展」改为紧凑摘要投影（保留 `progressId`、时间、类型标签、摘要、任务与引用提示），不再将历史正文铺进每轮上下文；需要历史正文或附件明细时由模型按 `progressId` 调用 `goals_list_progress` 读取。Decision 事件路由继续直接读取原目标进展数据，不受此精简影响。

`compileDecisionContext(input)` compiles a validated DecisionInput into the shared state and per-event/target questions used by DecisionProvider. Shared state includes events, source background, last advancement, subscriptions, user profile and previous target judgments. Each Goal question carries only its own identity, description and progress; todo remains in the input contract but is not included in model context. Main questions also carry all candidate target materials from the current batch, preserving their responsibility context. Explicit targets only receive a routing question for that target. Product instructions come from the prompt package. Questions refer to the original event/routing-rule indices even when an explicit target filters out other candidates; the original input remains unchanged. A source-provided `Event.decision_preview` replaces only the model-facing body/context.

The input is a caller-owned snapshot. This function does not query or modify goals, files or session state. The broader ContextService interface for Run context, checkpoints, summaries, handoff and memory remains a draft.

Decision 上文分别来自 Event.context 和宿主提供的 last_advancement；来源可提供 decision_preview 作为判断副本，编译器不查询渠道或历史。产品事件入站一次判断一个 Event，来源自身可以把同会话多条消息组织为一个 Event。

Task injection orders by urgency: a Goal gets six time buckets (`已过死线` / `已过警戒线` / `今日死线` / `今日到警戒` / `3 日内` / `其余`), human worker first and oldest first within a bucket. Detail degrades as a Goal accumulates tasks — full entries first, then id/title/time only, then id only — and tasks overdue past the display window are counted rather than listed, with merge-or-cleanup guidance added when the set grows large. Main receives only its own conversation Tasks, conversation-owned human Tasks, and an index of Goals whose Tasks reached their check point or deadline; Goal-owned human Tasks stay in their Goal context.

Goal conversations render `goal.session` from the supplied `GoalContext`: the current Goal, open tasks and recent progress, as fixed-order text. Goal and Task revisions accompany their own relative edits; unrelated bookkeeping fields (generation, update timestamps, scope, home conversation) are left out. A revision-only change does not generate a business delta. A new native session receives the full state in `instruction`. For the same live session, `goal.delta` sends only changed definition fields, ordered rule/completion-criterion edits, changed task fields keyed by task ID, and new or corrected progress entries keyed by progress ID. Unchanged items are omitted. Task removal only means leaving the open-task set; progress leaving the recent window does not delete history. Empty ordered lists are explicitly cleared. The delta describes changes that already happened: when a tool has supplied the current or a newer entity revision, the model must not replay those edits; an uncertain baseline requires reading current state. Task blockedBy is derived from dependency states and may change without that Task revision changing; its independent set additions/removals are not gated by the Task revision. This is a model-facing interpretation contract, not a host-side idempotent patch executor. Runtime Service reads and authorizes fresh business state before compilation; Context does not query storage. The host advances its session-local baseline only after a successful Run, using that Run's frozen snapshot. Failed/cancelled turns reset it; unknown outcomes await reconciliation. Restart or native-session replacement receives the full state again. Goal changes do not change `continuationKey`. Frozen requests remain unchanged across redelivery. See [context-after-compaction.integration.test.mjs](../../tests/conversations/context-after-compaction.integration.test.mjs).

运行中追加先以当前 Run 已发送的冻结快照作一次比较：Goal 未变不重贴定义，已变仅列字段和条目差异；缺少可靠基线时补发明确标记的当前快照。追加仍清除该原生会话的增量基线，不能把接纳当作已消费；后续输入重新建立基线后再做差分。这样不把“已接纳追加”当成“已消费”，也不会在目标先改变、随后撤回时省略撤回内容。

Goal 列表顺序、序号和 Task/Progress 增量的解释随 goal.delta@1.2.0 进入实际状态变更输入，不在常驻 Goal 角色里重复整段协议。业务变化的计算与持久基线不变，原模板继续保留；移出未完成集合不据此推断任务完成或删除。

instruction 和 continuation 作为原生轮次输入文本发送；其中的宿主上下文使用 `<system-reminder>` 与用户当前原话分隔。共享的 conversation.system 与 Main/Goal 固定职责由 Runtime Service 编入原生 systemPrompt，不再由 Context 放进 user 输入。Goal 增量按字段和条目发送；规则及完成条件的插入、删除、替换按输出顺序执行，序号相对于每步执行前的列表。Codex/OpenClaw 运行中的压缩通知会清除 Goal 与动态上下文基线，下一轮补发当前快照。补发发生在下一次 hi harness 编译，不是在当前原生循环内立即插入；Pi 同样上报 context_compacted。原生会话仍可续用时，压缩后的下一轮直接读取新增消息并补发当前宿主快照；只有需要恢复历史时才读取旧执行正文和归档。上述追加行为仅指统一 deliver 编译路径，旧显式 chat.steer 仍直接发送输入文本。

See [Event and Decision](../../docs/api/event-decision.md).

恢复会话时，已接纳的 steer 作为用户历史补充，保留“仅确认接纳”的边界并沿用历史预算；unknown/not_supported 不进入模型上下文，也不在下一轮自动重放。

主聊自我介绍以每轮 AgentDefinition.name 为准，旧人设、Soul、事件和历史名称不覆盖当前名称。新建 AGENT.md 不再写死助手名称；已有文件保持原文。更名通过下一轮上下文增量送达，不改变 continuationKey 或底层 Session。

compileConversationContext 已实现会话上下文：消费上层 Provider 解析的 AgentDefinition，经 @hi-harness/fs 准备 PA Runtime Service workspace、读取 Soul。主聊用 conversation.main，Goal 会话用 conversation.goal，只渲染随会话变化的名称、资料与目录；共享原则和固定职责由 Runtime Service 放入原生 system，当前会话类型取自 conversation.purpose。主聊额外注入 workspace 内的 AGENT.md / USER.md，缺失时由模板生成，Agent 可直接编辑，下一轮生效。Goal 会话只读 USER.md，不读 AGENT.md，也不创建文件：文件缺失或仍是未填写的产品模板时省略。入参 `userIdentity` 由宿主解析后传入，身份首次全量注入，后续只在变化或增量基线失效时补发，不改变 continuationKey。USER.md 在会话进行中被修改时，Goal 会话也会收到更新提醒。每次编译产出两份输入并随请求冻结：instruction 用于新的原生会话，含会话上下文与恢复历史；continuation 用于仍在的原生会话，只含本轮消息，必要时附记忆更新提醒。continuationKey 标识会话上下文，变化时改发完整输入。恢复历史取最近 5 轮完整 Agent Loop，64K 字符以内再补更早的人类消息，其余截断；完整记录写入 workspace/conversations/<id>.jsonl 供 Agent 查阅。PA 目录与底层 Runtime 的 cwd/workspace 独立。Provider 可以来自本地或云端，Context 不负责获取远程配置。原生私有推理不用于交接；切换 Runtime 时的自动摘要尚待实现。Prompt hooks 在 Runtime Service 装配层应用后随请求冻结。

默认应用每轮从当前可信账号读取安全 AccountView，将显示名和登录标识渲染为 userIdentity。首次在 USER.md 内容前插入宿主身份段，continuation 复用成功快照，只在身份变化或基线失效时通过上下文提醒补发，统一 deliver 的追加也沿相同编译路径。身份段不写回 USER.md；文件被修改或清空不影响它。未知账号资料时不编造姓名等信息，旧显式 chat.steer 仍不经过该编译链。身份和 USER.md 目前都位于 instruction/续轮文本，不在原生 systemPrompt。

常规批次中，Goal 会话接收渠道事件时，每条包含 `eventId` 和完整的 `body`，保留正文的 JSON 类型。需要渠道元数据或当时的前文时，使用 `events_search({eventId})` 读取原事件。事件按批次顺序排列。即时执行、当前轮追加和暂存后补送使用相同格式，do 和 wait 不分组。主聊沿用完整事件批次；Decision 继续使用来源上下文和判断预览。恢复既有会话历史仍沿用上文的历史预算。

当运行环境提供支持分页的 `events_search` 时，当前批次和本轮待补送的事件共用 24,576 个 UTF-16 码元的材料预算。超出时标记 `partial`，保留事件顺序和 ID，优先完整保留短正文，长正文展示首尾。仅预览无法确认完整内容，需按 ID 分页回读。最低限度的索引和交接摘要本身可能超过预算。此预算不包含用户消息、系统提示、历史和工具定义，原生会话仍负责历史压缩。

已接纳的 steer（包括事件与会话消息）只用于恢复历史，并按真实来源标注，不再进入 queued-events 增量以免重复行动；原生已接纳不等于已消费。held 消息继续在后续轮次补充，unknown 不自动重放。

`createSessionReferenceService` 根据本轮可信身份列出来源、读取用户选中的会话并冻结私有快照。只接收来源适配器提供的人类/助手正文；列表不读取正文；来源的 urlOrigins 声明可识别的多个 URL Origin，具体路径与内容授权仍由来源校验。发送材料包含前 3000 个 Unicode 字符和完整快照路径，超过 16 MiB 拒绝；快照按账号、Agent、主体隔离，文件权限 0600。历史是资料而非当前指令，完整文件访问仍受 Runtime 权限约束。

preview 只按 64 位快照 ID 读取当前账号、Agent、主体隔离目录；不接受路径，不重新访问远端。其他作用域或缺失快照返回不存在。

准备结果中的 sourceUrl 保留用户明确引用的原始链接，作为界面复制用途的独立字段；它不进入 contextText 或快照。普通链接粘贴是否转换由客户端的显式 @ 操作决定。

动态上下文统一走消息追加：Context 冻结助手名称、USER.md、Main 的 AGENT.md/Soul、账号身份及 Skill 目录，成功 Run 建立会话基线；运行中明确当前轮已接纳的追加更新该 Run 的已发送基线。下一轮按内容对比，通过 conversation.context-updated 补发变化的非文件部分；USER.md 变化通过 current_user_profile 传递最新正文（或清空状态）；Main 的 AGENT.md/Soul 变化由 conversation.memory-files 提示绝对路径，提醒不影响当前任务时按需阅读，不重发正文（首次 instruction 仍含正文，Goal 仍按字段/条目）；清空显式移除旧内容，不依赖文件修改时间。身份同样按快照差分，不随未变化的普通续轮重复；本轮可信发起者标记仍逐条保留。没有可靠基线、失败/取消、未知追加交付或收到压缩事件后，下一次输入补发非文件快照和记忆文件路径提醒；unknown 等原 Run 核对。首次 Goal 全量及后续 Goal 增量均置于 system-reminder。旧消息与原生 systemPrompt 不因这些动态数据而改写，也不调用 fork/resume；模型、cwd、权限或显式原生 systemPrompt 配置变化仍遵循原有 Session 替换规则。Skill 目录包括 SKILL.md 内容摘要，正文变化会更新目录版本并提示再次使用前重读；附属指南文件变动的检测未包含在本次实现内。

统一 deliver 的 steer 使用 conversation.steer@1.3.0，逐条标明原 Run 的可信发起者、本条类型、来源及接收会话，保留完整新增正文，不重贴原始任务。可选输入 `steeringNoticeSent` 表示同一 Run 已确认发送过简短追加提示：仅在其不为 `true` 时附一次“本条是当前 Run 的追加输入，请结合前文处理”。宿主在原生明确接纳到当前轮后设置；已确认的提示标记在本 Run 内保留，不随状态基线失效或压缩清除；这不是业务消费或任务完成回执。未完成工作、原任务与回复义务的固定规则沿用常驻 conversation.system@1.18.0 §3.3，不逐条复制。Main/Goal 来源仍取可信 trigger/sourceRef 和宿主解析的 Goal 名称，不能核实时明确标为其他会话，不从正文猜测；事件补读使用本条可信 inputTrigger，不使用原 Run 的旧批次。

同次 continuation 将 Goal 快照／增量、上下文变化、记忆文件路径、事件、记忆召回和当前输入元信息合并为一组宿主 `<system-reminder>`。非用户来源正文作为来源材料放在该提醒内；用户本人正文（含待补充的用户消息）完整保留在提醒外。context-updated@1.2.0、memory-files@1.1.0、goal-report@1.2.0、input-message@1.2.0 与 steer@1.3.0 是由 Context 包围的片段，不自行嵌套提醒；旧版本保留。只拆除可信 platform/user-goal-edit 宿主通知的已知首尾包围。提醒内来源材料的保留 system-reminder 标签仅在注入副本中转义为字面文本，不删除正文或改写原始消息；提醒外的用户原话不变。首条 instruction 仍保留会话资料、技能、Goal 状态与恢复历史，当前输入置于历史之后，普通续轮不重复这些未变化的资料。

主聊新的底层 Session 首条 instruction 附 active Goal 简表（ID、标题及简短描述），不带规则、任务或进展；通过 goals_get 查看详情、goals_list 查询最新列表。普通 continuation 不重复此初始化快照。宿主负责按账号/Agent 加载 active 目标。

hi harness 初始化时由 Runtime Service 生成 Agent workspace 内的 `enterprise-context.md`。通用 Context 层只负责生成、读取和注入，企业发行版通过 `RuntimeServiceDependencies.enterpriseContext` 提供企业身份资料和工作背景。缺少加载器时仍会生成只包含协作规则的基础文件；已有文件不被覆盖。Main、Goal 和原生旁聊只将该文件放入 systemContext 的单个 enterprise 区段，由 Conversations 一次装入原生 systemPrompt；不进入 instruction / continuation / nativeInstruction，也不加入 query 的 system-reminder 或记忆文件变化提醒。原生会话继续执行时沿用同一固定系统提示，文件变化通过宿主现有 systemPrompt 更新路径生效。内容不写入账号状态、雇佣类型或外部授权字段。

企业上下文支持区分姓名与昵称。提供两者时分别显示，值相同只显示一次。仅提供旧资料时沿用原有姓名显示规则。已核实的性别随姓名显示在个人身份，职类和工作职责随部门显示在组织归属。生成和读取使用同一字符上限，读取允许 UTF-8 的多字节编码。

企业资料加载按账号、Agent 和 workspace 在进程内限频：距上次获取尝试不足 24 小时直接跳过，满 24 小时后的首次调用再获取；并发调用等待同一次获取。失败或未返回资料也进入冷却期，保留已有文件，失败仍向当前调用方抛出。运行期间新增的账号和 Agent 在下一轮纳入。停止服务时等待当前轮结束。请求鉴权和技能查询独立于刷新。

Goal 汇报在当前触发、待处理补充和运行中追加中标记为 `Goal Session「名称」 · Goal ID`。名称由宿主按消息中可信的来源 ID 读取当前 scope/owner 下的 Goal，未找到或无权访问时只保留来源 ID；不接受正文自称的名称，也不修改通知原文及幂等身份。此标签标明来源，不表示 Main 已处理汇报。

Prompt 分层：共享理念、实体、授权与证据边界、会话分工、技能使用原则归原生 system；Main/Goal 固定交互、推进、交接和目录规则分别归原生会话规则。名称、AGENT.md、USER.md、Soul、身份、技能目录、Goal 状态、事件和恢复历史属于宿主快照或增量，使用 system-reminder；当前用户消息保持原文，置于提醒之外。标签是文本边界，不授予权限或改变原生消息角色。旧提示版本保留，当前版本由会话编译器和 Prompt manifest 指定；模型遵循效果仍需真实测试。

Goal 增量使用 goal.delta@1.1.0：固定标注“宿主业务状态”、Goal 名称/ID 和变化部分；定义字段用“设置”，列表用插入/替换/删除，删除带原内容，实体版本仍随变化提供。它是已有快照的比较结果，不将来源会话正文中“已修改”的说法升级成宿主事实，也不推断变更主体或新建自动通知。

恢复到新底层会话时，成功的 skill 工具返回仅保留读取事实，调用参数与完整原始记录仍保留；错误返回和业务工具结果不省略。上下文提醒明确区分内容变化与差分基线缺失后的快照补发；后者不表示技能修改，也不改变追加消费确认机制。

来自 user-goal-edit 的 platform 追加标注为“用户在目标页面直接操作（hi harness 状态通知）”。保留原 Run 发起者和工作，不当作事件批次重新查询。

目标页面状态通知在存储及主聊中保留完整前后对比。编译所属 Goal 的输入时，仅对本轮自动差分／快照已明确覆盖的值省略重复正文，保留用户来源、操作、字段；其他并发变化仍走原差分。已完成／删除任务、未覆盖的旧值、变更后又恢复原值而没有差分的情形，以及不能完整解析的分片通知均保留明细。只处理可信 platform + 当前 Goal 的 user-goal-edit 来源，不改写用户消息、其他 Goal 消息或原消费水位。

Decision 模型材料以带原始索引名称的文本分段呈现（events[i].event、routing_rules[i]），展开宿主 description/progress/todo 中的 JSON 文本，保留原有字段和值。来源事件不按厂商字段裁剪，目标映射仍由 questions 的 request_id/target 持有。decision.role@1.1.0 说明字段路径对应文本分段；decision.main-event@1.1.0 允许 Main 从其他候选分段读取目标进展与待办。

后续目标批次在上下文末尾以“本条事件此前的目标判断结果”逐条列出目标标题和判断值。多事件接口按事件序号分别列出；来源事件标识与目标 ID 继续用于内部关联和交付。

技能目录使用 conversation.skills@1.3.0：skill 可用时优先按当前目录名称或 SKILL.md 路径读取入口和相对附属文件，不以目录展示代替正文读取，不根据旧经验猜测技能名称。

Goal 当前触发、暂存汇报和运行中追加通过 conversation.goal-report@1.2.0 标注来源及材料类型，正文随同次宿主提醒一起发送，不再逐条重贴 Main 的固定通知判断规则。Goal 汇报不是用户新指令或临时子任务回执；通知时效、主聊独立判断、原任务交付和授权边界继续由常驻 conversation.system@1.18.0 §3–§4 约束。来源仍由绑定 Goal 读取，原正文与幂等身份不变。

主聊人设文件在续轮实际发生个性化改动时，提示及时重读并遵循最新表达约定；相同内容不重复提醒。

PA 创建时记录 App 展示语言。缺失 AGENT.md 时，设置预览和主聊初始化使用同一份人设：简体中文选 `memory.agent@1.4.0`，英文选 `memory.agent.en@1.4.0`，语言未知时选英文。切换界面语言保留已有文件，后续按用户的约定和实际交流反馈局部调整。已有 PA 未记录初始语言且文件仍缺失时采用当时的展示语言。主聊和设置读取逐字匹配 1.0.0–1.3.0 旧中文默认的文件时，沿用原有的中文兼容视图，不重写磁盘；自定义、留白和手动清空的文件按原样读取。

仅首次尝试加载新版替换旧默认时最多等待 3 秒。超时或加载失败继续使用原人设；同一运行时进程内不再尝试，超时后到达的结果不应用。

`createSessionReferenceService` 根据本轮可信身份列出来源、读取用户选中的会话并冻结私有快照。只接收来源适配器提供的人类/助手正文；列表不读取正文；来源的 urlOrigins 声明可识别的多个 URL Origin，具体路径与内容授权仍由来源校验。发送材料包含前 3000 个 Unicode 字符和完整快照路径，超过 16 MiB 拒绝；快照按账号、Agent、主体隔离，文件权限 0600。历史是资料而非当前指令，完整文件访问仍受 Runtime 权限约束。

preview 只按 64 位快照 ID 读取当前账号、Agent、主体隔离目录；不接受路径，不重新访问远端。其他作用域或缺失快照返回不存在。

准备结果中的 sourceUrl 保留用户明确引用的原始链接，作为界面复制用途的独立字段；它不进入 contextText 或快照。普通链接粘贴是否转换由客户端的显式 @ 操作决定。

Main 的任务看板使用 conversation.task-board@1.3.0，区分 Agent 推进责任与必要本人动作；具体创建、协作和校准策略归 hh-goal。此版本仅替换提示策略，不改变任务选择、时间桶或截断方式。

任务快照、增量与 Goal 工作空间保留 awaiting_confirmation 和对应材料；不能把它当已完成过滤，也不能在新一轮把等待决定误当可直接执行。

进行中与待确认均进入未结束任务上下文，已完成/已关闭排除；状态独立于 worker。任务提醒只巡检 open/in_progress，不能以到期绕过确认。

Decision 的用户记忆题独立于逐目标路由；单次项目纠正、能力边界和成本告知可具有后续价值。

每批最多三个路由目标，各自回答 do/wait/record。原生 OpenAI Decisions 和 JEV 在事件的最后一个相关目标批次附加一道 record/trash 记忆选择题，复用事件正文与 USER.md，并带入企业资料。此前目标已有 do/wait 时跳过记忆题；本批出现 do/wait 时忽略记忆答案。只有所有目标均选 record 才采用记忆答案。其他 provider 和已有待补判事件沿用独立记忆请求及原路由结果。

来源提供路由预览时，路由题继续引用预览。记忆题引用原始正文和前文；只有与预览不同的字段才补入同一份输入，模型请求仍受序列化长度预算约束。

独立补判把本次读取的用户资料放在请求的 `user_profile` 区域，供同批所有事件共用。

上下文编译 Trace 包含角色文件、工作目录、Agent/用户记忆、启用技能及技能提示动作，仅记录名称、时间和错误状态，复用宿主 OpenTelemetry。

发行提供的企业上下文加载器返回已经渲染的 Markdown。公共包负责按作用域刷新、限长和原子落盘。没有加载器时不会创建企业上下文文件。

会话来源通过 searchable 声明查询能力；宿主根据声明展示搜索入口。

Main receives the selected reply style as a host reminder. Each explicit characteristic overrides just that preset default. An unchanged style is omitted from continuations, and clearing the last selection clears the previous reminder. Goal and sidechat inputs do not receive it. Missing or invalid settings inherit their defaults. If the optional read or render fails or exceeds its 100 ms budget, an existing conversation keeps its last known style. Without a prior snapshot, Main uses its usual defaults. A confirmed empty setting clears the old reminder.
