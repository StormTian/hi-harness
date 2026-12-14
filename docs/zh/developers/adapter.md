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

## 在 OpenCode 1.x 旁聊中切换模型

关闭当前绑定后，使用相同的工作目录、工具、指令和扩展调用 `continueConversation(nativeId, { purpose: 'sidechat', model: { provider, id } })`。驱动会按原生会话的初始配置校验这些设置，并在下一条消息中使用所选模型。

## OpenCode 工具参数

OpenCode 根据已注册的 JSON Schema 发布工具参数。字符串字段可以声明 `format: "uri"`，也可以通过 `allOf` 组合多条正则约束。本地引用可以指向 draft-07 的 `definitions` 或 `$defs`，也支持递归定义。工具宿主会按原始 schema 校验每次调用的参数。

## DeepSeek Harness 附件与历史会话

在使用 DeepSeek Harness 的主聊或旁聊中，打开「+」，点击 DeepSeek Harness 下的「更多会话」，即可按项目浏览当前配置的原生会话。选中会话后，Runtime 从主机上的 DSH 会话日志读取用户和助手的对话正文，将只读快照加入草稿。发给模型的消息包含正文前 3,000 个字符和完整快照路径。日志缺失或无法读取时，界面会提示引用失败。

DSH 可通过 ACP 资源链接读取文件。在输入框添加或拖入 PNG 后，若当前路由声明支持图片输入，HH 会发送内联图片。其他情况下，DSH 可使用原生图片读取工具打开工作区中经过校验的附件。

## 解释执行结果

连接中断时，工具可能已经产生外部效果。保留会话和执行标识；如果驱动支持状态核对，先查询结果。重复发送已经成功的指令可能导致操作执行两次。

## 选择参考模块

调用方 API 见 `packages/harness-adapter/api.html`，实现驱动见 `packages/harness-adapter/driver-api.html`，两份手册都提供英文视图。同目录的 `examples/` 有可运行示例，README 说明如何从源码打包。各驱动的配置在对应的 `packages/harness-driver-*/src/contract.ts` 中定义，构建选项见 `distributions/public/harness.build.json`。
