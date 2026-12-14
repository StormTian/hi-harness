# 工程文件结构

先选负责这个行为的应用或包，再把会一起修改的实现、样式和测试放在同一个功能目录。例如，改聊天时间线时，应能从聊天视图直接找到时间线实现和单测。下面列出主仓的一级目录，以及桌面 renderer、Runtime 和测试的实际位置。

## 选择一级目录

| 修改内容                   | 位置                             | 例子                                                                                                                     |
| -------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 启动、装配、交互入口       | `apps/`                          | 桌面 UI 在 `desktop`，服务装配在 `runtime-service`，本地协议调试页在 `apps/website`。                                    |
| 产品规则和可复用接口       | `packages/`                      | Goal 状态归 `goals`，产品文件操作归 `fs`，产品提示词归 `prompts`。跨包通过 `package.json#exports` 访问。                 |
| 可替换集成                 | `plugins/`                       | 按插件类型和实现名组织，例如 `channels/feishu`。Harness 执行器沿用现有 `packages/harness-driver-*` 和独立 Adapter 契约。 |
| 发行选择和本机启动         | `distributions/`                 | `public` 选择插件和发行资源，`local-host` 管理本机进程，根 `distribution.json` 选择发行。                                |
| 跨模块行为测试             | `tests/`                         | 按验证的用户流程或系统边界归档，跨模块的通用测试辅助代码在 `tests/support/`。                                            |
| 贡献者与用户文档、公开站点 | `docs/`、`website/`              | 指南在 `docs/`，简中镜像在 `docs/zh/`，根 `website/` 构建公开站点。                                                      |
| 构建、开发和发布工具       | `scripts/`、`.github/workflows/` | 构建脚本归 `scripts/build/`，CI 调用项目命令。根 `config/` 放工程共用配置，例如桌面 embedding 运行时清单。               |

在包内先读 README 和 exports，再看 `src/api.ts`（如有）、实现与测试。一次重排沿用原有公开入口、子路径导出和依赖方向。只有出现需要独立消费的接口，才考虑新增 workspace 包。

## 桌面 renderer 的文件结构

下图列出代表文件。在 `pages/` 下按产品页面命名子目录。页面专用的组件、状态、worker、样式和单测放在对应页面目录。

```text
apps/desktop/src/renderer/
├── main.tsx                         # index.html 加载的入口
├── assets.d.ts
├── app/                             # 窗口装配、顶层导航和跨页面布局
│   ├── App.tsx
│   └── styles.css
├── pages/
│   ├── chat/
│   │   ├── chat.tsx
│   │   ├── chat-timeline.ts
│   │   ├── chat-timeline.unit.test.ts
│   │   └── chat-messages.css
│   ├── goals/                       # goal-page.tsx、goal-task-editor.tsx
│   ├── memory/                      # memory-page.tsx、memory-graph-layout.ts
│   ├── pets/                        # pets.tsx、pet-preview.tsx、pets.css
│   ├── onboarding/                  # onboarding.tsx、onboarding-state.ts
│   └── settings/                    # settings.tsx、settings-navigation.css
├── host/                            # desktop-bridge.ts、native-sync.ts
├── i18n/                            # locale.ts、locale-messages.ts、语言测试
└── ui/                              # 多个功能共用的 ui-select.tsx、hover-popover.tsx
```

`app/` 负责装配页面。设置导航负责打开记忆设置，面板和记忆专属逻辑放在 `pages/memory/`。同理，出现在多个页面的宠物头像仍由 pets 维护。跨功能调用直接引用所有者已有的入口；同一无业务语义的控件被多个功能使用时才移入 `ui/`。`host/` 封装浏览器与原生宿主通信，`native/` 和 `native-windows/` 继续承载各自的平台实现。

## Runtime、包和测试

- **Runtime 装配。** 保留 `apps/runtime-service/src/main.ts` 的进程入口和 `bootstrap/application.ts` 的装配入口。记忆读取和上下文装配在 `bootstrap/memory/`，目标工作区和工具绑定在 `bootstrap/goals/`；事件、判断、会话和调度的装配分别在 `events/`、`decisions/`、`conversations/` 和 `schedules/` 子目录。记忆召回算法和目标规则分别由 `packages/memory`、`packages/goals` 维护。
- **包内分组。** 小包直接在 `src/` 下放文件。一个职责已有独立入口和一组相关实现时再建子目录，如 `packages/storage/src/sqlite/migrations/`。迁移、模板等本身有序且同质的集合可以保持扁平。目录文件数用于发现问题，拆分依据是职责和调用关系。
- **测试位置。** renderer 的单测跟随被测文件；包级测试沿用该包的 `tests/`。跨包用例按行为归组，例如 `tests/scheduler/schedule-delivery-recovery.integration.test.mjs`。保留测试层级后缀；平台测试引用的 Swift、C# 文件及 fixture 路径随迁移一并核对。

## 目录变更的验收

1. 一次迁移覆盖同一职责的实现、样式和单测，更新实际调用方。例如桌宠的预览、播放、样式和对应测试在 `pages/pets/`。
2. 移动跨功能入口时同步核对 Vite 对 `locale.ts`、`desktop-presentation.tsx` 的发行替换，以及 `check-workspace.mjs` 对 `plugin-ui.tsx` 的精确路径。核对 dev 验收页、动态 import、worker URL 和 CSS 加载顺序，保留原有界面语义 key。
3. Runtime 和根测试按职责独立迁移。修改路径的同一批改动应包含相应的 CI 命令和测试资源引用，例如 Windows 检查直接指定了 `tests/desktop/windows-runtime.platform.test.mjs`。
4. 每批对照迁移前后的测试文件清单及实际运行结果，防止漏收用例。运行 `pnpm check`、所属测试和受影响的构建；桌面改动用 `pnpm --filter @hi-harness/desktop build:web` 验证打包，在隔离账号的原生桌面以中英文打开受影响入口，检查操作和样式。合并前在同一提交上通过 `pnpm check:full`，涉及 Windows 宿主时核对 Windows CI。
