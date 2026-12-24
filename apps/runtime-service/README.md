# @hi-harness/runtime-service

宿主按 App 显示语言创建内置计划和首次使用的 Goal，支持 `zh-CN` 与 `en`，缺少有效值时使用英文。启动或重新打开账号会话时按原记录更新仍匹配出厂文案的字段。修改过的内容、计划时间和暂停状态沿用原值。

Windows 开发模式通过父子进程的 IPC 连接管理 Runtime。父进程关闭连接时，Runtime 排空服务后退出。热重载等待旧进程退出后再启动下一实例。

## 已配对的浏览器

hi harness 从插件目录装配 [小嗨浏览器助手](../../plugins/extensions/hi-harness-chrome/README.md)。宿主提供现有的账号、会话和存储接口，浏览器授权恢复在后台执行。浏览器插件完成配对后，通过单一工具 `get_browser_state` 按需读取浏览器页面、在原段落下展示只读预览或恢复原文。Runtime 按已授权的账号、Agent 和浏览器连接路由请求，再结合调用会话的 Runtime 给出操作方式。自动快照按内容复用，最近七天使用过的文件继续保留，清理会避开未完成的会话工作。用户主动保存的摘录使用单独的目录。安装、可用范围和数据流见[浏览器扩展说明](../browser-extension/README.zh-CN.md)。

浏览器主动委托的待办沿用正式 Task。通过操作记录和原选区按需读取结果；具备真实运行来源的完成或待确认变更交给统一输出，并通知前台来源页。普通任务与 Agent 的中间步骤沿用各自的行为。

## Harness 装配

Runtime 在当前执行机上发现、探测和安装 CLI。Pi 的可用性探测会启动原生 RPC 和发行包中的 Extension，选择探测模型，全程无需模型服务。安装器在临时目录中运行，使用独立 HOME、npm 配置和缓存。Runtime 首次读取旧桌面 Codex 入口后，将选择保存到 `harnesses/codex-entry.json`。环境管理员可以安装和更换入口，账号可以使用已安装的 CLI 连接自己的 Agent。

服务启动时按 Profile 向已构建的 Adapter 请求 Harness。Runtime 里的 Host 在授权后调用 `profile.create`，缓存实例并负责关闭。业务模块通过 Adapter 读取历史、管理工作区和执行会话。原生插件由 `node apps/runtime-service/scripts/build-plugins.mjs <输出目录> --entries-only` 构建。安装了对应原生 CLI 后，可在仓库根执行 `node scripts/dev/native-plugins-acceptance.mjs` 检查插件加载和工具回调。

[应用装配](src/harnesses.ts) · [Driver 接入协议](../../packages/harness-adapter/driver-api.html) · [Adapter 使用 API](../../packages/harness-adapter/api.html)
后台主动性提醒复用 `transformConversationPrompt`：human/session 先豁免且不读预算；event/platform 每次编译只读一次快照并复用 inbox 合并档位。节制在新 Run 或阶段变化时提醒，保守每条后台输入提醒；两个受限档仅直接恢复正常，并在下一次后台输入声明解除旧限制。提醒开关默认开启，关闭不影响预算门禁、合并窗口和系统通知；不调整模型或运行中工具调用。

装配单个账户共享后台预算服务并发布配置/快照 API。配置保存在同一 Storage 的账户级记录中；用量读取现有账本，无新数据库或模型调用。本层后续调度检查通过同一服务接入，不新增调度路径。

会话准备期间，基础上下文就绪即可开始首轮提示词插件处理。续轮插件沿用首轮之后的顺序，同时用本地召回和首轮插件返回的候选执行一次记忆评估与注入。

开启记忆时，点子列表读取后于后台生成当天 0–2 条「为你推荐」。只用最近 7 天变更过的记忆：不足 3 条不调用模型，也不占用当天次数；至少间隔一分钟后，读取列表时可再次检查。每条必须引用输入中的记忆，避开进行中的目标和此前推荐过的标题。模型沿用记忆生成设置，失败、回答不可用或正常返回空推荐时当天不重试。推荐只出现在点子页，不发通知；开始后返回可编辑草稿并隐藏该条。

自动召回的本地记忆附带发生或被提起的本地日期，注入时按触发消息当天换算成「2 天前」「约 3 个月前」等相对时间。模型据此把一周内的事当作近况带出，把更早的事说成当时的情况，可能已变化时先向用户确认；没有日期的记忆不推测时间。

With local Memory enabled, Main can connect an incoming event to a prior question, a confirmed observation or a check explicitly requested for the same subject. A check must match the subject quoted by the user, then meet the normal relevance threshold. Only matching batches include check instructions. The model evaluates whether a discrepancy is actionable, with normal private output review. Routing and execution independently shortlist up to two short excerpts from the current assistant's bounded SQLite history, at most 14 days old and earlier than the event. The matcher compares body text locally, without an embedding or model request. On a matching Main action, the existing local recall and relevance judge use the matched event body instead of the batch count. No recurring job or new delivery path is installed. Goal, scheduler and ordinary user turns retain their own behavior.

Main chat reserves automatic memory candidates and the three injection slots for durable context. It excludes documents tagged with source kind `original` before ranking and does not append omitted recent messages. Normal conversation history and USER.md are unchanged. To check earlier wording, the agent can search the current conversation with `conversations_history`, look up events with `events_search`, or search indexed originals with `memory_search_originals` and open a returned `readPath` with `memory_get`.

`main.ts` 只负责进程入口和信号；`bootstrap/application.ts` 装配 Identity、AgentDefineProvider、共享 Storage、插件宿主、持久队列、Runtime/采集服务与 Nest Gateway。公开配置和依赖注入在 `src/api.ts`。

发行可通过 `RuntimeServiceDependencies.shellEnvironment` 为 Codex / Pi 的 shell 命令提供环境变量，沿内置 Runtime 装配传给 Runtime Host，由已授权的连接管理生命周期；普通配置文件与 HTTP 请求不能指定该工厂。具体代理和登录实现归发行依赖。

Pi 旁聊的原生历史根由装配层设置为 `dataRoot/native/pi`，Runtime Host 在其下按可信连接身份隔离目录。它不是用户配置项；Main/Goal 继续使用现有内存会话与 hi harness 历史恢复。

完整应用和独立采集入口均装配 @hi-harness/diagnostics，通过当前 Storage 事务只读导出诊断记录。桌面宿主可在 dependencies.diagnostics 注入可信运行日志路径和构建信息；这些值不接受 HTTP 请求或普通用户配置覆盖。未注入日志时，压缩包明确标记缺失项。

`loadEnvironment` 读取仓库根 `.env` 或绝对路径 `HH_ENV_FILE`，仅补充服务参数白名单。`loadConfig(env, {cwd?})` 通过 @hi-harness/fs 加载 hh.json；`readConfig(env, file?, {cwd?})` 是不访问文件的解析入口。环境变量覆盖文件；模型凭据只经 `ModelProviderResolver` 传给可选 createExecution 工厂，不进入客户端或 ContextPack。内置 Codex/OpenClaw 仍使用各自原生认证，不把 models 配置自动写入 Harness。见 [配置](../../docs/api/configuration.md)。

桌面宿主分别提供实际界面语言（`app display language`）和操作系统语言（`System language`）。Main 与 Goal 的语言选择规则见共享 system §1.3。旁聊和运行中追加消息只补充可用的语言信息。

应用内定时执行与 Task 提醒共用既有 `@hi-harness/scheduler` 时钟；启动恢复有界分页的时间索引，变更按 ID 更新，不以秒级轮询扫描计划。Scheduler 独立于 Decision 启动，关闭时停止并排空时钟工作。完整应用和配置 Runtime 的独立采集入口复用同一直接投递逻辑与 Goal 变更唤醒；没有会话队列的纯采集入口不提供直接投递能力。

新计划使用可信来源解析具体 Main 或 Goal Session，直接以稳定请求标识进入会话后台队列；旧 Main 计划保持 Event → Decision 路径。Goal 暂停时挂起，恢复变更唤醒；终态或归属变化取消，不转投 Main。可选最迟启动窗口只限制开始，不限制执行时长。

后台执行复用普通系统上下文、工具和业务工作目录。`fresh` 使用干净历史与临时原生 Session，不替换正常会话绑定；`reuse` 使用既有 Session。

新建及尚未登记的活跃普通 Goal 自动登记默认维护：每天 11:30、19:30 事件与待办巡检（最迟一小时启动）和 20 点职责复盘（23 点前启动），均复用 Goal 会话。采用设备本地时区，无法确定时使用 UTC；均为 missedFirePolicy=once，使用 `schedule.goal-checkin@1.1.0` / `schedule.goal-review@1.1.0`。复盘投递原 Goal，由它按实际能力委派 subagent 并承接核验结果，不默认另开原生会话或通知链。目标固定为该 Goal session，不改投 Main；Prompt 使用真实 hi harness Goal conversation 与 `dataRoot/goals/<goalId>/reviews/index.md`，创建会话不启动模型。升级时按账号分页补装。原五次巡检计划按原 ID 一次性更新，分别识别默认时间和内置指令，保留用户改过的字段及暂停状态。创建后先检查默认计划，业务检查使用独立业务计划。

默认维护复用既有 default-schedules 私有集合，创建信号与一次性存量补装登记；创建与后续编辑按 Goal 串行，重试不丢失已知的新建意图。稳定 operationId 使中途失败/重入复用原计划：未确认的创建保留精确输入，确认后仅保存计划 ID，不再重复保存完整指令。终态取消完成后清理登记，避免已结束 Goal 的历史与指令累积在恢复扫描中。创建回执未知时通过 Scheduler.findByOperationId 只读核对并取消，不为结束中的 Goal 补建计划。

每个 scope/principal 启动仅分页扫描一次登记集合（每页 100），首次补装按页扫描活跃及暂停 Goal，之后仅恢复登记；变更按 Goal ID 定向处理，失败复用 Scheduler clock 定向重试。重启不重写用户 instruction，也不复活手动 paused、cancelled 或删除的计划。Goal paused 时使用 Scheduler 的 deferred/parked 目标挂起，计划可仍显示 active，但不会启动执行；恢复仅唤醒既有目标。终态取消已登记的默认计划，不中止已开始的 Run，未知副作用保留原发生身份。

业务 Goal 提交与首次 default-schedules 安装意图写入是两个提交；两者之间进程崩溃可能留下没有默认计划的新 Goal，不能以扫描回填存量掩盖此窗口。首次意图已持久化后，模板/会话准备、创建回执或终态取消失败均可定向恢复；注册失败沿工具/确认回执给 trigger_registration_failed，不诱导用户重建 Goal。`tests/goals/goal-schedule-recovery.integration.test.mjs` 验证用户删除计划、改写指令后，普通编辑和重启均保留其选择。

`@hi-harness/runtime-service/config-paths` 是纯 JavaScript 路径入口，仅使用 node:path，由 TypeScript 检查并生成类型。它作为唯一源码导出供首次构建前的开发启动器使用；产品文件 IO 仍经 @hi-harness/fs。相对文件路径基于声明它的 JSON，storage.dataRoot 统一供服务和集成采集使用，旧 dataDirectory 冲突会在副作用前拒绝。readRuntimeState(dataRoot) 优先读取生成的 runtime-state.json，仅在缺失时兼容旧 runtime.json；人工 Profile 文件推荐命名 runtime-profiles.json。规则与迁移步骤统一见配置文档。

默认提供本机账号注册、登录及会话认证；未配置执行依赖时，消息持久排队并显示缺失依赖。显式 Debug 模式使用 Echo。配置 runtimeConfigPath 后接通真实 Runtime Host/Execution，桌面 ChatService 是同一主聊队列的投影。配置 ingestionConfigPath 可同时装配 Event/Decision/渠道，共用数据库；多账号需显式 ingestionScope。自定义 authenticate 装配继续由宿主负责身份，不同时开启内置注册入口。

`hh.json.decision` 统一控制本地采集的判断开关、模型接口和凭据引用，显式配置优先于采集文件中的 captureOnly/decisionConfig。关闭时只持久化事件与待判断队列，之后启用真实 Decision 可继续处理已有队列；未声明时保留旧采集配置。默认不复用主聊 Harness 认证或 models 配置。macOS 新来源默认连接，enabledByDefault=false 可关闭首次自动连接，已保存的暂停状态始终优先。采集启动与系统磁盘权限分别检查。采集配置格式错误时报告文件路径、字段和错误类型，不记录配置值；文件读取失败保留原始错误。配置示例与启用步骤统一见 [配置](../../docs/api/configuration.md)。

本机账号令牌映射到 tenant/account，AgentDirectory 校验 Agent 归属。AgentDefineProvider 可从本地或云端取得 PA 配置；local 插件从 agent.config 解析名称、Soul 路径与 PA workspace。Context 准备 PA 目录、读取 Soul，将名称和 PA workspace 编入产品 Prompt；装配层应用插件 Prompt hooks 后冻结本轮配置并交给 Runtime。Codex cwd 和 OpenClaw 原生 workspace 各自由底层配置，独立于 PA workspace。详见 [Agent 配置](../../docs/api/agent-definitions.md)。

每次会话编译从当前可信账号读取安全 AccountView，用 conversation.account-identity 渲染显示名称和登录标识，作为 userIdentity 交给 Context；与账号接口共用注册/外部账号及配置 Token 账号的解析。Agent 修改 USER.md 不会改变这份宿主资料，昵称修改在下次编译取得新值。无已知账号资料时省略，不采纳请求体、Agent 名称或文件声称的身份；不把显示昵称推断为真实姓名或团队，也不注入凭据。

主聊新建底层 Session 的完整输入附带当前账号、Agent 和主体拥有的 active Goal 简表，仅含 ID、标题和简短描述，不加载其他目标的规则、任务或进展。普通续轮不重复发送此简表；它是初始导航快照，最新列表及完整状态通过 goals_list/goals_get 查询。暂停和终态目标不在简表中。

初始化首次问候使用 schedule.welcome@1.2.0，名称取实际派发时的 Agent 上下文，不在定时计划中固定为产品名。问候任务的身份和只执行一次的语义保持不变，已发送的招呼语作为历史保留。

PA、channel、runtime 插件共用注册目录，分别由 PluginHost、ChannelHost、RuntimeHost 执行生命周期。业务 KV 经 PluginHost.wrapStorage 装饰；账号目录、插件控制账本及 Goal/Task 专用存储保持其权威边界。Goal/Run 的 PA hook 仅预留类型。

启动恢复静态账号和已注册账号下各 Agent 的插件及持久队列；unknown_outcome 不自动重发。登录会话过期或退出不取消 PA 已接受的工作。注册账号不会覆盖原静态账号的桌面和原生连接文件。启动失败关闭已装配资源，停止时依次排空入口、采集、队列、执行、插件和存储。SQLite 的独占连接保证同库只有一个 Runtime 调度进程。 macOS 安装版在恢复持久队列前恢复已接入的本机执行器，运行中可从可信桌面宿主注册执行器。注册入口仅存在于本机进程调用中，会话和 Gateway 连接继续复用。

关闭日志记录当前阶段、耗时和失败类型，不记录配置值。某一步失败时继续关闭其余资源，`stop()` 在清理流程结束后报告失败。安装版的进程退出时限由桌面宿主的独立监护进程执行。数据库独占锁未释放时报告 `storage_in_use`，不隐藏成通用配置错误。

真实 Runtime 模式生成私密原生工具连接文件和桌面连接文件，分别用于受限的 Agent 工具权限及账号桌面请求。单账号 default 文件位于 dataRoot，多账号/Agent 文件位于 `native/<scope-hash>/`。原生 token 随服务重启重发，原生宿主需重载连接文件；不会把一个 Agent 的原生凭据用于另一 Agent。

Goal 工具由本应用的装配层补齐产品绑定：goals_create 自动使用可信 tenant/account/Agent 下的唯一主聊 ID。提供给模型的 Schema 隐藏 homeConversationId；底层 ToolService 仍要求并校验完整参数，显式传入其他会话会被拒绝。端侧与原生插件共用该入口。runtime.goals@1.22.0 描述创建前确认、系统默认维护、优先核对/调整已有计划与主聊委派；Goal 完成产物或产生实质结果后可在当前 Goal 会话 speak，需交主聊协调时再 goals_notify，不自动转投或双发。目标以用户语言保留业务需求和用户指定的产物位置；协调工具的来源由 RuntimeHost 绑定当前托管 Run。

Decision 每批读取当前有效 Goal 与唯一主聊，按目标将需要推进的批次持久交付同一会话队列。完整事件正文保存在不可变批次中，编译当前事件轮次时按目标取出；聊天摘要不代替事件证据。暂停 Goal 保留尚未派发的事件，允许人工对话继续；恢复后处理积压，同一会话仍串行，结果未知的执行仍阻塞后续轮次。主聊事件的成功回复直接显示，Goal 执行通过 goals_notify 汇报。

Runtime 配置文件可用 `sessions.main`、`sessions.goal` 和 `sessions.goals[goalId]` 设置会话级 systemPrompt、toolNames、cwd；单个 Goal 按字段覆盖默认值，可信 Context 编译结果的 runtime 优先。配置与本轮上下文一起冻结，cwd 相对于配置文件解析；客户端消息不接受这些参数。示例、OpenClaw 插件及版本限制见 [Runtime Host](../../packages/runtime/README.md#本地服务与端侧)。

Goal 会话每轮编译前按 scope 和 ownerPrincipalId 读取目标、全部未完成任务与最近五条进展，再交给 Context 渲染；不存在或无权访问的目标明确失败。主聊沿用原编译路径。新请求读取最新状态，已冻结请求在恢复时复用原上下文；两种启动入口共用同一装配逻辑，不额外创建 Goal 调度器。

只开发服务运行 `pnpm runtime:dev`；macOS 使用 `pnpm dev` 同时启动服务和原生桌面，生命周期见 [桌面开发](../desktop/README.md)。首次启动强制重建本应用及依赖的 TypeScript 产物，修复切分支等操作遗留的旧声明/增量缓存；首次构建成功后恢复增量编译。服务监听本应用及工作区依赖的 src、包配置、Prompt templates、插件 ui 资源与发行组合、hh.json、.env 和所引用的 Runtime/采集/插件清单。成功编译并复制 Prompt 后，向旧进程发送 SIGTERM，等待既有 stop 生命周期完成，再启动新进程；连续保存会合并，编译错误不会替换旧进程。运行数据、dist、node_modules 不触发重启，修改开发启动脚本本身需要手动重启。配置文件路径选择与环境变量优先级沿用服务约定。

这里的热更新是进程重启：在途执行可能延迟退出，开发脚本只提示等待，不超时强杀，也不重放消息。WS 客户端使用现有重连与补读，桌面 Chat 在初次快照后按 WS 变化刷新持久记录；unknown_outcome 仍需核对。终端 Ctrl+C 同时停止监听并等待服务退出。`pnpm start` 是不监听的已有产物启动命令。

[Gateway 协议](../../docs/api/gateway-conversations-mvp.md) · [存储启动/迁移](../../docs/api/storage-lifecycle.md) · [Runtime 接入](../../packages/runtime/README.md)。`pnpm dev:debug` 仍运行隔离 Echo 调试台，不包含此进程监听器。

Goal 的暂存事件按来源批次引用恢复完整正文，兼容旧版本截断的展示文本。模型输入格式见 [Context](../../packages/context/README.md)。

外部账号的登录 Provider 若提供 isAuthenticated，恢复及使用账号会话时先检查该账号的 Provider 登录态；缺失时返回 unauthenticated，由桌面回到登录页。静态本地账号与注册账号沿用原认证。检查由插件提供，通用装配不识别厂商 ID。

业务插件通过安装清单延迟装配；默认清单由独立 distributions 发行包的 plugin-packages.json 构建，hh.json.pluginCatalog 可完整替换。extension 在启用时加载，Agent/Decision/渠道按配置选择，禁用未选中的代码不执行。pluginDefaults 提供可被用户覆盖的首次默认值，plugins 保留强制策略。Agent/Decision 的插件专属配置在选中模块初始化时验证，createConfiguredDecisionProvider 现为异步调用。管理、UI 资源下发与示例见 [装载与 UI 协议](../../docs/api/plugin-loading-ui.md)。

主聊欢迎和自检计划初始化时同步新版 Prompt 正文，仅更新仍 active/paused 的这两类宿主内置计划，保持任务身份、启停状态和触发时间；创建恢复意图不变。Goal 默认维护冻结首次 create 输入，不做此正文同步。已完成欢迎不重放，用户或 Main 创建的计划不由宿主改写。使用回访由 Main 通过现有 schedules 工具创建和清理，无专属后台流程。

Decision 各候选 Goal 保留完整职责、规则和执行状态，todo 仅提供未完成 Task 的标题，最近五条进展仅提供 summary 与 recordedAt。Task 存储及 Goal 执行上下文仍保留完整描述、完成条件和依赖信息。主聊保留最近20条消息及来源、执行状态；Main 目标概况只提供所有当前主体拥有目标的标题、状态、goalId 与 goalSessionId，包括 paused、achieved、cancelled，进展与待办从对应候选分段读取，避免重复。非活跃目标只提供身份与状态概况，不成为路由候选；候选 Goal 仍沿用 listActiveGoals。历史投递中的目标 ID 可与当前概况对应，目标暂停或结束不表示其工作转交 Main。

每次 Decision 快照通过 AgentDirectory 定位当前账号、当前 Agent 的 workspace，复用 Context 的记忆读取接口，将 USER.md 原文追加到 user_profile；原有外部注入的偏好和订阅保持不变。文件修改在下一次判断生效，缺失时沿用记忆模板；不读取其他账号或 Agent 的文件。

内置 Runtime 链支持 Pi / Codex / OpenClaw / OpenCode，复用 hh.json 的 models.providers 或账号模型设置注册自定义执行模型，详见[配置](../../docs/zh/reference/config.md)。Pi 配置为 `{profileId:"pi",kind:"pi",cwd:"./workspace"}`，通过外部 Pi CLI 的 RPC 和 Extension 运行；Prompt、skill 和 memory 沿用 hi harness 原有上下文与工具。其他原生服务器由宿主维护。OpenCode 1.x 使用 Agent 独占的 HTTP 服务和 hi harness 原生桥插件，2.x 使用 ACP。托管连接优先查找服务主机 `PATH` 里的 `opencode`。本地私有服务的单一设备管理员默认复用服务进程的 OpenCode 登录和配置，共享服务仍按账号和 Agent 隔离。

Runtime Model Settings 由 @hi-harness/runtime 提供，本应用装配 Storage、独立 auth/runtime-models.json SecretStore、账号模型发行贡献和 Conversation 引用校验。模型页面可在未配置 Harness 时管理配置；已有 hh.json 部署级模型继续只读供 Harness 使用。默认无账号模型贡献。

独立 startIngestionService 同样装配模型设置、账号来源、私密模型代理与关闭流程，页面配置路由和完整 Runtime Service 一致。

未注入时沿用原处理链，不启用记录；回调异常不改变入库或投递结果。不自动读取执行、活动或判断材料，不因执行失败单独上报。

独立服务通过 `hh.json.memory` 装配本地资源记忆；Mac 安装版由桌面宿主默认启用并提供 DMG 内置 GTE 配置，用户无需填写。配置通过 @hi-harness/memory 解析，模型在服务端加载，缺本地模型时保留关键词能力并报告 model_not_ready；未提供独立图谱模型时默认读取设置页选择，调用失败明确记录索引状态。HTTP 与 SDK 接口不接业务采集或会话消费，原有 AGENT.md/USER.md 保留。停止先中止模型任务、排空计算再关闭 SQLite，资源关闭失败仍继续清理。见 [接口](../../docs/api/memory-store.md) 与 [本机方案/启动](../../docs/architecture/memory-store.md)。

默认流程为关键词、向量和图谱混合召回，再调用宿主 JEV 剔除高置信不相关候选。图谱抽取优先使用明确配置的模型或设置页所选的自定义及账号模型。图谱可按账号和 Agent 关闭，JEV 继续参与召回。缺失模型、登录或供应商失败时保留原文并报告状态。接口及实测边界见 [Memory API](../../docs/api/memory-store.md)。

应用包不依赖具体插件。服务 CLI 由发行包入口调用 runRuntimeService；直接使用 API 时提供 installedPlugins 或 pluginCatalog。账号登录和模型 Provider 经 RuntimeServiceDependencies 注入，独立于采集渠道。

服务只加载发行清单选中的驱动。

插件可通过 configurePlugin、referenceSources 和 skillSync 提供数据根目录绑定、账号授权历史引用和技能同步。提供技能同步的插件会启用相应入口。

发行可通过 `defaultAccountModel(context, models, runtime)` 从当前执行器的可用目录选择账号默认模型；通用发行不注入此实现。宿主验证候选属于当前目录，再选目录默认项或首个可用项。已有统一选择保持不变。

Pet 目录合并发行内置资源与 dataRoot 下账号隔离的导入资源；账号范围不随 PA 切换变化，文件边界和更新语义归 plugin-sdk/fs。

发行可注入 `onRuntimeError` 订阅原生对话执行链的已处理异常，通过既有 Runtime 装配传入 Conversations，与崩溃/性能 monitoring 独立。通用服务不包含厂商上报逻辑；具体范围见 Conversations 包说明。

发行可注入 `onHttpError` 订阅已认证接口的服务端失败，原样交给 Gateway 的完成通知；与 onRuntimeError 分别装配，通用发行默认不订阅。
事件上下文装配优先使用新输入的 inputTrigger，普通新轮次未单独提供时沿用 runTrigger。运行中追加不改变原 Run 身份，但必须读取新事件对应批次；非事件追加不重复带入原事件批次。

多个新草稿同时出现时，目前每份各带既有跟进指南；这里只保证同一草稿不重复介绍，未另建通用渲染框架。

原生 Prompt 分层：启动时渲染 conversation.system@1.6.0，共享原则先于 §7 工具规则；编译时按 Main/Goal 加入各自固定职责，再保留配置/可信 Context 自定义指令、实际 cwd 和发行专属变换。名字、记忆与业务状态留在 Context 的 system-reminder 输入中。关闭 hi harness 工具插件只去掉工具规则与工具清单，不去掉共享原则和当前会话职责。固定规则不随用户资料、Goal 状态或 Skill 目录变化，动态更新继续沿原有增量路径。当前接线验证检查实际原生协议请求，不声明获取完整出站模型请求。

Pet 目录合并发行内置资源与 dataRoot 下账号隔离的导入资源；账号范围不随 PA 切换变化，文件边界和更新语义归 plugin-sdk/fs。

原生 Prompt 分层：启动时渲染 conversation.system@1.18.0，共享原则先于 §7 工具规则；编译时按 Main/Goal 加入各自固定职责，再保留配置/可信 Context 自定义指令、实际 cwd 和发行专属变换。名字、记忆与业务状态留在 Context 的 system-reminder 输入中。关闭 hi harness 工具插件只去掉工具规则与工具清单，不去掉共享原则和当前会话职责。固定规则不随用户资料、Goal 状态或 Skill 目录变化，动态更新继续沿原有增量路径。当前接线验证检查实际原生协议请求，不声明获取完整出站模型请求。

产品 Codex Profile 未指定 sandbox 时采用 workspace-write，使会话能在自己的工作目录保存笔记与成果；显式 read-only 继续生效。独立 Harness SDK 的默认值不变，网络与审批策略独立。配置只作用于新建的执行器/会话，运行中的会话不被自动提权；外部路径仍需按原生权限处理。

目标页面的规则、任务增删改及状态变更由 goal-edits 装配沿原业务工具保存。成功后把字段增量以 platform 来源交付固定主聊和对应 Goal session，正文用 system-reminder 包裹，明确继续原工作、仅补充已生效状态、不重复修改；空闲持久暂存，活动执行走已有追加链。无变化与失败不通知。通知失败单独返回 notificationWarnings，不把已保存的修改报告成可重试失败；不承诺跨业务保存与两会话投递的原子事务。

桌面会话文件预览从已保存的助手回复提取链接，按原执行的工作目录核验路径，复用产物预览的格式、大小与文件读取限制。续聊主聊或 Goal 时，链接位置以旁聊去除系统前缀后的正文为准，仍沿用原执行的权限。旁聊缺少宿主核验的工作目录时拒绝预览，客户端提交的历史目录不能用于授权。

用户输出统一由 `request_output` 经 `bootstrap/conversations/unified-output` 装配，替代 `speak` 与独立卡片、产物入口。宿主核验来源后直接交付或进行独立无工具审核，注册渠道执行并将持久回执交回原会话；后台 Goal 仍通过 `goals_notify` 交给 Main。规则、渠道和本版边界见 [统一输出](../../docs/architecture/runtime/output.md)。

页面判断设置由 bootstrap/decisions/decision-settings 管理，按 tenant/account/Agent/principal 保存到 Storage，凭据存入 dataRoot/auth/decision-models.json。尚未保存时沿用部署配置，首次保存后使用 PA 配置；下一次判断读取新值。禁用保留未判断事件与同服务凭据，切换服务或端点要求重新提供凭据。完整服务和独立采集服务提供相同设置接口。

发行可通过 onQuery 接收会话 query 通知。宿主解析事件批次中 tag=do 的实际触发事件：全部来自 hh.scheduler 为 schedule，全部普通事件为 event，两者混合为 mixed；暂存材料不改变触发来源。query 正文取这些触发事件的原始任务指令或 body，按顺序连接后截取前 500 个 Unicode 码点，不使用事件计数摘要。回调由会话层隔离，不阻塞消息处理。

本机材料工具 workspace_read 由应用层注入：当前 PA 工作空间由 AgentDefineProvider 解析，Goal 路径必须属于当前 scope 且 ownerPrincipalId 匹配，再由 @hi-harness/fs 做路径、符号链接与文件大小检查。通用 Runtime 装配提供 conversations_history，复用 Conversations 的持久消息分页，不把 hi harness 会话 ID 映射成某一次云端 Session；原生 Session 替换不影响产品历史。工具参数与错误语义见 @hi-harness/tools README。

原生子 Agent 回投由 `bootstrap/conversations/subagent-results.ts` 接入会话队列。当前仅 Codex 提供原生活动与结果读取：观察到子任务后按账号/Agent、父子线程保存归属，最终回答先写入 `dataRoot/subagent-results/` 的系统维护目录，再用稳定消息键投递所属会话；空闲唤醒、运行中追加与未知投递沿既有队列语义。已确认投递不代表用户已读。

已观察且持久化的待处理记录在该 Agent 恢复时补收，并每 5 秒只读核对；不重新执行调查。重复完成回执不重复投递，暂停 Goal 保留结果等待恢复，终态 Goal 或原始父 Run 已取消时保留结果但不自动唤醒。进程退出不保证原生子任务继续执行；没有终态的任务保留待核实，不推断完成。系统维护的结果文件不要求模型创建索引。临时子线程的 Skill/cwd 和 hi harness 工具继承未因此得到保证，需分别验收。其他 Runtime 不自动启用此能力。

会话 Prompt transform 在事件批次解析和目标过滤之后运行。主聊、旁聊与 Goal 会话自动召回当前账号的共享本地记忆并与通知一起注入；Goal 不再按 Goal ID 隔离记忆。旁聊只转换本轮输入和事件材料，通过 nativeInstruction 送入原生会话，不携带 hi harness 主聊的人设与历史。转换不改写 MessageView 或聊天气泡；完整与 continuation 使用同一次召回。原生 subagent 不新增独立召回或工具装配。

默认流程为关键词＋向量＋图谱混合召回，再调用宿主 JEV 剔除高置信不相关候选。LLM 只做图谱抽取，默认跟随模型设置中的 Runtime / 自定义模型；图谱和 JEV 不提供关闭开关。缺失模型、登录或供应商失败明确报告状态，保留原文。接口及实测边界见 [Memory API](../../docs/api/memory-store.md)。

批次保留重试范围，持续有消息时不延后。事件保留独立准入和窗口。事实、经历、偏好和推断在同一批内整理并进入 Wiki。生成产物按原始来源时间投影到 Memory Store；聊天自动注入使用本地混合召回 Top5，记忆页搜索保留完整混合召回。见 [生成与召回接入](../../docs/api/memory-store-integration.md)。

任务确认答复保存后立即使用原 Task 所属会话的持久队列接续；启动与 Goal 状态变更恢复尚未交付的确认答复，交付异常按确认 ID 接入共享 Scheduler clock 定向重试；无待恢复工作时不轮询 SQL。保存答复后原 Task 的 open / in_progress 时间索引由变更 hook 更新，失败沿 Task 索引定向重试。暂停 Goal 不唤醒。确认回执使用 conversation.task-confirmation@1.4.0；常驻职责、领域方法和通知规则见 @hi-harness/prompts 与 hh-goal。

记忆重要度上下文在每次会话/原始事件生成时读取：当前账号与 Agent 内、当前主体拥有的 active Goal（分页完整，排除空闲探索域）提供标题、描述、规则和完成条件；复核服务读取当前 Agent 的 USER.md。目标/偏好变化不重放已提交来源，不自动清理旧记忆；评分、阈值与样例见[Memory 包](../../packages/memory/README.md)。

Runtime Service 在 startWithProvider 装配进程内 Debug Trace，并在有/无原生 Runtime 的 Gateway 分支提供同一 `debugTraces` 端口；按当前可信 tenant/account/Agent/principal 筛选快照。此调试路径不写盘、不导出、不增加生产上报；宿主已注册 OTel Provider 时的约束见 @hi-harness/observability README。

自动记忆注入统一汇总本地及插件返回的结构化召回，按完整 content（Unicode NFC、换行归一、首尾空白）去重，再按相关性置信度严格 > 0.7 取全局 Top3；不足三条不补足，未知评分不当作高置信。评分来自宿主相关性判断的显式 P(relevant)，或明确选择 relevant 时的置信度，不从 RRF 排名分或记忆价值分归一化。原始用户消息不参与标签解析或替换。相同原生会话累计保存已确认送达记忆的正文哈希，正常续轮和运行中追加跳过旧正文；压缩或更换原生会话后重新召回。失败保留 partial / reason，不用未评分结果静默补足。自动注入只保留正文、短标题、可用读取引用或记忆 ID、来源通道和评分，完整来源仍可从记忆接口读取。

自动注入预算为每个 query 合计不超过 3000 token：最终包装、来源、相对引用和正文一起用 UTF-8 字节保守上界检查，另留32 token框架余量，不冒充模型精确分词。短正文完整展开，长正文只附精简片段，使用 memory_get 的 local/<memoryId> 或 remote/memory/<file>.md 相对引用按需读取。两路合并全文去重后统一取置信度 >0.7 的 Top3，不各取三条。

`memory_remember_preference` 只接受可信主聊人类触发与该消息中的连续原话。生成服务在原记忆事务内维护证据、已生效条目及 USER.md 投影，返回 active/unchanged 之前确认文件提交。档案的手工资料按读取版本保存，已生效偏好通过记忆条目的版本化更正和忘记更新。

主聊收到用户请求时，自动召回排除 `source.kind=original` 的原文。Agent 可以按需调用 `memory_search_originals` 查找历史消息，每条返回最多 200 字符，单次搜索结果最多 3000 字符。Agent 在同一轮用返回的 `readPath` 调用 `memory_get` 时，默认读取匹配消息和同一会话前后各最多两条消息。相邻消息各最多 200 字符，合计最多 3000 字符。多条消息打包在同一文档里时，按带时间和发言人的消息头分隔。跨文档读取需要来源的 `conversationId` 和 `occurredAt`，并区分事件与会话；缺少这些信息时不跨文档补全。显式指定 `from` 或 `lines` 时按原文档行号读取。

`memory_get` 的读取由 Runtime Service 按相对引用分流：`local/<memoryId>` 在当前账号/Agent 的 Memory Store 鉴权读取，`remote/memory/<file>.md` 交给已启用的远端插件。不会把本地路径送给远端；未装配远端时明确报不可用。自动注入仍只用三条合并结果，读取工具按需分页获取全文。

`memory_modify` works in direct main and side chats when local Memory is enabled. `create` takes `title`, `content` and an optional memory `type`. `update` takes `memoryId`, `expectedRevision` and a replacement `title` or `content`. `delete` takes `memoryId` and `expectedRevision`. In those chats, `memory_search_local` searches the current assistant’s memory library and returns the ID, revision and `readPath`. Read the full entry with `memory_get` before rewriting it. Updates and deletions reject stale revisions. The tool uses the desktop library’s write service, including its Wiki, profile and recall projections.

`memory_search_local` 供活跃 Goal 的托管轮次按需查询历史候选，包括事件触发和在原 Goal 续跑的定时轮次。宿主从当前轮次绑定的会话解析 Goal，核验它仍处于活跃状态且属于当前主体。查询范围是该 Goal 及当前 PA 的全局记忆。Memory Store 使用 Hybrid 取最多五个片段，正文合计最多 4,000 个 UTF-16 代码单元，跳过 Store 的相关性模型。工具再次检查生成记忆的当前版本与适用范围，并返回原始片段、来源、Store 版本、UTF-16 原文偏移及 `memory_get` 相对路径。生成记忆另附 `evidence`，列出前三条原始来源的时间、引文、事件 ID 或会话定位；用户在 PA 中直接输入的消息附 `userText`，为宿主保存的原话，最多 400 字。`evidence` 只取投影放行的那个版本。生成记录在召回后被移除或更新时，该候选只作定位线索，标为 `publishable: false`。当前来源核实通过时另返回 `sourceKey`，由验证器返回的规范化来源和版本派生。每次查询把 `sourceKey` 和可发布候选的 `memoryId` 记为该轮的一组证据，生成候选同时记下查询时的版本。发布时所有标识须来自当前主体、Goal、轮次中的同一次查询：有 `sourceKey` 时必须带上它，并至少带一个候选；生成记录须仍可读取且版本未变。去重指纹只用标识，不含版本。登记保存在进程内，每轮保留最近 32 次查询、共保留最近 500 轮。候选可用于定位历史证据。发布洞察前，轮次应结合当前获准访问的来源复核。

发行可为该工具安装 `verifyLocalMemorySource`，根据参数 `currentSource` 和宿主绑定的轮次实时复核当前原文，核实通过时返回规范化后的来源，否则返回 `undefined`。事件来源按真实触发标识查找，仅传入应由本 Goal 执行的事件；普通定时或用户轮次不附事件。发行的来源读取仍使用原轮次身份。缺少可信触发事件、来源验证失败或不可用时返回 `current_source_unverified`，不访问 Memory Store。验证结果不缓存；每次查询重新读源，放行前再核对 Goal 状态和归属。未安装验证器的发行可继续只传 `query`。这项检查仅作用于 `memory_search_local`。

聊天自动召回使用关键词与向量融合后的本地 Top5，查询中识别出时间窗口时开放时间通道。聊天候选查询关闭图谱，缺少向量配置时使用关键词 Top5。向量检索失败时保留其余通道结果和 partial 状态。禁止 Store 内单独重排，候选与远端召回结果合并后按全文去重，再执行统一的相关性判断。主聊沿用所配置的精选模型及 5 秒超时，精选按 `memory.relevance-decision@1.2.0` 保留同一人、项目、事项或场景的前情；精排缺失、超时或报错且没有可用的已评分结果时，主聊按本轮本地 RRF 原顺序取 Top5，标记为 `rrf_fallback`，无需额外向量查询。精排正常返回低分或明确拒绝时不兜底。两条路径共用 Top5 上限（`confidence >= 0.7`）、命中词居中预览、跨轮去重和每 query 18000 字符注入预算，`memory_search_local` 返回 `fromLine` 行号锚点辅助 `memory_get` 精确定位长会话。注入说明要求回答确实用上某条时自然带出前情，原文不是用户本人所说时说明出处。公开记忆搜索接口保持原有混合召回能力。

事件记忆仅接纳任一目标 do/wait 或独立 record；排除 scheduler 控制信号，旧队列同样复核，重复目标判断不重复入队。Decision 使用当前 USER.md 与企业上下文。保持现有批量和生成模型设置。

事件处理按当前账号设置解析判断 provider。JEV 与 OpenAI Decisions 复用路由上下文中的 USER.md，并在有记忆题的批次补充企业资料。独立记忆补判仍读取 USER.md 和企业资料。

按宿主当地时区，Main 每天 18:10、普通 Goal 每天 18:30 独立只读巡查所辖数据质量：Main 核对主聊待办及重复 Goal，Goal 会话检查自己的定义和待办；Main 另在当地时间 21:00 独立复盘当日可见对话。两项均有两小时启动窗口。独立轮次成功且有交接价值时，非空摘要静默交回所属会话，供下一轮读取。已登记的计划保留修改、暂停和删除；未登记的活跃或暂停普通 Goal 分页补齐。

主聊旧的周期自检（selfCheck）已下线。旧配置仍可读取；账号恢复时按宿主登记取消旧计划。

Runtime Host 为调用提供可信父会话，结果使用现有会话队列和平台唤醒交付。

事件判断构建路由快照时不读取历史 Run 正文；最近主聊消息、跨会话最近人工活动时间、待处理轮次、Goal 状态及判断规则保持原有口径，不截断原有判断材料。

首次主聊引导复用同一次结果；中断按创建标识恢复，两项目标各自沿用普通 Goal 的默认维护计划。已有其他目标的 PA 跳过播种。

后续迁移旧记录可按相同创建标识派生的 ID 定位，不能依赖可编辑的标题。重试不覆盖用户修改。

创建后复用普通 Goal 工作区 `<dataRoot>/goals/<goalId>/`。根 `index.md` 导航到系统异步刷新的只读 `goal.md`（定义、规则、未完成任务和最近进展）、`note/index.md`（调查依据和交接笔记）与 `projects/index.md`（按需开展的专项工作）。Goal、Task 和 Schedule 的正式数据仍存 SQLite。

resolvePetArchive 由可信发行提供并传给 Gateway，通用服务不实现远端 Gallery 或 SSO。

开启 `reuseLocalCodexLogin` 且配置隔离 `codexHome` 时，连接初始化、轮次准备和令牌更新会经 `@hi-harness/credentials` 同步当前本机登录的访问令牌快照，供继承 CODEX_HOME 的 `codex exec` 使用；未登录时沿用原生行为，不强制登录。会话仍存入隔离目录，旁聊的本机历史目录选择不变。

默认 Goal 定义按稳定创建标识原地升级一次。消息 Goal 重置描述并替换可识别的默认规则；人工发起的真实审批按角色关注，机器人告警默认跳过。更新使用 revision，并刷新工作区投影。
用量来源装配：事件判断及自动记忆扫描明确为 background；用户手工记忆操作为 user，编译召回与可信工具调用继承当前触发来源。

后台准入统一装配到 native/普通会话队列、事件判断与投递、定时任务、自动记忆提炼与索引。拒绝原因区分预算耗尽和预算读取失败。用户请求不受门禁；自动记忆暂停时继续跟踪来源变更，保留已生成水位，恢复不漏掉暂停期间消息。没有预算预占、运行中逐模型限制或402/过期规则修改。

会话轮次、定时投递和记忆索引按原任务 ID 写入结构化准入日志。首次阻塞或原因变化记录 `background_work.blocked`，耗尽时附上当次预算快照。解除阻塞并获准执行时记录 `background_work.admitted`。

目标事件 inbox 合并窗口直接读取账户后台预算快照（1分钟/2分钟/10分钟），不修改渠道采集或 JEV 判断节奏。接收前按目标状态和当前 Run 能力准入，已知忙碌返回 deferred；目标级错误保留队列并记录日志，不阻断其他目标。

可通过 `RuntimeServiceDependencies.diagnosticReporter` 注册桌面自动诊断适配器。未注册时不创建接收队列或启动交付。注册后，Runtime 按当前身份、安装 ID 和报告 ID 将交接回执原子持久化到数据目录，恢复未完成的幂等文件交付和待准备的崩溃通知。文件与通知独立处理；通知先标记尝试再发送，失败或进程退出后不自动重发。保留最近七天的事故与回执；同一安装的成功文件上传按 UTC 日控制在 50 MiB，升级当日合并该安装旧版已用额度，重复交接不重复计费。详细版升级沿用首次事故 ID。

发行可在启动时读取旧 Profile 配置并提供迁移函数。Runtime 在恢复主聊前执行该函数。

## npm 扩展安装与更新

`hh install <包名>[@精确版本]` 和主聊直接提交的安装指令共用 Gateway 安装入口。服务端复用执行器安装权限，使用私有暂存目录和隔离的 npm 配置，禁用生命周期脚本。包安装到数据根目录的 `plugins/npm/<UUID>` 下，按账号和 Agent 在插件设置中记录版本与目录标识。仅安装可信代码。示例见[插件指南](../../docs/zh/developers/plugin.md)。

安装版找不到本地 npm 时，Runtime 进程按需缓存经过 SHA-512 校验的 npm 安装器压缩包。并发请求共享下载，每次安装仍独立解压并校验目标插件。新安装的插件凭据按助手和插件数据标识存放于 `auth/plugin-data`。清理时只删除对应文件。旧版共享凭据文件中的哈希键无法按插件枚举，清理后重装会使用新的标识。

`hh update [包名] [--check]` 查询当前助手已安装 npm 插件的 `latest` 版本。`--check` 只检查，默认热更新到更高版本。主聊按包展示结果，重复提交相同消息 ID 不重复执行。发行方注入自定义 `installPluginPackage` 时，需要同时提供 `latestPluginVersion` 才能启用更新，防止私有包名外发到公共 npm。

桌面端首次查看插件后可按天发起只读检查，安装由用户确认。版本历史按助手保存，回退重新获取成功安装过的指定版本，沿用兼容性、授权与数据版本检查。撤销必需权限将先持久化停用状态并停止实例。桌面上传的本地试装仅在当前 Runtime 会话生效，结束试装或重启后需重新加载。安装版仍不接受开发启动参数 `--local-plugin`。

`hh install` 支持扩展和渠道。Runtime 向 PluginHost 提供按助手挂载渠道的入口，ChannelHost 管理连接和授权。`--allow=权限1,权限2` 只适用于按包安装或更新。批量更新需要额外权限的插件返回 `approval_required`，恢复旧实例失败返回 `restore_failed`。
