# OpenClaw Driver

通过 OpenClaw Gateway 提供会话、模型、运行控制及事件；原生插件和工具桥维护扩展注册、会话绑定和 Hook。

## 边界与接入

原生实现遵循 [DriverPort 接入协议](../harness-adapter/driver-api.html)。本包的 hi harness 依赖只有 `@hi-harness/harness-adapter`。

原生配置与插件契约由本包的 `./contract` 定义。构建 Adapter 时选择本实现。应用通过 [Adapter 领域 API](../harness-adapter/api.html) 创建和释放实例。`describeCapabilities` 声明原子支持、约束与配置作用域；接口存在或原生连通不证明所有能力可用。具体差异见 [原生适配说明](../harness-adapter/adapters/README.md)。

## 验收

[插件单元测试](tests/native-plugin.unit.test.mjs)验证工具身份、系统段落及钩子约束。[WebSocket 集成](tests/execution.integration.test.mjs)用本地 Gateway 检查未知派发、拒绝其他会话的终态及按原 Run 恢复。 独立原生环境与执行命令见 [Harness 共同验收](../harness-adapter/README.md#共同验收)。
