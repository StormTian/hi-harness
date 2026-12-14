# Codex Driver

通过 app-server 提供原生历史、会话创建 / 恢复 / 分支、执行与控制、模型、事件、审批和用户提问。项目 / 归档协议及 MCP / Hook 插件入口也归本包。

## 边界与接入

原生实现遵循 [DriverPort 接入协议](../harness-adapter/driver-api.html)。本包的 hi harness 依赖只有 `@hi-harness/harness-adapter`。

Windows 宿主释放 stdio 会话时先关闭输入管道，让 Codex 完成退出清理。超过两秒仍在运行时终止子进程。

原生配置与插件契约由本包的 `./contract` 定义。构建 Adapter 时选择本实现。应用通过 [Adapter 领域 API](../harness-adapter/api.html) 创建和释放实例。`describeCapabilities` 声明原子支持、约束与配置作用域；接口存在或原生连通不证明所有能力可用。具体差异见 [原生适配说明](../harness-adapter/adapters/README.md)。

安装版桌面可在创建时启用原地重连。重连保留 Adapter 绑定，由 Driver 回收旧传输，在下一轮原生派发前恢复同一个已持久化的线程。重连后仍用原生回执核对结果未知的运行。

## 验收

[Workspace](tests/workspace.unit.test.mjs) 与[历史](tests/history.unit.test.mjs)在内存 RPC 端口检查唯一写回执、拒绝重放、分页和身份。包内集成调用本地合成 app-server 或真实 MCP 子进程，覆盖账号刷新、Computer Use 授权、Run 用量和用户提问。 独立原生环境与执行命令见 [Harness 共同验收](../harness-adapter/README.md#共同验收)。
