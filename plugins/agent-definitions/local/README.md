# @hi-harness/plugin-agent-define-local

默认的 AgentDefineProvider 插件。宿主经 @hi-harness/fs 读取 hh.json，只把 `agent.config` 和配置文件所在目录交给本插件；不重复读取整份配置，也不接触账号 token 或模型密钥。

公开 `localAgentDefinePlugin`、`parseLocalAgentConfig` 和 LocalAgentConfig / LocalAgentSettings / LocalAgentOverride。插件实现共享的 AgentDefineProvider 契约，不创建 Agent 或改变账号归属。默认名 hi harness 只作用于 default Agent；其他 Agent 沿用创建时的名称。按完整 DataScope 匹配的 overrides 可覆盖任意已有 Agent。

workspaceRoot 是上层 PA Runtime Service 的工作空间根路径，最终返回 `<root>/<sha256(DataScope)>`；默认 `.runtime/agents`。旧 workspace 字段仍是根目录别名，同层同时提供时必须解析到同一个目录；返回的 AgentDefinition.workspace 不改名。Soul 路径和 PA 工作空间根路径均相对于 hh.json 所在目录解析。soulPath 可省略或为 null；null 可清除继承的 Soul 路径。该插件只解析配置，不读取 Soul 内容、创建目录或提供文件系统沙箱。上层 Context 统一消费本地或其他 Provider 的配置，编译后注入底层 Runtime；不会直接配置原生 cwd/workspace。

详细配置、生命周期及跨模块交接见 [Agent 定义协议](../../../docs/api/agent-definitions.md)。
