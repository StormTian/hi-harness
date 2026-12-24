# Pi Driver

Driver 通过标准输入输出连接外部 Pi CLI 的 RPC。随 Driver 发布的 Extension 在 Pi 进程内注册模型、宿主工具和审批回调。持久会话沿用 Host 配置的原生会话目录。

## 边界与接入

原生实现遵循 [DriverPort 接入协议](../harness-adapter/driver-api.html)。本包的 hi harness 依赖只有 `@hi-harness/harness-adapter`。

原生配置与插件契约由本包的 `./contract` 定义。构建 Adapter 时选择本实现。应用通过 [Adapter 领域 API](../harness-adapter/api.html) 创建和释放实例。`describeCapabilities` 声明原子支持、约束与配置作用域；接口存在或原生连通不证明所有能力可用。具体差异见 [原生适配说明](../harness-adapter/adapters/README.md)。

安装探测会启动一个临时 RPC 进程，加载随 Driver 发布的 Extension 并选择离线探测模型。进程返回原生版本后退出。运行期间的能力查询复用会话的握手结果。

命令已发出后遇到通信中断或超时，Driver 返回 `unknown`，关闭对应子进程和回调入口，并保留原生会话文件。需要确认现场时可重新读取历史。原生明确拒绝请求时返回 `failed`。

读取旁聊历史时，驱动复用一个只读 Pi 进程。首次读取或会话文件变化后，由 Pi 重新打开文件并建立原生索引。仅当 Pi 会话头记录的工作目录与宿主指定的目录或其真实路径一致时，历史页才返回该目录。连续翻页沿当前分支读取所需消息，保留各条消息所属的运行和会话当前模型。闲置 20 秒或驱动关闭时释放读取器。

## 验收

[会话集成](tests/conversation.integration.test.mjs)使用外部 Pi CLI、本地合成模型和私有临时目录，核对文件操作审批及跨实例续聊。[Shell 环境集成](tests/shell-environment.integration.test.mjs)检查批准后注入的环境与释放次数。 独立原生环境与执行命令见 [Harness 共同验收](../harness-adapter/README.md#共同验收)。

[RPC 故障回归](tests/rpc.integration.test.mjs)覆盖探测不兼容、超时、异常退出、迟到事件以及取消与 steering 的竞态。
