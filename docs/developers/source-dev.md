# Run from source

Start the desktop development stack on macOS or run the service on its own.

## Install dependencies

Use Node.js 22.19 or later and pnpm 10.32.1. On macOS, install the Xcode Command Line Tools. Run the following command from the repository root.

```sh
pnpm install --frozen-lockfile
```

## Start a development process

On macOS, start the runtime and desktop app together:

```sh
pnpm dev
```

On macOS, the desktop reloads the main or setup page if its WebKit process stops. If the reload fails or the process stops again within 30 seconds, choose **Reload Page**. The Runtime keeps running. If you open a result from the desktop pet during recovery, the app keeps the latest request even if the page stops again while opening a side chat or goal. Retrying opens the conversation without sending the message again.

To work on the service alone, use:

```sh
pnpm runtime:dev
```

**Settings → Memory** shows which settings the connected Runtime provides. The generated development configuration leaves graph extraction and embedding model settings unavailable. If a supported settings read fails, use **Retry loading settings** in that section.

## Pair a device with Direct or Hub

For setup in the desktop app, including [requesting access to the official Relay Hub](../guides/multi-device.md#relay-hub), see [Connect devices](../guides/multi-device.md).

The mobile app follows the device language by default. It displays Simplified Chinese for Chinese language settings and English otherwise. Under **Settings → General → Language**, select **Simplified Chinese**, **English**, or **Follow System**. Manual choices persist across restarts and updates.

In the mobile app, open **Privacy Policy** on the sign-in screen to read it offline. After connecting, **Settings → General → About** shows the same policy and the installed app version and build number.

On the desktop that manages the Runtime, sign in to a registered or external account and open **Settings → Multi-device**. Click the name at the top to save a service name such as `Home Mac`, or leave it blank to use the computer name. Direct and Hub can run together. Both use this Runtime and the signed-in account.

- **Local network (Direct)**. Turn on Direct, click **Add new device** and select a local or public HTTPS address your device can reach. Pair using the QR code for that address. A public endpoint also works over mobile data. The default listener uses port 7443 and a certificate issued by this Runtime’s local root. Mobile verifies the public-key fingerprint in the invitation. For public access, click **Configure** beside Direct and add an HTTPS origin such as `https://runtime.example.com`. Select **Custom certificate** to import a PEM chain and matching unencrypted PEM key. Existing deployment certificates remain available. Browsers require a trusted chain. For a reverse proxy, use TLS passthrough or serve the same trusted certificate and forward HTTPS and WSS to the Direct listener. Never forward the management port.
- **Remote relay (Hub)**. Click **Configure** and enter the separate relay origin, such as `https://hub.example.com`, and its Host Token. Click **Save and enable** on first setup. Wait for **Connected**, then choose **Remote (Hub)** in **Add new device**. A new URL requires its own token. If a Hub URL was previously saved under Direct, remove that line manually and save Direct settings. The desktop excludes the conflicting address from encrypted Direct pairing.

On macOS, the desktop app asks you to authenticate when adding a device, switching a connection on or off, or opening its settings. Authentication lasts five minutes and ends when the screen locks or sleeps, or when the app quits. You can view, rename and revoke devices without this check.

**Add new device** becomes available when at least one connection is enabled and ready to issue a code. Finish pairing before generating another code. The refresh icon replaces the current code. The trash icon in the pairing dialog revokes and hides it. The × only closes the dialog.

Pairing twice with separate device identities creates separate grants. A single authorized device can also switch between available encrypted routes. Under **Connected devices**, use the pencil to rename a supported device or the trash icon to revoke a grant after confirmation.

On iOS, the app reports the hardware model (for example, `iPhone 16 Pro`) when available. Existing encrypted logins with the generic `iPhone` label update on reconnect. A desktop alias stays visible alongside the model.

The desktop uses the Client SDK device client's `directAccessStatus()`, `updateDirectAccess()`, `updateHubAccess()` and `createPairing()`. The Runtime stores host settings privately. Status and invitations omit the Host Token and private key. The original TLS pairing option remains available for older clients.

With **Automatic self-signed** enabled, click **Configure** beside Direct, expand **Install self-signed root certificate**, and select a reachable address. Choose **iOS** or **Android** for instructions. Both tabs share one certificate QR code. It downloads the public root without consuming a pairing code or granting access to your account. Use the **pairing code** inside the hi harness app.

Each Runtime has its own root. Adding a domain, changing a LAN address, or renewing the server certificate requires no new installation while the root stays the same. Hub does not use this root. If a custom certificate matches the hostname and the client trusts its chain, go straight to pairing. For another private CA, contact its administrator.

### Trust an automatic Direct certificate on iPhone

If your iPhone needs to trust the Runtime’s root, complete both installation and full trust.

1. Use the iPhone **Camera** to scan the certificate QR code and open the download in Safari. Safari may show a warning on first use. Continue only if you can verify this is your own Runtime.
2. Open **Settings → General → VPN & Device Management** and select the profile you just downloaded. You can also tap **Profile Downloaded** on the main Settings screen. Before installing, open the certificate details and compare the full **SHA-256 fingerprint** of the root with the desktop display. Stop if they differ or you cannot verify the fingerprint. Trusting a root affects the entire device.
3. Tap **Install**. In **Settings → General → About → Certificate Trust Settings**, enable full trust for the root named on the desktop.
4. Return to the hi harness app and scan the Direct **pairing code**.

When you no longer use the Runtime, remove its profile under **Settings → General → VPN & Device Management**.

### Use Direct on Android

**In the hi harness app**, scan the Direct **pairing code**. The app checks the server’s public key against the fingerprint in the invitation. You normally do not need to install a root certificate.

**Only if your browser needs the root** and supports user-installed CAs, follow these steps.

1. Use your phone’s camera to scan the certificate QR code and download the `.cer` file from your own Runtime.
2. Before installing, compare the root certificate’s full **SHA-256 fingerprint** with the desktop display. Stop if they differ or you cannot verify it.
3. In Settings, search for **Install a certificate**, choose **CA certificate**, and select the downloaded file. Menu names vary by device. Reopen the Direct address in your browser. Other apps may use different trust settings.

### Set up iPhone notifications

The iPhone reports its APNs address to the paired Mac over encrypted Direct or Hub. The Mac uses `https://push.hi-harness.com`. The operator deploys `hi-harness-push-service` behind a TLS proxy. GoRush runs on a private interface and owns the Apple signing key. The optional read-only `/admin` page requires an administrator password. The apps contain no shared sender credential.

1. Enable Push Notifications for `com.hiharness.mobile` and rebuild the app. TestFlight and Ad Hoc use production APNs. Development builds need an isolated Sandbox origin and matching entitlements.
2. The packaged Mac forwards the service URL and automatic delivery setting to Runtime. For standalone Runtime, set `HH_PUSH_SERVICE_URL` to the HTTPS sender origin and `HH_PUSH_AUTO_DELIVERY=1` for automatic delivery. Without a sender origin, Runtime can store registrations but cannot send.
3. Pair over encrypted Direct or Hub and allow notifications in iOS. Runtime signs requests with the paired host key. The sender checks the request format, signature, timestamp and rate limits without enrolling phones. Keep APNs tokens separate from login credentials.

### Configure mobile notifications on Mac

The pairing code is unchanged. The phone reports the current APNs address via `POST /v1/devices/push`. The v2 registration carries `provider`, `appId`, `installationId`, `token` and the allowed `kinds`. Runtime restores encrypted registrations on restart. The phone syncs on sign-in, foregrounding, token rotation and preference changes. It retries transient failures a limited number of times and does not poll after success.

On iPhone, **Settings → Notifications** defaults to on for paired devices and all three categories. iOS controls system permission and presentation.

On Mac, open **Settings → Multi-device**. **Mobile notifications** summarizes the current settings. Click **Configure** to turn off, delay or immediately send each type of reminder (proactive reminders, new progress and new to-dos), then click **Save**. All three default to delayed delivery. The main switch cancels queued reminders when turned off and restores your timing and device choices when turned back on.

Under **Connected devices**, review phone preferences and choose which devices receive reminders. An iPhone is selected as soon as it pairs. Delivery requires a push address, whose status is shown separately. Turning a category off or deselecting a phone persists across token changes and restarts. Runtime records the notification first and checks host settings, authorization and read status before submitting. Normal reminders wait 15 seconds by default, configurable to 5, 15, 30 or 60 seconds. Immediate reminders skip the delay. Regular chat stays silent. Runtime groups due reminders for the same category and recipients. Proactive messages must also share a conversation. A phone that just received a successful submission waits 30 seconds. Runtime retries up to twice after a 429 or a confirmed connection failure, rechecking reads and settings. It never retries an uncertain result. After five minutes, unsent reminders stay in the source list only.

An automatic alert carries an opaque reference. On tap, the signed-in iPhone resolves it over its paired connection with `POST /v1/devices/push/resolve`. Runtime restricts lookup to the current scope and target device. Each scope keeps at most 128 mappings for up to seven days. A grouped alert opens the latest unread conversation, progress item or task in the group. The visible conversation suppresses its own foreground alerts. At the next sync, the phone clears delivered groups whose items are all read.

Upgrade the sender and allow signed `POST /v1/push/read` at the proxy before upgrading Runtime. Deploy the updated iOS app for navigation and cleanup. The optional admin page counts accepted submissions and cross-device reads separately. A read can come from any client. Neither metric confirms that iOS displayed a banner.

For automatic alerts, the sender maps `speak`, `progress`, `todo` and the reserved `custom` kind to `PUSH_SPEAK_BODY`, `PUSH_PROGRESS_BODY`, `PUSH_TODO_BODY` and `PUSH_CUSTOM_BODY`. iOS resolves `aps.alert.loc-key` from the main bundle’s English or Simplified Chinese `Localizable.strings`. Install build 1.0.0 (6) or later before updating the sender. Alerts contain no fallback body, substitution arguments or private content. The test button still uses a fixed test message.

Mac displays the latest phone preferences and includes them with automatic reminders. The sender returns HTTP 202 for muted categories and skips GoRush. Click the **Mobile notifications** title 20 times to reveal the test button on each iOS device row, with a countdown after click 10. Testing leaves the host settings unchanged. Limits are one attempt per address every 30 seconds and 30 attempts per host per minute. Search for a trace ID prefix on the protected admin page.

When notifications are disabled on iPhone, the phone removes the push address for that login through the paired connection. Pairing remains active. Enabling notifications registers the current address again. Sign-out and device revocation also stop future sends. Changes take effect after synchronization with the Mac. In-flight alerts can still appear. An expired session requires authentication before reading content.

## Verify a change

Run `pnpm check` and the tests that cover your change. `pnpm check:full` builds the workspace and runs its broader checks. Native coverage depends on the host platform.

## Pick a verification path

| Change        | First check                                          | Observable result                                                          |
| ------------- | ---------------------------------------------------- | -------------------------------------------------------------------------- |
| Public docs   | `pnpm docs:build`                                    | Serve `dist/docs/` with a static file server and open the changed article. |
| Goal behavior | Run the relevant goal test, then the package checks. | The goal, task and progress records agree with the user-visible result.    |
| Local plugin  | Enable the example plugin and read its status.       | The host returns the expected JSON from the registered handler.            |

The desktop development script checks whether its local runtime is already available. If the port is occupied, identify the existing instance before starting another one.

To check desktop appearance, confirm that Blue is selected on a fresh install. In **Settings → General**, change the accent, switch between light and dark mode, and reopen the app. Check the selected swatch, active sidebar icon, and the chat send and stop buttons. During first-run setup, switch between English and Chinese before submitting a name and again on the Agent screen. Check that the brand stays in place and that the content fades during the switch. On the Goals page, check the space above the heading and below the last starter card in English and Chinese. In a short window, scroll to the last card. Open the assistant panel and check the icon tabs and the text-width underline in both activity and schedule filters. For a pet with gaze frames, move out and back within 250 ms to check that the current pose holds. Check transitions between gaze and idle for stray pixels from adjacent frames. In **Output rules**, change the start and end times and restore the default hours. In **Models**, check the conversation, event handling, and image generation groups, including their pickers and configuration dialogs. Open **Create goal** and verify that focus starts on the heading and that Tab reaches the close button and the form.

In **Tasks**, use an agent named Nova and check that the filter, task cards, and task details show **Nova负责** in Chinese and **Assigned to Nova** in English. Select the filter and verify that it shows only agent tasks. Expand a status group and check that goal headings and task cards indent one level at a time. Collapse adjacent status groups and check the spacing around their dividers. In both languages, focus **Search chats** and check for one outer focus ring with a visible text caret.

Open a goal with unread messages. Check that the goal row and the **Conversation** tab both show a red dot until you read the conversation. Select an entry in **Tasks** or **Schedules**. On wide screens, the details should open beside the list. On narrow screens, the details should stay in the same tab. Close the details and check that the list retains its position. In **Tracking rules**, edit a rule and dismiss the dialog with the mouse. Focus should return to the edit button without a ring. Tab navigation should still show the focus indicator.

### Desktop pet

On a fresh public install, **Settings → Pets** should list only hi. Import another pet and select it. In the session list, hover over the Main Chat portrait and click it. The portrait stays still while the floating pet and the chat header can animate.

On macOS and Windows, hover over the pet. Check that the pencil and bell appear, with an unread count on the bell only when there are unread items. Click the bell to see all messages and pending requests. When connected with no messages, pending requests, or work, check that the bell opens Main Chat directly without an empty popup. A seen approval that still needs action should remain in the list. Right-click the pet to check usage and notification settings.

Click the pencil or the pet to open the input bar. While a task is running, check that the status and input bar fit on the same display without covering the pet or each other. Press Enter or click Send. Check that Main Chat receives one message, the field clears and you can send another message immediately. Switch windows and check that the input bar closes. An unconfirmed send keeps the draft. Choose **Open Main Chat** from the pet’s context menu or the **+** menu. Check that an unsent draft is still there when you reopen the input bar.

Let two replies arrive while an unrelated request is pending. Click the folded preview. Only the two replies should expand, newest first. Check that the unread count stays the same until you read a message. Click a reply to open its conversation.

On a small display, enlarge the pet and expand a long group of replies near the bottom edge. When another reply arrives, check that you can scroll the list and close the new bubble without moving the pet. Repeat this with the usage list open.

Keep the main window visible and leave a draft in the pet input bar. Receive three replies. Check that the bubble shows the latest reply and the input bar keeps the draft and keyboard focus.

Open Manage Pets over a chat with an unread reply and approval. Verify that both stay unread until you return to the chat.

On macOS and Windows, leave chat A in the background with an unread reply and a pending approval. Open chat B from the pet. Delay the lookup for B, let it fail, then retry. Only B should be marked as read after it opens. Both items in A should stay unread.

Open a reminder for side chat A, then select an uncached side chat B in the sidebar. Complete the requests in both orders and repeat with A failing. Only B should open and send a read receipt. Reverse the clicks and confirm the newer reminder wins.

Repeat with a side chat link in the main conversation. Open a reminder while a new side chat is being saved, renamed, or archived. Verify the list reflects the change and the reminder stays open. Open search with Ctrl+K or Command+K, then follow a reminder. Search should close before any messages are marked as read.

On Windows, focus the main WebView2 chat first, then type in the pet composer. With the main window still visible, verify new replies show bubbles and stay unread until you return to the conversation.

With the main window in the background, check that a single Main Chat reply shows just the excerpt in the bubble. Side chats and goals show their title above the excerpt. Both layouts use up to two lines. Turn off reply details in the pet menu and check that both the title and excerpt disappear. On macOS, verify that the system notification preview setting is unchanged. Dismiss a bubble without reading the message, then open the conversation from a new bubble.

On macOS, the reply details switch stays disabled until the account preferences load. On Windows, hide and reopen the pet during a send. Check that the new panel reflects the receipt and keeps an unconfirmed draft. Also test a standalone Windows client with only a service URL and token. Changing notification sources should preserve the draft. On both macOS and Windows, interrupt the connection and reconnect. A reply received during the outage should appear in the list without a bubble. The next new reply should trigger one bubble.

Delay a reply claim while an approval arrives. The approval should appear immediately and disappear when resolved. If one receipt fails, the list and other replies should remain available. Check that a failed Main Chat lookup and a rejected message keep the draft. Only a missing send confirmation should prompt you to check Main Chat.

Switch agents while the app is in the background. The first snapshot should update the list without replaying old alerts. Read a queued reply on another device and verify that its bubble stays hidden. If only notification sync fails, send a Main Chat message from the pet input bar. If the original send was unconfirmed and looking up Main Chat fails on retry, the prompt to check Main Chat should remain visible.

Restart during a notification cooldown. A saved reply should stay unread in Main Chat or its Goal without showing a bubble. Read it before cooldown ends and verify that it stays silent. Leave another reply unread and verify that it alerts once when eligible.

Start quiet hours while a desktop claim is in flight. When quiet hours end, verify that an unread reply alerts once even if the client missed the silent snapshot. On Windows, hide the pet, read the reply in Main Chat, then leave the app in the background. It should stay silent. Turn system notifications off, receive another reply and turn them back on. Only new replies should trigger a notification.

On Windows, return 403 or 409 for notification sync while the session stays valid. Check that both the draft and its retry ID survive. On macOS, return a malformed preview with a valid delivery ID. Verify a `failed` receipt and no bubble. Omit the preview on a separate claim and check that the snapshot summary appears.

Send A and B while a run is active. Return a message ID with an `unknown` steering receipt for each. Retry B successfully, then retry A. Each retry should reuse its own client message ID. Sending A again after confirmation should use a new ID.

Hold a notification response across mute and unmute, then repeat across a foreground visit. Check that the list updates silently and that the next new item alerts once. On macOS, disable and re-enable result alerts while a claim is pending. Verify that the held result reports `failed`, queued results stay silent and a new approval can still appear.

On macOS, drop the sync connection while a notification request is in flight. Return the old response after the disconnect. The list should refresh without waiting for another event, and only replies after the new baseline should trigger bubbles. On Windows, switch to the foreground and back or mute and unmute while a claim is pending. Neither the pending reply nor earlier queued replies should pop up. After an unconfirmed send, edit the draft, have the server reject the edit, then retry the original text. Check that the original message ID is reused. On both platforms, include an emoji at the end of a long excerpt and verify that later replies still arrive.

For two routine background text updates classified as `digest` before 18:00 on the Runtime host, check that both appear together in Main Chat at 18:00 without a popup. Quiet hours postpone delivery. Direct replies still arrive immediately.

## Verify profile edits

In a test account with a learned preference, open the user profile in the desktop archive. Type a manual note, then edit a preference and save it. The note stays in the editor until you save or cancel it separately. Open a preference to see its source and confirm deletion.

The user profile response includes `profileEntries` when the Runtime can match the generated section of `USER.md` to stored memories. Use the entry ID and the latest record revision for edits. If the section is out of sync, reload before editing.

## Desktop analytics

Public production builds initialize Mixpanel on launch and send events to the EU endpoint. The desktop uses a random device ID stored locally. A second account on the same device shares that ID. The app never associates it with a signed-in account. It disables automatic page views, autocapture, session replay and IP-based geolocation.

- `app_opened` counts one launch. Reloading the same window keeps the launch ID.
- `screen_viewed` records the visible page when it changes. Chat, goal chat and sidechat have separate page names. Settings categories use their navigation IDs.
- `query_sent` counts a validated manual send, including a follow-up or a request from Activity. It records the sending page and query type. Message text, account IDs, conversation IDs and URLs are excluded. The chat API returns a conversation snapshot, so the event omits `result_count`.

The renderer publishes `onAppOpened`, `onScreenViewed` and `onQuerySent` through the `DesktopAnalytics` contract in `@hi-harness/contracts`. To select another provider, set `hhDesktopAnalytics.entry` in the distribution package to a TypeScript module exporting `createDesktopAnalytics`. hi harness selects `@hi-harness/observability-mixpanel`. The optional `endpoint` grants the native client access to a specific HTTPS path. Omit it for a local adapter.

Vite development runs and distributions without `hhDesktopAnalytics` skip analytics. After building the desktop app, run `node --test tests/desktop/desktop-analytics.platform.test.mjs` with Chrome installed. The test captures SDK requests locally and blocks network delivery.

## Build the standalone desktop client

Run `pnpm build:desktop` on the target platform. On macOS, the result is `.runtime/products/hi harness Desktop.app`. The standalone client runs without a system Node.js installation. On Windows x64, install the .NET 10 SDK for the WPF build. The command writes a portable desktop client to `.runtime/products/windows-desktop/`, including Node.js for the WebView transport and desktop companion. Launch `HH.Desktop.Windows.exe` and select a connection file, or pass `--connection <file>`. See [Configuration and data](../reference/config.md) for the connection fields.

The Windows installer starts its own Runtime Service. On first launch, enter a display name to continue with a local account. A desktop account sign-in is optional.

## Build and start the Runtime Service

Run `pnpm build:runtime` and copy the entire `.runtime/products/runtime/` directory, preserving symbolic links, to a machine with the same operating system and architecture. It contains Node.js, the selected Harness plugins, and the distribution's resources.

Configure account credentials and Harness profiles on the service host. From the product directory on macOS, run `HH_CONFIG=/absolute/path/hh.json ./hh-runtime`. On Windows, set `HH_CONFIG` to the absolute configuration path and start `hh-runtime.cmd`. For direct HTTPS, see [Configuration and data](../reference/config.md).

On macOS, the Runtime Service appends absolute tool directories from its user’s interactive login zsh to the `PATH` of local Codex, Pi, OpenCode, and OpenClaw processes. This lets tasks find tools configured in `~/.zshrc`, such as `pnpm`, when the service starts from the desktop. Existing search paths take precedence. The service reads only `PATH` and caches a successful lookup until it restarts. If the shell fails or times out, the harness starts with its existing environment.

## Use the command-line client

With the Runtime Service running, set `HH_URL` to its HTTP(S) URL and `HH_API_TOKEN` to an account token. Set `HH_AGENT_ID` to select an Agent. Run `./hh` from the Runtime product directory on macOS or `hh.cmd` on Windows. From the repository root, run `pnpm exec tsc --build packages/client-sdk` once and use `pnpm hh` in place of `./hh`.

```sh
./hh memory generate --profile codex --text "Project Cedarviolet uses checklist R17 for each release."
./hh memory recall --query "Cedarviolet checklist" --mode keyword
./hh chat send --profile codex --text "Which checklist does Project Cedarviolet use?"
```

Generation opens a sidechat and waits for background extraction to produce a record citing the submitted message. The service can decide that a source does not warrant a memory. Configure a working generation model and enable the Memory Store. With the Memory Store enabled, main chats, sidechats, and Goal chats automatically retrieve the same relevant account-scoped local memories during conversation; memory is not isolated by Goal.

Commands print JSON. Recall includes the server's partial-result status. Generation waits up to 20 minutes by default and Chat waits up to 2 minutes. Use `--wait-seconds 0` to return after submission, or pass `--request-id` to reuse the same submission identity on a retry. Timing out leaves the server-side work running.

## Package a macOS disk image

On Apple silicon, use the official standalone Node.js 22.x distribution (22.22.3 or later), Xcode Command Line Tools, and Swift 6.2 or later on your path. Run `pnpm package:mac:unsigned` for a local build. The DMG and SHA-256 checksum are written to `.runtime/macos-dist/unsigned/`. This package includes the desktop client, Runtime Service, local launcher, and Node.js. Local and Developer ID builds both bundle JavaScript dependencies and plugins before signing to reduce the DMG size.

To distribute a signed package, configure a Developer ID signing identity, run `pnpm package:mac:signed`, and notarize the result. hi harness uses manual updates by default. Release settings live in `distributions/public/config/desktop-release.json`.
