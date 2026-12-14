# @hi-harness/memory-access

记忆消费插件的通用层。`createMemoryAccessPlugin(backend)` 返回可由 PluginHost 注册、启停的 extension，向 Agent 提供 `memory_search`、`memory_get`。发行可以通过 MemoryAccessBackend 接入自己的记忆后端。

调用链：Agent → Harness 工具桥 → PluginHost → memory-access → MemoryAccessBackend → 记忆后端。宿主负责作用域和工具生命周期；插件负责参数校验和只读工具语义；后端负责身份、协议、来源及有界读取结果。工具响应沿正常工具结果回传；启用后还会在主聊和旁聊的输入编译时自动召回（包含事件触发），以 `<system-reminder>` 包裹后加到模型上下文。不会写入聊天消息，也不会改变 Session 的固定 system prompt。

`MemoryAccessBackend.search/read` 接收宿主 RequestContext 和 AbortSignal。模型参数不包含 owner、userId、agentId、URL 或凭据。插件使用每次调用的 actor，而非启动时的 actor。新增后端只实现该端口，无需修改 Harness。

宿主通过 PluginPrompt.recallInput 提供可信的本轮文本，不从编译后的提示词解析 query。事件查询取宿主已按目标过滤的事件正文，不使用“收到 N 条事件”等摘要；Goal/任务会话不提供该字段，仅保留 search/get 工具，原生 subagent 不新增独立召回或工具装配。自动召回从发起后端查询起最多等待 3 秒，固定 maxTokens=2000。到期同时结束等待并向后端传递取消信号，后端未返回时继续准备会话。准备超时诊断记录该查询的状态、耗时和预算。超时、失败或响应超过 32000 字符时标记召回结果为部分可用。首轮与 continuation 使用 30 秒、最多 32 条的实例内缓存，键含作用域、调用者、requestId 和消息，不跨账号复用。检索结果保留来源和 partial，并转义标签分隔符。

可选召回失败和同一输入的共享读取由[插件单元测试](tests/prompt-recall.unit.test.mjs)验证。

本插件和本地 @hi-harness/memory 是不同职责：@hi-harness/memory 负责生成和管理；memory-access 负责消费已有记忆。本次没有把远端数据复制到本地知识图谱，也没有连接生成队列。旧 memory_recall 属于本地记忆，不是 memory_search 的别名。

工具契约：`memory_search({query,maxTokens?})`；`memory_get({path,from?,lines?})`。path 为远端逻辑键，非本地文件路径。from 从 1 起，lines 最多 120。具体后端必须提供有界输出与明确截断状态。

自动召回现在通过 Prompt transform 的 memoryRecall 返回结构化资料，保留 partial 或失败原因，不直接在 query 中拼接召回 JSON。全文去重、相关性评分门槛及本地/远端合计 Top3 由 Runtime Service 统一负责；memory_search / memory_get 的按需工具返回保持原协议。自动注入不再重复传递 contextPackId、长来源元数据及历史 llmTokenUsage。
