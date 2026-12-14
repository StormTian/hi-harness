# @hi-harness/observability

会话准备超时诊断保留最长动作摘要，并单列已记录的 compile.\* 阶段时间线。并行阶段可能重叠；基础编译期间的事件循环 active/idle 是进程级耗时。

结构化日志、指标、Trace 与审计接口；禁止记录凭据和原始敏感载荷。

已实现通用日志：`createLogger(module, { prefix?, fields? })`，支持 debug/info/warn/error 和 `write(StructuredLog)`。输出 `[ISO时间][级别][模块:可选前缀][JSON详情]`，默认 info，warn/error 写 stderr，其余写 stdout。

`configureLogging({ level, sink?, clock? })` 调整进程全局参数，已有 Logger 立即生效；level 支持 debug/info/warn/error/silent，非法值拒绝。Runtime Service 通过 `HH_LOG_LEVEL` 配置。sink 可接入后续日志收集器，sink 异常不影响业务事务；`resetLogging()` 用于测试恢复默认配置。

详情自动转为单行 JSON，限制深度/长度，遮盖 token/password/secret/authorization/cookie 等结构化字段。不能自动识别自由文本内的敏感信息；调用方禁止传入原始请求体、凭据或用户原文。当前未实现指标采集、审计账本、文件轮转或跨进程日志设置。使用示例及 Gateway 字段见 [日志与隔离契约](../../docs/api/logging-and-isolation.md)。

通过包公开入口引用；新增共享类型先判断是否属于 contracts，模块内部类型留在本包。

自由文本仍须由收集端脱敏。

会话准备超时附带 Prompt 插件时间线，记录初始化、插件 hook 和其他已埋点阶段的开始偏移、耗时及状态。最多保留 24 个阶段，优先淘汰已完成阶段。快照不记录 Prompt 内容或插件输入输出。

## 本地 Runtime Trace

`registerDebugTracing(maxSpans = 10_000)` 在应用装配时幂等注册 OTel ContextManager 和 TracerProvider；已由宿主注册的全局组件保持原样，无法接入既有 Provider 时本采集器不会收到其 span。只在 span 结束时写入固定容量的内存环形缓冲，进程退出即丢失；不落盘，不导出，不建立生产上报链路。

仅采集 Conversations 与 Harness 的操作名称、时间、状态和白名单元数据；每条至多 32 个属性、每个字符串至多 200 字符。不保存 Prompt、消息、工具输入输出、事件或异常正文。`list(scope?)` 返回按 traceId 分组、按开始时间从新到旧排列的快照，无父或父已淘汰的 span 视为根；Runtime HTTP 入口必须传入可信账号、Agent 和主体作用域。进行中的 span 在结束后才可见。

运行 `pnpm --filter @hi-harness/observability test`。[准备计时单元测试](tests/preparation.unit.test.mjs) 检查等待中的编译、Prompt 和 SQLite 阶段。[Trace 集成测试](tests/trace-recorder.integration.test.mjs) 使用 OpenTelemetry 的真实异步上下文，验证父子关系、受限字段、环形缓冲淘汰及父 Span 缺失时的根节点。

startCodexNativeTiming(scope) 创建带随机回环端口和随机路径的原生 OTel JSON 接收器。仅保存白名单元数据到共享有界环形缓存，外部载荷不能覆盖宿主 scope。原生事件实时进入本地 list(scope)，按可信作用域和 native session 关联已完成首文本区间；运行中先显示独立原生时间线。关闭接收器断开连接并释放监听端口，已采集记录随环形淘汰。

准备超时的历史归档时间线按实际走到的分支记录 JSONL 的复用、追加或全量写入，序列化阶段的 bytes 为 UTF-8 字节数。SQLite 的 queueMs 是本轮操作从入队到开始回调的累计墙钟时间，executeMs 是回调持有连接的累计墙钟时间（含回调内部等待）。超时快照包含仍在排队及执行的操作，重叠等待不能直接计入总耗时。maxDelayMs 是本轮准备窗口中进程的 20 ms 采样定时器最大超期，包含快照时尚未回调的一次采样。
