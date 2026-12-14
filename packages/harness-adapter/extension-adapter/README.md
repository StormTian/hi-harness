# Extension Adapter（扩展适配层）

## 职责与目标

接纳一份扩展定义，维护工具、指令、插件资源与 Hook 的共同语义，由厂商适配器完成注册和回调转换。业务处理与授权由宿主提供；原生调用无需预建托管会话。扩展为受信任代码，插件作用域不提供代码安全隔离。

## 验收

不支持的扩展配置须在挂载前明确拒绝，且不留下部分注册状态。

| 能力   | 通过条件                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 工具   | 同一处理函数在三端完成原生调用与结果回传；参数非法、授权或前置 Hook 拒绝时不执行；重复投递和结果未知不重做副作用。             |
| 指令   | 追加与受支持的基础区段替换分别验证角色、范围和次数，不降级为用户消息，不声称覆盖原生安全约束；恢复不重复注入，并行会话不混用。 |
| 插件壳 | 挂载、冲突、激活、卸载和失败清理可验证；失败不暴露半激活贡献，仅释放自身资源，重复释放不重复清理，在用卸载不误终止其他执行。   |
| Hook   | 声明的时机按顺序触发并关联真实操作；前置拒绝阻止动作，后置失败不改写终态或重执行；注销后不再触发，未知结果不自动重放。         |

首期工具和指令配置按会话固定，变更由新会话接纳。原生内部工具、压缩或子 Agent 等过程仅在可观察时纳入 Hook，缺失能力显式披露。Trace 使用独立只读切面，不依赖业务 Hook。

[共同验收](../README.md#共同验收)

## 原生插件 API

OpenCode 入口文件（由消费者放入 `.opencode/plugins/`）可以直接复用共同扩展：

```ts
import { createOpenCodePlugin } from '@hi-harness/harness-driver-opencode';
import { extension } from './business-extension.js';
export default createOpenCodePlugin(extension);
```

`createOpenCodePlugin(extension, observation?, bindings?)` 在加载前校验定义并固定快照，返回 OpenCode plugin 函数。工具的原生 `sessionID/callID` 传给业务回调，system 文本在原生 system 通道追加一次；无需控制客户端预建会话。原生 `session.after`、`run.before/after` 与 `tool.before/after` 映射到共同 Hook；`session.before` 无对应原生拦截点，声明时拒绝。当前核对版本为 `1.19.5`。

工具根 schema 须显式 `additionalProperties: false`，可声明 Draft 7 的 `$schema`。属性支持基本 JSON 类型、`anyOf`、标量 `const`、`enum`、必填属性、数字和字符串范围、`pattern`、数组长度及嵌套对象的 `additionalProperties`。默认值作为描述信息发布。数组唯一性、对象最少属性数和 `email` / `date-time` 格式随参数发布，执行前由原始 JSON Schema 校验。未支持的词汇或组合在工厂调用时拒绝。

其他原生插件可以复用 `new NativeExtensionHost(extension, observation?, bindingOptions?)`：

- `definition()`：获得不含执行函数的定义副本。
- `invoke(name, input, {sessionId, callId})`：校验输入、执行工具和前后 Hook，同会话同 callId 重复投递复用结果，碰撞拒绝。
- `hook(name, sessionId)`：交付真实观测到的生命周期事件；前置错误向调用者传播，后置错误只诊断。
- `releaseSession(sessionId)` / `dispose()`：清理调用回执缓存；执行中拒绝清理。每会话最多保留 10,000 个回执，满额拒绝新调用；跨进程副作用对账归宿主。

`observation` 接受只读回调或 `{observe?, tracer?}`；OpenClaw 通过 options.observation 传入。详见[观测](../observability/README.md)。

安装资源由消费者维护；SDK 不修改用户的全局插件配置。原生插件安装链与控制链分别验收。

OpenClaw 的消费者入口使用 `export default createOpenClawPlugin(extension, {systemPromptMode: 'append'})`。配套 `openclaw.plugin.json`、package manifest 与安装配置由消费者维护；manifest 须声明 `contracts.tools`；须允许该插件的 prompt 注入，并为会话 Hook 开启 `hooks.allowConversationAccess`。`systemPromptMode` 可选 `append`（默认）或 `replace`，分别映射原生 system 追加和可控基础区段替换。

OpenClaw 插件直接使用原生 session UUID 与 tool call ID 执行工具，复用共同校验和 Hook。`session.after` 在原生会话首次绑定到插件时交付（从 session_start 或首次 before_prompt_build 确认），不冒充 Gateway 的 sessions.create 通知；`agent_end` 映射为 `run.after`。关闭会话和 Gateway 时清理拥有的缓存。原生 prompt Hook 的抛错会被宿主捕获，故 `session.before/run.before` 声明会在工厂调用时拒绝；控制客户端的共同前置 Hook 不受此限制。

Hook 的 `origin` 区分 `control` 与 `native-plugin`；相同名称仍须按上述入口范围理解，不将插件首次绑定事件当作原生会话创建通知。

## Codex 插件 API

`createCodexPlugin(extension, observation?, bindings?)` 返回入口实例，消费者维护 manifest 与命令脚本：

- `serveStdio()`：启动一次 MCP 服务，注册共同工具；按 Codex 提供的 `threadId/callId` 校验和去重，缺失身份不执行。stdout 专用于协议。
- `await handleHook(input)`：输入原生 `hook_event_name/session_id/source`，返回原生 JSON 输出；消费者从 stdin 读取、向 stdout 写入，前置拒绝映射为命令退出码 2。
- `await dispose()`：释放自己的 MCP 连接和回执，Hook 或工具在途时拒绝，可重复调用。

`SessionStart` 映射 `session.after`，表示开始使用原生上下文，不冒充 thread/start 回执；`UserPromptSubmit/Stop` 映射 `run.before/after`。工具前后 Hook 围绕本扩展的 MCP 处理函数。`session.before` 无原生拦截点，工厂调用时拒绝。

system 文本通过 SessionStart 的 `additionalContext` 追加到原生 **developer** 通道，不替换原生系统基础区段。startup/clear/compact 接纳指令，resume/fork 沿用历史，不重复注入；已有会话新启用插件须新建会话接纳指令。

已核对 `0.165.0-alpha.1.2`。该版本的 Agent Plugins 格式会跳过 Hook，示例使用 `.codex-plugin/plugin.json`；MCP 的 `cwd: "."` 使入口相对安装目录解析。安装不等于信任 Hook，需在原生端审阅并启用；验收仅对临时合成插件使用单次调用的信任跳过，不写入个人配置。

## 会话配置绑定

```ts
const bindings = new FileSessionBindings('/private/stable/plugin-state');
createCodexPlugin(extension, undefined, bindings);
createOpenCodePlugin(extension, undefined, bindings);
createOpenClawPlugin(extension, { bindings, systemPromptMode: 'append' });
```

`FileSessionBindings` 原子保存原生身份的散列和配置摘要，权限 0600；升级与重启须复用同一目录。摘要包含扩展 id/version、工具、指令、Hook 名称及 OpenClaw 指令模式；函数逻辑变更仍须更新 version。自定义持久化实现 `NativeSessionBindings.claim(binding, create)`，须同步拒绝冲突，不能返回 Promise。

`NativeExtensionHost` 的 `bindingOptions` 接受 `{harness, store, configuration?}`；`bindSession(id, create = true)` 校验或首次绑定，`create = false` 拒绝缺失记录。关闭会话只释放内存回执，持久配置记录由宿主随原生历史管理，不自动删除或覆盖。未提供 store 只固定当前加载快照，不能声称跨进程配置校验或副作用去重。

Codex 从 SessionStart 建立绑定，resume/fork 与后续贡献只接受已有匹配记录；OpenCode 在 session.created 建立绑定，调用前校验。OpenClaw 在首次贡献时建立基线，不能追认接入前历史；冲突后拒绝本扩展工具与指令。该版本会捕获插件错误并继续原生基础 Loop，SDK 不承诺阻断整个 Agent。

插件注册失败或释放后，不再交付本扩展工具、指令及 Hook；已有在途工具/Hook 会阻止主动释放，不误报已关闭。

## 生成原生入口示例

`examples/extension.mjs` 用合成的 `read_goal` 说明宿主业务函数、随机回执、指令与 Hook。三个入口共享该定义，各原生 Harness 自行配置模型与凭据。

```sh
pnpm --filter @hi-harness/harness-adapter example:build /tmp/harness-example
codex plugin marketplace add /tmp/harness-example
codex plugin add hh-harness-adapter-example@harness-example
# OpenCode：将 /tmp/harness-example/opencode/entry.js 复制到工作区 .opencode/plugins/。
openclaw plugins install --link /tmp/harness-example/openclaw
```

Codex 还需按原生流程信任 Hook；OpenClaw 需允许该插件并启用 `plugins.entries.hh-harness-adapter-example.hooks.allowPromptInjection`。原生会话输入“读取 demo goal 并返回 marker”。Codex 示例仅预批准合成只读的 read_goal；产品授权仍归宿主。

构建使用 esbuild 将公开 SDK 及依赖打入各自入口，不依赖 hi harness 运行服务或工作区。仓库外安装 tarball 后，安装开发工具 `esbuild@0.28.2`，执行包内 `examples/build.mjs /absolute/output` 即可生成相同产物。构建产物已通过三端原生加载、工具与指令往返、Hook 和持久会话恢复；该链路使用合成模型端点，真实模型共同 API 验收见包根 README。

示例默认在 `XDG_STATE_HOME`（缺省 `~/.local/state`）下维护 `hh-harness-adapter` 配置记录，可用 `HH_ADAPTER_STATE_DIR` 指定私有稳定目录；Codex manifest 显式向 MCP 进程传递这两个变量，与 Hook 使用同一目录。

[示例集成测试](../tests/examples.integration.test.mjs) 在临时目录构建三种插件并从各自入口调用合成工具。[原生示例验收](../tests/examples.native.test.mjs) 须安装对应 CLI。历史验收记录中，Codex、OpenClaw 原生加载器已验证工具往返、重启恢复、扩展版本变更拒绝旧绑定及新会话接纳。Codex 在模型派发前拦截；OpenClaw 仅关闭不匹配会话的 SDK 工具/指令贡献，基础 Agent Loop 仍可运行。模型端为合成响应，不能替代独立插件的真实模型验收。

独立插件真实模型验收（不调用 `mount`、不使用控制桥）从公开工厂打包原生入口：

```sh
HH_LIVE_PLUGINS=1 HH_LIVE_CODEX=1 HH_LIVE_OPENCLAW=1 \
HH_EVIDENCE_DIR="$PWD/.runtime/harness-acceptance/plugins" \
  node --test --test-concurrency=1 packages/harness-adapter/tests/live-plugins.native.test.mjs
```

两轮原生会话分别返回工具生成的随机标记、仅在指令中的标记，以及同会话 Hook 的来源与顺序；断言核对实际回调，原生界面核对工具与回答。Codex 验证五个原生 Hook，OpenClaw 验证四个，不将缺失的前置时机算作支持。凭据读取与隔离规则同包根 README。

工具参数在执行业务逻辑前按已挂载 Schema 校验。校验失败提供受信 Schema 的字段与约束、最多五项；顶层已声明字段的数值上下界可附实际数值，密码/令牌等敏感字段及任意输入字符串、未知字段名和动态字段值不回显。Codex 控制通道和 MCP 插件仅透传这类专用校验错误，其他业务、权限或连接异常仍返回通用失败。用新 callId 修正参数后再调用，不复用已拒绝的调用身份。此反馈不放宽任何上限，也不自动重试。[工具参数单元测试](../tests/tool-input.unit.test.mjs) 核对可修正的约束和敏感字段遮盖。[Codex MCP 集成测试](../../harness-driver-codex/tests/mcp-tool.integration.test.mjs) 核对原生调用身份、重复回执与校验失败。
