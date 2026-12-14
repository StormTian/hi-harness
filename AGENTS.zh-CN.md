# hi harness 协作指南

[English](AGENTS.md) · **简体中文**

本仓维护可独立构建的桌面端、Runtime、SDK 与通用插件。接到任务，先确定是产品行为、执行器协议、插件实现，还是发行默认值，再读所属模块的 README、公开导出和相关测试。源码开发入口见[中文说明](README.zh-CN.md)。新增文件和测试的位置见[目录约定](docs/zh/developers/file-layout.md)。

## Agent 执行原则

- 先定位再修改：阅读相关模块的 README、公开接口、调用方和测试；优先沿现有调用链定位根因，不凭文件名猜测实现。
- 以任务目标为边界：采用满足需求的最小完整改动，允许重构直接相关的代码，不顺带重构无关模块、升级依赖或改变公开契约。涉及重大架构调整或破坏性变更时，先说明影响并确认方案。
- 保留工作区已有修改，不擅自覆盖、回滚或删除用户的变更；未经授权不提交、推送或发布。
- 规范中的“必须”“不得”为强制约束，“优先”为默认选择；偏离默认选择时说明具体原因。发现规范与实际实现冲突时，明确指出，不自行假定新的工程约定。
- 完成任务时说明改动、影响范围、实际验证结果及未验证事项；不要把推测或未执行的检查描述为事实。

## 桌面端与 Runtime Service 的职责

- [桌面端](apps/desktop/README.md)负责交互和呈现。它接收用户操作，通过 [Client SDK](packages/client-sdk/README.md) 调用 [Gateway](packages/gateway/README.md) 的 HTTP 和 WebSocket 接口，查询数据或发起操作，展示结果、进度和错误。当前选中的标签页、列表行是否展开等视图状态由界面维护。
- 只有必须访问用户这台电脑或当前操作系统会话的能力，才放在桌面原生层。例如，macOS 通知权限要在运行桌面端的那台 Mac 上检测，由界面展示结果。另一台机器上的 Runtime Service 无法判断这台 Mac 的授权状态。
- [Runtime Service](apps/runtime-service/README.md) 负责在服务所在机器上扫描 Runtime 和执行器，处理批量导入、索引、聚合等大数据量任务，并持久化会话、目标、运行进度等业务状态。具体实现归相应的服务端模块，由服务装配并通过接口提供结果。桌面重连或重启后，从服务重新读取业务状态。例如，大量历史记录由服务端查询、分页，只返回界面所需的一页。桌面端不得直接打开业务数据库或遍历执行器目录。
- 即便两个进程随同一个安装包交付，也按上述边界实现。例如，用户发起执行器扫描时，桌面向已连接的服务发起扫描并展示响应。验证时，关闭桌面也能单独验证服务逻辑，桌面可用接口响应验证呈现。桌面连接远端服务时，Runtime 扫描仍应发生在服务所在的机器上。

## UI 设计、组件与样式

- 先明确页面的主要任务和信息层级，再选择布局与组件。优先延续产品已有的视觉语言，而不是为每个页面创建独立风格。
- 通过排版、留白、对齐和适度的色彩建立层级；避免无实际用途的渐变、发光、装饰性徽标、卡片嵌套和技术术语堆叠。技术细节仅在用户需要时呈现。
- 优先保证关键操作清晰、状态可理解、信息密度适当。覆盖与本次改动相关的加载、空态、错误、禁用和长文本场景；保持键盘操作、焦点与可读性。

- 共享交互优先使用 HeroUI 组件，共享样式优先使用 HeroUI 主题变量和变体。只有在库无法满足所需行为时，才使用自定义组件或 CSS。
- 应用内通知统一使用 HeroUI Toast。错误和异常使用 `danger`，引导和常规反馈使用 `default`。
- 如果缺少助手、Runtime、模型配置或必要权限，导致用户无法执行当前操作，显示带关闭按钮的持久 `danger` 提示。阻塞条件持续期间保持提示可见，用户可以手动关闭。
- 修改共享桌面组件前，阅读 [UI 基础约定](.agentdocs/frontend/ui-foundations.md)。通用设计变量归 [design-tokens](packages/design-tokens/README.md)。
- 已接入多语言的界面使用稳定的语义键，同步维护简中和英文文案，保持插值参数一致。切换界面语言时保留用户输入与历史原文。修改界面时，从实际操作入口验证两种语言和相关状态。

## 按行为找到负责模块

| 要改的行为                             | 从哪里入手                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 产品记录、插件接口、数据落盘           | 对外共享的数据结构归 [contracts](packages/contracts/README.md)，插件注册和宿主能力归 [plugin-sdk](packages/plugin-sdk/README.md)。产品文件操作使用 [fs](packages/fs/README.md)，SQLite 存储与迁移归 [storage](packages/storage/README.md)，凭据保管与刷新归 [credentials](packages/credentials/README.md)。                              |
| 会话历史、续跑、取消和断线恢复         | 先看出错层。业务消息、轮次和恢复归 [conversations](packages/conversations/README.md)，运行状态和取消归 [execution](packages/execution/README.md)，连接复用、授权后的 Profile 和释放归 [runtime](packages/runtime/README.md)。底层执行器的历史发现、原生会话续接和能力判断从 [Harness Adapter](packages/harness-adapter/README.md) 进入。 |
| 原生执行器接入                         | Adapter 定义公共操作与 `DriverPort`。各驱动分别维护原生协议、配置和错误映射，见 [Codex](packages/harness-driver-codex/README.md)、[Pi](packages/harness-driver-pi/README.md)、[OpenClaw](packages/harness-driver-openclaw/README.md) 和 [OpenCode](packages/harness-driver-opencode/README.md)。                                         |
| 来源事件、目标推进、定时触发、对外通知 | 来源适配在渠道插件。事件判断与路由从 [events](packages/events/README.md) 查起，目标与任务归 [goals](packages/goals/README.md)，定时计划归 [scheduler](packages/scheduler/README.md)，通知审核与投递归 [notifications](packages/notifications/README.md)。                                                                                |
| 模型收到的上下文、提示词和记忆         | [context](packages/context/README.md) 编译会话上下文，[prompts](packages/prompts/README.md) 维护通用提示词，[skills](packages/skills/README.md) 维护内置技能。[memory](packages/memory/README.md) 负责本地索引与召回，[memory-access](packages/memory-access/README.md) 将选定的记忆后端接为 Agent 工具。                                |
| 默认启用哪些插件、随包交付哪些驱动     | 在[发行包](distributions/public/README.md)调整。[插件清单](distributions/public/plugin-packages.json)登记插件和默认值，[Harness 构建清单](distributions/public/harness.build.json)选择驱动。                                                                                                                                             |
| 调试页面、官网、开发者文档             | [apps/website](apps/website/README.md) 是本地 Gateway 调试界面。[website](website/README.md) 维护公开官网，[docs](docs/README.md) 维护中英文文档站。                                                                                                                                                                                     |

## 公共接口与发行边界

- 跨包使用 `package.json` 中的公开导出，工作区依赖声明为 `workspace:*`，同步维护 TypeScript 项目引用。保持依赖无环。`@hi-harness/contracts` 和独立的 `@hi-harness/harness-adapter` 各自保持工作区内零依赖。驱动在工作区内只依赖 Adapter。完整规则见[工作区检查](scripts/dev/check-workspace.mjs)。
- 插件实现放在 [plugins/](plugins/)，具体插件依赖由发行包声明。桌面和服务通过 SDK 与安装清单加载插件。新增连接器、判断服务或桌宠时，先看[插件开发指南](docs/zh/developers/plugin.md)和同类插件，再决定是否加入默认清单。
- 通用协议可接受调用方提供的地址、认证方式和配置。例如 [JEV 客户端](packages/jev-client/README.md)负责协议，[JEV 决策插件](plugins/decisions/jev/README.md)负责接入产品。依赖组织专属身份、内网服务或私有数据的实现由下游发行维护，通过公开契约注入。
- 需求跨仓时，先在本仓用通用输入复现问题，为公开契约和行为提 PR。PR 合入后，下游发行再固定该提交并接入自己的实现。公开的文档、测试夹具和截图使用虚构账号、公开端点或本地测试服务。

## 代码组织与复用

- 一个文件承担了多项会独立变化的职责时，按职责拆分。例如，聊天视图负责展示消息，时间线模块负责分页和滚动定位。一个目录开始平铺多个功能的文件时，按功能分目录，把对应的实现、样式和测试放在一起。根据职责和调用关系确定拆分位置。见[工程文件结构](docs/zh/developers/file-layout.md)。
- 新增能力前，先查是否已有实现相同行为的函数、组件或包导出。能直接复用就复用。多个调用方需要同一行为时，在负责该行为的模块提取公共实现，同步迁移调用方。新增抽象要有具体用途，功能专属逻辑留在所属模块。
- 允许在迭代中重构本次涉及的代码。替换旧实现时，同步更新调用方并删除旧路径。在信任边界校验输入，只处理调用方实际可能遇到的失败。添加兼容分支时，要能指出仍在使用它的调用方或需要支持的数据格式。

- 修复问题时优先修正产生错误的责任层，不在多个调用方重复补丁。保持状态来源明确，避免维护可以从已有状态推导出的重复状态。
- 不为假设中的未来需求引入通用框架、配置项或依赖；不以固定文件行数作为拆分标准。新增依赖前检查现有能力是否足够，并说明必要性。
- 不静默吞掉异常，不使用无依据的默认值掩盖失败。错误应在能够处理它的层级转换或呈现；日志不得泄露凭据或私有数据。

## Prompt 和测试维护

- 每个 Prompt 保留一个现行模板，历史版本通过 Git 查阅。升级时一起更新调用方和清单，删除已停用的模板。只有现存的运行、调试或升级入口确实读取旧版时才保留，并注明具体入口，依赖解除后随即删除。见 [Prompt 包说明](packages/prompts/README.md)。
- 优先扩展已覆盖该行为的单测。存在独立的契约、失败场景或回归风险时，再增加用例。行为变化后，合并验证同一结果的重复断言，删除随旧路径失效的单测和测试数据。重构时保留对现有行为和已知回归的覆盖。

- 测试应验证可观察行为和公开契约，而不是无关的实现细节。不得为了让检查通过而跳过失败用例、弱化有效断言或扩大模拟范围来掩盖真实问题。

## 桌面端与 Runtime Service 性能

- 数据和可选能力按需加载。打开会话先取最近一页消息，用户向上滚动时再按游标取上一页，并保持当前可见消息的位置。即使历史很长，首屏查询和渲染也只处理有限条目。
- 某项 Runtime 能力需要下载 CLI 时，在使用该能力时检查是否已有可用安装。由服务异步下载，同一制品的并发请求复用同一个下载任务。只有依赖该 CLI 的操作需要等待，桌面启动和无关服务请求可以继续。
- 将发现、读取和刷新限制在受影响的 Runtime、目录或记录。能利用索引、游标或变更事件时优先利用。避免在启动、每次请求或轮询时反复扫描无关目录或全部账号。
- 高频路径优先传只读数据或调用方需要的字段。局部更新只复制变化的分支，避免每条消息或每次渲染都深拷贝、序列化整个大 JSON。修改性能敏感路径时，用同一份代表性输入比较改动前后与问题相关的指标，例如首屏耗时、扫描目录数或峰值内存。

- 异步任务、订阅、定时器和连接应有明确的生命周期；在所属资源释放时清理，避免重复注册、无界并发及过期结果覆盖新状态。

## 开发、验证与贡献

1. 在仓库根目录运行 `pnpm install --frozen-lockfile`。macOS 使用 `pnpm dev` 启动桌面和 Runtime，仅调服务使用 `pnpm runtime:dev`。独立服务和独立桌面端分别用 `pnpm build:runtime`、`pnpm build:desktop` 构建。安装包、平台要求和发布配置见[构建说明](distributions/public/BUILD.md)。
2. 提交前运行 `pnpm check`，它覆盖工作区边界、格式和类型。另跑覆盖本次行为的测试。完整检查使用 `pnpm check:full`，包括构建及单元、集成、端到端和平台测试。原生功能说明实际验证的平台、入口和结果。涉及外部服务时，区分模拟响应与真实授权、执行或投递。
3. 验证应与改动风险匹配：先执行相关测试，再执行适用的全局检查。若受环境、权限或外部依赖限制无法执行，说明未验证项和原因；不得声称检查通过。
4. 对外行为有变化时，同步更新[英文](docs/developers/)和[中文](docs/zh/developers/)对应指南与示例。修改文档站页面后用 `pnpm docs:build` 构建，打开生成的页面检查内容和链接。
5. 从最新的 GitHub `main` 创建功能分支，向 `main` 提交聚焦单一问题的 PR。提交信息、PR、代码和代码注释使用英文，Issue 与社区讨论优先英文。PR 写明用户可见变化、原因、影响范围和验证步骤。疑似漏洞按[安全政策](SECURITY.md)私下报告。详见[贡献指南](CONTRIBUTING.md)。
