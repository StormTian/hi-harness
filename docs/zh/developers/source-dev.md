# 从源码运行

在 macOS 上启动桌面开发环境，或单独运行本地服务。

## 安装依赖

准备 Node.js 22.19 或更高版本和 pnpm 10.32.1。macOS 还需要安装 Xcode Command Line Tools。在仓库根目录安装依赖。

```sh
pnpm install --frozen-lockfile
```

## 启动开发进程

在 macOS 上一起启动运行时和桌面应用：

```sh
pnpm dev
```

只开发服务端时运行：

```sh
pnpm runtime:dev
```

**设置 → 记忆**会显示当前 Runtime 提供的设置。自动生成的开发配置未提供图谱抽取和向量模型设置。如果读取设置失败，可在对应区域点击**重新读取设置**。

## 验证改动

运行 `pnpm check` 和覆盖这次改动的测试。`pnpm check:full` 会构建工作区并执行更全面的检查。原生部分的覆盖范围取决于宿主平台。

## 根据改动选择验证方式

| 改动     | 先验证                         | 可观察结果                                      |
| -------- | ------------------------------ | ----------------------------------------------- |
| 公开文档 | `pnpm docs:build`              | 用静态服务器提供 `dist/docs/`，打开改动的文章。 |
| 目标行为 | 对应的目标测试，再运行包级检查 | 目标、任务和进展记录与用户看到的结果一致。      |
| 本地插件 | 启用示例插件并读取状态         | 宿主返回注册处理函数给出的 JSON。               |

桌面开发脚本会检查本地运行时是否可用。若端口被占用，先辨认已有进程。

验证桌面外观时，先确认全新安装默认选中蓝色。在「设置 → 通用」切换主题色和明暗模式后重新打开应用，检查色块、侧栏选中图标以及聊天发送和停止按钮的颜色。首次引导时，在输入名字后、提交前切换中英文，进入 Agent 选择页后再次切换，检查品牌标识位置和内容的淡入淡出。在中英文目标页检查标题上方与最后一张示例卡片下方的留白，缩短窗口后滚动到最后一张卡片。进入伙伴面板，检查图标页签，以及执行记录和定时任务筛选项与文字等宽的选中线。选择支持视线动作的宠物，移出后在 250 毫秒内移回，检查悬停姿态是否连贯。切换注视和待机动作时，检查宠物周围是否露出相邻帧。在「输出规则」修改起止时间并恢复默认时段，在「模型设置」检查对话、事件处理、图像生成各组的选择器和配置入口。打开「创建目标」，确认初始焦点位于标题，按 Tab 可进入关闭按钮和表单。

在「事项」用名为 Nova 的助理验证筛选、任务卡片和详情，中文显示「Nova负责」，英文显示「Assigned to Nova」。选择该筛选后应只显示助理事项。展开状态分组，检查目标行和任务卡片逐级缩进。收起相邻分组，检查分隔线上下的留白。分别在中英文界面聚焦「搜索会话」，确认只有外框显示焦点环，文字光标仍可见。打开目标的「更多 → 查看规则、任务与定时」，用鼠标关闭弹窗后，焦点应回到更多按钮但不显示描边；用 Tab 导航时仍应显示焦点提示。

## 桌面端使用统计

生产构建启动时初始化 Mixpanel，事件发往欧盟接收地址。客户端在本地保存随机设备标识，同一设备上的多个账号共用该标识。统计不关联登录账号，关闭自动页面统计、自动采集、会话回放和基于 IP 的定位。

- `app_opened` 每次启动记录一次，窗口重载沿用本次启动标识。
- `screen_viewed` 在可见页面变化时记录。主聊、目标会话和旁聊分别统计，设置分类使用导航标识。
- `query_sent` 在用户主动发送且通过校验时记录，包括追加消息和活动记录中的「加以关注」。事件记录发起页面和请求类型，不含消息正文、账号标识、会话标识或网址。聊天接口返回会话快照，无法确定结果数，省略 `result_count`。

桌面端通过 `@hi-harness/contracts` 的 `DesktopAnalytics` 接口发出 `onAppOpened`、`onScreenViewed` 和 `onQuerySent` 三种通知。更换插件时，在发行包的 `hhDesktopAnalytics.entry` 指定导出 `createDesktopAnalytics` 的 TypeScript 模块。hi harness 选择 `@hi-harness/observability-mixpanel`。可选的 `endpoint` 为原生客户端放行指定的 HTTPS 路径，本地适配器可省略该字段。

Vite 开发模式和未配置 `hhDesktopAnalytics` 的发行版跳过统计。构建桌面端后，在已安装 Chrome 的环境里执行 `node --test tests/desktop/desktop-analytics.platform.test.mjs`。测试在本机截获 SDK 请求，阻止对外发送。

## 构建独立桌面端

在目标平台运行 `pnpm build:desktop`。macOS 产物是 `.runtime/products/hi harness Desktop.app`，独立客户端无需安装系统 Node.js。Windows x64 需要 .NET 10 SDK 构建 WPF 客户端，产物位于 `.runtime/products/windows-desktop/`，内含供 WebView 通信和桌宠使用的 Node.js。启动 `HH.Desktop.Windows.exe` 后选择连接文件，也可以用 `--connection <file>` 指定。文件字段见[配置与数据](../reference/config.md)。

Windows 安装包启动本机 Runtime Service。首次启动时，填写称呼即可使用本地账号继续。桌面账号登录是可选的。

## 构建并启动运行服务

运行 `pnpm build:runtime`，将整个 `.runtime/products/runtime/` 目录复制到操作系统和架构相同的机器上，保留符号链接。目录中包含 Node.js、选定的 Harness 插件和发行资源。

在服务主机配置账号凭据和 Harness 配置档。macOS 上进入产物目录，运行 `HH_CONFIG=/absolute/path/hh.json ./hh-runtime`。Windows 上将 `HH_CONFIG` 设置为配置文件的绝对路径，再启动 `hh-runtime.cmd`。直接提供 HTTPS 时，参见[配置与数据](../reference/config.md)。

在 macOS 上，Runtime Service 启动本地 Codex、Pi、OpenCode 和 OpenClaw 时，会从服务用户的交互式登录 zsh 读取 `PATH`，把其中的绝对目录追加到执行器原有的搜索路径后面。这样从桌面启动服务时，任务也能找到在 `~/.zshrc` 中配置的 `pnpm` 等工具。服务只读取 `PATH`，成功后缓存到服务重启。若 shell 出错或超时，执行器会使用原有环境启动。

## 使用命令行客户端

启动 Runtime Service 后，将 `HH_URL` 设为服务的 HTTP(S) 地址，将 `HH_API_TOKEN` 设为账号令牌。可通过 `HH_AGENT_ID` 选择 Agent。在 Runtime 产物目录中运行 macOS 的 `./hh` 或 Windows 的 `hh.cmd`。从源码运行时，在仓库根目录先执行一次 `pnpm exec tsc --build packages/client-sdk`，再用 `pnpm hh` 代替 `./hh`。

```sh
./hh memory generate --profile codex --text "Cedarviolet 项目每次发布使用 R17 检查清单。"
./hh memory recall --query "Cedarviolet 检查清单" --mode keyword
./hh chat send --profile codex --text "Cedarviolet 项目使用哪份检查清单？"
```

生成命令打开旁聊，等待后台提炼出引用该消息的记忆。服务可能判断一条消息没有长期记忆价值。请配置可用的生成模型并启用 Memory Store。启用后，主聊、旁聊和 Goal 会话在对话中自动检索相同的账号范围本地记忆；记忆不再按 Goal 隔离。

命令以 JSON 输出结果。召回保留服务端的部分结果状态。生成默认最多等待 20 分钟，Chat 默认最多等待 2 分钟。使用 `--wait-seconds 0` 可在提交后立即返回，重试时可通过 `--request-id` 复用同一提交标识。客户端超时后，服务端继续执行。

## 制作 macOS 安装包

在 Apple 芯片的 Mac 上准备官方独立版 Node.js 22.x（22.22.3 或更高版本）、Xcode Command Line Tools，以及 PATH 中的 Swift 6.2 或更高版本。运行 `pnpm package:mac:unsigned` 构建本地验证包。DMG 和 SHA-256 校验文件位于 `.runtime/macos-dist/unsigned/`。安装包包含桌面端、运行服务、本地启动器和 Node.js。本地验证包和 Developer ID 签名包都在签名前合并 JavaScript 依赖和插件，以缩小 DMG 体积。

正式分发时，配置 Developer ID 签名身份，运行 `pnpm package:mac:signed` 并完成公证。默认手动更新，发行配置位于 `distributions/public/config/desktop-release.json`。
