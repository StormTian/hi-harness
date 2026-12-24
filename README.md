<p align="right"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><img src="docs/assets/readme/brand.svg" width="326" alt="hi harness"></p>

<p align="center"><strong>Turn the Harness you already use into a proactive personal assistant.</strong></p>

<p align="center">Open Source · Bring Your Own Harness · Proactive AI</p>

<p align="center">
  <a href="#getting-started"><img src="docs/assets/readme/links/start.png" alt="Quick start" width="114" height="28"></a>&nbsp;
  <a href="https://hi-harness.com/docs/"><img src="docs/assets/readme/links/docs.png" alt="Documentation" width="60" height="28"></a>&nbsp;
  <a href="https://hi-harness.com/"><img src="docs/assets/readme/links/site.png" alt="Website" width="84" height="28"></a>
</p>

<p align="center">
  <a href="https://hi-harness.com/#wechat"><img src="docs/assets/readme/links/wechat-en.svg" alt="WeChat group (Chinese)" width="106" height="28"></a>&nbsp;
  <a href="https://x.com/hi_harness_x"><img src="docs/assets/readme/links/x.png" alt="Follow hi harness on X" width="52" height="28"></a>&nbsp;
  <a href="https://www.youtube.com/channel/UCrzC-pmmJ6nQc5JlHmxUvPw"><img src="docs/assets/readme/links/youtube.png" alt="hi harness on YouTube" width="106" height="28"></a>&nbsp;
  <a href="https://www.reddit.com/user/hi_harness/"><img src="docs/assets/readme/links/reddit.png" alt="hi harness on Reddit" width="94" height="28"></a>&nbsp;
  <a href="mailto:hi.harness.official@gmail.com"><img src="docs/assets/readme/links/email.png" alt="Email hi harness" width="85" height="28"></a>
</p>

<p align="center"><img src="docs/assets/readme/hero-en.webp" width="900" alt="hi harness supports Codex, Claude Code, OpenCode, OpenClaw, Pi, Antigravity, and DeepSeek Harness."></p>

<p align="center"><a href="https://hi-harness.com/demo/">Try the interactive demo →</a></p>

## Why hi harness?

Your Harness can already do a lot once you ask. Between conversations, it’s usually up to you to spot a change, remember where you left off, and start the next round of work.

We built hi harness because an assistant should be able to notice what changed, keep a goal moving, and learn how you work. When a decision needs your attention, it should bring you in.

hi harness gives the Harness you already use that ability.

## Meet hi bot

hi bot is your desktop companion in hi harness. It keeps you up to date, brings important changes to your attention, and lets you weigh in without keeping a chat window open.

On macOS, the desktop pet folds into an icon at the top of the window when it covers a Main Chat message. Click the icon to bring the pet back. It stays expanded when you switch windows and can fold again once the overlap clears.

https://github.com/user-attachments/assets/757df03d-48fa-49c3-8b6f-0ae78d23bb04

[Explore the interactive demo →](https://hi-harness.com/demo/)

## Core capabilities

### Proactive Action

Channel plugins connect hi harness to Feishu, DingTalk, and desktop notifications. Use Composio to connect Gmail and other apps.

A separate Decision Model weighs each incoming event against your context, goals, and progress. It can start work, wait for more information, or keep a record. You can configure the decision model independently of the Harness that does the work.

<p align="center"><img src="docs/assets/readme/core/routing-en.svg" width="840" alt="App events pass through a Decision Model before work begins."></p>

### Continuous Follow-up

A Goal gives long-running work a home beyond a single conversation. Each Goal keeps its own conversation, tasks, constraints, and progress, so multiple goals can advance independently.

A message from you, an external event, or a scheduled check can bring a Goal back into focus. At the start of each run, the Harness receives the current goal, open tasks, and progress to date, so it can pick up where it left off.

<p align="center"><img src="docs/assets/readme/core/goal-en.svg" width="840" alt="Separate Harness runs share a persistent Goal."></p>

### Persistent Memory

hi harness keeps original conversations, goal state, and long-term memory separate. In the background, it extracts reusable information from conversations and events, checks quotes against their sources, and merges, updates, or flags conflicting memories.

Before a run, hi harness retrieves the memories that fit the task and adds them to the Harness context. Those memories stay with hi harness when you switch Harnesses. You can inspect, edit, or delete them.

<p align="center"><img src="docs/assets/readme/core/memory-en.svg" width="840" alt="Source evidence becomes memory and is retrieved for a later run."></p>

### Notification Gating

Background work and user notifications follow separate paths. An independent reviewer weighs the value of a proposed message and checks whether it repeats an earlier update, has expired, or concerns something you’ve already handled.

hi harness then checks your current activity, quiet hours, and notification budget. It can notify you now, defer the reminder, keep the update in the app, or suppress it.

<p align="center"><img src="docs/assets/readme/core/gate-en.svg" width="840" alt="Content review and delivery policy determine when a message reaches you."></p>

## Open and extensible

- **Bring your own Harness.** Version 1.2.0 supports Codex, Claude Code, OpenCode, OpenClaw, Pi, Antigravity, and DeepSeek Harness. Choose [any of the seven](docs/reference/runtimes.md) for Main Chat.
- **Connect your apps.** Follow Feishu documents you authorize. With event decisions enabled, relevant edits can trigger a follow-up.
- **Choose where to run it.** Run the desktop client and Runtime Service together, or host the service separately.
- **Build on it.** Add connections and tools with a Channel Plugin, or integrate another Harness through the Harness Adapter.

## Getting Started

### Installation

| Platform            | Requirements                           | Installation and availability                                                                                                                                                                                              |
| ------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **macOS**           | Apple silicon, macOS 14+               | [Signed and notarized DMG](https://github.com/hi-harness/hi-harness/releases/latest/download/hi-harness-macos-arm64.dmg)                                                                                                   |
| **Windows**         | Windows 11 x64, test devices only      | [Test EXE](https://github.com/hi-harness/hi-harness/releases/latest/download/hi-harness-windows-x64-TEST.exe) with a self-signed certificate. [Review the trust change](docs/guides/install.md#windows) before installing. |
| **Android**         | Android 7.0+, ARM64 or ARMv7           | [Download APK](https://github.com/hi-harness/hi-harness/releases/latest/download/hi-harness-android.apk)                                                                                                                   |
| **iOS**             | TestFlight                             | External testing is not yet open.                                                                                                                                                                                          |
| **Web**             | A browser with WebCrypto and IndexedDB | [Open the Web client](https://web.hi-harness.com/)                                                                                                                                                                         |
| **Runtime Service** | macOS or Windows                       | Included with the desktop installers or [built from source](docs/developers/source-dev.md#build-and-start-the-runtime-service)                                                                                             |

See [Download and install](docs/guides/install.md) for checksums and setup. To continue a conversation from a phone or browser, [pair with Direct or Relay Hub](docs/guides/multi-device.md). Use Direct if your device can reach the Runtime over the local network or at a public HTTPS address. Otherwise, [request official Hub access](https://apply.hi-harness.com/), or [run your own Hub](apps/hub/README.md). Keep the Runtime host online.

<p align="center"><strong>Join our WeChat group</strong><br>Chat with the team in Chinese, ask questions, and share feedback.</p>

<p align="center"><a href="https://hi-harness.com/#wechat"><img src="docs/assets/readme/links/wechat-group.png" alt="QR code for the hi harness WeChat group" width="180"></a></p>

### Run from source

Both platforms require Node.js 22.19+ and pnpm 10.32.1. Install dependencies from the repository root.

```sh
pnpm install --frozen-lockfile
```

| Platform                                                                                     | Required tool            | Command and result                                                                              |
| -------------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------- |
| <img src="docs/assets/readme/links/apple.svg" width="16" height="16" alt=""> **macOS**       | Xcode Command Line Tools | `pnpm dev`<br>Start the desktop app and local Runtime Service.                                  |
| <img src="docs/assets/readme/links/windows11.svg" width="16" height="16" alt=""> **Windows** | .NET 10 SDK              | `pnpm build:desktop`<br>Build the desktop client, then connect it to a running Runtime Service. |

For service-only development on macOS, run `pnpm runtime:dev`.

### Connect your Harness

Open **Settings → Runtime**, choose the Harness you already use, and click **Set as runtime**. If it needs setup, follow the [Harness and model guide](docs/guides/runtime-model.md).

### Create your first goal

Tell hi bot what you’d like it to follow. The goal keeps the conversation, tasks, and progress together.

You can also schedule a follow-up. Keep the Runtime Service online so hi bot can pick up the work at the time you choose. [Your first goal](docs/guides/first-goal.md)

### Self-hosting

Build the Runtime Service on a machine with the same operating system and architecture as the host:

```sh
pnpm install --frozen-lockfile
pnpm build:runtime ./runtime-bundle
```

Copy the whole bundle to the host, preserving symbolic links. Configure the service, account credentials, and Harness there. Start the service from the bundle directory, then connect your desktop client.

macOS:

```sh
./hh-runtime
```

Windows:

```powershell
.\hh-runtime.cmd
```

[Deployment guide](docs/developers/source-dev.md#build-and-start-the-runtime-service) · [Service configuration](docs/reference/config.md)

## Documentation

| Guide                                                 | Topics                                                 |
| ----------------------------------------------------- | ------------------------------------------------------ |
| [User guides](https://hi-harness.com/docs/)           | Goals, schedules, memory, and notifications            |
| [App connections](docs/guides/sources.md)             | Authorization, sources, and events                     |
| [Harness Adapter](docs/developers/adapter.md)         | Harness integration, sessions, and execution contracts |
| [Plugin development](docs/developers/plugin.md)       | Tools, channels, and plugin permissions                |
| [Architecture](docs/developers/request.md)            | Core data model and request flow                       |
| [SDK and protocols](docs/reference/sdk.md)            | Client interfaces and integration contracts            |
| [Build and deployment](docs/developers/source-dev.md) | Desktop client and Runtime Service builds              |

## Development & Contributing

- [Release plans](https://github.com/hi-harness/hi-harness/milestones) — See what’s planned for upcoming releases.
- [Contribution guide](CONTRIBUTING.md) — Learn how to contribute to hi harness.

We’re building hi harness in the open and would love to hear how you use a proactive assistant.

New Harness integrations, app connections, and plugins are welcome, as are bug fixes, product improvements, and better docs.

- [Report a bug](https://github.com/hi-harness/hi-harness/issues/new?template=bug_report.yml) with your environment and steps to reproduce it.
- [Request a feature or suggest an improvement](https://github.com/hi-harness/hi-harness/issues/new?template=feature_request.yml).
- [Ask a question in Discussions](https://github.com/hi-harness/hi-harness/discussions/categories/q-a) or [discuss an idea](https://github.com/hi-harness/hi-harness/discussions/categories/ideas).
- See the [code of conduct](CODE_OF_CONDUCT.md) and [private security reporting instructions](SECURITY.md).

You can also reach us here.

<p>
  <a href="https://x.com/hi_harness_x"><img src="docs/assets/readme/links/x.png" alt="Follow hi harness on X" width="52" height="28"></a>&nbsp;
  <a href="https://www.youtube.com/channel/UCrzC-pmmJ6nQc5JlHmxUvPw"><img src="docs/assets/readme/links/youtube.png" alt="hi harness on YouTube" width="106" height="28"></a>&nbsp;
  <a href="https://www.reddit.com/user/hi_harness/"><img src="docs/assets/readme/links/reddit.png" alt="hi harness on Reddit" width="94" height="28"></a>&nbsp;
  <a href="mailto:hi.harness.official@gmail.com"><img src="docs/assets/readme/links/email.png" alt="Email hi harness" width="85" height="28"></a>
</p>

### Changing desktop chat requests

The [Client SDK](packages/client-sdk/src/chat.ts) serializes chat requests. Before they reach the [Gateway](packages/gateway/src/runtime-routes.ts), macOS checks them in [Swift](apps/desktop/native/DesktopWindow.swift), while the Windows account pipe and browser development server use the [account proxy](apps/desktop/dev/accounts.mjs). When the SDK added pagination for unread side chats, both checks still allowed ordinary reads but rejected the new GET requests. A conversation could appear in the list yet fail to open.

When changing a request, check both transports against the SDK and Gateway. Allow only the required method, path and query, and preserve identity and origin checks. For unread history, the first GET uses `limit=200` and `paged=1`. Older pages add exactly one of `beforeSeq`, `beforeMessageId` or `nativeCursor` in SDK order.

Extend the [shared SDK cases](tests/desktop/paged-chat.platform.test.mjs) with ordinary reads, first and subsequent pages, malformed or repeated parameters, mixed cursors and authorization failures. Run from the repository root after installing dependencies. The Swift checks require macOS.

```sh
pnpm check
node --test --test-concurrency=2 tests/desktop/paged-chat.platform.test.mjs tests/desktop/native-attachments.platform.test.mjs apps/desktop/tests/direct-access-proxy.unit.test.mjs apps/desktop/tests/session-verify-query.unit.test.mjs
```

## Acknowledgements

Thanks to the teams behind [Codex](https://github.com/openai/codex), Claude Code, [OpenCode](https://github.com/anomalyco/opencode), [OpenClaw](https://github.com/openclaw/openclaw), [Pi](https://github.com/earendil-works/pi), Antigravity, and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Thanks to [Composio](https://composio.dev) for event integration.

## Contributors

Code, documentation, and integration contributions are credited in the [GitHub contributors graph](https://github.com/hi-harness/hi-harness/graphs/contributors).

<a href="https://github.com/hi-harness/hi-harness/graphs/contributors"><img src="https://contrib.rocks/image?repo=hi-harness%2Fhi-harness" alt="View contributors on GitHub"></a>

## Star History

[See who has starred hi harness on GitHub](https://github.com/hi-harness/hi-harness/stargazers). The chart tracks stars over time.

<a href="https://www.star-history.com/hi-harness/hi-harness">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=hi-harness/hi-harness&amp;type=date&amp;legend=top-left&amp;theme=dark">
    <img src="https://api.star-history.com/chart?repos=hi-harness/hi-harness&amp;type=date&amp;legend=top-left" alt="hi harness Star History">
  </picture>
</a>

## License

hi harness is licensed under the [Apache License 2.0](https://github.com/hi-harness/hi-harness/blob/main/LICENSE).
