# OpenCode Driver

通过 OpenCode HTTP API 提供会话、模型与执行结果；原生插件和工具桥映射扩展、系统指令与 Hook。

## 边界与接入

原生实现遵循 [DriverPort 接入协议](../harness-adapter/driver-api.html)。本包的 hi harness 依赖只有 `@hi-harness/harness-adapter`。

原生配置与插件契约由本包的 `./contract` 定义。构建 Adapter 时选择本实现。应用通过 [Adapter 领域 API](../harness-adapter/api.html) 创建和释放实例。`describeCapabilities` 声明原子支持、约束与配置作用域；接口存在或原生连通不证明所有能力可用。具体差异见 [原生适配说明](../harness-adapter/adapters/README.md)。

## 验收

[插件单元测试](tests/native-plugin.unit.test.mjs)验证工具参数、钩子和原生调用身份。[会话单元测试](tests/session.unit.test.mjs)验证释放及配置指纹。[HTTP 集成](tests/execution.integration.test.mjs)通过本机服务核对丢弃响应后按原生 parent ID 找回结果和只派发一次。 独立原生环境与执行命令见 [Harness 共同验收](../harness-adapter/README.md#共同验收)。
