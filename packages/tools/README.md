# @hi-harness/tools

`manage_config_variable` supports three actions. Use `list` without a prefix for root namespaces. Pass `prefix` to list immediate child namespaces and keys; get one key for its value options and meanings. Invalid paths return the nearest valid level. Use `get` with a key to read its configured value (null on a trait means follow the base). Use `set` with key, value and userQuote for one explicit lasting request in the current run. Invalid values return the selected key’s choices and meanings. Main, Goal, and HH-managed native sidechats use the same host-verified quote check. Reply language updates the existing PA profile files. Main response style uses the same scoped settings store as the desktop, with null clearing a trait override and voice=`default` resetting the base.

定义 Goal / Task / 进展及协调工具，并提供可执行入口 `createGoalToolService(storage, options)`。默认注册 11 个存储工具；装配 advance、notify 后增加 `goals_advance({goalId,instruction})` 和 `goals_notify({summary})`。入参以 `goalToolInputs`（Zod）为唯一定义，`goalToolDefinitions` 的 JSON Schema 由它生成。工具名只用字母、数字和下划线，满足模型 API 与 Harness SDK 的命名限制。

goals_create/list/get/edit 管目标；tasks_create/list/get/edit/delete 管待办；goals_publish_progress/list_progress 管发布给用户的汇报。Goal 状态经 goals_edit 的 state 修改。数组修改一次仅允许 append、replace、remove 之一，序号从 1 开始并绑定 expectedRevision。

Agent 创建、删除本人负责的 Task，或变更其状态、负责人、核心要求前，须取得用户的明确同意。聊天中的明确答复有效。仅整理 description 的表达并保留原意时可直接编辑。工具输入说明在调用前提醒，成功回执再次提醒核实授权；缺少授权时应尽可能还原并如实告知。桌面直接操作免发该提醒。

Agent 的 goals_create 成功回执返回成功提示、title、goalId、goalSessionId、goalCount、revision 和核对提示；goalCount 为该主体在当前 Agent 下全部状态的可见 Goal 数量，含本次新建普通 Goal。完整定义通过 goals_get 读取；桌面创建接口保留完整记录。

goals_create 成功时通过 defaultSchedules 返回实际登记的计划 ID、用途、规则、时区、状态及下次触发时间。

Agent 调用 goals_edit 成功后返回 goalId、revision 和实际变化的字段名 changedFields。标题、描述和领域只列字段名；规则、验收条件和状态变化时返回生效值。无实质变更时 changedFields 为空。完整 Goal 可用 goals_get 读取，桌面编辑返回完整记录。

Agent 调用 tasks_create 成功后返回 taskId、title、归属和 revision。有复核时间、截止时间或未完成的前置任务时，返回实际的 checkAt、dueAt 或 blockedBy。回执保留对应 worker 的未完成数量、适用的授权提示和告警。完整 Task 可用 tasks_get 读取，桌面创建接口返回完整记录。

Agent 调用 tasks_edit 成功后返回 taskId、归属、当前 revision 和实际变化的字段名 changedFields。标题、正文和提交的前置任务列表只列字段名。负责人、状态、复核与截止时间、合并后的验收条件、计算出的阻塞项有变化时返回生效值。待确认材料新建或换版时，返回确认 ID 和创建时间。无实质变更时 changedFields 为空。数量、授权提示和告警沿用现有规则。

宿主通过 `onGoalCreated(context, goalId)` 接收仅创建成功的注册信号，通过 `onGoalChanged(context, goalId)` / `onTaskChanged(context, taskId)` 接收已成功保存的创建、编辑、状态变更及 Task 删除，用于定向同步时间触发计划。新建安装从创建信号登记，存量通过宿主升级补装，不能因普通编辑或读取给存量补装。读取与被拒绝的修改不通知；创建的两个回调独立执行，任一失败仍保持业务成功并追加 `warnings: ['trigger_registration_failed']`（保留原有告警），不诱导重建已保存的 Goal。宿主负责日志与定向重试；业务保存至首次持久注册意图之间不是原子事务，重启只能恢复已登记的意图，不能扫描存量补洞。 Agent 成功编辑 Task 时，宿主还可从此回调获得变更前后状态和已验证的运行来源，供用户主动委托的任务交付结果。

返回 Goal 的四个工具在描述中区分 hi harness 的 `homeConversationId` / `goalSessionId` 与原生执行器的 `sessionKey`，明确前者不能用于 `sessions_history` / `sessions_send`；不改变返回字段或自动映射原生会话。原生云端工具不经本地 ToolService，以上说明不构成本地执行拦截。
Task 归属不在模型参数中：Runtime 调用由宿主的 `taskOwner(context, origin)` 绑定（Goal 会话归该 Goal，其他会话归该会话），桌面目标页等可信入口直接给出 `invocation.taskOwner`。tasks_list 默认只列当前归属，scope=all 列当前主体全部任务；跨归属只读，修改返回 task_owned_elsewhere。Agent 创建人工待办或将原 agent Task 改由用户负责时，成功回执提醒核对用户对建项或接手该任务的明确授权；未经授权时请用户确认如何纠正。worker=human 的创建回执附带 humanTasks：当前归属与全局未完成数量，超过 7 / 16 条时给出整理提示，不拒绝创建；worker=agent 附带 agentTasks，超过 12 条时同样只提示。tasks_create / tasks_edit 接受 checkAt 与 dueAt（date 必填、time 选填、timezone 缺省宿主时区），由宿主展开为带偏移的绝对时刻后入库；警戒线晚于死线只回执告警，不拒绝写入。Goal 归属的任务仍受 Goal owner 校验。

Task 字段区分 title 的动作与对象、description 的定义/当前有效业务节点/批次范围及必要 Markdown 操作入口、doneWhen 的验收条件。合批事项可维护每单办理事实，不因禁止流水账而阻止有效更新；执行过程与汇报历史仍放笔记/Progress。tasks_create.worker 必填且无默认，遗漏返回 invalid_input、不写入；tasks_edit.worker 可选，存量数据与 storage.create 默认契约不变。worker 按实际推进责任分类：agent 承担目标内可代办的跨轮交付；human 仅记录不可替代或用户明确保留的具体动作，材料先由 Agent 准备。业务归用户、被点名、工作复杂或工具暂不可用不把整项转给人。材料就绪且推进必需的方向/授权选择应提交原 Agent Task 的 confirmation，进入任务页待确认；登记不代表已获授权。无前置阻塞不构成代办授权；提醒、已读或周期结束不代表完成。Schedule 不自动滚动 Task。

模型创建前分开核对责任与用户知情，沿用已确认请求与范围。已授权范围内明确分配的工作先分开 Agent 可代办部分与必要本人动作，后者及待本人审批可去重入板；超范围、责任不清或 Agent 新建议增加用户承诺才问，内部 agent 拆分不逐项访谈。明确硬截止写 dueAt，未明确用 null；仍安排保守未来 checkAt（宿主时区当日 15:00 / 21:00 / 次日 15:00 的未来窗口），反馈中说明是可调整的暂定复核而非硬承诺。到期核实完成与新事件，未完成合理更新 checkAt，不擅改 dueAt，不通过一分钟改期反复提醒。新事件先维护 Task 的定义、验收、时间、状态和入口，再反馈；相容审批批次维护每单事实，一单结束不等于整批完成。

用户指示创建后须反馈实际结果、分工和时间，agent 也不例外；Main/Goal 交接保留原话、授权、分工、硬截止/暂定复核及 Main 的反馈责任。以上协作、默认复核、授权与回执是 Prompt / Skill 约定，不是服务端审批门禁、自动延期或自动回执引擎；本次新增硬校验仅 worker 必填，工具成功不证明授权或用户已知。完整维护流程归 hh-goal。

进展工具要求 summary 和 content 面向用户，以目标、待办等业务名称说明事实；内部目标、任务、会话或执行 ID 只用于相应工具的 ID 参数。

记忆洞察可在已托管、归属当前用户且仍活跃的 Goal 会话中传入 `dedupeEvidence`，另用 `evidenceRefs` 提供可核对的来源。`dedupeEvidence` 只接受 `issuedEvidence` 为当前主体、Goal 和轮次核对通过的标识。标识须来自本轮同一次 `memory_search_local`：返回了 `sourceKey` 时必须带上它，并至少带一个候选 `memoryId`；生成证据在发布时须仍是查询时的版本。校验失败返回 `evidence_not_issued`。宿主以该 Goal 和排序后的标识派生持久操作标识，跨事件、定时和重启返回已有汇报。传入证据去重时不能突破配额。标识只用于去重，来源与结论由调用方核对。

goals_notify 的说明要求先判断用户关系、有用增量与知情时效；逐条提醒命中或约定汇总到点用 now，仅供下轮参考用 next。Main 仍独立核对用户可见交付。goals_publish_progress 是唯一的进展写入口，写给用户的金字塔式汇报；每个目标每 3 小时（北京时间固定窗口）最多 2 次，超出返回 publish_quota_exceeded 且不写入，返回值附带剩余可汇报次数；force 仅供真正重大的问题突破配额。汇报不通知主聊，即时告知用 goals_notify。

协调工具只接受 RuntimeHost 解析的当前 `ToolOrigin`，未托管的原生会话返回 `managed_run_required`。advance 由 Goals 校验主聊来源、目标 owner 和 active 状态，再进入现有会话队列；notify 由 Notifications 从来源 Goal 会话查目标及固定汇报主聊。模型不能填写来源身份或通知目的地。Runtime Service 丢弃外部 origin，按当前 SDK/native Session 重新解析；受托管的进展工具同时使用真实产品 runId。入队和通知使用产品 runId、callId、工具名组成的稳定操作 ID 去重。

```ts
const tools = createGoalToolService(storage); // storage 来自 openSqliteStorage
await tools.list(context, runId); // 11 个 ToolDefinition
await tools.invoke(context, { name: 'goals_get', input: { goalId }, callId, runId });
// → { callId, isError: false, output: Goal } 或 { isError: true, output: { error: 'not_found' } }
```

invoke 校验入参并补默认值（goals_list 默认只列 active，limit 默认 20）。身份和 workspace 只取自可信 context：goals_create 的 ownerPrincipalId 为 context.principalId，append_progress 的 actor 为 `{type: 'agent', id: principalId}`，operationId 为 `runId:callId`，同一调用重投只记一次。任务工具先确认 taskId 属于所传 goalId。

错误以 `{error}` 返回且 isError 为 true：unknown_tool、invalid_input（附 issues）、managed_run_required、not_found、forbidden、conflict、invalid_transition、invalid_dependency、invalid_item_number。业务 ApplicationError 附 message；数据库故障等意外异常照常抛出，由调用方处理，不当作工具错误。

分页 cursor 使用上次返回的 nextCursor，首次查询省略，不能填写页码。tasks_list 的非法游标返回 invalid_request 和纠正指引，沿普通工具错误继续当前 Run，不归类为未知执行结果。

`request_output` 也使用这一约定。已知的业务拒绝保留错误码与纠正指引，无法确认写入结果的异常继续抛出。

Runtime Host 仅适配 ToolService 的 list / invoke；参数校验、默认值、返回结构与 Goal owner / tenant / workspace 授权在本包统一执行。对无权访问的目标及其 Task / Progress 返回 not_found。

[完整工具设计](../../docs/architecture/goals/tools.md)。

`skill` 工具读取技能说明：name 接受 HH/本机个人技能名称，或原生执行器目录给出的 SKILL.md 绝对路径；path 仍是该技能目录内的相对路径。插件或自定义位置无需复制到 hi harness 即可读取，不改变安装和启停范围；文件读取不表示脚本已经执行或数据源已授权。发现与读取边界见 [Skills](../skills/README.md)。

bootstrap 在 createGoalToolService 中注入 advance / notify 业务操作；可选 names 仍支持收窄为只读工具集。端侧 HTTP 与原生插件共用该实例；不维护单独的只读 Schema、查询或默认值。Runtime 的列表工具默认只列 active；端侧目标总览显式传 `filter.states = 'all'`。相关回归见[steering-idempotency.integration.test.mjs](../../tests/conversations/steering-idempotency.integration.test.mjs)。

动态即 progress，由 goals_publish_progress 写入，不自动通知 Main。

## 交互卡片

模型通过 `request_output` 的 `content.type=questionnaire` 或 `form` 请求卡片。问卷的 data 包含 questions，支持 1–4 题、每题 2–4 项。表单在 data.input 中提供字段，可附带 interactionLock。宿主根据 content.type 生成卡片，表单 data 中额外的元数据会被忽略。内置控件读取 initData；新卡片的 template 为空对象，保留现有载荷结构与稳定 cardId。用户提交后，问卷回传 questionnaire/state/result，表单回传填写后的 questionList。

工具描述维护调用时必须可见的能力、读写属性、身份/目的地绑定及返回语义。request_output 明确用户可见投送，goals_notify 明确只交付主聊；二者受理都不等于用户已答复。具体场景的处理步骤由 Skill 维护，不在工具定义重复操作手册。

request_output 可在同一 Run 中调用多次，每条需有独立价值并遵守事项通知预算；它不结束 Run，也没有 end_turn 参数。Main 可向本会话交付；Goal 只允许原始 human 轮直接联系用户，后台轮在写入前返回 forbidden。若需用户响应，用 goals_notify 将问题交给主聊。正常最终回复避免重复已交付内容。

面向用户交付文件时，直接回复和 request_output.content.text 都使用完整绝对路径的 Markdown 链接。goals_notify.summary 在 Agent 之间原样交接，内部格式不限，但须保留文件名称和完整绝对路径，由 Main 转换成用户可点击的链接。界面上的文件定位与复制行为归 Desktop，不新增文件读取或传输接口。

需要本人直接交互的工具应校验宿主提供的 `ToolInvocation.origin.trigger`，只有 kind=human 表示该 Run 由所服务用户从当前聊天入口直接发起。event/session/缺失来源不满足条件；principalId、role=user、暂存消息和追加消息不能替代此判定。计划接入的 ask_user_question 应在自身调用入口采用该条件；当前包未实现或注册该工具，也未据此声明已有问卷硬拦截。

`events_search` 可单传 `eventId` 精确读取当前主体的一条已采集事件，返回 `items`（命中一条或空数组）。同时传 `eventId` 与 `page: {}` 时，按 UTF-16 偏移量从正文读取至多 2,048 个码元，字符串原样返回，其他值按 JSON 序列化。`page.field` 设为 `event` 可读事件 JSON。`page.find` 按字面量查找并返回命中附近的内容，区分大小写。保持其他参数不变并将 `next` 作为下一次的 `page.offset`，直到返回 null。查找模式会保留重叠匹配，未找到时返回 `match: null`。按条件检索时使用来源、时间、关键词和分页参数。该工具只查询 hi harness 已采集事件，不覆盖未采集的来源历史；工具说明明确冷启动和空结果的边界，需要历史材料时改用已授权的来源读取能力。具体厂商的补查路径由领域 Skill 维护。

定时工具沿用 `schedules_*`。create/update 支持 target、sessionPolicy 和可选 startWindowSeconds；create 省略 target 或传 null 时绑定原始发起会话，默认 reuse，直接投递而不经过 Decision。update 的 target:null 恢复计划的原始发起会话，不是本次调用者会话。显式 `{type:"decision"}` 才走事件路由，需要启用 Decision，不保证精准投递；此模式不接受 sessionPolicy / startWindowSeconds，切换时清除继承值。Goal target.id 使用 goalSessionId，不是 goalId；Main 使用 hi harness conversationId。fresh 仅清空原生历史，沿用业务 workspace、工具和权限。旧 Main 无 target 计划仍走 Decision。`missedFirePolicy` 默认 once；list 的 state/limit 默认 active/20。工具 Schema 不强制调用方填写默认参数。相关回归见[schedule-tools.integration.test.mjs](../../tests/scheduler/schedule-tools.integration.test.mjs)。

## 本机材料与产品历史

`conversations_history` 按业务会话查消息，按 Run 查一次执行，或按业务会话和运行时 Session 查执行记录。支持带时区的时间窗、字面关键词和 Rust 正则。可选 kind 在关键词或正则匹配前筛选消息类型：human 只查本人输入；tool、tool_call、tool_result 在 Run 或运行时 Session 范围内查工具调用及结果、仅调用或仅结果。继续翻页时将 `nextCursor` 原样填入 `cursor`。旧的纯业务时间线仍可用数字 `afterSeq`。

每次请求最多检查 10,000 条消息或执行块、100 个候选 Run，读取最多 4 MiB 原始记录。被类型或时间排除的记录也占用扫描预算。超过字节上限的单条原始记录标为未查完整。超限或未查完整时，回执给出 `partial`、原因及已查范围。查完再裁展示：本页消息 JSON 合计超过 8192 个 Unicode 码点时，每条保留类型、时间和最多 128 个码点的正文；仍超限才省略较旧消息，并列出数量和时间范围。展示省略可重查原页或缩小时间窗。`nextCursor` 继续检索下一页。

`createWorkspaceReadToolService({read})` 提供 `workspace_read({path})`。Runtime Service 先核对当前 PA 或 Goal 的 scope/owner，或子 Agent 完成回执结果所属的当前身份分区，再由 @hi-harness/fs 读取本机普通 UTF-8 文件；拒绝越界、符号链接、目录和超过 1 MiB 的文件。不接受来自模型的 root、scope 或主体，不授予任意文件、写入或执行能力。技能及附属资料使用现有 skill 工具；skill_not_found 返回当前目录的纠正指引，不创建虚假技能别名。

## 会话产物

`createArtifactToolService({present})` 提供 `present_artifacts`，Schema 由 Zod 统一生成。模型只传 ref/type/title/description，宿主按当前托管 ToolOrigin 绑定会话、Run 和文件预览根目录；未托管调用拒绝。未知副作用异常交给 Runtime 处理，不作为可重试业务失败。协议见 [会话产物](../../docs/api/conversation-artifacts.md)。

goals_create 的说明允许从自然持续托付形成有限职责并创建，已有明确对象不另设创建确认；探索点子或一次性查询不自动创建目标。description 保存路由所需的职责范围，rules 区分用户约束与 Agent 当前工作判断。创建不启动执行，Main 使用 goals_advance 交接当前可推进工作。此次仅更新工具说明，与 hh-goal/产品 Prompt 对齐，不改变字段、状态、授权校验或持久化契约。

tasks_edit.patch.confirmation 提交可决策材料并自动进入 awaiting_confirmation；任务保持 agent。状态编辑不能跳过确认转任意其他状态；材料变化产生新的确认 ID。确认只能由认证用户入口处理，不新增代答工具。Agent 工作中的方向、方案、授权和验收选择不再单独创建 human 待办。

tasks_edit.patch.confirmation 提交可决策材料并自动进入 awaiting_confirmation；任务保持 agent。状态编辑不能跳过确认转任意其他状态；材料变化产生新的确认 ID。确认只能由认证用户入口处理，不新增代答工具。Agent 工作中的方向、方案、授权和验收选择不再单独创建 human 待办。

`createOutputToolService` 仅向模型提供 request_output；文本使用 content.type=text，卡片与产物使用 questionnaire / form / artifacts + data，外发使用 external + channelId + data。宿主直接按 content.type 构造卡片并返回 card。后台返回 accepted 仅代表已受理；按渠道回执判断交付，不把 unknown_outcome 作为可重发失败。

`request_output` 的工具描述要求填写调用原因 `reason`，并接受可选的来源复核方法 `recheck`。默认方法与作用域见[统一输出](../../packages/notifications/output-source-recheck.md)。

混合主动提醒的 actions 参数、每项截止与原文要求见[逐动作复核与行动窗口](../../packages/notifications/output-source-recheck.md#逐动作复核与行动窗口)。

`createRuntimeEnvironmentToolService({read})` 提供只读工具 `runtime_environment_info({})`，用于产品排障（如内置 `hh-troubleshoot` 技能）读取当前 hi harness 版本、运行环境、接入的 Harness Adapter、非敏感模型选择与代理存在标志；不读取也不返回凭据、密钥、私密消息或敏感本地路径。
