# Harness Adapter

`@hi-harness/harness-adapter` 提供可独立使用的 Harness 领域服务：搜索和读取历史、新建和续接会话、原生分支、显式迁移，以及执行、事件与能力解释。当前为 private 包。

| 读者                      | 入口                               | 内容                                           |
| ------------------------- | ---------------------------------- | ---------------------------------------------- |
| 接入一个 Harness 的开发者 | [Driver 接入协议](driver-api.html) | `DriverPort`、原子能力、配置作用域、结果与事件 |
| 使用 Adapter 的业务开发者 | [Adapter 使用 API](api.html)       | 领域动作、能力判断、调用示例与资源释放         |

两个页面均可直接本地打开，支持简体中文 / English、检索和锚点导航。精确类型以公开 exports 对应的源码与构建声明为准。

## 职责与依赖

```text
客户端 → 产品 Runtime（含 Host）→ Adapter 领域 API → DriverPort → 原生 Harness
其他业务服务 ────────────────────→ Adapter 领域 API
```

Adapter 定义 `DriverPort`，组合历史、会话、工作区与执行。各 Driver 实现 `@hi-harness/harness-adapter/driver` 协议，并在自己的包中维护原生配置、插件契约、能力和错误。产品传入 Harness 类型及已授权配置，由 Adapter 创建实例。Runtime 内的 Host 管理连接复用和释放。

Codex 工作区创建或导入可通过 `receiptMetadataKey` 指定专用回执字段，其值应等于 `idempotencyKey`。写入结果不明时，只有查到唯一匹配项目才会确认成功。

## 构建与创建实例

`pnpm --filter @hi-harness/harness-adapter pack` 按同一清单生成安装包。自定义选型时，可用 `node scripts/build/harness-adapter.mjs --compile --config <清单> --output <目录>` 生成独立包，再从该目录运行 `pnpm pack`。例如 `{"drivers":["pi"]}` 只交付 Pi。调用 `selectedHarnesses()` 可查看安装包携带的实现。构建从所选 Driver 的 `./contract` 生成 `@hi-harness/harness-adapter/harness/<kind>` 和工厂类型。安装包可按此入口导入该 Driver 的配置类型。

```ts
import { createHarness } from '@hi-harness/harness-adapter';

const harness = createHarness('codex', { cwd: process.cwd() });
try {
  console.log((await harness.describeActions()).actions);
} finally {
  await harness.dispose();
}
```

## 使用示例

业务方使用装配入口提供的 `Harness`。拥有实例生命周期的调用方负责释放。

```ts
import type { Harness } from '@hi-harness/harness-adapter';

export async function describeProject(adapter: Harness) {
  const conversation = await adapter.createConversation();
  try {
    return await adapter.run(conversation.id, 'Describe this workspace.');
  } finally {
    if (!adapter.getSession(conversation.id).outcomeUnknown) {
      await adapter.closeSession(conversation.id);
    }
  }
}
```

## 领域语义

`searchHistory` / `readConversation` 只读，不创建或恢复会话。不传查询与分页参数时保留原完整列表及顺序；显式分页使用 Driver 返回的不透明游标。

`createConversation` 新建原生会话；`continueConversation` 恢复同一原生身份；`forkConversation` 要求 Driver 明确支持独立原生分支，不能以新建空会话代替。Codex 恢复与分支均继承源工具，Adapter 始终读取 Driver 的原生工具声明，核对本次所选工具的名称、说明与 Schema；不匹配或来源不可读时拒绝。会话分支不承诺工作目录、进程或文件系统隔离。

`planContinuation` 根据原生模型事实只读返回 continue / fork 计划。Runtime 显式执行计划并保存来源；跨 provider 不由 Host 或 Driver 隐式分支。

`transferConversation` 显式将可读取的用户 / 助手文本带到目标 Adapter 的新会话，返回来源、复制范围、信息损失和恢复所需的 resumeOptions；调用方将 resumeOptions 与 Session 一起持久化。不迁移原生状态，不发起模型轮次。它不等同于无损续聊。

`describeActions` 根据 Driver 声明返回领域可用性与原因，并可返回实际原生 `inheritedTools`；未知不等于空目录。Runtime 据此选择已授权的默认工具，不改写显式选择，精确声明校验仍归 Adapter。执行前还会重新核对 `turn.start`，不支持或当前不可用时以 `ActionUnavailableError(action="startRun")` 拒绝，原生执行不会被派发。Runtime 可以追加权限、预算和环境限制，不覆盖底层缺失原因。`resumeSession` 用于恢复已保存的 SDK receipt，和按原生身份续聊具有不同输入契约；它与 `continueConversation` 在同一恢复入口核对继承工具，拒绝虚假绑定。

## 工作区与引用历史

`workspace()` 返回有类型的 `Workspace` 门面：项目 / 线程查询与管理、同连接 `createThread` 准备、以及 `desktopProjects()` 原生桌面元数据读取。能力由 `workspace.manage` 声明；当前 Codex 在 `preserveNativeSession: true` 时支持，其他内置 Driver 声明 unsupported。已有 v1 Driver 省略这一新增能力时，调用工作区返回 `WorkspaceError(unsupported)`。产品标题、来源归属、只读政策和幂等账本由 Runtime 负责，项目 metadata 由调用方显式传入。

准备线程不启动 Run，Adapter 按 `toolNames` 选择挂载声明，Driver 保持该连接的原生 writer。Host 保存并释放连接，Runtime 在已授权的 writer 上重命名或续接。Workspace 不提供 close，也不暴露 Driver。原生写结果 unknown 只允许读回对账，不能重发变更。

`workspace.containsThread(id, archived, cwd?)` 用原生分页元数据核对指定线程是否在索引中，可按原工作目录缩小范围。

`readConversation(id)` 返回的历史页可以携带原生会话已记录的模型标识和服务方。Codex 读取 thread 元数据，Pi 读取当前分支上的模型切换或最后回复。

`searchReferences({ query?, cursor?, limit? })` 默认每页 10 项；`readReference(id)` 读取完整分页，返回原有角色文本 content 与 messages。驱动可以提供独立的只读正文读取接口，其他驱动沿用历史分页。两者均保留原生 metadata，Runtime 在输出前执行来源与权限过滤。引用结果的 updatedAt 是 ISO，历史 item/session 的 updatedAt 是毫秒。

`reconnect()` 只调用 Driver 已实现的连接恢复，缺少重连接口时明确拒绝。它不恢复产品会话或重发执行。`listModels()` 的原生目录支持可从 `describe().capabilities.models` 判断，产品注册目录仍由 Runtime 合并。

## 专题与验收

- [控制与会话配置](control/README.md)：执行事件、审批、用户提问、未知结果与恢复。
- [Driver 差异](adapters/README.md)：原生接口、配置约束与支持范围。
- [扩展与原生插件](extension-adapter/README.md)：工具、指令、Hook 和安装入口。
- [观测](observability/README.md)：只读诊断和 OpenTelemetry；不作为业务账本。
- [已知限制与待验收](TODO.md)：未完成路径，不计为通过。
- [架构决策](../../docs/adr/20261125-harness-domain-boundary.md)：职责、依赖与接口迁移。

### 共同验收

在隔离的原生环境完成：创建 → 执行 → 原生历史读取 → 跨实例续聊；工具返回仅在实际调用中生成的标记，并在后续轮次保留上下文。分支须保留源会话不变，迁移须核对范围与损失。两个业务消费者应能使用相同 Adapter，新增 Driver 不要求修改产品业务分支。

从仓库根运行。包测试同时发现各 Driver 的包内单元与集成用例。[DeepSeek Harness](../harness-driver-dsh/README.md) 的原生测试入口见其说明。离线集成使用临时目录、本地协议对端、Pi SDK 或本地 OTLP 接收器。

```sh
pnpm --filter @hi-harness/harness-adapter test
```

真实原生协议使用隔离会话和本地合成模型。Codex、OpenCode、OpenClaw 分别由 `HH_NATIVE_CODEX`、`HH_NATIVE_OPENCODE`、`HH_NATIVE_OPENCLAW` 启用，需安装相应 CLI。Codex 项目协议另需支持项目方法的版本和 `HH_NATIVE_CODEX_PROJECTS=1`。例子从仓库根运行。

```sh
HH_NATIVE_CODEX=1 node --test --test-concurrency=2 \
  packages/harness-adapter/tests/codex.native.test.mjs \
  packages/harness-adapter/tests/codex-controls.native.test.mjs
HH_NATIVE_CODEX_PROJECTS=1 node --test packages/harness-adapter/tests/codex-workspace.native.test.mjs
```

`pnpm --filter @hi-harness/harness-adapter test:packed` 在仓库外安装构建的 tarball，核对公开入口、Driver 选择、单 Pi 的安装与持久续聊，并运行安装产物的 Codex 会话与插件协议。随后在工作区执行可用的原生协议和示例测试。需准备 Codex、OpenCode、OpenClaw 及 pnpm 依赖；可通过 `HH_OPENCLAW_COMMAND` 指定 OpenClaw 可执行文件。真实模型另用 `HH_LIVE_CODEX=1`、`HH_LIVE_OPENCODE=1` 或 `HH_LIVE_OPENCLAW=1` 运行 `packages/harness-adapter/tests/real-model.native.test.mjs`，需要对应账号凭据和模型访问权。
