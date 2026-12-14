# Choose a runtime and model

A runtime executes the agent and its tools. A model supplies its responses. Both need to be available before a chat can complete.

## Pick a starting point

| Your setup                             | First action                                                                       | Check                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------ |
| You already use Codex on this Mac      | Select Codex in the runtime settings and check the local installation and sign-in. | A model is available to the conversation.        |
| You want to use Pi                     | Select an available Pi CLI on the service host and add a reachable model.          | The configured model appears as a choice.        |
| You have an OpenClaw or OpenCode setup | Configure its runtime connection before choosing it for a conversation.            | The target runtime reports that it is available. |

If a managed Codex CLI download is interrupted, restart the Runtime and open Codex in Harnesses to download it again. The Runtime cleans up abandoned downloads on the service host. Another running installer can finish its download.

## Add a custom model

Open model settings and choose **Add model**. Enter the provider’s base URL, protocol, and exact model identifier. Use the credentials issued for that provider if required. Give the entry a recognizable display name. In the example below the display name is **Release assistant** and the model identifier is **release-assistant**. The example domain is illustrative.

![Custom models shows Release assistant, its model ID, Chat Completions protocol and a sample provider address.](../assets/model/example.png)

_Check the model ID and protocol on the saved row. A saved row alone does not test connectivity._

## Verify the selection

For Antigravity and Claude Code, Models lists the options returned by the connected CLI on the Runtime Service host. In chat, Antigravity reasoning levels returned by the CLI appear beside their model and keep their original execution IDs. Claude Code preserves its own local permission settings by default unless you choose an explicit session permission mode.

If Models reports an unavailable assistant, check the connection or choose another assistant there. Closing Settings dismisses the warning from the chat view.

Select the model for the conversation. In the main chat, send “Reply with the word ready.” After a reply, continue to [Track your first goal](first-goal.md). If it stalls, check [My assistant does not reply](../troubleshooting/no-reply.md) before changing connector permissions.

In an OpenCode 1.x side chat, select another available model to use it from the next message. The conversation keeps its native session and earlier messages, including after a Runtime Service restart.

To start a side chat with Pi, add a usable model under **Settings → Runtime → Pi**. Pi appears in New chat once a model is available.

A new side chat initially uses the beginning of your first message as its title. As soon as that message is saved, the harness that opened the chat makes one background attempt to name it in the language of your request. The title can appear while the first turn is waiting for approval.

Under **Settings → Models → Side chat title model**, you can pick a lightweight model. Leave the setting at its default to use the first turn’s model. If the opening harness cannot use the selected model or generation fails, the chat keeps its temporary title. In the default distribution, Codex and Pi support background title generation. DeepSeek Harness (DSH), Antigravity, Claude Code, and OpenCode keep the temporary title. You can rename the chat at any time. A generated title never replaces a name you set.

## Antigravity permissions

Antigravity conversations offer **Request approval** and **Full access** in the chat permission menu. Request approval is the default and shows native requests requiring a decision; HH-managed tools retain their own authorization checks. Full access automatically allows native requests that offer a one-time approval. The actual file and network access depends on the runtime environment. Background contexts that explicitly require approval remain restricted.

## Check background usage

Open **Model usage → Background quota** in Settings to see the current cycle's usage, quota, and next reset. Use the refresh button to check immediately, or expand the usage breakdown for the remaining tokens and source totals. Save changes to the daily quota or reset time with **Save budget**. Changes to **Background savings prompts** take effect immediately. The quota applies to automatic background work across assistants on the same local account.
