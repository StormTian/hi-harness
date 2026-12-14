# @hi-harness/storage

统一 SQLite 存储与迁移。`openSqliteStorage({dataRoot, databasePath?, legacyScope?, legacyWorkspaceId?, exclusive?})` 默认打开 `<dataRoot>/db/pa.sqlite`；字符串文件路径入口兼容 Gateway，并启用独占调度连接。返回 handle 包含 StorageService、goals、tasks、goalProgress 和生命周期元数据。

业务 transaction 采用 `tenantId/accountId/agentId` 三层隔离，records 主键为 `(tenant,account,agent,collection,id)`。get/list/delete/put、revision CAS 与 appendOutbox 共用事务；accountTransaction 单独用于账号目录，保留内部空 Agent 分区，不能作为业务默认分区。principalId 用于授权和审计，不替代数据归属。

Wiki 管理列表按账号与 Agent 的创建时间、类型索引读取。读取页与计数共享事务，排除旧版未评分事实和已替代条目。对记忆文档启用读取拦截器时保留拦截后的查询语义。

`canReuse(collection, id, revision)` 在当前事务中只读取记录版本，不读取或解析 value；仅记录存在且版本一致时返回 true。它用于判断先前读取的结果是否仍可复用，不缓存权限，也不承诺事务结束后没有新写入。记录必须沿既有 revision 规则更新；会话状态不通过删除再重建来重置版本。

`get` 与 `getItem` 共用每连接的有界版本缓存：保留原始 JSON 字符串，`get` 每次解析并返回独立对象。`getItem(collection, id, selector, key)` 的 selector 必须是固定、同步的纯函数，只依赖记录和字符串参数，返回可 JSON 序列化的小结果，缺项返回 null；它按记录版本缓存结果字符串，每次返回独立值。记录不存在返回外层 null。命中仍在事务内核对数据库版本，不按时间放宽一致性。

缓存按记录整体淘汰，字符串预算 64 MiB（每 UTF-16 code unit 按 2 字节计），记录与投影合计最多 2048 项；超大条目不缓存。写删立即失效，事务内写过的记录在提交前不进入缓存，因此回滚不会残留未提交值。其他连接的提交由事务开始后的 data_version 检查使缓存失效；可信 runSqlite 写入或 schema 变化同样失效，纯查询保留缓存。关闭连接清空缓存。list/searchEvents 沿用原批量查询。

GoalStore.createWithCount 在同一事务中创建 Goal 并统计该用户当前作用域内的可见 Goal，包含所有状态和领域。

Goal/GoalSession、Task、GoalProgress 沿用 release 专用表与接口：Goal 创建同时建立唯一会话；Task 依赖校验和删除清理由同一事务完成；Progress 写入统一的 progress 表，按 scope 内的 operationId 幂等追加；subject 为空表示不挂任何对象，feed 按 owner 分页并随查询返回对象标题。所有存储入口共用串行操作队列，不在事务内嵌套同一 handle 的领域调用，也不等待网络、模型或用户。

当前 schemaVersion=38。0038 为同一会话的历史原文按时间建立索引。0037 按手动来源和原始证据建立记忆列表索引。0036 为记忆库添加包含手工观察条目的浏览索引。0035 持久化设备当前的未登录空间。一次性转入复用原业务作用域，邮箱凭据与新的未登录空间在同一事务中切换。0034 为现有跟进草稿增加会话活动状态索引和来源状态覆盖索引，保留原始行和修订号；来源状态以主键批量投影。0033 增加隔离的本地 Prompt 留存和开关表。0029 增加独立的输出索引，与请求写入同事务更新。升级时按首次使用的账号和 Agent 补入该作用域的旧输出。0009 将 goal_progress 迁入 progress 表（subject 记为 goal，notify_main 记为 0）后删除旧表。0010 将旧动态迁入 progress 表。0011 增加 Task 归属和负责人。0012 以 published 取代 notify_main，已有记录全部记为未发布。0013 只保留发布给用户的汇报：未发布记录移入 progress_legacy，去掉 published 与 conversation_id，subject 改为必填，并删除已迁入的 goal-updates KV。0015 给 tasks 原表增加 check_at / due_at 两列，可空；旧事项的 ID、归属、负责人、正文、状态、依赖、版本与时间戳均不改动，新字段为 NULL，不从正文推断期限。升级由启动迁移事务自动执行，失败整体回滚，不删除或重建事项。旧描述的期限由 Agent 在后续推进时确认后写回。保留 release 迁移，0004 将 workspace 身份转换为 tenant/account/Agent，并迁移 Gateway 的 hh_records_v2；0005 增加服务级 accounts/account_sessions 表，由 Identity 使用专用 AccountStore，不经 Agent KV 或插件拦截。0006 增加 account_profiles，保存本地连接账号与注册账号的显示昵称。修改密码以旧哈希 CAS、撤销旧会话和插入新会话组成单个事务；登录签发也检查密码哈希仍有效。身份读写复用同一连接与操作队列，哈希计算在事务外完成。release 非空旧库必须显式给 legacyScope 和 legacyWorkspaceId；多个旧 scope 或合并键冲突回滚，不猜测归属。更早的无账号 hh_records 仅保留并告警。详见 [迁移协议](../../docs/api/storage-lifecycle.md)。

打开数据库时统一建立会话和事件队列所需索引。会话消息按序号分页，轮次、投递回执与执行详情按作用域和 ID 查询。

StorageTransaction.conversationRows 按当前主体的会话、消息序号、turn、回执及游标读取，getMany 按传入 ID 批量读取。会话消息窗口按 seq 选择，返回顺序为从早到晚。全量快照保持原插入顺序。查询只向调用方返回命中行，批量读取在单个事务内完成。冷恢复按选中的 Run ID 逐条解码独立详情里的 run，并取同一行的 revision。详情集合有读取拦截器时，先在完整记录上执行拦截，再取 run。

使用 Node node:sqlite、WAL、FULL synchronous。Runtime 开启 exclusive，拒绝另一服务实例从同库派发；普通存储工具可使用非 exclusive handle，但不能绕过 Runtime 调度所有权。close 排空队列后关闭，失败不删库。备份、普通文档/数据库跨介质原子提交仍待实现。

获取独占连接时，SQLite 的 BUSY/LOCKED 错误统一报告为 `storage_in_use`，并保留原始 cause；该错误发生在迁移和业务恢复之前。其他数据库错误保持原样，不应当作占用重试。

PluginHost.wrapStorage 负责经授权的 KV get/list/put/delete/Outbox hooks，异常使原事务回滚。账号目录、插件控制账本、Goal/Task 专用存储不经通用 KV hooks；领域写入仍走其授权/版本规则。

AccountStore.setDisplayName 可指定期望的旧显示名；指定时只原子替换匹配的现有值，用于外部身份资料补全，避免覆盖用户同时修改的昵称。不指定时维持原有新增或覆盖行为。

[Goal 存储 API](../../docs/api/goal-storage.md) · [隔离契约](../../docs/api/logging-and-isolation.md)。验收见 storage、goal-storage、goal-work-storage、storage-integration 测试。

0008 为 events 集合建立按 tenant/account/Agent、事件发生时间及 ID 排序的部分表达式索引，活动列表与搜索复用它，避免每次翻页扫描并临时排序全部事件。首次升级一次性建索引，不修改事件正文；schemaVersion 升为 8，旧版本程序不能直接打开升级后的库。

GoalStore.create 可接收可信产品 operationId，按作用域、主体及操作身份确定稳定 Goal ID，重复确认返回原 Goal；未提供时保持原有随机身份。无需迁移旧表。跟进草稿和动态使用现有隔离 KV，业务逻辑分别在 Goals 和 Notifications；事务内不调用模型或网络。

0011 重建 tasks：归属改为 goal_id 与 conversation_id 恰有一个（CHECK 约束），新增 worker（human/agent）与 tenant/account/Agent 主体列。旧任务全部保留在原 Goal、标记为 agent，主体从所属 Goal 复制；旧版本程序不能直接打开升级后的库。listAll 按主体检索并可按归属、worker、state 过滤，排序为未完成、人类驱动、新建优先，游标沿同一顺序续页。

Task 列表入口校验外部游标的结构与排序字段，非法值抛出 ApplicationError(invalid_request)，与事件和进展游标的错误约定一致；数据库异常保持原样。

0014 为 events 增加按作用域、插件、连接、事件 app 和发生时间排序的复合索引。连接详情沿用事件搜索读取来源最新时间，空来源或长期不活跃来源也不扫描同作用域的其他事件。升级只建立索引，不改事件内容；不另存事件时间摘要。

早期 Task 时间预览库将 `task-due` 登记为 0014。启动时按迁移名称识别它，在同一事务内把登记移到 0015、补建正式 0014 来源索引，不重复加列；已有警戒线与死线原样保留。迁移失败也回滚登记调整，不通过改版本号跳过实际迁移。

## Memory 装配边界

0016–0020 随全局迁移顺序执行，为已有 Memory、短期消息和 JSONL 保留原表及版本。0021 增加账号和 Agent 作用域的图谱开关表。领域查询与持久任务读写由 [@hi-harness/memory](../memory/README.md) 的 SQLite 适配器负责。适配器通过 `runSqlite` 接入同一连接和串行队列，通用 StorageService 不交付数据库连接。

## Task 确认与生命周期

0023 保留原任务、归属、worker、依赖与时间，扩展 awaiting_confirmation 并增加确认材料；旧任务不推断为待确认。用户答复和接续意图在同一 SQLite 事务落库，按确认 ID 去重；旧方案、不同答复和越权被拒绝。task_confirmation_responses 保留冻结材料和投递状态，重启可接续；升级后的库不能由旧版本程序直接打开。

0024 将任务状态扩展为待办、进行中、待确认、已完成、已关闭，原记录、确认材料及回执完整保留；不从 worker 推断是否开始。关闭不等于完成，不解除前置依赖。确认答复在原事务将原任务恢复 in_progress。

确认材料含 inputPrompt 时，空白答复在原事务中拒绝，任务保持待确认且不产生接续意图；填写答复后沿原幂等回执接续，不新增任务。

0022 增加模型用量专用账本与按主体/时间查询的索引；仅保存模型身份、场景、会话标识和计数。领域读写由 `@hi-harness/model-usage/sqlite` 接入同一串行队列。升级不估算或回填旧用量。

早期 Task 协同预览使用 0022/0023，正式发布线的 0022 已用于模型用量。升级时按迁移名称识别预览，在同一事务将 Task 登记移至 0023/0024 并补建 0022 模型用量账本；不重建已完成的 Task 迁移，不改任务、负责人、确认材料及回执。失败时连同登记调整一起回滚。

0025 只为既有 schedules KV 建立轻量时间投影的覆盖表达式索引，为 Task 增加按 ID 分页索引，不建立新调度表。`StorageTransaction.listScheduleTiming` 按主体分页返回时间与停放目标，不解析计划正文；`listSchedules` 在 SQL 中按主体、状态、Goal 过滤。`TaskStore.listTiming(scope, {state?, limit?, cursor?})` 返回 `Page<TaskTiming>`，默认每页 200、最大 200；state 可为单个状态或状态数组，Task 到期提醒和 Goal 临期索引用 open / in_progress 单次分页过滤，保留当前五态语义。调用方须遍历 nextCursor，查询只读时间、归属和标题列。

GoalStore.createFirst 在同一写事务中检查当前租户、账号和 Agent 的全部 Goal 状态并创建首个 Goal。相同 operationId 返回原记录；已有其他 Goal 时返回 null。

问题反馈按当前主体流式读取指定时间范围内的事件、判断和交付，以及与选区重叠的执行。0028 在空库中建立判断、交付和执行的时间索引。已有数据的库升级时跳过建索引，查询通过作用域和集合的主键范围读取，再应用原有时间条件。已建好的时间索引保留。

会话检索只读现有消息、Run 归属和 Run 详情，按作用域、记录数、源数据字节数及耗时分段。

Goal/Task 版本随独占 SQLite 连接驻留内存，重启失效。非独占连接返回新标识。未完成计数直接聚合，桌面删除仅为涉及的依赖返回旧值。此改动沿用已有表和索引。

0030 为模型用量增加来源 `user/background/unknown` 与账号、来源、时间索引。旧记录统一保留 `unknown`，不根据会话用途回填。

0031 为 event_inbox 的目标/时间及 eventId、event_delivery_queue 的目标建立表达式索引。eventInboxTargets/eventInboxPage/eventDeliveryPage 只返回有界队列元数据；eventOutstanding 用标量查询检查某事件是否仍在队列中，不把完整事件或冻结正文读入 Node。索引不修改旧事件和批次。正文实际使用仍经过 get 读取及插件拦截，冻结/移除复用原事务。

0032 增加 account_avatars，按 tenant/account 保存已在 Identity 验证的头像，不经过 Agent KV 或插件钩子；同账号的 PA 共用头像，不改现有昵称、账号和会话记录。
