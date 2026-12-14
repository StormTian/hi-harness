# @hi-harness/memory

本地记忆资源库，向写入方和消费方提供独立接口。模块接收原文，进行结构分块、关键词索引、可配置向量化及LLM 图谱抽取；召回返回原文片段、UTF-16 来源范围与完整图谱证据。它不采集业务数据、不把结果自动注入聊天，也不修改现有 AGENT.md/USER.md。

## 公开入口

Runtime 通过有待办记录的投影把已提交结果接到下述 Store；生成和索引的失败分别记录。见[接入指南](../../docs/api/memory-store-integration.md)。

生成器使用 `memory.organize@1.21.0` 一次返回 JSON 数组，直接执行 add、edit、merge、conflict 操作。Codex CLI 用 `operations` 包装数组。旧候选对象仅供兼容，继续经 `memory.adjudicate@1.13.0` 逐条复核。

自动提炼按本机 o200k_base 估算每次输入，最多 100,000 Token，同时按模型上下文为输出和消息封装预留空间。隔离 Codex CLI 另计协议预留。相同信源会话尽量保持完整，超长正文按原始 Unicode 文本拆分。真实用量取模型回执。每条新操作必须引用本批 sourceId 与连续原文 quote，日期按原消息时区解析。核对引文时全角与半角标点、英文大小写视为相同，保存的仍是原文片段；找不到引文的候选单独丢弃并记日志，本批没有任何候选能核对到原文时整批失败重试。

新证据的置信度 a 由模型给出。用户确认或世界事实 0.8–0.95，本人言行推断 0.6–0.8，他人言行推断 0.4–0.6。合并为 c + a × (1 − c)，冲突保留新结论并把旧分降至 c × (1 − a)。编辑同一记忆时只计一次新证据。重复或早于已有证据的材料不重复调整。

可信用户会话中的 `user` 和 `reflection` 可标记为 `global`。全局记忆立即入库，首次整理在本次生成提交后执行。此后每个账号和 Agent 最多每 12 小时调用一次 `memory.global-index@1.0.0`。冷却期间的变化合并为持久化待办，到期后由下一次生成或允许后台调用的巡检处理，无变更不调用。模型失败时使用已有顺序，本次尝试仍计入间隔。已展示条目的更正、撤销和遗忘立即同步，无需等下一次整理。

`USER.md` 自动维护区上限为 5000 个 Unicode 字符，包括标记、置信度和 Wiki 链接。宿主校验排序结果后按完整条目装入，放不下的条目留在库中供检索，不阻塞写入。保留全文件 8000 字符的写入上限。人工内容不截断，也不计入自动区的 5000 字符预算。

SQLite 迁移 36 重建列表索引，手工记录和有来源的生成记录不再要求旧评分。召回投影根据当前可见性补建历史索引，无置信度的历史记录保留中性权重。

相关回归见[observation-admission.integration.test.mjs](../../tests/execution/observation-admission.integration.test.mjs)。[旧版价值准入记录](../../evals/20261117-memory-value-gate.md)采用 1.5 规则。[先前评分样例](../../evals/20261117-memory-importance.md)采用1.4旧规则，只保留为历史证据，不代表当前门槛。新门槛从后续批次生效。读取旧记忆时用已保存的两项分数换算百分制，不写回旧记录。旧 Wiki 和裁定审计保留原始口径。已保存记忆保留原有分数。升级时未处理完的材料可能按新预算重新切分。

抽取时将当前可编辑的历史记忆作为 existing_memories 供模型对照，存量路径由宿主映射，模型不可指定文件系统路径或修改人工记录。

对本人言行和他人陈述区分归属，画像与反思只提供参考，不增加行动权限。

用户偏好需要直接用户证据。单次行为可形成限定场景的假设，不要求跨会话或动作逐字重复。未晋升的偏好可以检索，不据此修改 USER.md。

`recentFollowupSources(context, conversationId)` 读取当前助手的主聊直接输入和近期事件事实。主聊取自跨会话合计最多 40 条、16,000 字节的缓存，包括未形成长期记忆的提问，排除 Goal、平台代发和已撤销的偏好证据。事件事实只查最新 8 条观察，保留适用于本人、来源均为外部事件且仍有效的已确认事实，排除私聊、冲突和已知 Goal 来源。返回原始事件 ID、记忆 ID、观察内容和最近一条引文的来源时间。索引不可用时只返回主聊输入。

`memory.organize` 在已有生成请求中提取用户明确要求复用的特定项目核对方法。使用非全局的 `user` 记忆，`check_scope` 取自本人引文中的事项名称或编号。字段缺失或没有引文支持时不启用专项核对。主聊另取最近 8 条用户记忆，只有证据全部来自本主聊且仍然有效的已确认方法可参与匹配。用当前正文替代同一方法的旧证据，引用最新来源。更正前的引文留在记忆详情。

`experience` 从会话提取我（hi harness Agent）实际参与的一件事，以 Agent 第一人称连贯总结背景目标、实际处理与关键转折、结果及未完成部分；用户和第三方行动保留原主体。仅收到任务、工具调用或一句成功标签不构成经历，进行中、失败和未知结果不包装成成功，助手自述保留 reported。叙事与事项识别由模型规则和逐候选复核约束，不以固定文本前缀代替语义审核。

编辑原有记忆时保留 ID 和创建时间，累计来源与引文。人工创建、编辑的记忆与不同范围的记录不能用作自动编辑目标。

来源溯源使用 `sourceConversation` 保存原始渠道 app、连接、群聊/私聊 ID、已知名称及消息/话题/根消息定位，与 hi harness `conversationId` 分开。`memorySourceFromEvent` 复用来源提供的标准元数据（旧来源只有 source_conversation_id 时只保留已知定位），完整保留正文和 Event.context 前文，不再在入口压缩到 1,200 字。相同 app/连接/会话的事件按来源时间成组，在既有输入预算内尽量一起提炼；同群不自动等于同一事项，前文只作解释主体、指代和状态的背景，不重复当新事件。

SQLite 生成记录、Wiki、客户端来源列表保留每条来源的会话定位，Store 的 `source.sourceConversations` 汇总全部引用的原始会话与消息定位；同会话的消息引用去重并合并。记忆详情显示来源会话及可复制的消息/话题 ID，正文与前文保留换行。缺失名称/类型不猜补，不修改旧记录或自动补拉整个聊天历史；超长材料仍按既有预算分段，不能把提供的上下文窗口解释成完整历史。相关回归见[source-provenance.unit.test.mjs](tests/source-provenance.unit.test.mjs)。

近期消息使用 `createRecentMemoryService(storage.recentMemory, storage.recentJsonl)`。可信接收方写入后即可关键词召回；提炼方通过领取和确认接口消费窗口。长期召回可显式追加单独的近期消息结果，详见[短期消息接入](../../docs/api/recent-memory-integration.md)。 调用方选定的 JSONL 窗口可以分批导入本地 SQLite，按导入 ID 分页读取或删除，详见[JSONL 接入](../../docs/api/recent-jsonl.md)。

`src/api.ts` 导出 `MemoryService` 和公共 DTO。使用 `createMemoryService({storage, config, embedding?, graph?, reranker?, authorizeGoal?, onError?})` 创建服务，返回 Promise；完成初始化后才能对外接收请求。`storage` 由 bootstrap 调用 `@hi-harness/memory/sqlite` 的 `attachMemorySqlite` 显式装配。该适配器负责长期和短期 Memory 的专用 SQL，并复用 `@hi-harness/storage` 的同一连接、串行队列、关闭生命周期和0016–0021 迁移。模型依赖由 bootstrap 通过 `createEmbeddingProvider` / `createGraphExtractor` / `createMemoryReranker` 显式装配。

- `upsert(context, input)`：原文、配置、分块、FTS 与模型加工任务事务接收，按 operationId 幂等和 expectedRevision 并发控制；关键词立即可查，向量和图谱异步处理。
- `recall(context, input)`：keyword/vector/graph/hybrid 模式；召回前用规则识别 query 的时间窗口与 current/history/causal 意图并随结果返回，有时间窗口时 hybrid 增加 temporal 通道；默认混合召回后调用 JEV 过滤。传入对话 context 时，少于 8 个词的短追问连同 context 检索；短问题带有 context 未出现的缩写或代码（两个大写字母，或字母与数字、`_.:/-` 组合）时只按原问题检索。
- `get(context, memoryId)`：当前原文、来源、配置、revision 和每路索引状态，或不含原文的删除墓碑。
- `remove(context, input)`：使正文和派生索引失效，保存单调递增的墓碑 revision；旧任务不能复活资源。
- `status(context)`：当前作用域的能力、模型版本、重建状态与队列统计。
- `close()`：停止新任务，通知模型中止网络及后续批次，等待当前计算结束；随后才可关闭 Storage。中止中的纯计算任务保留为可恢复的持久任务。

写入可提供任意 `type` 分类字符串（两端 trim、非空、最多 128 字符，保留大小写）；不提供时不保存分类，不从 Markdown frontmatter、内容或 LLM 自动猜测。更新采用完整替换，省略 type 会清除旧分类。活动 GET 和召回 item 总是返回 `type: string | null`，未分类资料返回 null，删除墓碑不保存 type。召回的 `filter.types` 最多 32 项，列表内 OR、精确区分大小写，与其他过滤相交；三路检索均在候选排序/限额之前过滤，未指定时也包含未分类资料。

HTTP、请求/返回类型、配置和示例见[接口文档](../../docs/api/memory-store.md)。对包的使用只通过公开 exports；业务层通过存储端口调用，SQLite 实现集中在本包的 `src/sqlite/`。

## 写入与恢复

数据归属来自可信 RequestContext 的 tenant/account/Agent，不从正文接受身份字段。Goal 资料的写入、读取、删除和按 Goal 召回均调用宿主的 authorizeGoal；把已有 Goal 资料替换为全局资料也必须授权原 Goal。

索引任务由 Storage 持久保存。启动时恢复上次停止的计算任务，模型调用在数据库事务之外；完成时由 Storage 检查资源 revision、当前模型 profile 和 claim token，再原子发布。失败保留原文与安全错误原因，不将失败误报就绪，不自动重试可能已经收费的远程调用。

向量与图谱各自使用独立的串行加工队列。图谱队列已有兼容任务时，最多 4 份短记忆共用一次抽取请求，无需等待攒批。仅合批同一账号、Agent、任务归属、授权和模型版本的单分块记忆，每份片段最多 1,600 UTF-8 字节。每份记忆独立校验原文证据并发布结果。慢图谱 LLM 不会阻止后续写入的向量任务启动。关闭时停止领取新任务、中止模型请求并等待在途任务排空，之后才关闭数据库。

模型 profile 变化会为已有有效资源登记当前代任务，非当前 profile 不参与检索。同一 revision 和 profile 已就绪的向量可直接复用。新代按资源逐个就绪，重建期间可查询已就绪资料，不承诺完整覆盖所有已接收资源；GET 显示每份资源的索引状态。默认模型引用跟随设置页。模型不可用时跳过图谱构建并记录原因。图谱开关按账号和 Agent 保存，关闭后暂停待处理图谱任务和图谱召回，已有图谱保留。

## 分块与检索

分块支持 auto、markdown、recursive 和 window。Markdown 使用 AST 识别标题、代码、列表和 GFM 表格，保留 headingPath；模型上下文与原文切片分开。所有 sourceSpan 均回指未改写的原文，完整规则和超长结构拆分行为见接口文档。

关键词使用统一中英预分词与 SQLite FTS5；标题、标题路径单独参与关键词排序。向量存储在本机 SQLite，当前实现对当前可信作用域及过滤条件内的候选做精确 cosine 排序：按每页 128 段读取，最多处理 30,000 个有效向量片段，超出明确报告不可用，而非在排名前悄悄截断。首版没有 ANN 或 sqlite-vec 加速承诺。

事件原文向量滚动保留 7 天（168 小时），按 `source.occurredAt` 计算，缺失时采用文档创建时间。仅对 `source.kind=event` 或 `source.kind=original` 且 ID 以 `event:` 开头的原文生效。会话、生成记忆（即使引用事件）和未明确归类的原文不按此规则淘汰。事件过期后仍可通过关键词检索和直接读取原文。

过期向量立即退出召回且不占用 30,000 段预算。Memory 启用时由 Runtime 在启动时及每小时清理，每批最多 500 份文档，满批后一分钟继续。清理同步取消未完成的向量任务，切换模型不会重建过期事件向量。

hybrid 对各路候选做有界放大、RRF 排名融合（关键词加时序，再加向量/图谱语义贡献的较大者，避免同源语义重复投票）、来源时间的有界调整、chunk 去重、重叠片段去重、每资源限额与内容预算裁剪。图谱以事实为节点：实体分 ACTOR/CONCEPT/RESOURCE，谓词为 13 个规范值；种子由实体名或强标识、词面、事实向量三路 RRF 选出，再沿因果、共享实体、时序、语义关系扩展一跳。跨文档连接需要强身份，否定、条件、已取代或已取消的事实不继续扩展。时间只从原文字面量按来源时间解析（`src/time.ts`），上传时间不作锚点。一个图谱路径的全部原文不能装入预算时整组舍弃，不只保留结论。

默认启用保守规则去噪：召回忽略明确空片段，纯链接目录在一般问答中降权，查询明确寻找链接、目录或文档时保留正常权重。原文与关键词、向量索引保持不变；短事实、代码、表格、具体标题和未知格式保留。图谱抽取提前跳过空片段和纯目录，逐条校验模型输出，不合格的条目单独丢弃，并按完整事实内容去重。详细规则与 `memory.retrieval.noiseFilter` 关闭选项见[接口文档](../../docs/api/memory-store.md#131-规则去噪)。

GTE-small-zh q8 混合召回对正文向量和关键词使用按模型校准的准入门槛。显式配置和请求参数的优先级见[召回接口](../../docs/api/memory-store.md#6-召回接口)。小于 15 的 `topK` 只限制最终条数，保留默认的前置候选窗口。

默认流程为关键词＋向量＋图谱混合召回，再调用宿主 JEV 剔除高置信不相关候选。hybrid 的 `includeGraph: 'stored'` 只用已抽取的事实排序，不检查抽取模型是否可用，主聊前台召回使用这一模式，避免等待模型检查。图谱按账号关闭时仍不参与。LLM 只做图谱抽取，默认跟随模型设置中的 Runtime / 自定义模型；图谱和 JEV 不提供关闭开关。缺失模型、登录或供应商失败明确报告状态，保留原文。接口及实测边界见 [Memory API](../../docs/api/memory-store.md)。

partial/channels 区分未请求、关闭、不可用、失败与有效零命中；partial 也报告本次 JEV 过滤未完成，不表示所有资料都完成索引。排名分数不代表事实可信度。

## 验证与限制

怎样测试、单独运行和用真实模型评测见 [Memory 测试指南](../../docs/development/memory-testing.md)。

相关回归见[temporal-query.unit.test.mjs](tests/temporal-query.unit.test.mjs)。合成资料只用于发现排序回归，不能代替脱敏真实记忆的评测。这些测试不代表真实 Embedding/LLM 的质量或本机性能。

相关回归见[document-indexing.unit.test.mjs](tests/document-indexing.unit.test.mjs)。缺模型不会生成演示向量或伪造图谱。模型打包、中文实际效果、常驻内存和大容量延迟须用目标 Mac 与脱敏样本验收；同步 SQLite 扫描仍有本机容量边界。

Mac 安装版由桌面宿主装配模型，包含关键词检索及可选的在线或本机向量。安装版选择、授权及下载见[桌面说明](../../apps/desktop/README.md)。

接入方职责、完整替换/CAS、冲突检测边界与整理顺序见 [接入指南](../../docs/api/memory-store-integration.md)。list/graph 提供作用域内浏览，conflicts 仅返回双边证据，不自动覆盖。模型可通过 model-settings 复用已保存的 API 或账号模型。

图谱整理（`maintain` / `maintenance`）在后台复核实体合并候选和跨资料因果候选，结论记录在存储层，召回、浏览、冲突检测和抽取复用实体时套用。可手动请求；图谱抽取写入新事实、队列处理完后，也会自动整理对应 Agent。自动整理距该 Agent 上次整理开始满 24 小时才运行（记录在进程内，重启后首批新事实即可触发），先经过后台预算准入，用量记为后台。状态的 `trigger` 区分手动和自动。同一个 Agent 同时只跑一次，不监听空闲状态。抽取时会把已有的同名实体交给模型复用。见接口文档 7.1。

记忆生成及图谱生成/复核可由应用注入 `@hi-harness/model-usage` 切面。直连 HTTP、模型设置和隔离 Codex Profile 的原始用量在解析业务输出前捕获，统一归 memory_generation；本地 Embedding 不估算 LLM Token。

远程 Embedding 可向 createEmbeddingProvider / 记忆生成服务注入用量切面；查询、文档和事实向量请求透传当前 RequestContext，每个 HTTP 批次独立采集输入消耗，输出记为 0。本地向量不计远端消耗。

宿主相关性判断可以通过 MemoryReranker.assess 返回候选 ID 和显式 confidence；select 仍提供无评分的排序选择。召回 item 只在供应商确实返回相关性分数时带 confidence（0–1），不从 rankScore、命中通道数量或 observation 价值分伪造概率。通用召回 API 保留低置信和未评分结果供检索诊断；聊天自动注入的严格 > 0.7、全文去重和 Top3 规则由 Runtime Service 统一执行。

observation、experience 按事实时间、来源时间或资源创建时间计算召回权重。前 7 天权重为 1，之后每过 30 天减半。该系数覆盖显式 vector 模式；该模式仍跳过混合召回的时间窗口与关键词覆盖加权。聊天自动注入采用混合召回 Top5，关闭该次图谱查询和 Store 重排，由宿主合并远端候选后统一判断。公开默认 hybrid 模式保留完整通道。

普通事实、偏好和画像推断的排序分在融合、时间及覆盖度调整后乘一次 evidenceConfidence，再进入候选打包和可选重排。原文及协作经历不折扣。明确持续指令通过宿主授权和适用范围校验后才可自动生效，模型的数值置信度不授予执行权限。

模型用量观察继承当前请求的来源；无请求上下文的独立记忆处理归后台。自动加工调度在应用层显式设置后台来源，避免继承创建它的用户请求。

自动索引可注入 canStartBackground：预算受限时归还尚未执行的 claim 为 pending，记录暂停原因，继续处理其他账户，60秒复查恢复；不调用 failJob，也不将暂停计为模型失败。已经准入的图谱批次及向量任务完整完成，手工召回和本次请求的直接模型操作不经过该自动任务门禁。

SQLite 近期窗口和召回索引为整理提供历史证据。更正必须明确指向同范围、同主题的唯一旧记录，受版本与证据时间保护。用户明示同文同范围的原推断时，保留原 ID 并补原文证据。USER.md 自动维护区遵守上文的 Token 和字符上限，保留手工段落。

用户可从伙伴档案编辑或移除偏好。后台自动裁定不会提供额外确认卡。

Wiki 按已提交的 SQLite 记录版本发布。增删改和整理在事务中登记待办，后台在模型预算检查之前重试。发布时所有写入和删除使用同一串行入口，迟到的旧编辑不能覆盖新版或复活已删除的文件。提交后 Wiki 尚未发布时，客户端显示同步状态。

## 召回实验

[LoCoMo amb120 会话加权消融](evals/amb120-session-weight/README.zh-CN.md)记录了粗排 Top50、端到端 Pass@1 和逐题变化，附可离线核对的数据与命令。该实验不改变 Runtime 默认配置。
