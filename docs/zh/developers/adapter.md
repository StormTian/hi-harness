# 使用 Harness Adapter

应用需要直接调用智能体运行时时，使用适配器。需要从运行中的 hi harness 服务读取目标、任务和进展时，使用客户端 SDK。

## 调用方契约

| 操作                                    | 输入                                       | 返回值或调用方职责                                                       |
| --------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------ |
| `createHarness`                         | 驱动名称及驱动配置。                       | 返回实例，由创建方负责释放。                                             |
| `describeActions`                       | 待执行操作的上下文。                       | 返回操作可用性和限制，界面展示动作前应先检查。                           |
| `createConversation`                    | 可选会话参数，如驱动支持的工作目录或模型。 | 返回带适配器标识的会话，供后续操作使用。                                 |
| `run`                                   | 会话 ID、输入文本和可选执行参数。          | 返回 `RunResult`，处理 `completed`、`failed`、`cancelled` 和 `unknown`。 |
| `getSession`、`closeSession`、`dispose` | 调用方持有的会话或实例。                   | 结果不确定时先查询会话，使用完毕后释放实例。                             |

## 迁移分页历史

调用 `await source.transferConversation(target, nativeId, { model })` 创建新会话，按时间顺序带入可见历史。驱动先返回最新一页，每页内的消息从早到晚排列。例如，用户在最新一页更正了前一页的要求，目标会话会先收到原要求，再收到更正。迁移本身不会调用模型。

## 继续旧版 Codex 旁聊或创建分支

Codex 在续聊和创建分支时会继承原线程的工具声明。如果旧线程保存的 `memory_get` 说明使用了 `M1` 和 `M3` 示例，且输入参数结构一致，Runtime 会为该线程绑定原说明。适配器仍会核对完整工具列表。新线程使用当前说明。

直接在原旁聊中继续即可，无需改写历史。读取记忆时请使用本轮召回提供的标签或明确的记忆路径。已过期的标签仍然失效。

## OpenCode 2.x 和 DeepSeek Harness 的运行时指令

这两个 ACP 驱动会将 `systemPrompt` 随原生用户消息发送。确认投递后，后续回合和 OpenCode 分支会沿用这份指令。检测到上下文压缩成功后，驱动会在下一轮请求中重新发送当前指令。

如果回合结果为 `unknown`，仅凭部分回复无法确认 CLI 已保存指令。驱动重启或指令投递结果不确定时，恢复会话会核对原生历史。若父会话的指令投递结果不确定，OpenCode 会核对分支自己的历史。无法确认时，驱动会在下一轮请求中补发指令，不会重跑中断的回合。

在两轮之间调用 `setSessionSystemPrompt` 可以替换指令。如果扩展没有提供指令，传入空字符串会在下一轮通知模型停用旧指令。原生历史仍保留之前的消息。

## 在 OpenCode 1.x 旁聊中切换模型

关闭当前绑定后，使用相同的工作目录、工具、指令和扩展调用 `continueConversation(nativeId, { purpose: 'sidechat', model: { provider, id } })`。驱动会按原生会话的初始配置校验这些设置，并在下一条消息中使用所选模型。

## 为已保存的 Pi 会话创建分支

将 `sessionDir` 配置为绝对路径，并使用支持原生分支的 Pi CLI。在两轮之间调用 `forkConversation`，Pi 会把当前路径截至末尾的历史复制到新的原生会话，期间不会调用模型。保存返回的会话即可继续分支，原会话也可以继续使用。两边共享工作目录和文件。请为分支选择模型和工具，原会话中临时授予的会话级审批不会沿用。

请使用当前会话目录和工作目录下已保存的原生会话 ID。新建的空会话还没有落盘记录。如果创建分支时连接中断，请先核对原生历史再决定是否重试。

```js
const options = { purpose: 'sidechat', model: { provider, id } };
const { actions } = await pi.describeActions({ nativeSessionId, options });
if (actions.forkConversation.available) {
  const branch = await pi.forkConversation(nativeSessionId, options);
  console.log(branch.nativeId);
}
```

## OpenCode 工具参数

OpenCode 根据已注册的 JSON Schema 发布工具参数。字符串字段可以声明 `format: "uri"`，也可以通过 `allOf` 组合多条正则约束。本地引用可以指向 draft-07 的 `definitions` 或 `$defs`，也支持递归定义。工具宿主会按原始 schema 校验每次调用的参数。

## 引用其他执行器的会话

在聊天输入框打开「+」，或输入 `@` 和关键词。点击「更多会话」可以搜索、翻页，跨来源最多选择四条对话。即使当前聊天使用其他执行器，Runtime 仍会校验来源配置的访问权限。选中后，Runtime 保存正文的只读快照，不恢复原会话。发给模型的消息包含正文前 3,000 个字符和完整快照路径。

来源列表会按执行器检查本机可执行文件或历史记录。Codex 保留原有的项目列表。Pi 需要在当前账号和配置对应的原生会话目录中有会话日志。DeepSeek Harness 需要本地会话存档，它和 OpenCode 2.x 都通过 ACP 列出会话。OpenCode 1.x 和 OpenClaw 使用已配置的服务地址。OpenCode 只读取已配置目录的历史。OpenClaw 需要具备读取所绑定 Agent 的会话列表和聊天记录的权限。

在单一所有者的私有 Runtime 上，Claude Code、Antigravity CLI 和 Gemini CLI 可以直接读取主机上的本地日志，无需启动 CLI。机主保留原访客数据登录后，仍可在桌面和通过 Direct 或 Hub 配对的设备上引用这些记录。若原访客空间尚未被认领，独立注册的账号需有主机批准的有效配对，且所有已配对设备均属于该账号。仅用密码登录设备不会获得此权限。

例如，用 `createHarness('claude-code', { cwd, historyOnly: true })` 创建只读实例，调用 `searchReferences({ query, cursor })` 和 `readReference(id)`，最后释放实例。Antigravity 需要完整的 JSONL 对话记录。日志缺失或无法读取时，无法插入引用。

## DeepSeek Harness 附件

DSH 可通过 ACP 资源链接读取文件。在输入框添加或拖入 PNG 后，若当前路由声明支持图片输入，HH 会发送内联图片。其他情况下，DSH 可使用原生图片读取工具打开工作区中经过校验的附件。

## 解释执行结果

Codex 的 app-server 退出时，待审批的请求和待回答的问题立即过期，仍在等待授权的宿主工具不会执行。启用重连后，其他会话可以立即重连，适配器会继续读取旧进程剩余的输出。

读到与当前回合匹配的 `turn/completed` 时，适配器会立即返回回合结果和最后一条回复。除休眠唤醒恢复外，如果读完标准输出仍未收到该事件，或进程退出后标准输出连续 30 秒没有数据，适配器会返回 `unknown`，原因为 `runtime_connection_lost`。这 30 秒的限制只在进程退出后生效。如果取消请求尚未得到答复，进程就退出了，回合立即返回同样的未知结果。

Claude Code 进程退出后，适配器仍可能读到最后一条回复。读到完整结果时，适配器立即结束回合。回合派发后，如果读完标准输出仍没有结果，适配器会返回 `unknown`，原因为 `runtime_connection_lost`，无需等待标准错误关闭。如果标准输出一直不关，也没有结果，空闲超时仍然生效（默认三分钟）。你也可以取消回合。

连接中断时，工具可能已经产生外部效果。保留会话和执行标识；如果驱动支持状态核对，先查询结果。重复发送已经成功的指令可能导致操作执行两次。

## 读取订阅剩余额度

在已连接的实例上调用 `await harness.readRateLimits()`。每个额度窗口包含剩余百分比 `remainingPercent`，还可能包含模型或额度名称、窗口分钟数 `windowMinutes` 和以 Unix 秒表示的重置时间 `resetsAt`。Codex 从应用服务器读取当前账号的限制。未提供额度查询的驱动返回空列表。缺失的余额应显示为暂不可用，订阅额度和本地 token 用量应分开显示。

## 选择参考模块

调用方 API 见 `packages/harness-adapter/api.html`，实现驱动见 `packages/harness-adapter/driver-api.html`，两份手册都提供英文视图。同目录的 `examples/` 有可运行示例，README 说明如何从源码打包。各驱动的配置在对应的 `packages/harness-driver-*/src/contract.ts` 中定义，构建选项见 `distributions/public/harness.build.json`。

如需跟踪运行中的追加指令，调用 `harness.steer(runId, instruction, { inputId, attemptId })`。交付结果未知时继续观察原 Run，等待同一输入和尝试对应的 `steer.updated` 事件。重试时保留原输入 ID，仅在确认未交付后使用新的尝试 ID。Run 的成功或失败与追加回执分别判断。
