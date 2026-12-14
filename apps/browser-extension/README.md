# hi harness for Chrome

[简体中文](README.zh-CN.md)

Select a passage to ask your local agent about it, save it, or create a task for Main Chat.

## Install and pair

1. In packaged desktop builds that include the Chrome plugin, open **Settings → Connections → Browser Side Chat** and copy the bundled extension folder path (the desktop app syncs it into a fixed user-local folder and updates it with the app). After an app update, reload the unpacked extension at `chrome://extensions` or restart the browser to use the updated files. For local source builds, install dependencies with `pnpm install --frozen-lockfile`, run `pnpm build` (or `pnpm build:browser`), and select `apps/browser-extension/dist`.
2. In Chrome at `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select the copied extension folder (on macOS press `⌘⇧G` in the picker to paste the path).
3. On first use, open **Settings → Connections → Browser Side Chat → Connect** in the desktop app. Within two minutes, select that instance in the extension and click **Connect**. An instance with existing browser access is discoverable on launch. The desktop app shows **Paired** while the saved connection is usable, including when Chrome is closed. If the local connection cannot be restored, choose **Revoke access** to clear the authorization and pair again. If Settings reports **Damaged pairing records**, choose **Reset pairing**. This saves a private backup in the local browser data directory. Choose **Connect** to pair again.
4. Open the extension side panel. The extension follows the browser UI language by default (Chinese or English, with English as the fallback). Settings also offers 中文 and EN as explicit overrides. The side panel and selection tools follow the browser’s light or dark appearance. Selection controls work on ordinary HTTP(S) pages by default. In **Settings → Blocked sites**, add a domain to turn them off for that site and its subdomains. Choose a small blue dot, floating toolbar, or context menu only.

Clicking the blue dot at the end of the selected text or a selection toolbar action checks the local connection. On first use, **Connect desktop** opens the local instance picker. If the paired desktop is offline, **Connection settings** opens its details in the side panel, where you can check the connection or switch instances.

Upgrading from a trial build with the previous plugin ID requires pairing once more. Choose **Switch instance** in the side panel settings, then follow step 3. Chat history and tasks stay with the original instance. If you configured the browser plugin in `hh.json` manually, rename its key under `plugins` or `pluginDefaults` to `hi-harness-chrome` before starting the new version. Keep the existing values.

The browser shares one active side chat across tabs and windows for the paired agent. Use the compose button at the top left or **New side chat** in the selection toolbar to start a fresh conversation. Open the centered chat switch to resume an unarchived desktop side chat, listed newest first. Sending the first message or choosing a model creates its desktop conversation. Closing the panel keeps the current chat. Restarting the browser starts a fresh chat. Use Main Chat to continue in the main conversation. Changing tabs updates the page attachment. Remove the page chip to send just your question.

Choose the model at the bottom of the side-chat composer. Models with multiple reasoning levels have an adjustment button. The browser and desktop share the selected model and reasoning effort for the next turn in that conversation.

Start with `/`, `\` or `@` in either composer. **Task for Agent** (`td`, `db`), **Task for me** (`me`, `我`) and **Remember** (`sv`, `jxl`) send your note and attached source to Main Chat. Task for Agent assigns the work to the agent. Sending Task for me authorizes Main to record a task for you to carry out. **Explain** (`ex`, `js`), **Polish** (`pl`, `rs`) and **Translate** (`tr`, `fy`) start in your side chat and can be sent to Main instead. Choose a command with the arrow keys and Enter, then add any instructions before sending. Translate infers the target language when you leave it open. The floating editor previews two lines of the quote and lets you expand it. Messages carry the full selection.

Expand the quote on a sent message to read the original passage and open the source. **Settings → Action history** shows submitted actions, newest first, including the page, selection, time, command and note. The paired local Runtime keeps this history across browser restarts.

Both clients display the question you typed. The status under your message follows its turn from sending through execution. Emoji rotate while the agent works and stay still when reduced motion is enabled. Requests for approval or an answer point to the desktop app. The indicator clears on success, including after intermediate replies. Agent replies support Markdown. Viewing a reply in a foreground side panel marks its matching result as read on the Mac.

A translucent frosted edge pulses around the submitted passage while the text stays sharp. Select the small rotating dot to see the status or stop its turn. The menu identifies shared turns before stopping them. Waiting and reduced-motion modes keep a static control. Marks clear when the corresponding turn ends, even with the sidebar closed.

Both task commands deliver a request to Main. After a cross-chat send succeeds, the side panel opens the receiving conversation so you can see the message and reply. Main uses its existing task and Goal tools to assign work and reports back in the conversation. Tasks created by earlier extension versions retain their receipts in action history.

The first sidebar message from a page includes its title, URL, window and tab IDs. Ordinary follow-ups carry a short page reference. A command keeps its own source link. Selection chat captures the quote and its location. The agent can request the current document when it needs more context.

### Reading and operating the browser

Temporary chats use the native side-chat capabilities of Codex or Pi. An attached selection includes its source text. The tool reads the attached page when needed. On a runtime without native side chats, select Main Chat.

Pair the installed extension with this agent to enable the hi harness for Chrome plugin. Its single tool, `get_browser_state`, works in Main, Goals and app-created Codex/Pi side chats. Use `read` for the tab identity, `read_viewport` for text on screen, and `read` with `includeContent: true` for a saved full-page snapshot. Headings and paragraphs are read in page order, including the page introduction and subsequent articles. For in-place translation, call `read_blocks`, translate that batch, then call `preview` with its `target.documentId` and block IDs. Use the returned `nextRead` arguments for each subsequent batch until it is null. If a source paragraph exceeds 8,000 characters, the tool reports that it was skipped so the agent can tell the user the translation is partial. The extension shows plain text beside the original, skips editors and forms, and clears previews on restore or reload. Ordinary messages carry only a page reference. If the browser is closed, the tool reports offline. Revoking access or disabling the plugin removes it from the available tools.

When you ask for ongoing follow-up in a browser chat, the agent can use `send_to_main` to forward that human message and its source. The sidebar also accepts either task command without a selection. Keep the page chip to include the URL, or remove it to send just your note.

Automatic snapshots live in `browser-context/`. Identical page and viewport content shares one file. The Runtime expires these files after seven days of inactivity, on startup and daily, and defers cleanup while conversation work is pending. A snapshot reference in an older chat may expire. Use Remember for material you want to keep.

The browser sends each command through the normal chat path, with a command-specific instruction for the receiving agent. The chat shows the command, your note and the cited selection. Main decides what to retain when you choose Remember.

Disconnect and Switch instance both stop the browser from using the old connection and preserve drafts for that instance. The extension attempts to revoke the desktop grant. If that desktop is offline, confirm revocation in its Connections settings later.

## Local pages and images

Click a file link in an assistant reply to open the file in a new browser tab. Local links are checked against the workspace and the conversation’s authorized directories when opened.

To use the blue dot or selection toolbar on a local HTML page, open extension Settings → Local files, enable **Allow access to file URLs** in Chrome and reload the tab. The extension reads the open document through Chrome. Browsing recap covers HTTP and HTTPS pages.

In the side panel, choose **+ → Add images** or paste an image into the composer. You can send an image on its own and remove a thumbnail before sending. Each message accepts up to eight PNG, JPEG, GIF or WebP files, up to 20 MiB each. Images are imported into the paired agent’s workspace and use the same chat attachment format as the desktop app.

Each browser message includes the image delivery instructions, including follow-ups on the same page. In a read-only Codex side chat, the agent can link the PNG that ImageGen saved for that thread. An image from the agent appears when its reply references a raster file in an authorized workspace, its own Codex thread’s image output directory, or a published image artifact for that turn. Click a thumbnail to save its original bytes. Image uploads and downloads use the paired local connection.

## Optional browsing recap and data use

Browsing recap starts off. Its opt-in is in extension settings, where the reader can also view the qualifying pages and time spent. Enable it only for the local account that should receive summaries. For each reporting window, the extension aggregates foreground time on eligible HTTP(S) sites, combines repeat visits, and reports up to 30 pages with at least 20 seconds each. The reporting interval defaults to 30 minutes. Other choices are 1, 4 or 6 hours, 1 day and 1 week. Recap skips URLs longer than 8,192 characters after removing tracking and credential parameters. Changing the interval starts a new reporting window. Quiet and empty windows submit nothing.

The active Chrome window, its current tab, and system idle/lock status determine foreground time. Page input supplies an activity timestamp. The extension does not retain keystrokes, pointer coordinates, or page bodies for this feature. Background tabs, private browsing, and long unobserved sleep gaps are excluded. Chrome can delay timers while asleep. Collection begins when recap is enabled.

Page reads and selections can include visible text, the source URL, page title, timestamps and your note. Recap sends qualifying titles, URLs and foreground seconds to the paired Runtime. Its configured model may process these inputs. Drafts live in extension session storage. Binding credentials and recap state stay in local extension storage. Disabling recap or changing the binding clears local recap state. Conversation history follows the Runtime’s normal retention policy.

## Connection and synchronization

Chrome launches the registered `com.hiharness.browser` Native Messaging host. It enumerates private per-user discovery entries and checks each live Runtime's launch identity through its local socket. It never scans ports. The stable instance identity follows the Runtime data directory. A Chrome profile stores its own opaque binding. The plugin stores the desktop credential in the host’s scoped secret store and revalidates the account, agent and principal on use. The Web page and extension receive no Gateway bearer token. The native manifest accepts only the extension ID associated with the manifest's public key. A Web Store release must use the matching publisher identity or update both allowlists together.

Main is resolved through the public chat SDK. On open, the Runtime reads a snapshot, watches from its cursor, and sends fresh projections as messages change. Open panels in one paired browser profile share a single live subscription per destination. A newly opened panel receives its current snapshot, and closing the last panel releases the subscription. The panel reads Main history in pages of 60 records, using a conversation cursor to continue past hidden events. Codex and Pi provide native history windows for the side chat. A message too large for one native frame appears as a labeled preview. Open its desktop conversation to read the full message. If the two timelines have no shared boundary, Browse history offers Conversation records (including quotes) and Runtime replies, each with its own paging cursor. If the desktop connection drops during a selection submission, its quote and note appear in that conversation in the side panel. You can close the floating editor and retry with the original request ID after reconnecting. The browser keeps these drafts for the current browser session. The user must select and pair a different instance before it can receive anything.

The browser app owns its UI, capture, language, aggregation, and reconnect logic. hi harness loads the [hi harness for Chrome plugin](../../plugins/extensions/hi-harness-chrome/README.md). It owns local transport, sends messages through the host conversation service, and reads history through the Client SDK. The desktop settings row approves or revokes access for the signed-in agent. The extension has no generic filesystem, command execution, or network proxy operation.
