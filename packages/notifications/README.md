# @hi-harness/notifications

`createOutputService` 管理统一输出请求：可信直接回复免审核，后台候选经独立审核与宿主硬规则后交付。审核只决定是否交付、渠道和时机；文本沿用发起 Agent 的原文，桌面预览截取原文。原会话通过隐藏回执接收审核理由与渠道状态。请求、合并关系、渠道尝试和回投版本保存到 Storage；未知结果不自动重发。桌面使用原子领取和独立回执，不能把会话落盘当成系统送达。主动输出复用近期相关消息与桌面快照，交付前比对消息版本。会话正文、桌面预览和原始候选可按请求查询。内置渠道与插件适配器声明同一契约。设计与接口见 [统一输出](../../docs/architecture/runtime/output.md)。相关回归见[output-claim-delivery.integration.test.mjs](../../tests/execution/output-claim-delivery.integration.test.mjs)。

浏览器委托的待办由主聊跟进。任务完成或需要确认时，沿用主聊的通知流程。浏览器侧聊不再单独推送任务回执。

已实现 `notifyGoal`，供 `goals_notify({summary})` 调用：从宿主绑定的当前 Goal 会话读取目标，校验 scope 和 owner，向目标的 homeConversationId 追加一条来源为该 Goal 的消息。目的会话必须是主聊；模型不能选择通知归属或收件会话。已完成目标也可以发送最终结果。

调用使用稳定操作 ID，重复投送返回同一 messageId；正文保留原 summary，目标改名不影响重投。通过 Conversations.deliver 持久化。主聊 loop 活动时追加汇报；空闲时 wake=now 入队唤醒，wake=next 只保存到下次 loop。是否通知由 Goal 模型显式调用决定，普通输出不会自动刷主聊。

`projectAttention(snapshot)` 为历史记录、审批和执行异常从已提交的会话快照生成只读提醒。审批请求持久化后按 approvalId 展示，执行失败或待核对按对应 Run 打开。人工回复在执行成功且有可见正文后定位到对应消息。Goal 汇报唤醒主聊时，主聊需成功结束本轮并通过 speak 写入可见回复，才生成指向该回复的提醒。后台执行仅在本轮成功且已通过 speak 写入可见消息时提醒。单独写入的汇报、静默结束的主聊、普通工具步骤和原始事件不产生结果提醒。汇报回复沿用来源 Run 的结果键，避免与同一次人工 Goal 回复重复提醒。旁聊结果按自己的会话打开和读取。等待至少 30 秒（含排队时间）的人工最终回复、审批和需核对事项可触发系统通知。具体投送由桌面宿主结合阅读位置、权限与静音决定。结果保留最近二十项，待处理事项不截断。

Gateway 的 `/v1/notifications` 使用可信账号作用域返回投影，不接受前端指定归属，也不触发模型。conversationId 供桌面按打开的会话标记该会话全部通知已读，runId / approvalId 继续对应业务事项；已读不代表审批或核对完成。相关回归见[attention-projection.unit.test.mjs](tests/attention-projection.unit.test.mjs)。旧 NotificationService.propose 接口仍未实现；新的 OutputService 只按实际回执描述结果，不声明用户已读或业务完成。Gateway 在旧投影上合入统一输出账本，新消息不再重复使用旧结果提醒。

桌宠的通知接口在本地按账号和 Agent 保存一份可重建的检查点。它在同一个文件中原子保存同步游标、各会话最近轮次、未结束的轮次，以及可见提醒的短摘要。平时只读取游标之后有变化的轮次及其关联消息和执行。首次建立、游标过期或需要补回被挤出结果窗口的旧提醒时，从已提交的记录重建。桌面保存本机已读、静音和系统横幅去重状态。浏览器侧栏同时按账号、Agent、会话和可见回复记录已读回执。Gateway 在通知投影上合入这些回执，桌面收到同步失效通知后更新桌宠和菜单栏。回执只作用于匹配的结果消息。

通过包公开入口引用；新增共享类型先判断是否属于 contracts，模块内部类型留在本包。

`createGoalUpdateService` 负责进展列表、详情、任务时间线与附件预览的只读投影。历史按记录时间和序号倒序排列，增量按写入序号追赶。列表复用同一正文的解析结果，不缓存文件或授权状态。请求图片或附件时按原始会话和工作区重新鉴权。进展专用文件引用与进展在同一事务写入，保存在独立的 `progress-artifacts` 集合，普通聊天产物列表不扫描该集合。发布进展不会自动通知主聊。

点名催回复经渠道核实后可在会话写入前抑制，或者在桌面领取时仅撤下待发通知。来源复核失败保留原审核决定，规则与契约见[统一输出](../../packages/notifications/output-source-recheck.md)。

行动窗口内的会话写入、桌面延后恢复、逐动作筛选和审核证据规则见[逐动作复核与行动窗口](../../packages/notifications/output-source-recheck.md#逐动作复核与行动窗口)。
