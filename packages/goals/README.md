# Goals

## 修改入口

| 要改的行为                             | 主要文件                                                             | 实现边界                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 读取或修改 Goal、Task；校验操作归属    | [operations.ts](src/operations.ts)                                   | 桌面、工具和内部流程共用 createGoalTaskService。实体写入与任务计数摘要是单独的方法；调用方按回包契约选择。 |
| 人工编辑后，哪些字段变化要告诉哪些会话 | [edit-notifications.ts](src/edit-notifications.ts)                   | 比较实际提交结果，组织主聊与目标会话的通知；Conversations 执行投递。                                       |
| 写后动作的完成、超时和失败             | [mutation-effects.ts](src/mutation-effects.ts)                       | 工具和人工入口复用相同的观察与日志语义。等待超时表示结果待确认。                                           |
| 重建目标工作区中的 goal.md             | [workspace.ts](src/workspace.ts)                                     | 文件是已保存业务数据的投影。退出时等待已登记的刷新。                                                       |
| 查活跃目标上下文、将指令交给目标会话   | [active-goals.ts](src/active-goals.ts)、[advance.ts](src/advance.ts) | 前者返回目标、进展和未完成任务；后者校验来源并投递指令。                                                   |
| 处理待确认任务与用户答复               | [task-confirmation.ts](src/task-confirmation.ts)                     | 确认答复与恢复流程。                                                                                       |

跟进草稿由 [followups.ts](src/followups.ts) 保管。[idea-guidance.ts](src/idea-guidance.ts) 用已注册点子的范围和业务约束组织主聊草稿、确认与目标会话激活。来源键按主体、插件和点子隔离，重复开始、版本确认和激活恢复复用既有交付与创建操作身份。主体确认前只准备方案。当前主聊按会话索引取 preparing、ready、confirming 草稿；选择器只读状态和 Goal 关联。

SQLite 查询、事务和并发版本检查归 [Storage](../storage/README.md)。HTTP 与工具各自负责协议映射；新增业务能力优先沿已有入口接入。

负责 Goal / Task / 正式进展的业务语义。已实现 `listActiveGoals(storage, context, recentProgress = 5)`：实时读取全部 active Goal，返回 `{ goal, progress, tasks }[]`；路由目标使用 goal.goalSessionId。此入口供 Decision 等业务装配使用。

`advanceGoal` 接收可信 ToolOrigin 和稳定操作 ID，只允许主聊向当前主体拥有的 active Goal 委派任务。通过 Conversations 的公开 goal/deliver 接口持久交付；活动 loop 可接收追加，空闲时 wake=now 入队、wake=next 只保存。返回 conversationId、messageId 和受理状态，只有确实入队时返回 turnId；同一工具调用重投使用原始 instruction 和 trigger，复用原队列回执。不同 Goal 的并发与同一会话的串行由现有队列负责。

Goal / Task / Progress 类型归 contracts，事务与持久化归 storage，模型参数校验归 tools；不另建一套工具查询或调度。旧 GoalService 的事件 round/结果接收接口仍是草案，当前落地入口为 listActiveGoals 与 advanceGoal。

Goal 会话调用 advanceGoal 时，在查询目标和交付消息前返回 forbidden，并提示用 goals_notify 将目标及指令交给主聊协调；本次请求未投递，不应在原 Goal 会话重试。

验收：只返回 active Goal、最近进展和未完成 Task，分页完整；委派来源/归属/状态检查，重复调用不重复入队。相关回归见[goal-management.e2e.test.mjs](../../tests/goals/goal-management.e2e.test.mjs)。

新确认从 ready 转入 confirming 时，若宿主装配 `onGoalCreated`，持久记录本次新 Goal 默认计划登记资格；实际 create 后调用该回调，激活重试沿同一 Goal/计划身份恢复。旧 confirming/confirmed 不补装。登记失败仍返回已确认结果及 `trigger_registration_failed`，不把已保存 Goal 报告为创建失败；业务保存与宿主首次登记之间没有跨模块原子提交，须如实保留此崩溃窗口。

开始跟进的 `requestId` 标识本次用户操作，重试沿用同一个值；新的开始操作使用新值。草稿仍按账号、连接、周期与 O/KR 复用；

方案必须包含已读来源、读取结果、后续读取路径、跟踪方法与未解决缺口；无可用来源或仍有缺口时保持 preparing，可以继续补资料或明确缩小范围，不能确认创建。每次调整记录当时的消息序号，确认只接受该版本之后的人工消息，调整当轮不能直接创建。老的未评估 ready 方案须重新整理；已开始的 confirming 操作仍按原身份恢复。来源内容与用户同意的业务含义由 Agent 核实和理解，服务端校验记录完整性、缺口状态、版本与消息顺序，不能据此声称已独立验证外部数据。

`createGoalWorkspace` 管理 `dataRoot/goals/<goalId>/` 这个 Goal 专属工作空间，目录经 @hi-harness/fs 准备。根目录有 `goal.md`，另有 `note/`（Agent 的笔记本）和 `projects/`（代码等专项工作），每一级都有 `index.md`，每行写条目的描述、作用、路径。`index.md` 缺失时补默认内容，已有内容不覆盖。

`goal.md` 由 SQLite 中的 Goal 定义、规则、未完成任务（含依赖）和最近 5 条进展渲染，只包含归属该 Goal 的任务；内容未变化时不写盘。只读由 prompt 约束，不做文件权限限制。

`ensure` 补建骨架并安排刷新，可重复调用。`refresh` 合并同一 Goal 的连续触发，在后台执行。刷新失败时保留上一版，并在文件头加“可能已过期”标记，下次成功后恢复。两者都不抛错，错误交给 `onError`，不影响 Goal 创建和会话。

触发点在 runtime-service：目标、任务、进展类工具成功后触发（`goals_create` 先补建目录），以及 Goal 会话编译时，老 Goal 因此在下一轮补上工作空间。`goals_advance` 等其他写入路径的变化在下一轮编译时体现。

点子跟进的方案确认可来自后续人工聊天，或方案保存后提出的原生问题回答；后者允许续接原轮。只接受同一会话和 Run、原问题之后且已接纳的非跳过回答；旧问题、方案更新前的回答、自动消息及交付未知不能用于创建。选项是否表达同意仍由 Agent 根据完整上下文判断，不能把普通补充当作确认。

createTaskConfirmationService 将用户答复交回原 Task 的所属会话，wake=now，使用确认 ID 的稳定交付身份。已保存但未交付的答复在启动和 Goal 状态变更时恢复，交付异常通过可选 onPending(context, confirmationId, retry) 接入宿主共享 Scheduler clock 定向重试，不空闲轮询；确认 ID 和既有冻结回执仍是重启恢复依据，retry 闭包不持久化。可选 afterChange 在答复保存后更新原 Task 的时间索引，失败由该索引的定向重试恢复，不要求用户重复答复；活动/空闲会话及未知交付沿现有 Conversations 语义处理。暂停 Goal 保存答复，恢复后再投递；不自动恢复 Goal，也不生成 human Task。相关回归见[task-decision-delivery.integration.test.mjs](../../tests/goals/task-decision-delivery.integration.test.mjs)。

活动目标与工作空间的未结束任务包含待办、进行中、待确认；已关闭不算完成，也不进入主动推进上下文。用户确认/反馈自动接续原 Task 为 in_progress。

人工操作、Agent 工具及内部创建流程的目标边界与迁移验收见 [Goal / Task 业务服务](../../docs/architecture/goals/service.md)。

createGoalTaskService 统一提供 Goal 和 Task 读写、计数与集合版本查询。服务从可信上下文绑定创建主体。桌面与工具各自校验请求格式；创建和修改 Task 时，服务先检查可信归属，再解析提醒时间与截止时间。未完成计数由 Storage 聚合；保存后的统计失败返回 warning。HTTP 可用集合版本检查是否需要重新取页，工具回执继续使用各自协议。

Task 确认与恢复属于通用 Goal 服务。发行专属的跟进流程由发行提供。
