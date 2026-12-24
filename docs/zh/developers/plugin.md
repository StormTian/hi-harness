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

安装插件、检查更新或执行更新时，主聊会在命令下方显示加载动画。命令和结果会保留在聊天记录中，后续对话不会自动把它们发给模型。在**设置 → 插件**中操作时，安装或更新按钮会显示加载状态。

**只安装可信的包。** Runtime 从公共 npm 仓库安装，禁用安装脚本。插件及其依赖以 Runtime 的系统权限执行 Node 代码，SDK 授权不提供沙箱隔离。安装入口拒绝文件路径、URL、别名和版本范围。

TypeScript 插件可以用 npm 安装 `@hi-harness/plugin-sdk`，从中导入 `defineExtension`，用 `defineExtension({ ... })` 包住下方示例的默认导出，即可检查清单并获得 `ctx` 的类型提示。渠道插件使用 `defineChannel`。插件 UI 可通过 `import type` 从 `@hi-harness/plugin-sdk/browser` 引入 `PluginUiModule`。纯 JavaScript 插件仍可直接导出同一个对象。

npm 包中包含以下 `package.json` 和编译好的 `index.js`。入口使用包内相对路径，具名导出可通过 `hhPlugin.export` 指定。

**`manifest.version` 必须与 `package.json` 的 `version` 完全一致。** 即使插件在运行时计算版本，npm 加载器也会在激活前检查导出值。版本不符会阻止安装或替换。修改版本后请重新编译入口文件。开发目录如果声明了包版本，导出的清单版本也必须与之相同。

```json
{
  "name": "@example/clock",
  "version": "1.2.3",
  "type": "module",
  "hhPlugin": { "kind": "extension", "entry": "index.js", "runtimeApi": "^1.0.0" }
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

首次省略版本时取最新版本。安装成功后，重启会沿用已安装版本。首次激活失败时，Runtime 会清理本次安装目录。再次安装同一个包会复用已安装版本，并为当前助手启用它。要切换版本，可执行 `hh install @example/clock@1.2.3`，指定目标版本。Runtime 保留配置，等目标版本激活成功后再替换旧版。若对已停用插件切换版本时激活失败，原版本和停用状态都会保留，重启后仍然有效。插件 ID 冲突或插件私有数据结构版本降级时会拒绝切换。

打开**设置 → 插件**，点击标题栏的**安装插件**（加号）安装 npm 包，或点击**试装本地插件**（文件夹）测试本地构建。滚动列表时，这两个入口始终可见。要更新已安装的插件，请点击对应行的**更新**。

如果包需要新增权限，弹窗会列出准确的包名、版本和权限。选择**授权并安装**或**授权并更新**只授权本次显示的版本。取消会保持原状。更新已停用的插件会保留停用状态。

在桌面端修改配置、启用或停用 npm 插件和本地试装时，操作只对选中的实例生效。若其他客户端换装了插件、撤销了权限或重启了 Runtime，请重新打开当前插件再操作。旧实例的草稿无法覆盖新实例的配置。

### 声明 Runtime 兼容范围

`hhPlugin.runtimeApi` 接受 npm SemVer 范围，当前 Runtime 插件 API 版本为 `1.1.0`。根据插件调用的宿主 API 填写。桌面版本、npm SDK 版本和插件自身版本分别维护。旧包省略此字段可沿用已有行为。

从 registry 安装或更新时，Runtime 在下载压缩包前检查版本元数据，并在导入 JavaScript 前复核包内声明。候选版本不兼容时，保留已装版本、配置和启停状态；首次安装则不会注册插件。`hh update --check` 返回 `incompatible_runtime`，附带要求的范围和当前宿主 API 版本。格式无效的范围也会被拒绝。

### 排查安装和更新失败

如果 Runtime 自带的 Node 所在目录没有可用的 npm，Runtime 会按需下载固定版本的 npm 安装工具。通过 SHA-512 校验的安装工具压缩包缓存在当前 Runtime 进程的内存中，并发请求和确认权限后的请求可以复用，每次单独解压。进程退出后缓存失效。此缓存不包含插件包和版本元数据，安装仍需访问 npm 仓库。临时网络故障只做有限次重试，下载失败或校验不符的压缩包不会进入缓存。

在**设置 → 插件**中，根据提示定位失败步骤。

- 查版本或下载失败时，核对包名和版本，检查 Runtime 所在机器能否访问 npm。版本不兼容时，对照提示中的 API 要求和当前版本，选择兼容的插件版本。
- 包无效时，用 `hh plugin validate` 检查入口和清单。发生冲突时，核对插件 ID 和私有数据结构版本。激活或恢复失败时，先检查插件状态和 Runtime 日志，再决定是否重试。
- 如果安装或更新已经确认成功，随后刷新列表失败，成功结果仍然有效。列表未刷新前会暂停变更操作。恢复连接后选择**刷新列表**，只重新读取状态，不会重复提交。如果原请求未收到回执，请先核对已安装的版本和状态。

### 创建带设置页的插件

在工作目录执行以下命令。生成器会新建项目目录，遇到同名目录会停止。示例包含可配置的问候语、中英文设置页和测试，无需安装依赖或连接 Runtime。

```sh
hh plugin create @example/hello-harness
cd hello-harness
npm test
hh plugin validate .
npm pack --ignore-scripts
hh plugin validate example-hello-harness-0.1.0.tgz
```

编辑 `ui/index.js` 后，执行 `npm run build` 更新文件摘要，再重新校验、打包。可以用下文的桌面试装流程检查压缩包。

### 发布前校验插件

在存放编译产物的机器上执行 `hh plugin validate [目录或文件.tgz]`，省略路径时检查当前目录。在已构建的公版仓中可以用时钟示例验证。

```sh
pnpm hh plugin validate ./tests/fixtures/clock
npm pack ./tests/fixtures/clock --ignore-scripts
pnpm hh plugin validate ./example-clock-1.2.3.tgz
```

命令在本地离线运行，无需启动 Runtime 或设置 `HH_URL`、`HH_API_TOKEN`。校验过程只读取文件，不导入插件、不安装依赖，也不执行包脚本。检查项包括包名与版本、Runtime API 兼容范围、入口与导出、权限声明、相对路径引用，以及 UI 文件路径和 SHA-256 摘要。对于直接声明的清单，包括用 `defineExtension`、`defineChannel` 包装的对象，还会核对插件类型、契约版本、插件版本和申请的能力。

成功时输出 JSON。请查看 `warnings`，对动态计算的导入和定义再做本地试装。失败时输出原因并返回非零退出码。目录校验会检查 `files` 规则。发布前再检查一次实际的压缩包，以发现忽略规则或打包步骤漏掉的文件。压缩包使用 `package/` 下的普通文件，最多 4096 个条目，单文件上限 8 MiB，总计上限 64 MiB。

**SDK 依赖边界。** 公开接口从 `@hi-harness/plugin-sdk` 和 `@hi-harness/plugin-sdk/browser` 引入，`PluginManifest`、`JsonValue` 等类型也由 SDK 导出。发布的 JavaScript 直接引用的包应声明为运行时依赖。校验器会拒绝 `@hi-harness/contracts` 等内部包、旧的 `@hh/` 引用、宿主专用的 SDK 导出和本地路径依赖。检查覆盖 npm 别名、通过 SDK 命名空间静态访问的成员，以及运行时依赖中的相对和绝对路径。可以使用普通 npm 依赖。静态校验无法验证第三方代码，也不能保证插件一定能激活。

对于 CommonJS 的相对路径引用，例如 `require('./helper')`，校验器和开发启动器依次查找原文件、`helper.js` 和 `helper.json`。ES 模块的 `import` 仍需指定准确的文件路径。

### 用本地目录或压缩包试装

**在桌面应用里试装。** 打开 **设置 → 插件 → 试装本地插件**，选择构建目录或 npm `.tgz`。点击 **检查文件** 会把内容发送到当前连接的 Runtime，检查阶段不会执行插件。目录模式只发送 `package.json`、入口脚本和声明的 UI 文件。有相对导入时先把入口打成单文件，或选择打好的压缩包。压缩包会整包发送。上传和解包后均限制为 8 MiB、512 个文件。试装不会安装依赖或运行安装脚本。

核对目标 Runtime、包信息和权限后，勾选信任并点击 **开始试装**。已有同 ID 插件时会拒绝覆盖。点击 **结束试装** 或重启 Runtime 会清除试装配置、私有记录和凭据。停用后重新启用同一次试装会保留这些数据。结束渠道试装时，Runtime 会等待在途写入完成并释放内存中的状态。再次试装会从空数据开始。插件仍可访问宿主和外部服务，请使用测试账号。

**从开发环境启动。**

在公版仓根目录执行以下命令，可用仓内的时钟插件直接试装，无需先发布到 npm。

```sh
pnpm runtime:dev --local-plugin ./tests/fixtures/clock

# 退出上一个 Runtime，再验证实际打包的内容。
npm pack ./tests/fixtures/clock
pnpm runtime:dev --local-plugin ./example-clock-1.2.3.tgz
```

桌面联调时，macOS 用 `pnpm dev --local-plugin <路径>`，Windows 用 `pnpm desktop:windows:dev --local-plugin <路径>` 启动本机托管的 Runtime。在**设置 → 插件**启用“测试时钟”，再打开它提供的设置页。可重复传参加载多个不同 ID 的插件。

目录试装时，`pnpm dev` 在核对已有 Runtime 的过程中**不会在启动器中执行插件代码**。只有通过 `--local-plugin` 加载的试装插件 ID 集合与本次请求完全一致，且每个插件的来源指纹都相同，才能复用该 Runtime。此次省略该参数时，请先停止之前带参数启动的 Runtime。通过桌面设置启动的试装独立于启动参数。指纹涵盖目录真实路径、`package.json` 元数据、编译后的入口文件、逐层引用的相对路径模块和已声明的 UI 文件内容。已正式安装的同 ID npm 插件不能替代试装插件。来源不同、导入路径或清单需要动态计算而无法核对，或试装 `.tgz` 时，请先停止已有 Runtime，再带上全部所需的 `--local-plugin` 参数重启。

目录模式读取编译好的 JavaScript 入口，按工作目录中的 UI 文件计算摘要。`.tgz` 模式会将依赖安装到临时目录，禁用依赖安装脚本，并校验压缩包内声明的 UI 摘要。压缩包试装使用包声明的权限，仅加载可信插件。正式安装仍用 `hh install` 加 registry 包名。

试装的配置、启停状态、`ctx.storage` 私有记录和 `ctx.secrets` 凭据按助手隔离，保存在内存中。试装的 npm 渠道使用独立的连接、检查点和同步状态。同一次运行中停用再启用会保留试装记录。Runtime 重启会清空试装数据，开发模式自动重启也一样。去掉试装参数后重启，即使两个插件 ID 相同，正式版仍沿用原版本、配置、启停状态、记录和凭据。

**注意真实副作用。** 试装代码拥有 Runtime 进程的系统权限。共享存储钩子、向宿主发布事件、直接写文件和调用外部服务仍可能影响真实数据。测试这些操作时请使用独立的开发数据目录和测试账号。

### 检查和更新插件

在终端或主聊中直接输入以下命令。Runtime 产物目录使用 `./hh`，Windows 使用 `hh.cmd`，已编译的源码仓使用 `pnpm hh`。

- `hh update --check` 只检查版本，不下载或启用新代码。
- `hh update` 检查当前助手已安装的全部 npm 插件，发现新版就热更新。
- `hh update @example/clock` 只更新指定的已安装包。加上 `--check` 可先查看可用更新。

已安装 npm 插件时，具有管理权限的桌面会话在首次打开 **设置 → 插件** 后检查更新。之后每 24 小时再检查一次，关闭设置面板后仍会检查。设置页会提示可用版本，安装需手动确认。随时可用 `hh update --check` 主动查询。只读检查会合并同一包的在途请求，最多并发查询 4 个包。等待查询期间仍可撤权或停用插件，已换装实例的结果会被丢弃。

`hh update` 查询版本、下载插件时，仍可在其他客户端撤权、停用插件或保存配置。若切换前目标安装实例或其设置发生变化，Runtime 会丢弃本次准备的新版本。请核对当前状态后再重试。

更新命令查询 npm 的 `latest` 标签。更新会跳过内置插件，按语义化版本比较，只升级到更高版本。最初指定精确版本安装的插件也会参与更新，可能跨主版本。建议先用 `--check` 核对新版。插件配置和启停状态会保留，检查或激活失败时继续使用原版本，其他插件继续更新。重启后沿用更新成功的版本。

命令行按包输出 JSON 数组。`current` 表示无需更新，`available` 表示检查到新版，`updated` 表示已更新。出现 `failed` 时退出码为 1。

### 查看详情、启停与回退

使用 `hh plugin list` 列出当前助手的插件，再按清单 ID 执行 `hh plugin info hello-harness`、`hh plugin disable hello-harness` 或 `hh plugin enable hello-harness`。这些命令需要连接 Runtime，输出会省略插件配置值。

- 在 **设置 → 插件 → 详情** 查看来源、包名、版本、作者与 Runtime API 兼容范围，以及相比上一版本的权限变化。作者和兼容范围取决于包内声明。最近一次激活耗时和最近 20 条事件只保存在内存中。诊断事件包含通知钩子和资源回调的失败记录，仅展示宿主生成的事件和错误码，省略异常原文和命令输出。
- 对已安装的 npm 插件点击 **撤销** 会收回对应权限并停用插件，重启后仍保持停用。点击 **重新授权** 确认全部必需权限后才能再次运行。直接启用无法恢复权限。重新授权只恢复所选安装实例被撤销的权限并启用它，不会下载或切换版本。一次确认可覆盖全部被撤销的权限，包括仅在 JavaScript 清单中声明的基础能力。`hhPlugin.permissions` 的上限仍为 32 项。
- 点击 **回退** 会从 registry 重新下载指定版本。历史记录最多保留当前助手曾成功安装的其他 10 个版本。按提示重新核对所需权限。切换成功后沿用当前配置和启停状态，不恢复旧数据快照。目标包不可用、Runtime 不兼容或需要降低数据结构版本时会保留当前版本。

### 卸载与清理本地数据

在终端或主聊中执行 `hh uninstall <target> [--id|--package] [--purge]`。目标可以是插件 ID 或不带版本号的 npm 包名。如果同时匹配两个不同的插件，Runtime 会拒绝执行，两个插件都不会被卸载。内置插件不可卸载。

| 命令                                      | 效果                                                |
| ----------------------------------------- | --------------------------------------------------- |
| `hh uninstall @example/clock --package`   | 按 npm 包名卸载，保留私有数据。                     |
| `hh uninstall example-clock --id`         | 按清单中的插件 ID 卸载，保留私有数据。              |
| `hh uninstall example-clock --id --purge` | 按插件 ID 卸载，并永久删除 Runtime 管理的私有数据。 |

在**设置 → 插件**中选择**卸载**时，桌面端会绑定所选的安装实例。若 Runtime 重启、其他客户端换装了插件或再次撤销权限，旧确认会失效。请核对刷新后的详情再操作。删除数据的选项默认不勾选。桌面端和主聊会确认数据是否已清理。命令行回执的 `data` 字段用 `retained` 表示保留，用 `purged` 表示已清理。

**默认卸载**会停止插件，移除注册信息、配置和授权。Runtime 会保留私有记录及其结构版本、插件凭据和本地渠道的连接、检查点及同步状态。只有同一账号的同一助手重新安装包名、清单 ID 和类型均相同的插件，才能复用这些数据。需要确认的权限要重新授权。数据结构升级时需要迁移，禁止降级。

**清理数据**时，在卸载命令中加 `--purge`，或在确认卸载前勾选**同时永久删除此插件的本地数据**。这也会删除本地渠道的 Webhook 密钥、检查点和同步分组，包括读取钩子隐藏的分组。删除钩子仍会执行。共享事件历史、插件自行写入的文件和外部服务中的数据会保留。远端授权需另行撤销。旧版共享存储中仅用单向哈希标识的凭据可能仍留在磁盘上，插件将无法再读取这些凭据。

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

### 在连接器页面配置渠道

只需 `create` 的渠道继续沿用原流程。使用 SDK 0.2.0 和 Runtime API `^1.1.0` 时，渠道可以改用 `setup({ config, signal, secrets, http })`。每个助手启用插件时调用一次，返回 `{ create, authorization? }`。注册资源跟随 setup 的取消信号，单次连接跟随适配器的取消信号。

- 在 `hhPlugin.permissions` 保留 `channel:register`。需要 `http:register` 或 `secrets:manage` 时，同时在该数组和 `manifest.capabilities` 里声明所用权限。
- 在 setup 中注册插件 HTTP 路由，在 POST 处理器中校验输入。用 `secrets.read/write/delete` 管理凭据。恢复连接时可以在启用过程中读取已存凭据，写入和删除要等插件启用完成。界面只读取非敏感配置和授权状态。
- 设置 `presentation.setupBeforeConnect: true`，让用户在授权前先进入详情。通过 `hhPlugin.ui.contributions` 向自己的 manifest ID 追加标签页。负数排序可以把该页放到「详情」前面。插件 ID 为 `news` 时可使用以下声明。

```json
{
  "id": "access",
  "kind": "slot",
  "target": "connections.detail.news",
  "mode": "append",
  "label": "Access",
  "labels": { "zh-CN": "访问权限" },
  "order": -1
}
```

按下节说明声明桌面入口和文件摘要。入口的 `mount(element, context)` 返回含 `unmount()` 的对象。标签页用 `context.client.request('GET', '/profile')` 和 `context.client.request('POST', '/profile', changes)` 读取和保存配置。连接后仍可从同一处管理。连接和断开由宿主触发，插件实现 `authorization.revoke` 清除本地授权。需要轮询诊断时，声明 `syncGroups`，用适配器上下文的 `reportSyncStatus(status, 'poll')` 报告进度。

启用 `setupBeforeConnect` 后，把表单放在插件的第一个标签页，在 `mount` 返回的对象中提供异步方法 `beforeSubmit()`。用户切换到**详情**时，桌面端会保留这份表单。用户点击**连接**时，桌面端会等这个方法完成后再开始授权。插件在方法内校验并保存表单。若校验或保存失败，请用 `context.showFeedback` 显示错误并抛出异常，表单会保持打开，供用户修改。未实现该方法的插件仍可单独保存配置。

### 添加桌面设置页

仓库中的 `tests/fixtures/clock` 是一份完整的本地测试包，未发布到 npm。在 `package.json` 的 `hhPlugin.ui` 中声明 `contractVersion: 1`、`entries.desktop`、`files` 和 `contributions`。入口是导出 `mount(element, context)` 的浏览器 JS 模块。每个文件列出相对包内 `ui/` 的 `path` 和内容的十六进制 `sha256`，修改资源后需更新摘要。新增独立设置页时，以 `kind: "page"`、`target: "app.navigation"` 和 `mode: "append"` 声明。界面脚本在桌面 WebView 中运行，也必须可信。

本地测试包安装后，打开 **设置 → 测试时钟**。页面从插件的 `GET /status` 读取时间、账号和助手 ID，可切换本地时区与 UTC，也可手动同步。停用插件会移除页面并撤销旧资源地址。在仓库根目录运行 `node --import ./scripts/dev/distribution.mjs --test tests/plugins/npm-install.integration.test.mjs`，可用临时本机 npm 仓库验证安装和资源读取。

## 验证示例

运行本地开发服务，在插件设置中为测试助手启用 **Debug tools**。使用已认证的客户端请求 `GET /v1/plugins/debug-tools/http/status`，对应的 SDK 调用为 `pluginRequest('debug-tools', 'GET', '/status')`。

刚启动并使用默认提示前缀时，返回值示例如下：

```json
{ "fixture": true, "promptPrefix": "[DEBUG PLUGIN]", "reads": 0, "writes": 0 }
```

读写计数属于当前插件实例，使用后可能变化。第一次修改可以给返回体增加一个字段，重新构建并启动服务，再读取同一接口。看到新字段就能确认宿主已加载修改。

## 制作桌面主题

在**设置 → 外观**点击 **设计主题**，在主会话草稿中补充风格描述，可附参考图，然后发送。例如「做一个安静的茶园主题，聊天气泡用灰绿色，深色模式像傍晚的茶园」。也可以直接在主会话提出制作 HH 主题的需求。想改造已有主题时，先导出主题，再把副本作为附件发送。

内置技能 `hh-theme-builder` 会生成纯配色的 JSON 文件，或包含 `theme.json` 和 `assets/` 本地图片的 ZIP 文件。在外观页点击**导入**即可应用。改造已有主题时请使用新的主题 ID。想切回原来的主题，重新选中它即可。

也可以在主会话说「直接帮我导入并应用」「只安装，先不切换」「列出主题」或「切换到官方默认」。可以指定名称删除自定义主题，也可以说「删除这个主题」，删除当前自定义主题并恢复官方默认。内置主题无法删除。本机 Runtime 会保存当前选择，桌面端关闭时也可以切换，下次打开时生效。配色、壁纸和装饰设置按本机账号和主题分别保存。卸载自定义主题会清除它的个性化设置，保留原始导入文件。

## 为宠物添加正前方姿势

可选字段 `pet.lookForward` 接受主图中从 0 开始的帧号，也接受包内独立 PNG 或 GIF 的路径，例如 `assets/forward.gif`。独立素材与宠物画布同尺寸。指针移到中央时，桌面端显示正视姿势。V1 和 V2 都可以省略该字段，省略时继续播放当前动作。

## 接入消息来源

渠道插件把上游条目转成 `Event`，用渠道上下文发布事件并保存采集位置。同一来源条目应使用稳定的 `request_id`。回执包含 `eventId`，以及 `persisted` 或 `duplicate` 状态。确认事件已持久化后再推进采集位置；结果未知时保留原位置。

如果内置渠道需要先配置再连接，可设置 `presentation.setupBeforeConnect`，创建带名称的未连接记录。实现 `managementHttp.resetsConnection`，让宿主串行处理管理请求，并识别会重置会话的保存和清除操作。处理这些操作时，先等待 `control.disconnect()` 完成，再修改凭据，通过 `control.connect()` 让宿主重新连接。长连接意外中断时调用 `context.reportDisconnected?.()`。示例见 `plugins/channels/mcp/src/deployment.ts`。

Composio 渠道在首次连接时安装 CLI，支持 Windows x64，以及 macOS 和 Linux 的 arm64/x64。

公版通过 Composio 连接 Gmail。例如，调用 `GET /v1/channel-applications?search=gmail` 搜索 Gmail 时，返回的 Gmail 应用中，`pluginId` 为 `composio`，`applicationId` 为 `gmail`。

要在远程图标加载前展示应用，可请求 `GET /v1/channel-applications?logos=deferred&search=gmail`。插件可返回已缓存的 `presentation.logo` 和由 64 位小写十六进制字符组成的 `logoKey`。图标缺失或无法显示时，客户端用该标识请求 `GET /v1/channel-applications/{pluginId}/logos/{key}`。插件的可选方法 `applicationLogo(context, key)` 提供应答中的 `logo` 字段，值为图片数据 URL，不可用时为空字符串。省略 `logos` 时沿用原有行为。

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
