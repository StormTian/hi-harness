# @hi-harness/fs

`resolveWorkspaceFile` 供桌面宿主定位已授权根目录内的普通文件。调用方负责按身份与会话选根；定位和有界读取共用对子路径、链接及文件类型的检查。

Windows 诊断临时目录在创建时仅授予当前用户访问权。流式诊断读取会核对目录项与已打开文件的标识。CLI 经验证后发布到版本目录，Windows 短暂占用程序文件时会等待句柄释放。

`createPrivateTempDirectory` 创建临时目录，由调用方在使用完成后删除。Windows 在创建目录时设置只授予当前用户的可继承 DACL。Unix 使用系统临时目录中的私有子目录。

publishPrivateTextSnapshot 按文件加跨进程锁，支持字符串和分块内容。旧版本匹配时使用同一文件句柄按块追加并同步。短写或同步报错会回退到追加前的长度。旧版本失效时在同目录暂存并原子替换完整快照。

`readOptionalTextFilePrefix` 对可信绝对路径做有界、非阻塞打开，仅接受普通文件并返回完整行组成的 UTF-8 前缀；不存在或不是普通文件返回 null。供设置页读取技能头部，不加载完整文件。

`localFileRevision` 使用文件标识和纳秒级修改时间比较本地原子发布，不读取文件内容；路径不存在返回 null。

本地存储清理凭据统一使用重启稳定的 inode（`ino:<inode>`）和捕获时间（`capturedAt`）核验身份，同时兼容旧版 `<dev>:<ino>` 与 `v2:<dev>:<ino>:<birthtimeNs>` 凭据；暂存前后都会核对同挂载点、inode 匹配及目标创建时间不晚于 `capturedAt`，校验失败或路径越界时保留原文件。

产品文件 IO 边界，不承担数据库事务。实现包括异步/同步 UTF-8 读取、可选配置读取、受信包资源读取、目录/文件准备和私密文件写入。同步读取仅用于要求同步注册的原生插件加载器。

`syncDirectoryCopies` 按真实父目录和目标名称持有跨进程锁，直到后台复制和清单发布完成。同一目标的路径别名共用一把锁，必需技能就位后调用方仍可先继续。

streamLogWindow 冻结当前日志和编号归档的末尾，通过时间戳采样定位起止位置，按原始字节分块输出选区，保留跨分片续行和原始换行。readLogWindow 提供有字节上限的文本与逐行回调。两者只打开可信路径上的普通文件。

readLocalConfigText 检查普通文件、UTF-8 和读取上限（默认 1 MiB）；optional 仅允许文件不存在。prepareFilePath 为可信绝对文件路径准备父目录，prepareLocalDatabaseFile 校验本地数据库普通文件并拒绝符号链接；prepareAgentWorkspace 由上层 Context 调用，创建并检查受信 PA Runtime Service 工作空间，不修改原生 Runtime 目录。readPackageText 仅接收宿主构造的 file URL。

`copyPrivateFile` 按块读取源文件，并在目标目录以私有权限原子替换目标文件。历史导入迁移用它保留原始字节。

所有路径来自可信宿主配置，不直接接受模型或 HTTP 任意路径。0700/0600 是创建/私密写入约束，不是 OS 沙箱。FileStore 的通用 writeAtomic/withLock、跨介质一致性仍为草案；SQLite 内部 IO 归 Storage 驱动。

`writeDirectorySnapshot` 按真实父目录和目标名称取得跨进程锁，在私有暂存目录完成复制后复用 `installPrivateDirectory` 发布，避免同一技能目录并发删除/复制造成 EEXIST。复制期间保留旧目录，复制失败不覆盖旧技能；发布使用重命名和回滚，仍存在两次重命名之间的短暂路径空档，不保证未持锁读者的连续读取。仅等待锁，不重试复制或发布；不同目标独立同步，源符号链接仍不复制。相关回归见[installed-skill-access.unit.test.mjs](../skills/tests/installed-skill-access.unit.test.mjs)。

updatePrivateTextFile 用于私密文件的同步变换：跨进程加锁后读取最新内容，再使用既有私密原子写替换文件；仅获取锁时等待，写入结果未知时不重放变换。更新目录设为 0700，文件为 0600，拒绝对符号链接更新；进程崩溃遗留的锁按 proper-lockfile 的过期机制恢复。该方法不实现草案 FileStore 的全部能力。

公开入口见 api.ts/index.ts。相关回归见[file-credentials.integration.test.mjs](../../tests/accounts/file-credentials.integration.test.mjs)。

readPackageAsset 接收可信包根目录和已经匹配 manifest 白名单的相对路径，检查普通文件、真实路径 containment 和 8 MiB 单文件上限，返回二进制。SHA-256 校验由 plugin-sdk 负责；不允许用它实现任意 HTTP 文件读取。

replacePrivateDirectory 将已校验的文件写入私密暂存目录，完成后发布目录快照。

`publishPrivateEntries` 在同一根目录下暂存一批新增或更新的目录及清单，只替换或移除本批涉及的顶层条目。发布前回调可以返回撤销操作；后续发布失败时，先撤销回调已保存的变更，再恢复旧目录和清单。任一恢复步骤失败都会保留暂存目录，并一起报告发布和恢复错误。调用方串行化写入；多次重命名期间无锁读者可能短暂读到部分结果。

`isVisibleDirectoryName` 校验快照中的子目录名，允许中文、空格等字符，拒绝全空白、以点开头、含目录分隔符或控制字符的名称。`writeDirectorySnapshot` 使用该校验并按原名复制目录。

isLocalExecutableFile 检查受信绝对路径指向可执行的普通文件，允许本地 CLI 安装常用的符号链接；缺失或不可执行时返回 false。 可解析该可执行文件的实际路径并检查同包普通文件。CLI 启动检查通过 `withPrivateTempDirectory` 隔离临时状态并在退出后清理。

受信任的桌面安装通过 `installPrivateDirectory` 在目标旁准备私有暂存目录，准备成功后才发布；替换已有安装时先保留旧目录，发布失败恢复旧目录。`copyInstallPayload` 将受信安装包复制到私有暂存目录，保留可执行位和包内相对符号链接。下载进度使用 `localFileSize` 读取受信临时文件大小，下载文件使用 `hashLocalFile` 计算摘要，子进程通过 `openPrivateAppendFile` 写应用私有日志。

`archivePrivateFiles` 在调用方持有资源锁时，将已有私密普通文件移入新建归档目录，不覆盖旧归档；中途失败保留已移动证据，不自动删除或重放。`assertExistingPrivateFile` 用于恢复前检查已有账本，拒绝缺失、链接及非私密文件，不隐式创建账本。

listRegularFiles 仅列出可信目录的直接普通文件名，跳过符号链接，供桌面筛选自身系统崩溃报告。

`readPackageAsset` 读取白名单中的包资源，限制文件大小并拒绝逃逸和资源路径中的符号链接；包根本身允许 pnpm 安装链接。Pet 与界面资源共用此文件边界。

`updatePrivateBytesFile` 复用私密文件的跨进程锁和原子替换，供应用保存有大小上限的二进制记录。更新回调返回 undefined 时跳过写入。与之配套的 `readPrivateBytesFile` 读取有界的普通文件并返回同一文件句柄的版本信息，同时拒绝符号链接。

`readWorkspaceText(root, relativePath)` 仅用于宿主已授权的工作材料：root 必须由宿主选择；相对路径拒绝越界、符号链接和目录，以非阻塞、只读方式打开普通文件，检查 UTF-8 和 1 MiB 上限。`WorkspaceReadError` 区分非法路径、缺失、超限和非 UTF-8；它不实现 OS 沙箱、事务或文件写入。调用方仍须核对工作空间及 Goal 归属。
projectDirectory 是显式授权的本机项目操作入口：校验绝对路径和目录，可在选定父目录下创建单个 0700 空目录，拒绝覆盖、路径穿越或隐式 Git 初始化。仅供已认证的项目创建/更新流程使用，是上述可信配置路径规则的局部增补；不提供任意文件读取、写入或递归删除。

`readWorkspaceBytes(root, relativePath, limit)` 为产物预览提供受宿主目录约束的二进制读取，沿用 workspace 的路径、符号链接和普通文件校验。limit 由宿主确定；readWorkspaceText 复用同一读取并验证 UTF-8，保留 1 MiB 上限。

`createPrivateFile` 在宿主提供的私密目录中排他创建 0600 文件，供诊断证据和 ZIP 分块写入。`readLocalFileChunks` 冻结可信普通文件的初始末尾，拒绝符号链接，按块读取并在提前结束时关闭；诊断压缩和上传共用。`hashLocalFile` 同时支持 COS 签名需要的 MD5。

旧版原生技能目录迁移仅清理已登记的过期副本，保留未登记的目录。
