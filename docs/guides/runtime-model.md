# Choose a runtime and model

A runtime executes the agent and its tools. A model supplies its responses. Both need to be available before a chat can complete.

## Pick a starting point

You can use any of these seven runtimes for Main Chat in hi harness v1.2.0. Start with one you already use. Open **Settings → Runtime** and select its row to check the connection.

| Runtime          | First action                                                                              | Check                                                |
| ---------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Codex            | Check that Codex is installed and signed in on this computer.                             | A model is available in Main Chat.                   |
| Claude Code      | Install `claude` on the Runtime host. Run `claude auth login` or set `ANTHROPIC_API_KEY`. | Click **Check again** and look for available models. |
| OpenCode         | Connect an installed OpenCode 1.x CLI or a configured service.                            | OpenCode shows **Available**.                        |
| OpenClaw         | Click **Connect** to start a Gateway with the installed OpenClaw CLI.                     | OpenClaw shows **Available**.                        |
| Pi               | Select an available Pi CLI and add a reachable model.                                     | The model appears in the list.                       |
| Antigravity      | Run `agy acp --login` on the Runtime host to sign in.                                     | Click **Check again** and look for available models. |
| DeepSeek Harness | For a local installation, use **Configure DeepSeek** to set the provider and credentials. | The details show **Models ready**.                   |

Click **Set as runtime** and look for **Current runtime** on that row. If the Runtime Service runs on another computer, [install and sign in](../reference/runtimes.md#bundled-drivers) on that computer.

If a managed Codex CLI download is interrupted, restart the Runtime and open Codex in Harnesses to download it again. The Runtime cleans up abandoned downloads on the service host. Another running installer can finish its download.

In chat, type `@` to browse conversations from a reference source. If the Codex CLI is missing or its reader cannot start, select **Open runtime settings** in the Codex group to check the installation. After correcting the problem, reopen the menu to try again.

## Add a custom model

Open model settings and choose **Add model**. Enter the provider’s base URL, protocol, and exact model identifier. Use the credentials issued for that provider if required. Give the entry a recognizable display name. In the example below the display name is **Release assistant** and the model identifier is **release-assistant**. The example domain is illustrative.

![Custom models shows Release assistant, its model ID, Chat Completions protocol and a sample provider address.](../assets/model/example.png)

_Check the model ID and protocol on the saved row. A saved row alone does not test connectivity._

Optionally set **Max output tokens** to cap how many tokens each request may generate. Responses API models receive the limit as `max_output_tokens` on every request; leave it empty to use the provider default. Chat Completions providers cannot honor this limit, so the field is disabled for that protocol. The saved limit appears on the model row.

## Change the next run

Click the model name beside Send. Choose an installed runtime on the left rail to browse its models, then select a model or a thinking level to apply it. Star a model to find it under Favorites. Codex and Pi keep their standalone approval/permission shield beside `+` on the left of the composer; enabling Full access requires a second click.

The picker stays open after a selection. Hover over a model and click a level to choose both at once. Search includes collapsed models. Press ⌘1–9 on Mac or Ctrl+1–9 on Windows to select a numbered model without leaving the picker. Click the message field to start typing. Escape clears a search first, then closes the picker and returns focus to the model button.

New goals follow the main chat. For example, choosing Pi in the Friday release goal saves that goal’s runtime, model and access settings together. Changing the main chat later leaves that goal’s check-ins and event follow-ups on Pi. Changing just the model, thinking level or access mode also saves an independent choice. A run already in progress keeps its original settings. History sessions keep their original runtime.

## Verify the selection

Claude Code and Antigravity list the models reported by their CLIs on the Runtime host. Claude Code uses its local permissions unless you select a session permission mode. Antigravity shows the available reasoning levels and keeps each model’s original execution ID.

If the main chat model is unavailable, choose another model beside Send or check the connection in Runtime settings.

Select the model for the conversation. In the main chat, send “Reply with the word ready.” After a reply, continue to [Track your first goal](first-goal.md). If it stalls, check [My assistant does not reply](../troubleshooting/no-reply.md) before changing connector permissions.

While the assistant is working, type a follow-up and click the send arrow or press Enter. Once the assistant accepts it, the message shows “The assistant accepted your additional instructions.”

In an OpenCode 1.x side chat, select another available model to use it from the next message. The conversation keeps its native session and earlier messages, including after a Runtime Service restart.

To start a side chat with Pi, add a usable model under **Settings → Runtime → Pi**. Pi appears in New chat once a model is available.

A new side chat initially uses the beginning of your first message as its title. As soon as that message is saved, the harness that opened the chat makes one background attempt to name it in the language of your request. The title can appear while the first turn is waiting for approval.

By default, side chats use the first turn’s model to generate the title. Existing title model overrides still apply. If the opening harness cannot use the selected model or generation fails, the chat keeps its temporary title. In v1.2.0, Codex and Pi support background title generation. Other runtimes keep the temporary title. You can rename the chat at any time. A generated title never replaces a name you set.

## Fork a side chat

Right-click a side chat and select **Copy current chat** to copy the entire conversation. To start from an earlier point, hover over a reply and select **Fork from here** below it. Messages after that reply stay in the original chat.

The new chat opens automatically with a numbered name such as “Website design (2)”. Use **…** next to the chat to rename it at any time. The **Continued from chat** divider marks the end of the inherited history. Select it to open the original chat.

Each harness adapter declares the two actions separately. Codex currently supports both. Wait for the current reply to finish before copying a chat. The two chats share the workspace. Forking does not revert files, goals, scheduled tasks, or messages sent to other apps.

When you copy a Codex chat, hi harness checks that the entire history matches what you see. If another client has added messages, the copy stops. To keep just the visible conversation, select **Fork from here** on the last matching reply. A reply fork checks the history only through the selected reply.

If the new chat does not open, you can repeat the original action to retrieve the same branch. **Create another chat** starts a separate request and may create a second copy.

## Antigravity permissions

In v1.2.0, the chat permission menu offers **Request approval** and **Full access**. The installed CLI enforces the rules in `~/.gemini/antigravity-cli/settings.json`. If you rely on these rules, use a recent CLI. Version 1.5.26 can ignore deny rules in ACP sessions.

- **Request approval** is the default. You decide which requests to approve.
- **Full access** requires confirmation. hi harness approves native requests that offer a one-time approval, even when the CLI lacks Auto mode.

The host still controls file and network access. hi harness tools keep their own authorization checks, and background tasks that explicitly require approval still ask.

## Check subscription limits

Open the desktop pet panel on macOS or Windows. Hover over **Usage** beside the close button for a preview, or click to keep it open. Choose **All runtimes** or filter by runtime. Click the icon again, click outside the popover, or press Esc to return to your messages without losing your place.

Each time you open Usage, the panel requests the remaining percentages and reset times from connected runtimes. Codex reports subscription windows and any separate model limits. **Unavailable** means the runtime has no connection or supplies no balance. A reported **0%** means the window is exhausted.

## Check background usage

Open **Model usage → Background quota** in Settings to see the current cycle's usage, quota, and next reset. Use the refresh button to check immediately, or expand the usage breakdown for the remaining tokens and source totals. Save changes to the daily quota or reset time with **Save budget**. Changes to **Background savings prompts** take effect immediately. The quota applies to automatic background work across assistants on the same local account.

## Development builds

The following changes are available in builds from `main` after v1.2.0. These builds also support [Gemini CLI](../reference/runtimes.md#antigravity-and-gemini-cli-credentials).

In **Settings → Runtime**, the current runtime is listed first, followed by runtimes ready to use and runtimes that need setup or are unavailable. Open a runtime row for its connection status and settings.

### OpenCode 2.x in development builds

In **Settings → Runtime**, select **Set as runtime** next to OpenCode. hi harness checks the connection before switching. Open the row for version details. If the Runtime host has several installations, hi harness tries the first working `opencode` on its `PATH` before `opencode2` or a managed installation. OpenCode 1.x uses HTTP and 2.x uses ACP.

If the host has no working OpenCode CLI, select **Install** to install the latest stable 2.x release, then **Set as runtime**. This leaves existing installations in place.

On a private, single-owner desktop Runtime, OpenCode uses the sign-in and settings of the operating system user running the service. Shared or public services keep separate OpenCode data for each account and agent. An explicitly configured OpenCode home still applies. For OpenCode 2.x, an administrator can copy the command from **OpenCode sign-in**, run it on the Runtime host if needed, then select **Refresh sign-in status**.

The model picker shows the reasoning levels reported for each model. In Main and sidechats, **More sessions** can quote OpenCode history. Use the history sidechat picker to continue a native session.

When you switch models within an active OpenCode 2.x session, hi harness saves your selection after OpenCode confirms the switch. If OpenCode rejects the switch, the previous selection stays in place. If a turn is still running, wait for it to finish and try again.

OpenCode 2.x loads recent history first and fetches older messages as you page back. When you quote a chat, hi harness uses the messages you saw in hi harness. If you started the session in the OpenCode terminal and continued it here, the quote combines the terminal history with the messages saved here. History references preserve user-authored text, including literal XML tags.

Model usage includes cache reads and writes in input tokens and reasoning in output tokens. The cache hit rate is available when OpenCode reports cache reads.

OpenCode 2.x also supports background side chat title generation in these builds.

### Antigravity in development builds

In **Settings → Runtime → Antigravity**, you can use the existing CLI sign-in or enter a Gemini API key and choose **Verify and save**. The Runtime checks access to the model catalog without sending a chat message. If verification fails, the previous key stays in use.

If the Runtime cannot read a saved Antigravity or Gemini CLI key, it keeps the file and falls back to the CLI’s usual sign-in method. An administrator can choose **Reset saved key** in that CLI’s settings to remove the unreadable copy, then enter a new key.

With an API key, hi harness adds chat models from the Gemini API only when the installed CLI accepts their IDs in a temporary session. If a page fails to load, the picker keeps the CLI models and any models it has already loaded. It retries the catalog on the next refresh.

Saving or clearing an API key keeps your existing Antigravity side chats and host settings. Development builds install CLI version 1.5.31. The new **Accept edits** mode lets Antigravity edit files in the workspace automatically. Other actions, including commands, keep their approval rules.

### Claude Code in development builds

During initial setup, hi harness checks whether the Claude Code profile can start on the Runtime host, including profiles with a custom command. If no working CLI is available, a host administrator can select **Install** during setup or in **Settings → Runtime**. The Runtime installs and checks a private copy without changing the system `PATH`.

Claude Code uses the host’s existing sign-in and settings. If you need to sign in, run the command shown in Claude Code’s setup drawer or details on the Runtime host, then select **Check again**. Choose **Set as runtime** when the profile is ready.
