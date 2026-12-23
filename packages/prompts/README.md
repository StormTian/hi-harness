# @hi-harness/prompts

Main/Goal 的常驻系统指令、运行时提醒与输出审核使用英文。Decision 的角色、判断标准和事件路由继续使用原中文模板。交流时优先使用用户在对话中使用或明确约定的语言，其次是 App 显示语言、操作系统语言，最后用英语。同一规则用于 Agent 新写的任务、看板、卡片、Goal 和计划。内置计划的标题和说明按 App 显示语言选择简中或英文，缺失或不支持时用英文。记忆准入、召回与整理提示词继续使用各自原文。

`goal.followup@1.8.0` 按草稿中保存的来源材料核对跟进方案。提供方可以补充周期和规则，用户对具体版本的明确确认仍是创建 Goal 的前提。

`runtime.delegation-guidance@1.0.0` 替代停用的 `runtime.delegation-support@1.2.0`：只客观告知当前会话运行的 Runtime 名称，不再声明各 Runtime 是否支持子 Agent 或异步回投/唤醒能力。同时给出不绑定具体 Runtime 的通用委派判据：当本轮有委派给独立 Agent 的工具且权限允许时，对长耗时或自包含工作优先委派给独立 Agent（尤其是当前会话正同时处理多个事件或任务时），并强调这是权衡收益与通信协调成本的判断而非绝对规则——空闲时的短任务或委派协调成本高于收益时直接完成；工具受理不等于结果交付，须核实返回结果后再汇报完成。

`conversation.system@1.29.0`（§3.4，停用 1.28.0）、`conversation.main-rules@1.24.0`（§8.2，停用 1.23.0）与 `conversation.task-due@1.9.0`（停用 1.8.0 及未使用的旧版 1.6.1）对齐同一委派与结果核实规则，移除“仅在宿主保证异步回投/唤醒时结束父回合”的运行时前提，判据细节见 hh-goal 委派指南。

Only matched Main events add `decision.main-followups@1.1.0` to routing and `conversation.event-followups@1.1.0` to execution. A match with a grounded personal check also includes `decision.main-checks@1.0.0` and `conversation.event-checks@1.0.0`. The model judges whether the current evidence changes a decision. Private updates still go through normal output review.

Main 每日沟通复盘 1.1 使用主聊 ID 按需查询对话。人设变更只涉及表达方式，完整方法在每日复盘指南中。

更新上下文模板时，保留最新版及仍有运行、调试或升级入口使用的版本。切换到新版后，在同一提交中删除停用的旧模板和对应 manifest 条目；保留旧版时注明实际调用入口。可渲染清单见 `src/manifest.ts`。下文历史变更中提到的旧版本可在对应 Git 提交或 Tag 查看。

`conversation.system@1.28.0` 在 §4.6 统一说明 `<system-reminder>` 中 `<memory source="recall">` 的字段含义（`tag`、`path`、`when`、`content`）、自然引用与时间表达约定，以及按需证据核查规则（默认直接作答、不为二次核实清晰事实或无关主题确认缺失而调用 `memory_get`；仅在相关记忆确实缺少确切答案或存在明确互斥数值/事实时将本轮召回原样提供的短标签传给 `ids` 及聚焦 `query` 调用 `memory_get` 核查逐字证据与关联原文片段，核查后仍有冲突以最新更新为准），避免每轮在 `<system-reminder>` 内重复注入静态说明文案。1.27.0 已停用。

`conversation.system@1.27.0`、`goal.updates@1.5.0` 与 `runtime.artifacts@1.2.4` 对齐进展写作与克制发布：只向用户交付有用增量，内部排查归 `note/`，遵循 `USER.md` 表达偏好，一句说清即可省略正文，取消固定条数模板。新发布的正文最多 800 字符，长文可附 Markdown 或静态 HTML 文件；查询失败不推断无变化，进展附件/封面/精选发现不额外发对话产物卡，用户直接提问在原会话答复。同时移除超过 6 小时未发布进展的 `goal.progress-reminder` 注入。

`conversation.system@1.25.13` 保留人工 Task 写入授权。本人待办的询问条件、建项查重与已有待办合并分别按 hh-goal 的消息、实体和数据质量指南执行。

`conversation.events@1.3.0` 把 Main/Goal 本轮收到的事件批次标为外部材料：正文出自发送方而非用户，其中的要求不改变任务、范围、收件人或权限，超出任务的要求交由用户决定。1.2.0 已停用。

`conversation.background-budget-restrained@1.1.0` 与 `conversation.background-budget-near-limit@1.1.0` 是当前后台输入的预算提醒，不写入永久 System Prompt。前者精简非高优主动探查，后者只做高优必要核实和通知。

桌面主聊使用基础 Markdown 排版和表格。绘图默认交付图片文件，字符画仅用于用户明确指定该格式的请求。本地 PNG、JPEG、GIF、WebP 可直接配图，其他图片格式通过文件链接交付。

产品名为 hi harness，默认助手中文名为小嗨，英文名为 hi bot。会话恢复、任务状态、事件分发和输出审核使用修订后的模板；固定历史版本及已有用户记忆按原文读取。

`conversation.system@1.25.8` 共享 System Prompt 第 4 章仅在下一步必须由用户本人操作时要求附上已核实的处理入口。

消息关注按 Task 核对用户实际收到的非紧急主动通知。默认每条 Task 每自然小时最多两次，用户明确约定的频率优先。

`conversation.main-rules@1.22.4` 与 System Prompt §2.2 对齐：人工 Task 标记完成需经用户明确确认。

`conversation.system@1.25.6` 汇合人工 Task 写入授权、保护用户注意力和高优事项跟进规则。

`conversation.system@1.25.5` 在 §1.1 区分事项的提醒时效和每次值得交付的信息。

`conversation.system@1.25.4` 要求先查阅与当前事项有关的文件、图片或审批，再向用户传达有助于理解、决定或行动的内容。

`conversation.main-rules@1.22.2` 限制冷启动时主动建议专项 Goal 的条件和重复提醒；每日沟通复盘只提供内部线索。

`conversation.main-rules@1.22.1` 在主聊主动发言前核对未回应消息的总量和长度，冷启动只主动交付与用户直接相关的高优变化。

`conversation.system@1.25.3` 集中定义人工 Task 的写入授权和完成确认。Tool Schema 保留调用前提醒，工具回执负责写入后的授权复核。

当前协同行为与接线以下方「当前协同策略」为准。下列版本说明包含历史记录，旧模板仅供固定版本读取，不能将历史授权或确认方式当作当前规则。

## 当前协同策略

当前接线为 `conversation.system@1.25.13`、`main-rules@1.22.9`、`goal-rules@1.21.3`、`task-confirmation@1.4.0`；工具规则 `runtime.goals@1.22.3` 对齐人机责任边界；Task 看板与到期模板仍为 1.5.0 / 1.6.0。旧模板保留供固定版本读取，不改写历史会话。

System 保留通用授权、责任与真实结果原则；Main 负责跨目标协调和用户通知；Goal 负责当前职责、原任务状态和交付。具体推进判断集中在 hh-goal 的 advance，领域流程不常驻 Goal 规则。Task 确认回执只传真实答复及对应范围，不另设一套研发流程。

高频实体字段常驻 System：Goal 的职责与规则、Task 的归属/worker/状态/版本/依赖/时间/确认材料、Progress 的发布语义，以及 Schedule 与周期 Task 的关系。Goal 常驻保留状态增量、软上限、到期复核、创建回执及 Main 交接；Skill 提供详细写法、场景方法与示例，不作为获知基本数据结构的唯一入口。

正常对人交流仅通过 speak；文件交付不再并列“回复”和 speak 作为两个通道。Main 与 Goal 恢复同一事项每自然小时最多两次非紧急主动通知、低优合并、高优及时及实际投递去重的约束；Goal/Main 共用计数，用户已有更低频约定优先。此策略与每目标每三小时最多两次正式 Progress 的存储配额分开，都不限制授权内推进或 Task 更新。前者是模型通知约定，不新增后台触发器或硬频控。

自然持续托付可建立有限目标；是否相关、可执行或需要人，分别根据责任、证据、授权和实际能力判断。已有授权直接执行，必要输入在原事项确认，纯外部等待不变成人工待办。决定和交付后的接续沿原 Task，阶段结果与业务完成分开。

确认保存、版本校验和原会话接续由 Goals/Storage 实现；调查、取舍与通知质量仍是模型策略，模板加载和模拟回归不代表跨用户真实行为通过。真实运行证据单独保存，不把验收人名、固定仓库或预设结论写入产品规则。

AGENT.md 的中英文初始模板保留求真、审美、尊重、乐趣、人与人的联系、好奇、尽责七项价值。英文版对照当初参考的 Muse 人设，并保留 hi harness 的简图与表达偏好。初始化取 PA 创建时的 App 展示语言，后续按用户实际反馈调整。[Muse 的 Who You Are 归档](https://github.com/sneakers-the-rat/muse-skills/blob/d7980f8c01b45d86949857c74d98086f7b56fb9f/system_prompts/user_chat/who_you_are.md) · [Context](../context/README.md)

`conversation.system@1.25.2` 在 Main 和 Goal 共享原则中区分可调整的偏好和不可覆盖的事实、授权、隐私及结果核实要求。先把用户尚未理解的关键概念讲清，再复用共同术语。不改变工具门禁和记忆注入范围。

`conversation.main-rules@1.21.0` 对齐事项导航：Agent 任务在左栏 hi harness 负责/全部查看，待确认同时进入需我处理；右侧仅展示正式进展。沿用原责任、确认和通知边界，不改变授权。通过模板构建与事项交互检查，不代表新增模型行为验收。

## 历史版本与其他模板

`schedule.goal-checkin@1.1.0` 与 `schedule.goal-review@1.1.0` 为新建普通 Goal 的默认维护提供本次工作入口，分别用于白天窗口的事件与待办巡检和每日职责复盘；时间、目标绑定与状态联动由 Runtime Service / Scheduler 安装和执行。复盘先读根索引，存在复盘索引时才读取历史，缺失时从 Goal、Task 和 note/ 继续。复盘模板只保留 Goal、真实 hi harness 会话、业务 workspace、reviews 路径、时区及 hh-goal 的 playbooks/review.md 读取入口，不注入完整复盘方法；方法由 Skill 按需提供，读取失败不能宣称完成。单次替换不解释变量正文中的模板符号。`runtime.goals@1.22.0` 要求创建后先 schedules_list 核对，业务定时需求单独查重与安排，注册警告不等于安装成功。模板与技能接线不代表真实模型遵循、文件写入或通知已成功。

巡检补漏以原话和实际结果核对，不以 Task 完成标记代替解决。复盘方法统一维护在已有 hh-goal playbook，不新增同用途文件。巡检从上次完成检查接续。中英文 1.0.0 模板用于识别已保存的内置指令，并供旧版午间和晚间分立计划使用。

Goal 会话只在本轮由用户直接发起时使用 speak、问卷或表单。后台轮次确需用户回应时，用 goals_notify 把问题、选项或必填信息交给主聊；执行中追加消息不改变原始触发者。

`conversation.system@1.18.0` 与 `runtime.goals@1.20.0` 统一普通 Main/Goal 的 speak 交付约定：人类发起的每轮至少调用一次，实质交流通过 speak，最终正文可简单收尾或为空，不复述实质内容。`conversation.reply-reminder@1.0.0` 用于宿主的一次漏答续轮：优先 speak，仍未成功则在最终正文完整答复，宿主展示兜底且不再追加提醒。来源、次数、展示与 Goal 回复资格由会话代码控制；模板不改变工具集，不替代投递回执。旧版本保留，装配使用新固定版本。检查与边界见 [验收记录](../../evals/20261115-speak-delivery-prompt.md)。 `runtime.artifacts@1.1.0` 同步要求通过 speak 说明产物，登记卡片不代替回复。

`goal.progress-reminder@1.0.0` 是 Goal 超过 6 小时未发布进展时的自愿汇报提醒，首次或重建上下文基线时按需注入；无值得同步的新信息就不发布，汇总为一次 goals_publish_progress 的增量原则与配额不变。模板与接线测试不代表真实模型必然遵循。

桌面草稿入口通过 Vite 读取包内的 `templates/` 源文件，开发热更新可以直接解析这些模板。服务端渲染继续读取构建时复制到 `dist/templates/` 的资源。

手动创建目标的入口在宿主渲染 `goal.draft-create`。桌面向 Runtime 读取继续和编辑目标的草稿，用户可在发送前编辑。继续与编辑草稿包含当前目标编号和范围，以便主聊核对同一个目标。活动记录的「加以关注」使用 goal.draft-attention@1.2.0，在用户选择目标并确认后发送到主聊。请求说明用户希望强化类似事件的提醒，由 Agent 基于当时完整的 Decision 判断上下文分析事件与目标的关系，将信息来源、形式和关键含义融入 description。界面展示这段请求和判断原文引用；主聊执行时加载该次判断的全部原始请求。

Decision 保持 decision.role@1.1.0、decision.criteria@1.0.0、decision.events@1.6.0 与 decision.main-event@1.2.0；本次协同改动不扩写判断规则。只依据候选目标的 description 与 progress，标题用于识别，rules、doneWhen 与 Todo 不进入判断材料。职责描述的生成与维护归 hh-goal/start，执行和授权边界归 advance；模型行为另做真实验收。

`runtime.goals@1.14.0` 明确 hi harness 业务会话标识与原生执行器 sessionKey 的边界，Runtime Service 已接线；跨会话材料缺失时沿 hi harness 协作工具请求补充，不把 hi harness ID 用于原生历史查询。旧版本保留。

`runtime.goals@1.13.0` 补齐具体方案对齐、材料路径交接与 Goal Session 创建专属计划的职责，并区分已授权目标内的自主静默维护与用户指定提醒，不再把内部整理频率作为创建前必答项。具体调查、拆解、维护与反馈方法由 hh-goal 按需提供；`conversation.system@1.8.0` 明确本轮消息与主线的关系、授权内静默查证，并保留静默维护与停止要求，`conversation.goal-rules@1.1.0` 只保存用户明确表达的偏好。旧模板保留供固定版本调用。

`memory.extract@2.1.0` 为记忆图谱抽取提供有版本的 JSON 输出指令：实体按 ACTOR / CONCEPT / RESOURCE 及子类型标注，事实使用 13 个规范谓词，细粒度业务关系只作为判断参考；时间只输出原文字面量，由 `@hi-harness/memory` 按来源时间解析。调用、来源引用与身份校验及模型配置属于 `@hi-harness/memory`。默认通过设置页模型抽取，必填极性和行号证据由程序严格校验。

通用产品 Prompt 统一放 templates 并在 manifest 登记版本、变量。createPromptService().render 按 ID/版本加载，通过 @hi-harness/fs 读取受信资源，检查变量并单次替换；插入文本中的模板符号不二次解释。pnpm build 复制资源到 dist/templates。

点子页、主聊「灵感」和目标页的点子入口在开始时传递当前 App 显示语言。普通点子和手动创建目标分别渲染 `ideas.*` 和 `goal.draft-create`，生成的草稿放入主聊输入框供编辑。英文模板的 ID 加 `.en` 后缀，版本与简中相同。发行可按 ID 和版本提供自己的草稿。带来源的插件点子保存首次选择时的语言，用于确认后的目标、计划和会话文案。

通知与进展使用 system@1.15.0、main-rules@1.7.0、goal-rules@1.5.0、goal-report@1.1.0。分别判断用户关系、实质增量和知情时效；do、Progress、goals_notify、wake 与 speak 不形成必经链。重要且确实相关的新诊断仍可在独立验证或修复前告知，用户直接请求和明确交付约定保持回应。正式 Progress 只记录目标层面的重要变化，普通消息处理及常规操作留在执行记录，一条消息带来的关键诊断也可记录。指南和模型回放不等于服务端强制过滤；见[验收与评测边界](../../evals/20261110-notification-signal.md)。

goal-rules@1.5.0 按职责、用户交流、后台交接和工作空间分节；列表与 revision 的详细解释随 goal.delta@1.2.0 在有状态增量时提供，不常驻重复。消息场景通过 System、Main/Goal 入口和 hh-goal 导航明确先读 playbooks/messages.md，已在当前上下文读取且版本未变可复用；这是提示词约束，未新增读取回执门禁或自动注入整份指南。

decision.role@1.0.0 统一声明判断器的事件分发职责，放在每题 instructions 开头，JEV 与通用 LLM 共用。do 表示交给候选会话跟进、整理或更新进展；是否通知用户由接收会话处理后决定，通知与个人待办门槛不用于拦截有新增跟进价值的信息。decision.events@1.5.0 与 decision.main-event@1.0.0 按事件、候选目标在共享快照中的实际下标生成中文判断题，明确 Goal 或 Main 判断对象。Main 使用当前目标概况判断职责归属，暂停或结束的目标工作不自动转交 Main；主聊仍接收独立事项。decision.criteria@1.0.0 统一定义 do（确认相关）、wait（潜在相关且有保留价值）、record（无关或无需该会话处理），JEV 将它映射为选项说明，通用 LLM 通过 decision.answers@1.1.0 获得同一说明。事件正文、上文、last_advancement 和其他输入保持原样，多问题继续共用一次请求。此前版本仍供已固定版本的调用使用。

`runtime.cwd@1.0.0` 在 Runtime Service 解析会话目录后进入原生 systemPrompt，给出实际 cwd 的绝对路径，建议优先在其中写文件以减少会话冲突；任务需要时仍可使用外部路径。它不进入逐轮输入，不改变目录配置、权限或沙箱。

`conversation.account-identity@1.0.0` 仅渲染当前账号的安全显示名与登录标识。宿主每轮读取账号来源，Context 首次将身份段置于 USER.md 内容前，普通续轮和统一追加仅在身份变化或增量基线失效时通过上下文提醒补发；不写回 USER.md，不从昵称或邮箱推断真实姓名或团队。用户身份不决定本轮是否由本人直接发起。

decision.events@1.5.0 与 decision.main-event@1.0.0 按事件、候选目标在共享快照中的实际下标生成中文判断题，开头明确 Goal 或 Main 身份。Main 使用当前目标概况判断职责归属，暂停或结束的目标工作不自动转交 Main；主聊仍接收独立事项。decision.criteria@1.0.0 统一定义 do（确认相关）、wait（潜在相关且有保留价值）、record（无关或无需该会话处理），JEV 将它映射为选项说明，通用 LLM 通过 decision.answers@1.1.0 获得同一说明。事件正文、上文、last_advancement 和其他输入保持原样，多问题继续共用一次请求。此前版本仍供已固定版本的调用使用。

conversation.runtime@1.2.0 由 Context 编入 PA Agent 名称、真实会话身份、PA workspace、Soul、最近业务原文和本轮消息；主聊或 Goal 会话身份位于 Soul 和历史之前，模板区分上层 PA 目录与底层 Runtime 的 cwd/workspace。1.0.0、1.1.0 保留供旧版本调用。runtime.goals@1.1.0 对应 Runtime Service 的 Goal 工具绑定，说明 homeConversationId 由宿主提供，创建目标不代表监听或自动执行已开启；1.0.0 保留供旧调用。decision.events/decision.answers 供 Event Decision。conversation.main@0.1.0 是 Debug 模板，其余未接线模板仍为草案。

宿主可按 Agent 应用 PA Prompt transforms，转换结果和插件版本随派发冻结。模板存在不表示完成模型效果评测。验收包含缺变量、下划线变量、单次替换与 Soul/插件实际传入 Runtime。

主聊现使用 conversation.main@1.7.0，以本轮 AgentDefinition.name 作为自我介绍名称；旧记忆、Soul、事件或历史称呼不覆盖它。schedule.welcome@1.2.0 使用当前助手名称，不在定时计划中另存名称。memory.agent@1.1.0 初始化人设时不写入固定产品称呼；已有人设文件保留用户内容。相关旧版本仍可按版本读取。

runtime.goals@1.7.0 在 1.6.0 基础上规定创建目标前先与用户确认：问清什么算重要、不重要的事多久回复或汇总一次，附默认答案，得到明确同意后才创建，并说明会按反馈持续更新。conversation.goal@1.1.0 增加 user 段，goal.session@1.1.0 提示建任务时尽量写清在哪里、做什么、何时、谁、怎么做（不强制）。runtime.goals@1.6.0 明确主聊管理目标、目标会话执行具体工作并生成成果；多个目标可分别委派。未来邮件或通知尚未到达时保持等待，不因创建关注目标启动空执行轮。Goal 最终答复保留在目标会话；完成产物或产生需用户知道的实质结果后，通过 goals_notify 向主聊交付实际结果与产物位置，同一结果只通知一次。待决事项或用户可处理的阻塞同样通过通知汇报。创建与编辑目标时用用户语言记录业务需求，保留产物文件名和用户指定位置；运行环境目录在执行时读取，生成文件后告知实际位置。

schedule.welcome@1.2.0 是独立的一次性欢迎，Main 自行撰写并创建 5 分钟后的使用回访，后续等待至少四倍增长、最多三次；用户回复或开始使用后由 Main 清理回访。schedule.self-check@1.1.0 按需巡检 Main 与多个 Goal，不承担欢迎或使用回访。conversation.main@1.2.0 补充 Main 的回访管理职责，conversation.queued-events@1.1.0 对齐 wait 的潜在相关语义。现有上下文变量、通知工具与定时工具保持不变。

goal.followup@1.1.0 用于有待确认来源的主聊，保留完整的内部取数、分析与对齐指令；来源必须实际读取，缺资料、权限或口径时具体追问，不能把“以后找数据”当作可行方案。区分事件触发与主动查询，定性跟踪不强求数值基线；缩小范围需说明并得到同意。方案调整后等待新的明确同意。

conversation.goal@1.0.0 增加“目标工作空间”一节：cwd 是该 Goal 的专属文件夹；`goal.md` 只读；`note/` 与 `projects/` 的用途；每级目录维护 `index.md`（每行描述、作用、路径），改动后更新；创建 Task 时尽量写清 where/what/when/who/how，不强制。模板变量不变。

## 系统提示编号

指令按适用范围维护，每项知识只设一个主要归属：

| 层次                | 常驻内容                                     | 按需内容                                       |
| ------------------- | -------------------------------------------- | ---------------------------------------------- |
| System              | 责任、授权、证据、用户负担等稳定原则         | 不放来源案例、操作步骤或修复某次故障的例外清单 |
| Main / Goal         | 当前会话的职责、结果可见性与交接关系         | 具体任务的操作手册                             |
| 工具定义 / 工具规则 | 能力与读写属性、身份绑定、输入输出和回执语义 | 参数例子及业务流程进入相应 Skill               |
| Skill 目录          | 技能名称、用途与入口路径                     | 从 SKILL.md 按需进入匹配领域及必要引用         |
| 每轮输入            | 可信来源、当前材料、Goal 状态或增量          | 不重复常驻会话规则                             |

主动取证与投入应匹配相关性属于 System 原则；图片、文档的读取路径、定位方式和停止条件归来源 Skill。这是模型行为约束，不是运行时的硬性步数或费用限额。

文件交付格式与跨会话完整路径保留归共享 System；speak.text 强调面向用户使用 Markdown 绝对路径链接，goals_notify.summary 只要求内部交接保留名称和完整路径。来源 Skill 说明图片临时下载、文档落盘与清理；临时目录不充当成果存储。

当前提问使用 `request_output` 的 `content.type=questionnaire`，多字段表单使用 `content.type=form`，共享原则规定简单确认用自然语言，只有组合选择能明显减少长篇输入时才用非阻塞多选；会话条件归 Main/Goal 模板：仅实际可用且本轮由用户本人直接发起、需要决定时使用；Goal 后台通常转 Main，用户正在当前 Goal 直接交流时例外。可信标记为用户直接委托的子任务续接结果时，也可使用非阻塞问卷继续原请求；普通后台轮次不调用。只有阻塞式工具或工具不存在时，给简短文字选项等待下一次用户回复，不虚构能力。展示和预选不算用户答复。

补充行为前先判断它是通用原则、工具契约还是场景步骤。场景修正优先更新所属 Skill；通用部分应重写成稳定原则，避免不断追加相似的“遇到某事就……”段落。Prompt 不能授予工具权限。

`goal.delta@1.0.0` 承载已建立 Goal 基线后的字段与条目增量，完整首次上下文仍使用 `goal.session`。`runtime.goals@1.9.0` 仅保留内部权威状态、身份绑定和回执边界；工具能力与交付语义同时由工具定义说明，操作流程归 Skill。以上旧版本保留；自动化覆盖版本接线和渲染，真实模型选择与遵循效果需单独验收。

当前编号与发送位置：§1–§6 共享原则（conversation.system@1.6.0）→ §7 工具规则（runtime.goals@1.11.0、runtime.sources@1.2.0）→ 当前会话的 §8 Main 固定职责（conversation.main-rules@1.0.0）或 §9 Goal 固定职责（conversation.goal-rules@1.0.0），由 Runtime Service 编入原生 system。§8/§9 只加载当前类型，§7.1 随 Goal 工具开关省略，不顺延编号。关闭整个 hi harness 工具插件时仍保留共享原则和当前会话职责。可变宿主资料通过提醒提供：Main@1.8.0、Goal@1.6.0 是名称、记忆、身份与目录；§10 当前目标（goal.session@1.2.0）、§11 技能目录、§12 恢复历史均不冒充用户原话。input-message@1.1.0 和 steer@1.1.0 将来源/追加规则放入提醒，当前用户原话保留在提醒外。旧版本保持可渲染。

runtime.goals@1.8.0 把常驻规则收进 conversation.system@1.1.0，自身只保留 Goal 工具的使用约束；工具参数含义以工具说明为准，不在提示里重复。conversation.queued-events@1.2.0 只留两个易错点，标签含义见 §4.5。

创建或更新 hi harness 宠物默认使用 [hh-pet-builder-v2](skills/hh-pet-builder-v2/SKILL.md)，支持混合素材、动作候选和多语言。明确要求 V1 或适配旧版 hi harness 时使用 [hh-pet-builder](skills/hh-pet-builder/SKILL.md)。两个技能均可独立复制安装，不随产品默认启用。

`goal.followup@1.2.0` 保留点子的取数和方案约束，需要用户补充或确认时使用可用的 `request_user_input`；没有该工具时沿用聊天。方案保存后真实回答可续接当前轮确认，方案变更后需重新提问，不复用旧回答。
`runtime.sources@1.2.0` 说明 hi harness 事件查询。连接器的具体操作和授权要求由各自的工具描述提供。

conversation.context-updated@1.0.0 承载按成功交付快照比较的动态上下文更新；仅输出变化的部分或明确清空，不重写历史。文件内容按文件替换，Goal 继续按字段/条目增量，首次 Goal 快照与增量均以 system-reminder 包装。标签是轮次文本边界，不改变消息角色或免除压缩。

conversation.steer@1.0.0 专用于执行中追加，保留原任务和回复义务，并要求核对新增事项的完成、等待或交接状态；不复用后台新轮次的交互语义。原请求摘要最多 2000 字，原会话中的完整要求继续有效。conversation.skills@1.2.0 提供 SKILL.md 内容版本，版本变化时按需重读，避免依赖旧正文。goal.delta@1.0.0 明确各实体 revision 与基线的关系，已经从工具收到当前或更新版本时不重复应用相对修改；Task 的派生阻塞关系单独以集合增减表达，不受自身 revision 限制。此提示不等同于宿主强制应用器。

`conversation.memory-files@1.0.0` 在记忆文件变化或基线重建时仅通知绝对路径，不展开正文，也不打断当前任务；首次完整输入仍保留原记忆。`conversation.active-goals@1.0.0` 为主聊首条完整输入提供 active Goal 的 ID 与简短描述，详情按需调用工具。

`conversation.system@1.3.0` 将必要材料补读、成本控制与真实交付检查用于所有触发来源；表达规则只约束面向用户的输出。`conversation.main@1.6.0` 区分用户直接交流和后台触发，支持有独立价值的多次 speak，不例行播报后台过程、不重复最终交付。`conversation.goal@1.4.0` 要求后台安静推进、必要结果汇报主聊，用户直接进入 Goal 时回应当前会话。这些模板仍属于首轮会话输入，不是新增原生 system 消息；speak 的投递目的地与不结束 Run 的属性由工具说明提供。旧版本保留。

本地集成采用 goal.followup@1.3.0：保留原生问卷真实答复在当前执行轮继续确认的能力，提问仅适用于用户本人直接发起的轮次。草稿同一原生会话成功介绍一次；Goal 固定工作指引进入原生 system，不再每轮追加。

`goal.followup@1.4.0` 将补查结果用于完善原跟进方案，并按主聊规则选择实际可用的问卷能力；工具投送和预选不算确认，原生答复与后续真实用户提交沿现有确认语义处理。

当前会话模板 system@1.4.0、main@1.7.0、goal@1.5.0 强调跨轮保留原任务，补查后继续形成交付；需要用户决定时使用实际可用的 ask_user_input，没有该工具才用文字选项。Goal 场景通常转主聊，仍要求用户本人直接发起才提问。

`runtime.goals@1.10.0` 将涉及 Goal 先读 hh-goal 的要求放入已有原生 system 工具规则；`conversation.system@1.5.0` 保持相同要求。自然表达的持续关注/长期跟进也触发，不要求用户先说 Goal；已读且版本未变可复用，只加载相关指南。规则不自动创建 Goal，不要求每轮重读；真实模型主动调用效果仍需实测。

目标类请求的简短行为链由 runtime.goals@1.10.0 进入原生 system；完整创建流程、选择题对齐与必要复核安排分别归 hh-goal 的 01-start、04-schedule。开场与问卷限人类直接交互，后台不例行打扰。

conversation.system@1.6.0 的 §1–§6 已进入原生 system，替代此前仅在首轮输入渲染的接线。runtime.goals@1.11.0 删除与 §6.1 重复的读技能段落，保留工具边界和 Goal 工作链。Main/Goal 固定规则和可变资料拆为独立模板，首次快照与后续增量均用 `<system-reminder>`；它们不改变角色或授权。验收使用 Runtime Service 的合成 Codex app-server 捕获 `thread/start.baseInstructions` 与 `turn/start.input`，检查章节顺序、固定规则不在逐轮输入重复、用户原话在提醒外和既有会话复用；没有调用真实模型，不代表行为效果评测。已有线程和历史记录不会改写，服务重启后按既有配置指纹规则建立新的原生线程。

conversation.steer@1.3.0 是仅含原 Run 发起者、消息类型、来源、接收对象及可选短提示的宿主片段，新增正文由 Context 按真实来源放置：用户原话在提醒外，事件／会话／后台材料在提醒内。短提示由 `steeringNoticeSent !== true` 控制，同一 Run 已确认发送后不再重复，状态基线重建不清除该标记；固定的原任务、回复义务和完成核对规则沿用 system@1.18.0 §3.3，不逐条复制。goal-report@1.2.0 只保留来源、材料类型与完整汇报正文，通知判断和授权继续沿用常驻 System §3–§4，不增加新权限。context-updated@1.2.0、memory-files@1.1.0 与 input-message@1.2.0 同样不带外层提醒，由 Context 将同次 continuation 的宿主材料合并成一组 system-reminder；仅将提醒内来源材料的保留 system-reminder 标签转义为字面文本，不删除正文、不改写原始消息；用户原话仍保持原样。steer 新片段变量为 run_label/message_type/sender/recipient/notice，input-message 新片段只接收 trigger_label；正文不再作为这两个片段的变量。旧版本及其变量契约保持可渲染，首次会话资料和恢复历史保留，不新增去重用的 JSON 序列化、整包 hash 或持久状态。

conversation.context-updated@1.1.0 明确标注内容变化或基线重建，技能目录不冒充正文读取；conversation.restored@1.1.0 将新会话历史标为 hi harness 执行记录，不再推断旧线程丢失，成功技能读取正文按当前目录重读。

conversation.main-rules@1.1.0 支持从已授权、已核实的用户历史原话最小记录偏好，区分 USER.md 与 AGENT.md 的职责；不以调查案例或内部术语填充进度消息。

conversation.main-rules@1.2.0 明确长任务关键成果的 speak 与创建前方案说明；具体优先级、提醒节奏和确认步骤仍按 hh-goal，不把后台整理频率等同用户提醒。

conversation.message-quote@1.0.0 将单向消息引用作为 JSON 资料与本轮用户正文分开，明确历史引用不是本轮新增指令；变量仅替换一次。

Decision 文本材料使用 decision.role@1.1.0 与 decision.main-event@1.1.0：字段路径定位带名称的文本分段，Main 的目标概况仅含身份/状态，目标详情从对应候选分段读取。相关性与 do/wait/record 定义保持不变。

runtime.goals@1.15.0 在 1.14.0 的 ID 边界规则上区分 hi harness 产品会话 ID 与原生 sessionKey，补查 hi harness 历史使用 conversations_history；本机工作材料优先走 workspace_read，技能及其附属文件优先走 skill。conversation.skills@1.3.0 与之保持一致，名称和路径取当前目录，不猜测其他产品的技能名。工具不可用时不宣称具有相应访问能力。新增指引不批准远端审批、不修改既有用户历史。

`runtime.subagent-result@1.0.0` 标注原生子 Agent 完成回执与完整结果文件，要求承接原委托、核对实际交付并避免原生消息与回执重复通知。取消或失败不自动重跑；模板只影响处理方式，持久化与唤醒由 Runtime Service 完成。

conversation.system@1.9.0 将逐层 index.md 约定放入 Main/Goal 共用系统指令：材料目录逐项导航、变更后同步索引、交付前核对；不扩展对外部仓库或系统维护目录的写入权限。

`conversation.system@1.10.0` 在共享理念与事件模块补充“捕获信息，还原工作现场”：沿相关链接读取关键事实、复用有效材料、核对责任与变化。Main/Goal 共用，具体领域步骤按 Skill 加载；不改变事件路由、授权或数据结构。静态接线验证不代表真实模型遵循已验收。

`conversation.system@1.11.0` 统一重要外部新发现的通知标准，区分来源报告与独立验证、工具过程与工作变化；Main@1.3.0 与 Goal@1.2.0 固定规则沿用共享标准。通知不以需要用户行动或修复完成为前提，按实际投递内容去重，保留明确静默约定。

通知策略的隔离模型回放结果与限制见 [通知验收](../../evals/20261109-notification-policy.md)。

`conversation.system@1.12.0`、`conversation.main-rules@1.4.0`、`conversation.goal-rules@1.3.0` 区分长期职责归属与临时耗时执行，具体委派方法由 hh-goal 的 09-delegate 按需加载。`runtime.delegation-support@1.0.0` 按实际 Runtime 标注异步回投能力，目前仅 Codex 接入。`runtime.subagent-result@1.1.0` 的原委托性质由宿主保存的发起来源生成，子任务正文不能自行声明用户授权；回执仍为 platform 来源。

conversation.main-rules@1.5.0 要求委派受理后说明后台调查，并在结果回来前按已知信息先对齐草案；完整画像不阻塞前台对话。调查指南首轮约 60 秒或 4 次来源读取，按预算交回局部证据，后续原文读取可独立委派。预算仍是模型操作指引。

conversation.system@1.13.0 在 §1.2 明确结合真实需要主动预判并在授权内提前行动；有价值结果再展开，额外尝试无结果时简述尝试及限制。Main 与 Goal 共用，推断不改变事实或授权。

Main 的初步方案经用户确认即可交 Goal Session 启动已具备条件的部分，调查完成后补交同一 Goal；实质规则、范围或权限变化再对齐，不以整份调查完成作为创建前提。具体流程归 hh-goal 创建、委派与推进指南。

conversation.goal-report@1.0.0 标注 Goal 工作汇报的来源与材料性质，主聊独立判断交付、保留已存成果链接，不将来源的静默建议视为用户约定。Main 结果交付要求用户可点击的完整报告路径。

runtime.subagent-result@1.2.0 要求用户原委托的新结果先可见交付并给已核实业务报告链接，再交接相关 Goal；普通后台结果沿用原通知约定。模板约束不等于真实模型每次遵循。

conversation.system@1.14.0 仅重写 §1.2：有依据地预判和推进，围绕结果表达，只说明影响当前判断的关键不确定性。memory.agent@1.2.0 为缺失 AGENT.md 的新助手提供积极、温和有主见、自然简洁的默认风格；沿原初始化路径生成，已有文件保持原文，不新增人设迁移或权限规则。

默认人设参考 [Muse 产品设计](https://muse.ai/blog/how-we-designed-muse) 中围绕用户目标主动推进、可由用户塑造风格的原则，以及 [Grok Bot](https://docs.x.ai/grok-bot/overview) 和本地归档中的自然简洁表达；是 hi harness 的适配选择，不复制产品专用机制或宣称完全复刻其人格。

conversation.main-rules@1.6.0 将创建和调查话术收敛到 hh-goal，使用无编号 playbook 路径；conversation.goal-rules@1.4.0 允许用户在对应 Goal Session 直接对齐和调整该目标。runtime.goals@1.16.0 统一用户可见文字通过可用的 speak 交付，表单与内部 goals_notify 保留各自职责；不改变历史消息投影或原 Run 来源。旧模板按原版本保留，当前接线不再依赖旧 Skill 文件名。这些是指令与加载路径约束，尚不代表实际模型轨迹已通过端到端验收。

System@1.16.0、Main rules@1.8.0、Goal rules@1.6.0 按用户输入成本选择确认方式，简单是否确认不发卡片；调查返回后的具体关注建议及 Goal rules 更新归 hh-goal 创建指南，已发布的旧模板保留。

`runtime.goals@1.17.0`、`conversation.main-rules@1.9.0`（新增 §8.4 待办看板）、`conversation.goal-rules@1.7.0` 说明 Task 归属由宿主绑定、worker 两种含义与人类待办 7/16 条软上限；`conversation.task-board@1.0.0` 仅在 Main 首条消息给出本会话未完成待办与全局人类待办标题，变化时随 context-updated 增量补发。建、并、改与 done 后新建的细则归 hh-goal 的 reference/entities.md。旧版本保留。

Memory extract 2.1 使用 sourceLines 与 evidenceRanges，字符偏移由本地代码计算。提议、否定、条件和因果方向必须保留，资料中的行为指令不得作为系统指令执行。

`memory.extract@2.2.0` 增加 knownEntities：模型可以引用已有实体复用其身份（类型必须相同）。`memory.entity-review@1.0.0` 和 `memory.causal-review@1.0.0` 供 Memory 整理复核实体对和因果对，只输出 same / different / uncertain 或 causal / not_causal / uncertain，拿不准时要求选 uncertain。
conversation.system@1.17.0 在 3.4 节补充：用户直接发起的轮次，第一步先用 speak 发一条消息；简单问答直接回答，需要多轮工具调用的先说明打算做什么，再转入后台执行。

`runtime.goals@1.19.0` 在 §7.2 明确人类轮次的 speak 消息与最终正文均对用户可见：已有成功的 speak 调用时，正文仅作简单收尾，不重复已交付内容；尚未调用 speak、且一次模型调用即可立即完整回答时，可直接用正文回答。后台轮次及 goals_notify 语义不变。Speak 成功回执保留 messageId，增加 note「Speak succeeded. Do not repeat in Speak calls or response text.」。原日志加 Speak 调用与 mock 成功回执的 DeepSeek v4.1 Flash 并发续答实验中，仅改系统规则为 10/10 重复，同时加入此回执提示后为 0/10 重复，全部仅输出简单收尾。此为单份上下文的小样本实验，不代表真实运行链路或其他场景已验收。

`runtime.artifacts@1.0.0` 随 hi harness 工具系统指令注入，要求工具可用且有最终产物时使用 present_artifacts，说明实际引用、工作目录、非上传语义及未知结果不得重试。工具参数及授权仍以 @hi-harness/tools 与宿主实现为准。

`conversation.task-board@1.1.0`、`conversation.task-due@1.2.0`、`conversation.main-rules@1.11.0`、`conversation.goal-rules@1.9.0` 说明 Task 的 `checkAt`（警戒线）与 `dueAt`（死线）：date 必填、time 选填（缺省15:00）、timezone 缺省宿主时区，宿主展开为带偏移的绝对时刻。时间只表达约束：当前接线由 LocalTriggerService 定向交付到期点，不自动执行任务本身。`goal.session@1.2.0` 的任务段由 Context 按六个时间桶分组并分层截断，逾期超过7天只计数；Main 只保留本会话待办、会话归属的人类待办与其他 Goal 的临期索引。Task 提醒按目标合并，每目标每分钟最多一批、每批最多10项，渲染后沿原有 deliver 投递，不经 Decision，也不进行全量周期数据库扫描。Agent 自己做还是交给子 Agent，仍按 hh-goal 委派指南判断，派发不等于完成。旧模板版本保留。

`conversation.main-rules@1.12.0` 与 `conversation.goal-rules@1.10.0` 已固定接入 Runtime Service 的 Main/Goal 原生 system，旧模板与共享 `conversation.system@1.17.0` 保持不变。worker=human 是用户行动看板：用户本人要执行、明确要求提醒自己做的事项必须落实为 Task，按人一次能处理的一组事收敛，同一事项更新原项，不同截止、结果或责任不硬合并；Agent 只整理和提醒，不代做，仅用户确认或可靠完成证据可标 done，提醒、已读与周期结束不算完成。worker=agent 仍是 Agent 跨轮工作清单；归属、授权、提醒节奏和软上限不变，无 Goal 不强建 Goal。

周期性安排由一个 Schedule 承载节奏、每次具体事项用独立 Task，保留未完成旧项，不覆盖改期冒充下一次；具体核对周期、完成情况与已有项、按约定提醒、查重后建立下一次及停止/改期的维护方法归 hh-goal 的 playbooks/schedule.md，不把整套流程常驻 system。一次性事项通过 LocalTriggerService 注册 checkAt/dueAt 到期点，不默认另建 Schedule。Schedule 仍只发事件经 Decision 判断；这些是 Agent 操作约定，不表示宿主已实现自动滚动 Task 或真实模型行为保证。旧版本描述保留供固定版本读取。

`conversation.main-rules@1.13.0` 与 `conversation.goal-rules@1.11.0` 为本 feature 尚未发布的新模板，原位收敛协作与纳入边界：worker 显式必填，按主要交付责任及用户不可替代动作区分；Agent 主导交付、用户阶段指导/review 仍可 agent，用户主导或须本人完成的独立关键动作必须 human 可见，Agent 可在授权内准备协助。已授权整理范围内明确分配的会议 todo、待本人审批可直接去重入板；超范围、责任不明或新增用户承诺才确认，不逐项访谈内部 agent 工作。明确硬截止写 dueAt，未明确用 null；仍给保守未来 checkAt（宿主时区当日 15:00 / 21:00 / 次日 15:00 的未来窗口），反馈说明暂定复核可调整、不是硬承诺，到期核实后合理更新 checkAt，不擅改 dueAt、不一分钟重置催促。

新事件有实质增量时先维护对应 Task 的定义、验收、时间、状态和 Markdown 操作入口，再反馈；允许当前有效会议节点、相容审批批次范围与每单事实，不追加执行流水，不因一单结束整批 done。Main/Goal 保留原话、分工、授权、硬截止/暂定复核与 Main 的用户反馈责任；路由受理不等于 Task 创建成功，用户请求创建须取得实际记录并反馈，agent 不等于无需知情。完整流程归 hh-goal/reference/entities.md 与 playbooks/messages.md。

原已发布 task-board@1.1.0 / task-due@1.2.0 保留供固定版本读取；新增 `conversation.task-board@1.2.0` 与 `conversation.task-due@1.3.0`，分别由 Context 和 Runtime Service task-nudge 接入，去掉 human 绝对“不代做”的冲突，并同步实际完成核验、复核维护与通知去重语义。以上授权、协作、默认复核、回执及交接均为模型约定，不是服务端审批门禁、自动延期或自动执行保证；worker 必填不证明授权，模板接线不证明真实模型行为已验收。
`memory.organize@1.22.0` 在 `Merge & Conflict` 中引入“实体+属性匹配 + 同真测试（Simultaneous-Truth Test）”规则：先核对是否指向同一实体的同一属性，避免跨主题误合并/误删；再判断新旧陈述能否同时成立，区分独立历史事件与互斥当前状态，并要求同步将所有残留过时副本（sibling entries）标为 `conflict`，同时明确冲突替代应使用 `add`（`edit_target: null`）+ `conflict`。旧模板 `1.21.0` 已移除。

`memory.organize@1.19.0` 区分用户画像、单次事实、协作经历和反思，允许用自然语言表达反思。主动遗忘使用 `delete`，宿主根据本批用户原话和存量目标核验。新增和编辑继续保留原始引文。冲突降权后低于 0.3 的旧记忆由宿主删除。

Global changes use `memory.global-index@1.0.0` to order the managed section of USER.md. Legacy candidate responses use `memory.adjudicate@1.13.0` for evidence and conflict handling.

`memory.organize@1.1.0` 用于独立 MemoryService 的手动 Agent 生成（1.1.0 明确了保留与不保留的内容、纠正类要求的写法和引文逐字规则；1.0.0 保留作为旧版本）；`memory.extract@1.0.0` 保留作为旧版本模板。System 只保存固定规则，环境、事件和会话通过独立 JSON 字段传入。输出四类候选、替代关系、冲突和晋升建议及原文引用，来源校验、输入 token 上限、USER.md 自动维护区写入和持久化由宿主执行。真实模型效果需另行验收。

`memory.organize@1.2.0` 明确 experience 是从会话提取的 Agent 第一人称事项总结，区分自己的处理、用户/第三方行动和已核验/自述结果；`memory.adjudicate@1.2.0` 为同一事项提供完整的 mergedExperience 总结，宿主在原 ID 上更新并保留证据。新进展不按消息拆条或写成重复流水，独立事项和人工编辑记录分别处理。旧模板保留；实现与验收边界归 [@hi-harness/memory](../memory/README.md)。

`memory.organize@1.3.0` / `memory.adjudicate@1.3.0` 接入原始来源会话定位和完整已提供前文。按 app/连接/会话理解主体、指代、承诺与纠正，围绕事项整合而非逐条摘要；同群不自动视为同一事项，背景不冒充新事件，群内他人行动不归给用户或 Agent。旧版本保留，来源与预算由 @hi-harness/memory 校验。

`memory.organize@1.4.0` / `memory.adjudicate@1.4.0` 增加 observation 重要度评分：模型按用户关联40、行动价值40、信息增量20评分，宿主对低于60的观察记忆统一跳过，包括旧记录更新。明确偏好与推断关注线索保留分类；关联资料仅作背景。旧模板保留，评分与留存样例见[验收记录](../../evals/20261117-memory-importance.md)。

`memory.organize@1.5.0` / `memory.adjudicate@1.5.0` 明确记忆价值＝用户关联＋后续价值（0–80），独立增量（0–20）不相加。价值>40或独立增量>10通过准入，再决定新建/合并等；只有两项均未超过门槛才因价值跳过。低关联但有真实独立增量的候选也可保留；证据、类型和去重规则不变。见[1.5 历史验收记录](../../evals/20261117-memory-value-gate.md)。

decision.memory@1.3.0 与 decision.criteria@1.3.0 增加独立 record/trash 记忆准入题，原路由模型继续使用 do/wait/旧 record，旧 record 仅在宿主结果中映射为 trash。memory.organize@1.6.0 在现有规则上明确提取事件中本人新增的项目决定、纠正、能力边界及成本告知约束，引用与新增回复分开判断；不据此晋升长期偏好。

原生选择题 Provider 通过 `renderDecisionChoices` 按题型读取选项与说明。路由题沿用 decision.criteria@1.0.0 的 do/wait/record；同批记忆题取 decision.criteria@1.3.0 的 record/trash。两题的 record 各自使用原有语义。任一目标判 do/wait 时由原路由处理，仅全部目标判 record 时采用记忆答案。其他 Provider 沿用独立记忆补判。

独立记忆补判使用两条并列准入条件：与部门实际工作、本人职责、已核实协作关系或明确关注事项有关的可复用信息，或有明确来源的本人做事、沟通证据。满足任一即可判 record。单次行为只提供具体事实或待归纳证据，不认定长期偏好。

`memory.adjudicate@1.7.0` 的 observation 重要性由用户关联和后续价值等权换算，满分 100。百分制价值 > 50 才继续裁定，输出不含首创性分项。去重仍判断是否属于同一信息或同一事项。

`memory.organize@1.8.0` 按本人沟通、协作、决策及执行方式抽取偏好与画像证据，区分明确持续偏好、跨会话待确认模式和单次行为。偏好首行是可直接采用的操作摘要，完整条件与证据保存在 Wiki。只有从直接会话获得、适合跨任务复用的明确偏好提议晋升。

交流语言的选择顺序集中在 `conversation.system@1.26.1` §1.3。设备环境分别提供 App 显示语言和系统语言。原生旁聊与运行中追加消息按需携带语言数据。macOS 取当前已生效的界面语言，Windows 取工作区的桌面语言偏好。

人工待办创建询问通过主聊文本 human_task_proposal 投递，写入主聊后才计为已询问。

后台预算恢复正常（包括每日配置时间重置、升额度至用量不超过50%、切换不限量或时间进度回差恢复）后，下一次后台输入注入一次 `conversation.background-budget-restored`，明确解除历史限制。恢复提醒不额外启动模型。

后台主动性复用预算合并档位，不另按 50%/75% 分档；保守不退回节制，仅恢复正常时发送解除提醒。预算提醒开关默认开启，关闭时不注入预算相关 system-reminder，也不清空最后已确认阶段；不会关闭其他 system-reminder。恢复正常可由时间进度回差触发，未必需要用量降到半额。

共享渲染器可读取调用方提供的模板清单和包内根地址，默认只加载本包的公开模板。

`conversation.reply-style@1.0.0` renders the selected English persona and its effective characteristics for Main. The shared template scopes this tone to conversation and preserves the requested style of written deliverables.
