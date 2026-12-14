# @hi-harness/scheduler

负责持久化定时计划及 CRUD，支持 once / interval / cron、时区和离线补触发策略。新计划默认固定来源会话并直接进入后台队列，也可显式选择 decision 路由；旧 Main 计划保留 Event → Decision，旧 Goal 计划先检查原 Event receipt 再定向投递。

`resume(context, target?)` 按归属分页恢复轻量时间索引并启动时钟；冷启动重新核对停放投递，重复 resume 不重扫。可选 target 唤醒因 Goal 暂停而停放的投递。`clock.schedule/cancel` 供 Task 等业务共享同一个索引堆和原生 timeout；最多八个回调独立推进，不等待整批完成。时钟最长六十秒核对墙钟变化，空闲不访问数据库。`processDue` 可确定性处理到期回调并报告错误，`close` 停止并排空。

CRUD 保持 operationId、版本 CAS 与来源归属规则。一个计划最多在原记录内保存一个私有 pending；提交结果未知时保留原 requestId、正文、目标和策略，重试不跟随后续编辑。完成表示投递已被接收，不表示 Agent 执行成功。`startWindowSeconds` 仅限制开始时间，不是执行超时。

宿主可用 `findByOperationId(context, operationId)` 按原创建身份只读查找，未找到返回 undefined；不会创建计划或复活已删除计划，工具不新增入口。用于创建回执未知后 Goal 已结束等场景，避免靠重放 create 来探测状态。

周期计划采用 `once` 补触发策略且配置启动窗口时，未冻结的积压只选择最近已到期的一轮，再判断它是否仍在有效窗口内；不因旧轮次过期而连带跳过当前有效轮次，也不逐轮重放历史。已经冻结或提交结果未知的投递继续沿用原身份，不重新选择轮次。

工厂注入 `dispatch`、`resolveSourceTarget`、`validateTarget`、`hasEventRequest`；宿主在显式会话目标首次创建前校验存在及归属，幂等重放不重新校验历史目标。目标无效时仅查询一页 active Goal，紧凑返回 Main 优先的候选；不在正常计时循环中扫描候选。缺失定向能力明确报错，不降级成 Event，也不在当前进程反复重写记录。持久事实保留，由下次配置完整的宿主恢复。`ScheduledDelivery`、`SchedulerClock` 通过包入口导出。参见 [Scheduler 收敛设计](../../docs/architecture/runtime/scheduler.md)。

创建时省略 target 或传 null，绑定原始发起会话；更新为 null 恢复该计划的原始发起会话。`target: {type: 'decision'}` 显式交给 Event → Decision，需要宿主启用判断链，不保证精准投递或启动；不接受 sessionPolicy / startWindowSeconds，切换到该模式时清除继承的执行设置。既有 welcome/selfCheck 也使用这一公开目标，不再保留宿主专用路由字段。

通过包公开入口引用；新增共享类型先判断是否属于 contracts，模块内部类型留在本包。

可选 `canStartBackground` 在未尝试的定时触发交付前检查准入。拒绝后保留同一 pending 身份和 attempted=false，`backgroundPause` 显示当次拒绝原因，并在 60 秒后复查。已尝试且结果未知的交付仍用原身份核对，原最迟开始时间与错过处理规则保持不变。
