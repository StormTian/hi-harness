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

Main Chat shows a spinner under the command while the Runtime installs a plugin, checks for updates or applies them. The command and its result stay visible in chat. The Runtime excludes both from later model input. In **Settings → Plugins**, the Install or Update button shows progress while the operation runs.

**Install only packages you trust.** The Runtime uses the public npm registry with install scripts disabled. The extension and its dependencies run as Node code with the Runtime's OS privileges. SDK grants do not sandbox that code. File paths, URLs, aliases and version ranges are rejected.

For TypeScript plugins, install `@hi-harness/plugin-sdk` with npm. Wrap the default export below in `defineExtension({ ... })` from that package to type-check the manifest and get completion on `ctx`. For a channel, use `defineChannel`. A UI can import `PluginUiModule` with `import type` from `@hi-harness/plugin-sdk/browser`. Plain JavaScript plugins can export the same object directly.

Include the following `package.json` and compiled `index.js` in the npm archive. For a named export, set `hhPlugin.export`. Entries are package-relative JavaScript files.

**Keep `manifest.version` identical to the `version` in `package.json`.** The npm loader checks the exported value before activation, even if the plugin computes it at runtime. A mismatch blocks installation or replacement. Rebuild the entry after bumping the version. If a development directory specifies a package version, its exported manifest must match that version too.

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

After installation, ask the assistant to use the clock. Even existing sessions can use `plugins_discover` and `plugins_execute` with `pluginId: "example-clock"`, `name: "utc_now"` and `arguments: {}`. The basic extension grants are `tools:register`, `http:register`, `prompt:transform`, `storage:read` and `storage:write` for private plugin data. You can also install channel plugins. Other plugin kinds still use distribution packaging.

The first unpinned install resolves the latest version. The Runtime restores the installed version on restart. If the first activation fails, the Runtime removes the staged files. Installing the same package again reuses the installed version and enables it for the selected assistant. To switch versions, run `hh install @example/clock@1.2.3` with the exact version you want. The Runtime keeps the configuration and activates the requested version before replacing the installed copy. If activation fails while switching a disabled plugin, the old version and its disabled state survive the failure and a Runtime restart. Conflicting plugin IDs and downgrades of the plugin’s private data schema are rejected.

In **Settings → Plugins**, select **Install plugin** (+) in the title bar to install an npm package, or **Try local plugin** (folder) to test a local build. These actions stay visible as you scroll. To update an installed plugin, choose **Update** in its row.

When the package requests additional permissions, the dialog lists the exact package version and permissions. Select **Grant & install** or **Grant & update** to approve that version, or cancel to leave the plugin as it was. Updating a disabled plugin keeps it disabled.

When you edit settings or enable or disable an npm plugin or a local trial, the desktop targets the instance you selected. If another client replaces it, revokes a permission or restarts the Runtime, reopen the current plugin before trying again. A draft from the old instance cannot overwrite the replacement’s configuration.

### Runtime compatibility

`hhPlugin.runtimeApi` is an optional npm SemVer range. The current Runtime plugin API is `1.1.0`. Choose the range for the host APIs your plugin uses. The desktop release, npm SDK version and plugin's own version are independent. Packages that omit the field keep their existing behavior.

For registry installs and updates the Runtime checks the release metadata before downloading the archive, then checks the installed package before importing its JavaScript. An incompatible candidate leaves the installed version, configuration and enablement in place. An incompatible first install leaves the plugin uninstalled. `hh update --check` reports `incompatible_runtime` with the required range and the host API version. An invalid range is rejected.

### Troubleshoot installation and updates

If the Runtime cannot find npm alongside Node, it downloads a pinned npm installer on demand and verifies its SHA-512 digest. Concurrent requests and permission confirmations share the installer archive in memory until the Runtime exits. Each request unpacks its own copy. This cache excludes plugin packages and release metadata, so installs still need registry access. The Runtime limits retries for transient network errors and discards failed downloads and archives with invalid checksums.

In **Settings → Plugins**, follow the message for the step that failed.

- If the version check or download fails, verify the package name, version and access to npm from the Runtime host. For an incompatible release, compare the required and current API versions and choose a compatible release.
- For an invalid package, check the entry and manifest with `hh plugin validate`. For a conflict, check the plugin ID and the private data schema version. For activation or recovery failures, check the plugin state and Runtime logs before retrying.
- If the list fails to refresh after a confirmed install or update, the confirmation still stands. Changes are paused while the list is stale. Reconnect and select **Refresh list** to reload the status without repeating the operation. If the original request lost its reply, check the installed version and state before submitting it again.

### Create a plugin with a settings page

Run the following in an empty working directory. The generator refuses to overwrite an existing project. It creates a configurable greeting, an English and Chinese settings page and a test. The project needs no dependency installation or Runtime connection.

```sh
hh plugin create @example/hello-harness
cd hello-harness
npm test
hh plugin validate .
npm pack --ignore-scripts
hh plugin validate example-hello-harness-0.1.0.tgz
```

After editing `ui/index.js`, run `npm run build` to refresh its digest before validating and packing again. Use the steps below to try the archive.

### Validate a plugin before publishing

Run `hh plugin validate [directory|file.tgz]` on the machine that holds the built files. Omitting the path checks the current directory. In a built host checkout, try the bundled fixture.

```sh
pnpm hh plugin validate ./tests/fixtures/clock
npm pack ./tests/fixtures/clock --ignore-scripts
pnpm hh plugin validate ./example-clock-1.2.3.tgz
```

The command works offline without a running Runtime, `HH_URL` or `HH_API_TOKEN`. It reads the files without importing the plugin, installing dependencies or executing package scripts. It checks package identity, the Runtime API range, entry and export, permission declarations, local imports, and UI file paths and SHA-256 digests. For literal manifests, including those wrapped in `defineExtension` or `defineChannel`, it also compares the kind, contract, version and requested capabilities with the package metadata.

A successful check prints JSON. Review `warnings` for computed imports or definitions that need a local trial. A failed check prints the reason and exits with a nonzero code. Directory checks consider the `files` patterns. Validate the actual archive before publishing so that ignore rules or a packaging step cannot hide missing files. Archive limits are 4,096 entries, 8 MiB per file and 64 MiB in total. Use regular files under `package/`.

**SDK dependencies.** Use `@hi-harness/plugin-sdk` and `@hi-harness/plugin-sdk/browser` for public APIs. Import types such as `PluginManifest` and `JsonValue` from the SDK. Declare packages imported by the shipped JavaScript as runtime dependencies. The validator rejects private workspace packages such as `@hi-harness/contracts`, old `@hh/` imports, host-only SDK exports and local dependency paths. Checks cover npm aliases, static member access on SDK namespace imports and relative or absolute paths in runtime dependencies. Ordinary npm dependencies are supported. Static checks do not verify third-party code or guarantee successful activation.

For a relative CommonJS call like `require('./helper')`, the validator and the development launcher check the exact file, then `helper.js` and `helper.json`. Use the exact file path in an ES module import.

### Try a local directory or packed archive

**Try the build in the desktop app.** In **Settings → Plugins → Try local plugin**, choose a built folder or an npm `.tgz`. **Review files** sends the selected content to the connected Runtime, which checks the package without running it. A folder sends only `package.json`, the entry script and declared UI files. Bundle the entry first or use a packed archive for relative imports. An archive sends the whole file. Keep the selection and unpacked contents within 8 MiB and 512 files. No dependencies or install scripts run during setup.

Check the Runtime, package identity and permissions before confirming trust and selecting **Start trial**. A trial cannot replace an existing ID. **End trial** or restart the Runtime to discard trial settings, private records and credentials. Disabling and enabling the same trial preserves that data. Ending a channel trial drains pending writes and releases its in-memory state. A new trial starts empty. Use test accounts because the plugin can still access the host and external services.

**Start a development Runtime.** From the host checkout, start a development Runtime with one of these commands. The clock fixture works without an npm publication.

```sh
pnpm runtime:dev --local-plugin ./tests/fixtures/clock

# Stop the first Runtime, then test exactly what the package ships.
npm pack ./tests/fixtures/clock
pnpm runtime:dev --local-plugin ./example-clock-1.2.3.tgz
```

For the desktop use `pnpm dev --local-plugin <path>` on macOS or `pnpm desktop:windows:dev --local-plugin <path>` on Windows with a locally managed Runtime. Open **Settings → Plugins**, enable **Test clock**, then open its settings page. Repeat the flag to load multiple plugins with unique IDs.

For directory trials, `pnpm dev` checks the running Runtime **without executing plugin code in the launcher**. Reuse requires matching IDs and source fingerprints for every trial started with `--local-plugin`. If you omit the flag, stop any Runtime launched with it first. Trials started in Settings are independent of the launch flags. Each fingerprint covers the resolved directory path, `package.json` metadata, the compiled entry, its transitive relative imports and declared UI files. An installed npm plugin with the same ID cannot satisfy this check. If the sources differ, a computed import or dynamic manifest prevents verification, or you are testing a `.tgz`, stop the running Runtime and restart with all intended `--local-plugin` flags.

Compile a source directory's JavaScript entry first. Directory loading computes UI digests from the working files. An archive installs into a temporary directory with dependency install scripts disabled and verifies the UI digests shipped in the archive. The archive trial uses the declared permissions. Only load trusted development packages. Use registry names with `hh install`.

Trial configuration, enablement, private `ctx.storage` records and `ctx.secrets` stay in memory for each assistant. A trial npm channel has its own connection, checkpoints and sync status. Disabling and re-enabling a trial keeps its records for this Runtime session. Restarting, including an automatic development restart, clears them. Restart without the flag to recover the installed plugin’s original version, settings, records and credentials, even when both plugins have the same ID.

**Side effects still apply.** Trial code runs with the Runtime’s OS privileges. Shared storage hooks, events sent to the host, files written directly and calls to external services can affect real data. Use a separate development data directory and test accounts for those operations.

### Check for and apply updates

Run these commands in a terminal or submit them directly in Main Chat. Use `./hh` in the Runtime product directory, `hh.cmd` on Windows or `pnpm hh` in a built checkout.

- `hh update --check` lists available versions without downloading or activating new code.
- `hh update` checks and updates all npm plugins installed for the selected assistant.
- `hh update @example/clock` limits the update to one installed package. Add `--check` to preview it.

After you open **Settings → Plugins** with installed npm plugins, an authorized desktop session checks for updates and repeats the check every 24 hours, even with Settings closed. A hint appears in Settings. You decide whether to install the update. Run `hh update --check` for a fresh result at any time. Read-only checks share pending requests for the same package and run up to four registry lookups at a time. You can revoke access or disable a plugin while checks are pending. Results for replaced installations are discarded.

While `hh update` checks the registry and downloads a package, another client can still revoke permissions, disable a plugin or save configuration. If the target installation or its settings change before the switch, the Runtime discards the staged update. Review the current state before retrying.

The command queries npm’s `latest` tag. It skips bundled plugins and only installs higher versions according to SemVer. This includes major releases and extensions originally installed at an exact version. Review updates with `--check` before running new code. Configuration and enabled or disabled state are preserved. A failed check or activation leaves the previous version in place and other updates continue. Successful updates persist across restarts.

The CLI prints a JSON array with a status for each package. `current` means no newer version was found, `available` means a newer version was found during a check, and `updated` means the new version was installed. A `failed` result sets the exit code to 1.

### Inspect, disable or roll back a plugin

Run `hh plugin list` for the selected assistant, then use the manifest ID with `hh plugin info hello-harness`, `hh plugin disable hello-harness` or `hh plugin enable hello-harness`. These commands use your Runtime connection and omit configuration values from their output.

- In **Settings → Plugins → Details**, check the package, source, version, author and Runtime API range when supplied. Compare permissions with the previous version. The latest activation time and up to 20 recent events are kept in memory. Diagnostics include failed notification handlers and resource callbacks. They use host event codes and omit raw exceptions and command output.
- For an installed npm plugin, choose **Revoke** to withdraw a permission. This stops the plugin and keeps it disabled across restarts. Use **Review permissions** to approve all required permissions again. Enabling alone cannot restore them. Approval restores the revoked permissions for the selected installation and enables it without downloading or switching versions. One confirmation covers the full set, including any basic capabilities declared only in the JavaScript manifest. The limit for `hhPlugin.permissions` remains 32.
- **Roll back** downloads an exact version from the registry. The history keeps up to ten other versions successfully installed for this assistant. Check any permissions requested again. Successful changes keep the current configuration and enabled or disabled state. Rollback does not restore an earlier data snapshot. If the package is unavailable, incompatible or requires downgrading the data schema, the current version stays installed.

### Uninstall and manage local data

Run `hh uninstall <target> [--id|--package] [--purge]` in a terminal or Main Chat. Use a plugin ID or npm package name without a version. If the target matches two different plugins, the Runtime rejects the command without removing either. Built-in plugins cannot be uninstalled.

| Command                                   | Effect                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------- |
| `hh uninstall @example/clock --package`   | Select the npm package and keep its private data.                               |
| `hh uninstall example-clock --id`         | Select the manifest ID and keep its private data.                               |
| `hh uninstall example-clock --id --purge` | Select the manifest ID and permanently delete its Runtime-managed private data. |

In **Settings → Plugins**, **Uninstall** targets the selected installation. If the Runtime restarts, another client replaces the package, or permissions are revoked again, the Runtime rejects the old confirmation. Review the refreshed details before trying again. The deletion checkbox starts unchecked. The desktop and Main Chat confirm whether the data was kept or deleted. The CLI reports `data` as `retained` or `purged`.

**By default**, the Runtime stops the plugin and removes its registration, settings and grants. It keeps private records and their schema version, plugin credentials, and local channel connections, checkpoints and sync state. A reinstall can reuse them only under the same account and assistant with the same npm package name, manifest ID and kind. Approve any required permissions again. A newer schema requires migration, and a downgrade is rejected.

**To delete that data**, add `--purge` when uninstalling or check **Also permanently delete this plugin’s local data** before confirming. This also removes local channel webhook secrets, checkpoints and sync groups, including groups hidden by read hooks. Delete hooks still apply. Shared event history, files the plugin wrote directly and data in external services remain. Revoke remote access separately. Older credentials in shared storage may remain on disk if only a one-way hash identifies them. The plugin loses access to those credentials.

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

### Configure a channel in Connections

Channels that only need `create` keep their existing flow. With SDK 0.2.0 and Runtime API `^1.1.0`, a channel can instead define `setup({ config, signal, secrets, http })`. It runs once per assistant activation and returns `{ create, authorization? }`. Use the setup signal for registration lifetime and the adapter signal for a single connection.

- Keep `channel:register` in `hhPlugin.permissions`. Include each additional grant you use (`http:register`, `secrets:manage`) in both that array and `manifest.capabilities`.
- Register plugin HTTP handlers in setup. Validate changes in the POST handler. Use `secrets.read/write/delete` for credentials. A restoring channel may read its saved credentials during activation. Writes and deletes require an enabled plugin. Return only public settings and authorization state to the UI.
- Set `presentation.setupBeforeConnect: true` to open details before sign-in. In `hhPlugin.ui.contributions`, append a slot targeting your own manifest ID. A negative order puts the tab before Details. For a plugin named `news`, use this entry.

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

Use the desktop entry and file hashes described below. The entry's `mount(element, context)` returns an object with `unmount()`. Use `context.client.request('GET', '/profile')` and `context.client.request('POST', '/profile', changes)` from the tab. The same tab remains available after connecting. The host owns Connect and Disconnect. Implement `authorization.revoke` to clear the local grant. For polling diagnostics, declare `syncGroups` and report progress using the adapter context's `reportSyncStatus(status, 'poll')`.

For a channel with `setupBeforeConnect`, put the form in the first plugin tab and return an async `beforeSubmit()` alongside `unmount()`. The desktop keeps this tab mounted while the user reads **Details**. When the user selects **Connect**, the desktop waits for the hook before starting authorization. Validate and save the form in the hook. If validation or saving fails, show the error with `context.showFeedback` and reject the promise. The form stays open for correction. Plugins without this hook can still save settings separately.

### Add a desktop settings page

The repository includes an unpublished local test package in `tests/fixtures/clock`. In `package.json`, declare `contractVersion: 1`, `entries.desktop`, `files` and `contributions` under `hhPlugin.ui`. The browser JS entry exports `mount(element, context)`. List each file with its `path` relative to the package's `ui/` directory and its hex `sha256` digest. Update the digests when editing files. To add a settings page, use `kind: "page"`, `target: "app.navigation"` and `mode: "append"`. Only install trusted UI code, as it runs in the desktop WebView.

After installing the local fixture, open **Settings → Test clock**. The page reads the time, account and assistant ID from the plugin's `GET /status`. Switch between local time and UTC or sync manually. Disabling the plugin removes the page and revokes its asset URLs. Run `node --import ./scripts/dev/distribution.mjs --test tests/plugins/npm-install.integration.test.mjs` from the repository root to test installation and asset retrieval against a temporary local npm registry.

## Verify the example

Run the local development service. In plugin settings, enable **Debug tools** for the assistant you are testing. From an authenticated client, read `GET /v1/plugins/debug-tools/http/status`. The SDK equivalent is `pluginRequest('debug-tools', 'GET', '/status')`.

An example response immediately after startup, using the default prompt prefix:

```json
{ "fixture": true, "promptPrefix": "[DEBUG PLUGIN]", "reads": 0, "writes": 0 }
```

The counters belong to this plugin instance. A changed counter is fine. For a first edit, add an example field to the response body, rebuild, reopen the service and read the same endpoint. Finding the field verifies that the host loaded your change.

## Create a desktop theme

In **Settings → Appearance**, choose **Design a theme**. Describe the style in the editable Main Chat draft, optionally attach a reference image, then send it. For example, ask for a quiet tea garden with sage green chat bubbles and a darker evening version. You can also ask for a custom HH theme directly in Main Chat. To remix an existing theme, export it and attach a copy.

The built-in `hh-theme-builder` skill prepares a JSON file for colors alone or a ZIP with `theme.json` and local images in `assets/`. Choose **Import** in Appearance to apply the file. Use a new theme ID for a remix. To switch back, select your previous theme.

In Main Chat, ask to import the generated file and apply it, install only, list themes or switch to an installed theme. Name a custom theme to remove it, or say “delete this theme” to remove the current custom theme and restore the default. Built-in themes cannot be removed. The local runtime saves the selection even when the desktop is closed. Colors, wallpapers and decoration settings are saved separately for each local account and theme. Removing a custom theme clears its settings and keeps the original import file.

## Add a forward-facing pose to a Pet

Set the optional `pet.lookForward` to a zero-based index in the main atlas or to the path of a standalone PNG or GIF such as `assets/forward.gif`. Include a standalone image in the package with the same canvas size as the Pet. The desktop displays this pose while the pointer is over the center. When the field is omitted in either schema version, the desktop plays the current action.

## Add a message source

A channel plugin has a different boundary. It converts an upstream item into an `Event`, then uses the supplied channel context to publish it and save a checkpoint. Use a stable `request_id` for the same source item. An event receipt contains `eventId` and a status of `persisted` or `duplicate`. Advance the source checkpoint after durable acknowledgement. Preserve the source position if the result is unknown.

For a bundled channel that needs settings before it can connect, set `presentation.setupBeforeConnect` to create a disconnected named record. Implement `managementHttp.resetsConnection` to serialize management requests and identify saves or clears that change the session. In those handlers, await `control.disconnect()` before changing credentials and `control.connect()` to restart through the host. Call `context.reportDisconnected?.()` when a persistent transport closes unexpectedly. See `plugins/channels/mcp/src/deployment.ts`.

The Composio channel installs its CLI on first connection. It supports Windows x64, macOS arm64 and x64, and Linux arm64 and x64.

The public distribution connects Gmail through Composio. For example, a search for Gmail in `GET /v1/channel-applications?search=gmail` returns the Gmail toolkit with `pluginId` set to `composio` and `applicationId` set to `gmail`.

To show applications before remote images arrive, request `GET /v1/channel-applications?logos=deferred&search=gmail`. A plugin can return a cached `presentation.logo` and a `logoKey` of 64 lowercase hexadecimal characters. If the image is missing or unreadable, resolve that key with `GET /v1/channel-applications/{pluginId}/logos/{key}`. The plugin's optional `applicationLogo(context, key)` supplies the response's `logo` field, an image data URL or an empty string if unavailable. Clients that omit `logos` retain the original behavior.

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
