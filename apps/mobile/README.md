# @hi-harness/mobile

Native iOS and Android client for hi harness built with React Native and Expo (Custom Development Build / CNG).

## Architecture

- **Shared packages**: Consumes `@hi-harness/contracts`, `@hi-harness/client-sdk`, and platform-agnostic tokens from `@hi-harness/design-tokens`.
- **UI system (`src/ui/`)**: Token-driven React Native primitives aligned with the mobile high-fidelity designs, using `@gorhom/bottom-sheet` as the single bottom-sheet engine.
- **UI Workbench (`src/workbench/`)**: Built-in development catalog to inspect primitives and domain components in light/dark mode and English/Simplified Chinese.
- **CI isolation**: Root `pnpm check` verifies workspace boundaries, formatting, and TypeScript without requiring Xcode or the Android SDK. Mobile bundling and unit checks run via `pnpm mobile:check`.

Markdown definitions belong to one reply. Link labels retain nested inline formatting. Escaped pipes in table code spans display as literal pipes. Nested lists, quotes and tables use the same reference links, and loose task lists render each checkbox once. Ordered tasks retain their numbers. Inline code preserves its spacing without adding spaces around the text. Local Windows file URLs match the drive paths of conversation artifacts.

## Commands

```sh
pnpm mobile:check          # TypeScript + unit tests + headless iOS/Android Metro bundle check
pnpm mobile:start          # Start Expo dev server
pnpm --filter @hi-harness/mobile ios
pnpm --filter @hi-harness/mobile android
```

## Pairing / 配对

Runtime issues one-use invitations from Settings → Multi-device. Hub and Direct E2EE share the same encrypted connection and device grant. The mobile adapter supplies native TLS, cryptography and file access.

Scan, select a QR image, paste or open a `hhpair://` link. Hub and Direct E2EE also support HTTPS links with a `#/pair?d=…` fragment. Hub requires a relay, Direct uses HTTPS and verifies the pin when supplied. Original native Direct TLS tickets retain their separate CA or pin checks. Rebuild the native client to update OS link registration.

在「设置 → 多端连接」中生成一次性邀请。Hub 和加密直连共用 Runtime 的设备授权和加密通道。移动端适配器负责原生 TLS、密钥操作和文件读写。

扫码、相册、粘贴和深链均使用 `hhpair://`。Hub 和自部署直连也支持带 `#/pair?d=…` 片段的 HTTPS 链接。Hub 使用中继，直连使用 HTTPS，邀请带公钥指纹时必须校验。原生 Direct TLS 仍独立校验 CA 或公钥指纹。需重新构建原生客户端以更新系统链接注册。

### Sign-in and saved connections / 登录与已保存的连接

Scan a Direct or Hub invitation to sign in without a password. In the portrait viewfinder, swipe up to zoom in, swipe down to zoom out, and double-tap to reset. On iOS the scanner prefers the rear standard wide camera when available. Photos and Paste link use the same invitation. Manual Direct sign-in requires a Runtime that supports an HTTPS address, account and password. A failed connection or expired session offers a new scan. Back or Cancel returns to sign-in and stops retries while retaining saved entries.

The service name comes from the invitation. Only the authenticated Runtime and account IDs determine the account. Pairing Direct and Hub independently keeps two selectable grants with one agent selection, chat history and cache. The selected sign-in uses only its saved address, including on retry and reconnect. If the connection fails, tap **Switch to Hub** or **Switch to Direct** to use another saved sign-in for the same Runtime and account. Advertised routes never create a sign-in or switch methods automatically.

The chat title and current saved sign-in show the Runtime sync connection. Green means online, amber means connecting or reconnecting, and solid gray means disconnected. A hollow circle marks an inactive sign-in whose connection is not being checked.

If iOS reports an untrusted issuer for your own automatic Direct certificate, follow the [iPhone root verification and installation steps](../../docs/developers/source-dev.md#trust-an-automatic-direct-certificate-on-iphone). Never trust a mismatched fingerprint.

On iOS, swipe right from the left edge of the chat to open the drawer. Back from Settings returns to the previous screen. Scroll wide tables and code horizontally within each block. A file link opens a matching conversation artifact or offers to copy the path on the host.

In the iOS and Android image preview, double-tap or pinch to zoom. The toolbar saves the original, attaches it to the draft or opens Markup. In Markup, draw with one finger and pan or zoom with two. Undo, clear or save a copy to the photo library. The checkmark attaches a new still image without sending it. The original stays unchanged. Android 9 and earlier request storage access when saving.

Tap the microphone to switch to voice input. Hold to talk and follow the audio level, timer and live transcript above the composer. Release to insert text at the cursor or replace the selection. Slide up and release to cancel just this recording. You can dictate more or send the draft yourself. Voice input stays selected after sending. Tap the draft or keyboard icon to type again. Model, permission and attachment controls remain available between recordings.

iOS tries on-device recognition first. By default, audio may be sent to Apple if the app language is unavailable locally. Turn off **Allow Apple online recognition** in Settings → General to keep audio on this device. In that mode, dictation needs a supported language installed on this iPhone.

Android uses the system speech service. Live text and audio levels depend on the installed service. Holding through a pause keeps completed phrases, but restarting recognition can miss speech between phrases. By default, the service may send audio to its provider. Turn off **Allow online speech recognition** in Settings → General to require on-device recognition (Android 12 or later with a compatible service and language). If no suitable service is available, use the keyboard.

Filter side chats by project. Expand folders to see their subfolders and chats across Harnesses. Each chat shows its Harness and status. Use the folder menu to add a subfolder, rename, move or delete the folder. Deleting a folder moves its contents up one level. Restoring an archived chat keeps its folder. Tap + to choose a project, Harness and model. The first send creates the thread. Repository filters only affect the list. To use another Harness, start a new side chat from the title menu.

Tap the account in the drawer footer or go to Settings → Accounts & connections to choose a saved sign-in. The checkmark identifies the active method. Go to Settings → General to switch assistants. Sign out to end the current login and keep its entry. On either the sign-in screen or the account screen, swipe left on one method and tap Delete, then confirm to remove only that local entry and credential. Other methods and remote data remain intact. The last credential's removal clears that account's local drafts and cache.

直连和 Hub 均可扫码免密登录。竖屏取景时上滑放大，下滑缩小，双击重置。iOS 优先使用可用的后置标准主摄。也可以从相册识别二维码或粘贴配对链接。手动直连适用于支持 HTTPS 地址、账号和密码登录的 Runtime。连接失败或授权过期后可以直接重扫。返回或取消会停止重试并回到登录首页，保留已保存的登录。

服务名来自配对邀请，仅用于展示。手机按服务端验证的 Runtime ID 和账号 ID 识别账号。分别配对的直连和 Hub 各自保留授权，可随时切换，共用助手选择、聊天历史和缓存。重试和重连都只使用所选登录方式的已保存地址。连接失败时，如果同一 Runtime 的同一账号还保存了另一种登录凭据，可点「切换到 Hub」或「切换到直连」。自动发现的地址不会新增登录选项，也不会触发自动切换。

聊天标题和已保存登录列表中的当前方式会显示 Runtime 同步连接状态。绿色表示在线，黄色表示连接中或重连中，灰色实心表示已断开。空心圆表示未使用该登录方式，未检测连接。

如果 iOS 提示不信任证书签发者，且自己的 Runtime 使用自动自签，请按[开发指南](../../docs/zh/developers/source-dev.md)中的「iPhone 首次信任 Direct 自签证书」核对指纹并安装。指纹不一致时请停止。

在 iOS 聊天页从左缘右滑打开侧边栏。从设置返回会回到原页面。宽表和代码可在块内横滑。文件链接可预览匹配的会话产物，其他主机文件可复制路径。

在 iOS 和 Android 全屏图片预览中，双击或双指缩放。底栏可保存原图、引用到草稿或进入标记。标记时单指绘制，双指移动或缩放。可撤销、清空或将副本存到相册。点对勾将标记后的静态图加入草稿，原图不变，消息仍需手动发送。Android 9 及更早版本保存时会申请存储权限。

点麦克风切到语音输入，按住说话时可在输入框上方查看音量、时长和实时文字。松手将文字插入光标位置或替换选区，上滑松手只取消本次听写。可以继续按住补充，也可以手动发送。发送后仍保持语音模式，点草稿或键盘图标可切回打字。未录音时仍可切换模型、权限或添加附件。

iOS 优先在本机识别。应用当前语言无法在本机识别时，默认允许将音频发送给 Apple 在线识别。在「设置 → 通用」关闭「允许 Apple 在线识别」后，听写音频只在本机处理，需要本机支持并已下载相应语言。

Android 使用系统语音服务，实时文字和音量反馈取决于服务支持。按住说话时会保留已完成的句子，服务在句间重启时可能漏掉短暂的语音。默认允许系统语音服务将音频发送给服务提供方。在「设置 → 通用」关闭「允许在线语音识别」后，仅使用本机识别，需要 Android 12 或更高版本、兼容的语音服务和已安装的对应语言。没有可用服务时可继续使用键盘输入。

旁聊可按项目筛选。展开文件夹可查看子文件夹和不同 Harness 的旁聊，每行显示执行器和状态。点文件夹的「…」可新建子文件夹、重命名、移动或删除文件夹。删除文件夹会将其中的内容移到上一级，恢复归档旁聊会保留文件夹归属。点「＋」选择项目、Harness 和模型，首次发送时创建会话。仓库筛选仅影响列表。要改用其他 Harness，请从标题菜单新建旁聊。

点侧边栏底部的账号，或从「设置 → 账号与连接」选择已保存的登录方式。对勾表示当前方式。切换助手请前往「设置 → 通用」。退出当前登录会保留该条记录。要移除某一种方式，可在登录首页或账号页左滑对应行，点「删除」并确认。只删除该方式的本机记录和凭据，保留其他登录和远端数据。清除该账号最后一份凭据时，同时清除其本机草稿和缓存。
