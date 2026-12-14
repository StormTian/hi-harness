# 编写第一个插件

从内置的 Debug tools 扩展入手。它的状态接口可以验证从注册到运行的完整路径，验证时无需调用模型或连接外部账户。

## 三项核心契约

| 契约   | 插件提供什么                                                              | 宿主控制什么                                                   |
| ------ | ------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 清单   | 稳定的 `id`、`kind`、`version`、`contractVersion`、实现等级和请求的能力。 | 发行版包含哪些插件定义。                                       |
| 注册   | 插件定义及工厂 `create(context)`。                                        | 实际授权、初始启用状态和可写集合。声明能力后仍需宿主授予权限。 |
| 运行时 | 已注册的处理函数或工具。有后台工作的插件还需提供带 `stop()` 的生命周期。  | 有作用域的上下文、取消信号和实例的存活时间。                   |

## 安装可信 npm 插件，无需重启

按[从源码运行](source-dev.md)设置 `HH_URL` 和 `HH_API_TOKEN`，可用 `HH_AGENT_ID` 选择助手。调用人需要同时具备插件管理权限和 Runtime 安装权限，预设账号通过 `manageHarnesses: true` 授予后者。桌面应用管理本机 Runtime 时，可以使用设备凭据授权，插件仍归当前登录账号的助手。

在 Runtime 产物目录执行 `./hh install @example/clock@1.2.3`，Windows 使用 `hh.cmd install @example/clock@1.2.3`。已编译的源码仓可以运行 `pnpm hh install @example/clock@1.2.3`。也可以在主聊直接输入 `hh install @example/clock@1.2.3` 或 `帮我安装插件 @example/clock`。示例包名是占位符，请换成已发布的实际包名。主聊直接处理整条安装命令，无需模型执行 Shell。

**只安装可信的包。** Runtime 从公共 npm 仓库安装，禁用安装脚本。插件及其依赖以 Runtime 的系统权限执行 Node 代码，SDK 授权不提供沙箱隔离。安装入口拒绝文件路径、URL、别名和版本范围。

TypeScript 插件可以用 npm 安装 `@hi-harness/plugin-sdk`，从中导入 `defineExtension`，用 `defineExtension({ ... })` 包住下方示例的默认导出，即可检查清单并获得 `ctx` 的类型提示。渠道插件使用 `defineChannel`。插件 UI 可通过 `import type` 从 `@hi-harness/plugin-sdk/browser` 引入 `PluginUiModule`。纯 JavaScript 插件仍可直接导出同一个对象。

npm 包中包含以下 `package.json` 和编译好的 `index.js`。入口使用包内相对路径，具名导出可通过 `hhPlugin.export` 指定。

```json
{
  "name": "@example/clock",
  "version": "1.2.3",
  "type": "module",
  "hhPlugin": { "kind": "extension", "entry": "index.js" }
}
```

```js
export default {
  manifest: {
    id: 'example-clock',
    kind: 'extension',
    version: '1.2.3',
    contractVersion: 1,
    implementation: 'implemented',
    capabilities: ['tools:register'],
  },
  async create(ctx) {
    ctx.tools.register(
      {
        name: 'utc_now',
        description: 'Read the current UTC time',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      async () => ({ utc: new Date().toISOString() }),
    );
  },
};
```

安装后可让助手读取时钟。已有会话通过 `plugins_discover` 发现工具，再通过 `plugins_execute` 传入 `pluginId: "example-clock"`、`name: "utc_now"` 和 `arguments: {}` 调用。扩展的基础授权包括 `tools:register`、`http:register`、`prompt:transform` 及插件私有数据的 `storage:read` 和 `storage:write`。也可安装渠道插件。其余插件类型仍由发行包装配。

首次省略版本时取最新版本。安装成功后立即对当前助手启用，重启后沿用落盘版本。重复安装会复用已有版本，停用后再次安装会启用它。指定不同版本或与已有插件 ID 冲突时拒绝安装。可在插件设置中停用。首次激活失败时，宿主不会发布注册项，并会清理本次安装目录。

### 检查和更新插件

在终端或主聊中直接输入以下命令。Runtime 产物目录使用 `./hh`，Windows 使用 `hh.cmd`，已编译的源码仓使用 `pnpm hh`。

- `hh update --check` 只检查版本，不下载或启用新代码。
- `hh update` 检查当前助手已安装的全部 npm 插件，发现新版就热更新。
- `hh update @example/clock` 只更新指定的已安装包。加上 `--check` 可先查看可用更新。

只有执行命令时才查询 npm 的 `latest` 标签。更新会跳过内置插件，按语义化版本比较，只升级到更高版本。最初指定精确版本安装的插件也会参与更新，可能跨主版本。建议先用 `--check` 核对新版。插件配置和启停状态会保留，检查或激活失败时继续使用原版本，其他插件继续更新。重启后沿用更新成功的版本。

命令行按包输出 JSON 数组。`current` 表示无需更新，`available` 表示检查到新版，`updated` 表示已更新。出现 `failed` 时退出码为 1。

### 按包授权

为兼容已有插件，安装时默认接受上面的五项基础权限。敏感权限在 `package.json` 的 `hhPlugin.permissions` 声明，Runtime 在导入入口模块前检查。导出的 manifest 同时声明对应能力。存储拦截在 manifest 中写 `storage:intercept`，授权时要逐个指定集合。插件注册表不允许拦截。

```json
{
  "hhPlugin": {
    "kind": "extension",
    "entry": "index.js",
    "permissions": ["hooks:listen", "storage:intercept:events"],
    "schemaVersion": 2,
    "exclusive": true
  }
}
```

以上面的声明为例，核对权限后执行 `hh install @example/audit --allow=hooks:listen,storage:intercept:events`。更新要求新增权限时会返回 `approval_required` 和 `requiredPermissions`，其他包继续更新。确认后对指定包执行授权命令，例如 `hh update @example/audit --allow=hooks:listen`。禁止批量授权。`--check` 仅查版本，不能同时授权。旧包的基础权限可能要导入 JavaScript 后才能获知，新增权限会在激活前检查。请只安装可信代码。

`events:read` 可按 ID 读取事件，`channels:invoke` 可调用已连接的渠道工具，`channels:deliver` 可发送消息，`channels:manage` 可发起渠道管理请求，`secrets:manage` 可操作插件自己的凭据。实际操作仍取决于账号授权和宿主服务。

### 监听变化和释放资源

在初始化期间注册 Hook。`api.hooks.on('message', handler)` 监听新增消息，`'conversation'` 监听会话变更记录，`'event'` 监听新入库的事件。回调仅面向当前助手，事务提交后异步执行，不提供持久重放。回调失败不会回滚原事务。需要在事务内拦截读写或删除时，对已授权的集合使用 `api.storage.intercept`，拦截器应保持无副作用。

```js
async function create(api) {
  api.hooks.on('message', async (message) => {
    await recordMessage(message, api.signal);
  });
  api.resources.interval(() => refresh(api.signal), 60000);
  api.resources.listen(bus, 'change', onChange);
  api.resources.defer(() => socket.close());
}
```

示例中的处理函数、事件对象和连接由插件提供。宿主发出取消信号，等待在途调用结束，执行 `stop()`，最后按注册顺序的逆序清理资源。获取资源后应立即登记清理函数。独占长连接或端口需设置 `hhPlugin.exclusive`。升级时先停旧实例，再启动新版，失败时尝试恢复旧实例。切换期间可能短暂中断，返回 `restore_failed` 时需人工检查。

私有数据结构变化时递增 `hhPlugin.schemaVersion`，在 `create` 同级实现 `migrate(value, from, to)`，逐条返回新 JSON 值，并覆盖跨版本升级。私有记录和插件版本在同一事务中提交，停用中的插件也会迁移。迁移失败时回滚，禁止降低数据版本。迁移不能修改宿主数据库表，也应避免产生外部副作用。

### 热安装渠道

声明 `"hhPlugin": { "kind": "channel", "entry": "index.js" }`。导出 `PackageChannel`，包含渠道 manifest、presentation 和返回 `ChannelAdapter` 的 `create(context)`。需要登录时实现 `authorization.begin/status/revoke`，需要订阅时实现 `discover`、`configure` 和 `settings`。通过渠道上下文保存检查点并处理取消信号。工具采用动态发现，每个助手的每个渠道包提供一个连接。

执行 `hh install @example/news --allow=channel:register`，打开**设置 → 连接器 → 添加连接**并选择该来源。安装后仍要完成连接和必要的授权。停用插件会隐藏渠道并释放连接，重新启用或更新时恢复原本已连接的来源。主动断开的连接保持断开。完整渠道与升级示例见 `tests/plugins/npm-lifecycle.integration.test.mjs`。

### 添加桌面设置页

仓库中的 `tests/fixtures/clock` 是一份完整的本地测试包，未发布到 npm。在 `package.json` 的 `hhPlugin.ui` 中声明 `contractVersion: 1`、`entries.desktop`、`files` 和 `contributions`。入口是导出 `mount(element, context)` 的浏览器 JS 模块。每个文件列出相对包内 `ui/` 的 `path` 和内容的十六进制 `sha256`，修改资源后需更新摘要。只允许以 `kind: "page"`、`target: "app.navigation"` 和 `mode: "append"` 新增设置页。界面脚本在桌面 WebView 中运行，也必须可信。

本地测试包安装后，打开 **设置 → 测试时钟**。页面从插件的 `GET /status` 读取时间、账号和助手 ID，可切换本地时区与 UTC，也可手动同步。停用插件会移除页面并撤销旧资源地址。在仓库根目录运行 `node --import ./scripts/dev/distribution.mjs --test tests/plugins/npm-install.integration.test.mjs`，可用临时本机 npm 仓库验证安装和资源读取。

## 验证示例

运行本地开发服务，在插件设置中为测试助手启用 **Debug tools**。使用已认证的客户端请求 `GET /v1/plugins/debug-tools/http/status`，对应的 SDK 调用为 `pluginRequest('debug-tools', 'GET', '/status')`。

刚启动并使用默认提示前缀时，返回值示例如下：

```json
{ "fixture": true, "promptPrefix": "[DEBUG PLUGIN]", "reads": 0, "writes": 0 }
```

读写计数属于当前插件实例，使用后可能变化。第一次修改可以给返回体增加一个字段，重新构建并启动服务，再读取同一接口。看到新字段就能确认宿主已加载修改。

## 为宠物添加正前方姿势

可选字段 `pet.lookForward` 接受主图中从 0 开始的帧号，也接受包内独立 PNG 或 GIF 的路径，例如 `assets/forward.gif`。独立素材与宠物画布同尺寸。指针移到中央时，桌面端显示正视姿势。V1 和 V2 都可以省略该字段，省略时继续播放当前动作。

## 接入消息来源

渠道插件把上游条目转成 `Event`，用渠道上下文发布事件并保存采集位置。同一来源条目应使用稳定的 `request_id`。回执包含 `eventId`，以及 `persisted` 或 `duplicate` 状态。确认事件已持久化后再推进采集位置；结果未知时保留原位置。

Composio 渠道在首次连接时安装 CLI，支持 Windows x64，以及 macOS 和 Linux 的 arm64/x64。

公版通过 Composio 连接 Gmail。例如，调用 `GET /v1/channel-applications?search=gmail` 搜索 Gmail 时，返回的 Gmail 应用中，`pluginId` 为 `composio`，`applicationId` 为 `gmail`。

Windows 安装版与本机 Runtime 配对后，会在首次设置中提供 **Windows 通知**。原生选择器按应用用户模型 ID（AUMID）合并 `shell:AppsFolder` 中的应用、已选应用和已获授权时通知中心可见的来源。用户可以在已注册的应用首次发送通知前选中它。保存非空选择时，若尚未授权，宿主会申请通知访问权限。应用列表保留在本机，只有所选应用的新通知预览会发送到该渠道。

| 参考模块                                    | 适合查看的内容                         |
| ------------------------------------------- | -------------------------------------- |
| `packages/contracts/src/plugin.ts`          | 清单类型与能力名称。                   |
| `packages/plugin-sdk/src/api.ts`            | 工厂、生命周期、渠道上下文与注册契约。 |
| `plugins/extensions/devtools/src/index.ts`  | 简单 HTTP 扩展及其状态返回体。         |
| `plugins/channels/feishu/`                  | 消息、文档与邮件工具及各自的采集任务。 |
| `distributions/public/plugin-packages.json` | 默认插件和宿主授权。                   |

## 从脚本接收事件

在**设置 → 连接器 → 添加连接**中选择 **Webhook**，填写渠道名称，按需更换图标，点击**创建**，然后在详情页点击**复制地址**。每个来源可以独立创建渠道。修改名称和图标不会改变接收地址。持有地址的人都能向该渠道发送事件，请妥善保管。远程发送时请使用发送方能访问的 HTTPS Gateway。

将复制的地址存入 `WEBHOOK_URL`，即可发送任意 JSON 值。**活动记录**按渠道显示名称和图标，优先展示 `title` 和 `text`，缺少这些字段时展示 JSON 预览。打开事件详情即可查看和复制完整 JSON。

```sh
curl --json '{"event_id":"build-184","project":"Atlas","status":"failed"}' "$WEBHOOK_URL"
```

每次 POST 生成一个事件，原始 JSON 会成为事件正文。可选的非空字符串 `event_id` 用于在同一连接内对重试去重。响应包含一条回执，给出 `eventId` 和入库状态 `persisted` 或 `duplicate`。助手按当前事件路由设置异步处理。断开连接即可停止接收。Gateway 地址或端口变化后，需要重新复制地址。

## 连接浏览器扩展

hi harness 提供可选的 Chrome 连接。首次使用时，在 Mac 的「设置 → 连接器 → 浏览器侧聊」点「连接」，再在扩展里选中对应实例。配对成功后，该 Agent 可以使用一个工具 `get_browser_state`。用 `read` 查看当前标签页，用 `read_viewport` 读取屏幕上的文字。保存全文快照时，对 `read` 指定 `includeContent: true`。Chrome 启动 Native Messaging 助手连接目标实例。插件通过宿主会话服务发送消息，侧栏通过 Client SDK 和 Gateway 读取历史。浏览器授权、页面采集和任务回执由插件处理。已配对实例在后台恢复连接。

原生 Runtime 从已安装插件清单读取工具声明。桌面服务启动、退出和打开主聊都能在浏览器连接尚未就绪时完成。

## 语音输入与回答朗读

ASR 和 TTS 模型卡片外及配置内的开关控制同一启用状态。OpenAI 转写支持常用语言提示：默认跟随界面，英文界面使用英文，中文界面使用中英混合，其他界面使用自动识别；也可明确选择语言或自动识别。听写和实时转写均使用该提示。

保留内置扩展的 `openai-asr`、`openai-tts` ID，以兼容已有安装。模型设置支持 OpenAI、豆包语音、阿里云百炼及已有 OpenAI 兼容服务。供应商协议由 Runtime Service 适配，标准 API Key 不进入聊天渲染层。

仅在转写插件已启用、模型设置启用且已保存 Key 时展示语音输入。听写模式在停止后插入最终文字；实时转写模式在录音时持续更新临时文字，停止后替换为最终文字。取消恢复录音前的草稿；发送等待最终转写后走正常聊天提交流程。两种模式均不启动语音对语音问答。每次录音最多五分钟，不作为聊天附件保存。

ASR 设置选择文件模型（OpenAI 为 `gpt-transcribe`），并可配置独立实时模型（`gpt-live-transcribe`）。豆包使用 `seed-asr-realtime-2.0`，百炼使用 `qwen3-asr-flash-realtime`；这两家在两种输入模式下均使用流式识别，听写模式隐藏中间文本。原有音频文件 Agent 工具仅对支持文件转写 API 的 OpenAI 兼容服务开放。

回答朗读独立判断插件和带 Key 的模型设置是否启用。OpenAI 使用 `gpt-realtime-2.1-mini`，豆包使用 `doubao-seed-tts-3.0`，百炼使用 `qwen3-tts-flash-realtime`，OpenAI 音色从列表选择，其他供应商填写匹配的音色 ID。TTS 设置支持使用当前未保存的模型和音色试听，可随时停止；试听不会保存配置或启用模型。模型设置页保持打开期间会复用试听音频，中文试听同时包含一句英文。桌面将长回答分段合成，支持停止生成或播放。OpenAI 生成式语音返回的转录会与原文比对，改写原文时拒绝播放。能加载模型列表或保存供应商预设不代表具有推理权限，仍需实际录音和合成验证。

ASR 插件 HTTP 接口为 `/capabilities`、`/capture/start`、`/capture/push`、`/capture/finish`、`/capture/cancel`；TTS 为 `/capabilities`、`/speech/start`、`/speech/read`、`/speech/cancel`。均沿用已认证账号及 Agent 的传输。PCM 与输出音频分块传输，会话校验调用者、序号和大小，并支持取消与过期清理。即使连接远程 Runtime，录音和播放仍发生在用户设备。禁用插件会取消其会话。

回答朗读音频在 Runtime 进程内缓存最多 12 小时，按调用者、语音连接配置（含凭据）和文本隔离。重复朗读命中未过期缓存时，不再请求语音合成。缓存最多保留 32 条或 64 MiB，满时淘汰最久未使用的音频；插件停止或 Runtime 重启时清空。设置内的音色试听仍使用独立的页面内缓存。

### 在二次开发发行中扩展模型供应商

供应商预设和协议适配器都是插件级扩展入口。内部地址和认证逻辑放在下游插件中，不需要修改桌面 UI，也不将私有集成内容放入本仓库。

通过 `mediaModelForm({ services, ... })` 追加供应商，图片、ASR、TTS 列表使用同一声明。规范化 URL 相同的预设只覆盖当前插件里的名称，不影响其他插件或默认供应商。

```ts
import { mediaModelForm, type MediaService } from '@hi-harness/plugin-sdk/browser';

const services: MediaService[] = [
  { name: 'Example gateway', url: 'https://models.example/v1', kinds: ['image', 'asr', 'tts'] },
];
export const mount = mediaModelForm({
  kind: 'asr',
  services,
  zh: ['语音转写模型', '选择语音供应商和模型。'],
  en: ['Speech transcription model', 'Choose a speech provider and model.'],
});
```

OpenAI 兼容网关可以直接使用默认模型发现和传输。目录接口不同时，在 `registerMediaModelSettings` 第四个参数传入 `{ discoverModels }`；回调接收 `baseUrl`、已解析的 `apiKey`、`kind` 和 `AbortSignal`，返回模型 ID（支持部署别名），或返回 `undefined` 回退到默认发现逻辑。

私有语音协议可通过 `registerSpeechInput` 第三个参数注入 `sampleRate`、`supportsRealtime`、`openTranscription`、`transcribeFile`，通过 `registerSpeechOutput` 第三个参数的 `synthesizeSpeech` 适配 TTS 和设置内试听。适配器接收 `SpeechConnection` 与取消信号，流式实现返回 `TranscriptionStream`，必须响应取消。SDK 继续负责已认证路由、调用者隔离、分块限制和会话清理。图片生成保留在图片插件的 provider handler；Agent 工具也应复用同一套下游适配器。
