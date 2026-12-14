# Build your first plugin

Start with the bundled debug tools extension. Its status endpoint lets you check the full path from registration to a running plugin without a model call or an external account.

## Three contracts to understand

| Contract     | What the plugin supplies                                                                            | What the host controls                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Manifest     | Stable `id`, `kind`, `version`, `contractVersion`, implementation level and requested capabilities. | Which plugin definitions are present in the distribution.                                                  |
| Registration | The definition and its factory, `create(context)`.                                                  | Grants, initial enablement and any writable storage collections. Declaring a capability does not grant it. |
| Runtime      | Registered handlers or tools. A plugin with background work supplies a lifecycle with `stop()`.     | The scoped context, cancellation and the lifetime of the instance.                                         |

## Install a trusted npm plugin without restarting

Set `HH_URL` and `HH_API_TOKEN` as described in [Run from source](source-dev.md). Use `HH_AGENT_ID` to select an assistant. The caller needs both plugin management and Runtime installation privileges (`manageHarnesses: true` for a provisioned account). On an owned desktop the device can authorize installation for the signed-in assistant.

Run `./hh install @example/clock@1.2.3` from the Runtime product directory, `hh.cmd install @example/clock@1.2.3` on Windows, or `pnpm hh install @example/clock@1.2.3` in a built checkout. You can also type `hh install @example/clock@1.2.3` or `install plugin @example/clock` directly into Main Chat. The example name is a placeholder. Use your own published package. Only an explicit command is handled locally, without asking a model to run a shell.

**Install only packages you trust.** The Runtime uses the public npm registry with install scripts disabled. The extension and its dependencies run as Node code with the Runtime's OS privileges. SDK grants do not sandbox that code. File paths, URLs, aliases and version ranges are rejected.

For TypeScript plugins, install `@hi-harness/plugin-sdk` with npm. Wrap the default export below in `defineExtension({ ... })` from that package to type-check the manifest and get completion on `ctx`. For a channel, use `defineChannel`. A UI can import `PluginUiModule` with `import type` from `@hi-harness/plugin-sdk/browser`. Plain JavaScript plugins can export the same object directly.

Include the following `package.json` and compiled `index.js` in the npm archive. For a named export, set `hhPlugin.export`. Entries are package-relative JavaScript files.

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

After installation, ask the assistant to use the clock. Even existing sessions can use `plugins_discover` and `plugins_execute` with `pluginId: "example-clock"`, `name: "utc_now"` and `arguments: {}`. The basic extension grants are `tools:register`, `http:register`, `prompt:transform`, `storage:read` and `storage:write` for private plugin data. You can also install channel plugins. Other plugin kinds still use distribution packaging.

The first unpinned install resolves the latest version. Success enables the plugin for the selected assistant and persists the resolved version across restarts. Installing it again reuses that version and re-enables it if needed. A different version or conflicting ID is rejected. Disable it in plugin settings. If activation fails, the new registration stays unpublished and the Runtime removes the staged files.

### Check for and apply updates

Run these commands in a terminal or submit them directly in Main Chat. Use `./hh` in the Runtime product directory, `hh.cmd` on Windows or `pnpm hh` in a built checkout.

- `hh update --check` lists available versions without downloading or activating new code.
- `hh update` checks and updates all npm plugins installed for the selected assistant.
- `hh update @example/clock` limits the update to one installed package. Add `--check` to preview it.

The command queries npm’s `latest` tag only when requested. It skips bundled plugins and only installs higher versions according to SemVer. This includes major releases and extensions originally installed at an exact version. Review updates with `--check` before running new code. Configuration and enabled or disabled state are preserved. A failed check or activation leaves the previous version in place and other updates continue. Successful updates persist across restarts.

The CLI prints a JSON array with a status for each package. `current` means no newer version was found, `available` means a newer version was found during a check, and `updated` means the new version was installed. A `failed` result sets the exit code to 1.

### Grant permissions to one package

The install command accepts the five basic extension grants above for compatibility. Declare sensitive access in `package.json` under `hhPlugin.permissions`. The Runtime checks these declarations before importing the entry point. Declare the matching capabilities in the exported manifest. Use `storage:intercept` in the manifest and name **each** collection in the permission list. The plugin registry is protected.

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

For this example, review both grants and run `hh install @example/audit --allow=hooks:listen,storage:intercept:events`. An update requesting additional access returns `approval_required` and `requiredPermissions`. Reissue a named command such as `hh update @example/audit --allow=hooks:listen` after reviewing the change. Other packages keep updating. Bulk grants and grants with `--check` are rejected. The check flag queries versions only. For older packages the Runtime learns basic grants when it imports the JavaScript manifest and checks additions before activation. Install only trusted code.

Use `events:read` to read an event by ID, `channels:invoke` to call a connected tool, `channels:deliver` to send a delivery, `channels:manage` for channel management requests and `secrets:manage` for plugin-scoped credentials. Access also depends on the connected account and the host services.

### Observe changes and release resources

Register hooks during setup. `api.hooks.on('message', handler)` observes new messages, `'conversation'` receives conversation change records and `'event'` receives newly ingested events. Notifications are scoped to the assistant, run asynchronously after commit and have no durable replay. A failed handler cannot roll back the original write. Use `api.storage.intercept` for transactional reads, writes or deletes on approved collections. Keep these transforms pure.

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

Supply your own handlers, event target and socket. The host aborts the activation, drains tracked calls, calls `stop()` and runs deferred cleanup in reverse order. Register cleanup as soon as a resource is acquired. Set `hhPlugin.exclusive` for a single-consumer socket or port. Exclusive updates stop the old instance first and attempt to restart it if replacement fails. Allow for a brief interruption. A `restore_failed` result requires manual inspection.

Increase `hhPlugin.schemaVersion` for private data changes. Export `migrate(value, from, to)` next to `create` to return the new JSON value for each existing record. Support upgrades that skip releases. The host commits all record changes and the saved plugin version in one transaction, including for disabled plugins. Migration failures roll back and schema downgrades are rejected. Migrations cannot change host database tables. Avoid external effects in migration code.

### Add a channel without restarting

Declare `"hhPlugin": { "kind": "channel", "entry": "index.js" }`. Export a `PackageChannel` with a channel manifest, presentation and `create(context)` returning a `ChannelAdapter`. Include `authorization.begin/status/revoke` if sign-in is needed. Implement `discover`, `configure` and `settings` for subscriptions. Save checkpoints through the channel context and honor its abort signal. Use discovery for tools. Each installed channel supplies one connection per assistant.

Run `hh install @example/news --allow=channel:register`, open **Settings → Connections → Add connection** and select the source. Authorization and connection are separate from installation. Disabling hides the channel and releases the adapter. Enabling or updating restores a previously connected source. Explicit disconnection persists. See `tests/plugins/npm-lifecycle.integration.test.mjs` for a working channel and upgrade fixtures.

### Add a desktop settings page

The repository includes an unpublished local test package in `tests/fixtures/clock`. In `package.json`, declare `contractVersion: 1`, `entries.desktop`, `files` and `contributions` under `hhPlugin.ui`. The browser JS entry exports `mount(element, context)`. List each file with its `path` relative to the package's `ui/` directory and its hex `sha256` digest. Update the digests when editing files. Only settings pages with `kind: "page"`, `target: "app.navigation"` and `mode: "append"` are supported. Only install trusted UI code, as it runs in the desktop WebView.

After installing the local fixture, open **Settings → Test clock**. The page reads the time, account and assistant ID from the plugin's `GET /status`. Switch between local time and UTC or sync manually. Disabling the plugin removes the page and revokes its asset URLs. Run `node --import ./scripts/dev/distribution.mjs --test tests/plugins/npm-install.integration.test.mjs` from the repository root to test installation and asset retrieval against a temporary local npm registry.

## Verify the example

Run the local development service. In plugin settings, enable **Debug tools** for the assistant you are testing. From an authenticated client, read `GET /v1/plugins/debug-tools/http/status`. The SDK equivalent is `pluginRequest('debug-tools', 'GET', '/status')`.

An example response immediately after startup, using the default prompt prefix:

```json
{ "fixture": true, "promptPrefix": "[DEBUG PLUGIN]", "reads": 0, "writes": 0 }
```

The counters belong to this plugin instance. A changed counter is fine. For a first edit, add an example field to the response body, rebuild, reopen the service and read the same endpoint. Finding the field verifies that the host loaded your change.

## Add a forward-facing pose to a Pet

Set the optional `pet.lookForward` to a zero-based index in the main atlas or to the path of a standalone PNG or GIF such as `assets/forward.gif`. Include a standalone image in the package with the same canvas size as the Pet. The desktop displays this pose while the pointer is over the center. When the field is omitted in either schema version, the desktop plays the current action.

## Add a message source

A channel plugin has a different boundary. It converts an upstream item into an `Event`, then uses the supplied channel context to publish it and save a checkpoint. Use a stable `request_id` for the same source item. An event receipt contains `eventId` and a status of `persisted` or `duplicate`. Advance the source checkpoint after durable acknowledgement. Preserve the source position if the result is unknown.

The Composio channel installs its CLI on first connection. It supports Windows x64, macOS arm64 and x64, and Linux arm64 and x64.

The public distribution connects Gmail through Composio. For example, a search for Gmail in `GET /v1/channel-applications?search=gmail` returns the Gmail toolkit with `pluginId` set to `composio` and `applicationId` set to `gmail`.

The installed Windows desktop app offers **Windows notifications** during setup when paired with a local Runtime. The native picker merges apps from `shell:AppsFolder`, saved selections and, when access is granted, sources visible in Notification Center. It matches apps by AppUserModelID (AUMID), so users can choose a registered app before its first notification. Saving a nonempty selection requests access if needed. The catalog stays on the device. Only new notification previews from selected apps can reach the channel.

| Reference module                            | What to inspect                                                 |
| ------------------------------------------- | --------------------------------------------------------------- |
| `packages/contracts/src/plugin.ts`          | Manifest kinds and capability names.                            |
| `packages/plugin-sdk/src/api.ts`            | Factory, lifecycle, channel context and registration contracts. |
| `plugins/extensions/devtools/src/index.ts`  | A small HTTP extension and its returned status body.            |
| `plugins/channels/feishu/`                  | Chat, document and mail tools with separate collectors.         |
| `distributions/public/plugin-packages.json` | Plugin selection and host grants in the hi harness build.       |

## Receive events from a script

In **Settings → Connections → Add connection**, select **Webhook**. Name the channel, optionally choose an image, then select **Create** and **Copy URL**. Create a separate channel for each source. Editing its name or icon keeps the same URL. Anyone with the URL can send events to that channel. Keep it private and use a reachable HTTPS Gateway for remote senders.

Set `WEBHOOK_URL` to the copied address and send any JSON value. In **Activity**, each event shows its channel name and icon. If the payload has a `title` and `text`, they appear first. Otherwise you can read the JSON preview. Open the event details to view and copy the full JSON.

```sh
curl --json '{"event_id":"build-184","project":"Atlas","status":"failed"}' "$WEBHOOK_URL"
```

Each POST creates one event with the original JSON as its body. An optional nonempty string `event_id` deduplicates retries within that connection. The response contains one receipt with `eventId` and `persisted` or `duplicate`. The assistant processes the event asynchronously under its current event routing settings. Disconnect to stop receiving events. Copy the URL again if the Gateway address or port changes.

## Connect the browser extension

The desktop app includes the optional hi harness for Chrome connection. On first use, choose **Settings → Connections → Browser Side Chat → Connect** on the Mac, then select that instance in the extension. This gives the selected agent one tool, `get_browser_state`. Use `read` for the active tab, `read_viewport` for the visible text, and `read` with `includeContent: true` for a saved full-page snapshot. Chrome starts a Native Messaging helper to reach the selected instance. The plugin sends messages through the host conversation service. The sidebar reads history through the Client SDK and Gateway. The plugin handles browser grants, page capture and task feedback. A previously paired instance restores access in the background. Native runtimes read the tool schema from the installed catalog. Starting or stopping the desktop service and opening Main Chat do not wait for the browser connection.

## Speech input and read aloud

ASR and TTS model cards and their configuration dialogs expose switches for the same enabled setting. OpenAI transcription offers common-language hints: by default, English UI uses English, Chinese UI uses Chinese and English, and other locales use automatic detection. An explicit selection overrides this default, including automatic detection. Both dictation and live transcription use the selected hint.

The bundled `openai-asr` and `openai-tts` extension IDs are retained for existing installations. Their model settings support OpenAI, Doubao Voice and Alibaba Cloud Bailian, as well as the existing OpenAI-compatible services. Provider protocols are adapted on the Runtime Service; standard API keys never enter the chat renderer.

Voice input is visible only when the transcription plugin is enabled and its model settings have an API key and are enabled. Dictation records audio and inserts the final transcript on stop. Live transcription updates a temporary transcript in the composer while recording, then replaces it with the final transcript on stop. Cancel restores the draft present before recording. Send waits for the final transcript and follows normal chat submission. Neither mode starts a voice-to-voice conversation. Recordings are limited to five minutes and are not saved as chat attachments.

The ASR settings select the file model (`gpt-transcribe` for OpenAI) and optionally a separate realtime model (`gpt-live-transcribe`). Doubao uses `seed-asr-realtime-2.0`; Bailian uses `qwen3-asr-flash-realtime`. These two providers use their streaming ASR for both input modes; dictation hides intermediate text. The existing audio-file Agent tool remains available for OpenAI-compatible file APIs.

Read aloud is independently visible when the speech output plugin and its keyed model settings are enabled. OpenAI uses `gpt-realtime-2.1-mini`, Doubao uses `doubao-seed-tts-3.0`, and Bailian uses `qwen3-tts-flash-realtime`. Choose an OpenAI voice from the list, or set a matching voice ID for other providers. The TTS settings offer a cancellable voice preview using the current unsaved model and voice; previewing does not save or enable the model. Preview clips are reused while the model settings page remains open, and Chinese previews include an English sentence. The desktop reads answers in bounded text segments and lets the user stop synthesis or playback. OpenAI's generative audio transcript is compared with the supplied text; changed wording is rejected. Model catalog access or saving a provider preset does not prove inference permission: confirm with a real recording and synthesis request.

The plugin HTTP interfaces are `/capabilities`, `/capture/start`, `/capture/push`, `/capture/finish`, `/capture/cancel` for ASR, and `/capabilities`, `/speech/start`, `/speech/read`, `/speech/cancel` for TTS. Each operation uses the existing authenticated account/Agent transport. PCM and output audio are transferred in bounded chunks. Sessions enforce caller ownership, sequencing, size limits, cancellation and expiry. Microphone capture and playback stay on the user's device, including with a remote Runtime. Disabling a plugin cancels its sessions.

Answer read-aloud audio is cached in the Runtime process for up to 12 hours. Cache entries are isolated by caller, speech connection (including credentials), and text. Replaying an unexpired entry avoids another synthesis request. The cache holds at most 32 entries or 64 MiB, evicts the least recently used audio when full, and is cleared when the plugin stops or the Runtime restarts. Settings voice previews keep their separate page-scoped cache.

### Extend media providers in a downstream distribution

Provider presets and protocol adapters are plugin-scoped extension points. Internal endpoints and authentication code belong in the downstream plugin, without changing desktop UI or publishing private integration details here.

Pass additional presets to `mediaModelForm({ services, ... })`; the same declaration supports image, ASR and TTS lists. Presets with an existing normalized URL override its label for this plugin only. Other plugins and built-in defaults are unchanged.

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

OpenAI-compatible gateways can use the standard model discovery and transport. For a different catalog, pass `{ discoverModels }` as the fourth argument to `registerMediaModelSettings`; it receives `baseUrl`, the resolved `apiKey`, `kind` and an `AbortSignal`. Return model IDs, including deployment aliases, or `undefined` to fall back to standard discovery.

For a private speech protocol, pass an optional third argument to `registerSpeechInput` with `sampleRate`, `supportsRealtime`, `openTranscription` and/or `transcribeFile`. Pass `{ synthesizeSpeech }` to `registerSpeechOutput` for custom TTS, including settings previews. Adapters receive `SpeechConnection` and cancellation signals; streaming implementations return `TranscriptionStream`. They must honor cancellation. The SDK retains authenticated routes, caller ownership, chunk limits and cleanup. Image generation remains in the image plugin's provider handler. Keep any Agent tools delegated to the same downstream adapters.
