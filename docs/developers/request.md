# Follow a request

Use the Friday release goal to follow a request across the client, the gateway and the executor. The product owns the goal and its progress. A runtime driver owns the connection to the agent doing the work.

## Follow a remote request to the same Gateway

The SDK sends goals, conversations and attachments to the same Runtime over Direct or Hub. Both encrypted paths enter the restricted Gateway. The Runtime checks the device key, grant and account session. The Hub relays ciphertext.

Use `createDeviceClient(transport)` from a host-authorized client signed in with a registered or external account. With Direct HTTPS enabled, call `createPairing({ transport: 'direct-e2ee' })`. With Hub configured, call `createPairing({ transport: 'hub' })`. The original `createPairing()` keeps Direct TLS behavior. Each new invitation invalidates the previous one for that account.

After connecting over an encrypted route, call `session()` for the Runtime, account and available encrypted routes. Store profiles by Runtime and account. Keep verifying the same host key across routes. Revoking the device ends access through both.

## Manage a Gemini API key on the Runtime host

These key management endpoints are available in development builds from `main`. The v1.2.0 release uses the existing Antigravity CLI sign-in and does not include Gemini CLI.

For `antigravity` and `gemini`, the Client SDK reads settings with `GET /v1/harness-installations/{kind}/setup` and saves or clears a key with `POST /v1/harness-installations/{kind}/configure`. Both requests require host management access. On a desktop that owns the Runtime, the bridge verifies the signed-in account before using the device credential. OpenCode and OpenClaw `/connect` requests keep the account credential.

If `savedCredentialUnreadable` is true, the CLI can use its native sign-in. Ask the administrator to reset the saved key with `{ "clear": true }` before replacing it.

## Check a sidechat input after a timeout

When a sidechat times out preparing a user message before dispatch, the Runtime keeps the original turn at the front of the queue. It rechecks authorization and retries preparation once. A slow retry waits for completion, cancellation or service restart. For example, “Continue” queues behind the original question. When the snapshot includes `retryingPreparationTurnId`, show progress and use `cancelTurn(conversationId, retryingPreparationTurnId)` to stop only that turn. Do not resend the question.

Earlier versions could close a turn before dispatch. Only those failed inputs show `preparationTimedOut: true` on the message. They require manual resubmission if still needed. Neither flag authorizes replay when delivery is uncertain.

## Send images with a chat message

The first message in a new desktop sidechat can contain just an image. With no caption, the Runtime uses the first attachment’s filename for the title. Retrying the same submission reuses both the draft and message IDs and preserves a title you set manually.

The Gateway resolves uploaded attachment IDs on the Runtime host. The conversation queue selects attachments from the current user message and any held user messages being sent for the first time. Restoring history, quoting a message or recovering a missing reply keeps the text without reopening earlier attachments. For example, after a restart you can ask about a previous answer even if an old screenshot was deleted. Attach the image again if you want the model to inspect its pixels.

For runtimes that accept image blocks or image links, a turn can include up to eight distinct images of up to 20 MiB each. Inline images have a combined limit of 40 MiB before Base64 encoding. If preparation rejects a new image, correct the attachment and send again. When delivery is uncertain, retrying the same message ID checks the original execution without replaying it.

## Format an assistant reply

Desktop, Web and mobile render Markdown in assistant replies. They preserve line breaks in prose and support six heading levels, bold, italics, strikethrough, quotes, horizontal rules, nested lists, read-only task lists, aligned tables, HTTP(S) links and inline or fenced code. On mobile, link labels support inline formatting, and an escaped pipe in a table code span displays as a single pipe. User messages keep their original formatting characters. Raw HTML does not run.

For example, send this as the assistant reply to check numbering and task states. The first item starts at 3. The last item shows both the number 4 and an unchecked box. The nested items show a checked and an unchecked box. The link opens the guide, and the inline code keeps its asterisks and both spaces.

```md
3. Review **changes**
   - [x] Read the [guide][docs]

   - [ ] Check `**literal  text**`

4. [ ] Publish

[docs]: https://example.org/guide
```

## Read a local image in an assistant reply

On desktop, select a file link such as `[Report](weekly.md)` in a reply to preview the current file in the side panel. Relative paths start in the working directory of the original run. Absolute paths and local `file://` links must also stay within that directory. Windows drive paths accept both forward slashes and backslashes. No artifact registration is needed. For imported conversations, the host must verify the working directory before it can preview a file. In Main, Goals and sidechats, opening a file, revealing it, downloading it or adding it to a draft uses the original working directory, even after a fork. Links in run details use that run’s directory. History previews also support standalone links such as `<file:///project/report.md>`. They recheck whether the reply is visible. For locally saved sidechat files, access through a message, artifact or run requires the same principal and delegation as the original run. For an uploaded file in a user message, the desktop checks the attachment ID within the current workspace when you open it or show it in its folder. Leaving the conversation closes the preview. HTTP(S) links open in a sandboxed preview with scripts disabled. Choose **Open original link** for sites that require sign-in or block embedding.

An assistant can place `![Diagram](<architecture diagram.png>)` between two paragraphs. The Runtime stores the original Markdown. Mobile and Web receive a reference such as `/v1/chat/conversations/c1/messages/m1/inline-images/0`. An inline illustration does not create an attachment or an artifact.

Desktop keeps the original Markdown. For an assistant image such as `![Diagram](file:///work/diagram.png)` or `![Diagram](/work/diagram.png)`, the Gateway includes the target and its original index in `inlineFileImages`. Desktop requests the image by conversation ID, message ID and index. For phone uploads and desktop attachments, including drafts, Desktop uses `/v1/chat/attachments/{attachmentId}/content`. A local attachment link and its matching ID render once. Both routes require authentication. The preview reuses the loaded image without opening a file path.

Use the Client SDK's `splitChatInlineImages` with the conversation and message IDs. For a visible image, pass its returned path and the authenticated binary transport to `readChatInlineImage`. The Gateway resolves the zero-based index from the original reply and checks the account, conversation and file location on each read. The client cannot supply a filesystem path. Supported images are PNG, JPEG, GIF and WebP up to 10 MiB. If the original file moves or disappears, the image may be unavailable when the conversation reopens.

For an inherited reply in a copied or forked side chat, use the new chat and message IDs. The Runtime resolves the image using the original reply’s workspace and native session. The branch does not duplicate the image file.

## Track a worker dispatched from Main Chat

Main Chat can call `sidechat_dispatch` with a task such as `{"harness":"codex","title":"Check the build","prompt":"Run the release checks."}`. The Runtime saves the title and queues the prompt before returning `conversationId`, `title`, `harness` and `status`. If the requested harness is missing, the first configured sidechat profile handles the task. Compare `requestedHarness` with `harness` to detect that fallback.

The first turn and its automatic continuations use the permission of the Main Chat run that dispatched the worker. Check the returned `permission`. If the worker cannot apply the requested mode, it falls back to `ask` and returns `permissionFallback: "ask"`. If that fallback is unavailable, dispatch stops before the task enters the queue.

Find the same `conversationId` in `GET /v1/chat/sidechats`. The managed row has `sidechatOrigin: "hh"`, a `runtimeKind` and a display `sourceLabel`. Its status is `running` from queue acceptance through execution, `attention` for a pending approval, failure or unknown outcome, and `review` for 24 hours after success. Older successes, cancelled turns and idle drafts show `done`. Opening a returned thread clears its sidebar badge without changing the Runtime status.

For a dispatched sidechat, `handoff` tracks the turn that Main Chat requested. Later questions in the same sidechat do not replace that result.

| `handoff.status` | What is recorded                                                           |
| ---------------- | -------------------------------------------------------------------------- |
| `pending`        | No result from this sidechat is saved in Main Chat.                        |
| `received`       | The result of `turnId` is saved in Main Chat. No report of it is recorded. |
| `reported`       | Main Chat also wrote an output that reports the result of `turnId`.        |

For a received result, `sidechat_list` returns the exact citation as `resultRef`. Main Chat reports a result by citing `sidechat-result:<turnId>` in the `evidenceRefs` of `request_output`. Without that reference the status remains `received`, even if the output mentions the title or comes from the turn that received the result. The sidechat settles automatically once its latest turn is reported. `sidechat_list` returns the same `handoff`, and later turns in the sidechat receive its status without Main Chat content. None of these states shows that a desktop notification was delivered or that the user read the report.

The sidechat list excludes native Codex sessions outside hi harness. Opening the list does not scan the Codex history directory.

## Preview an idea

For a prompt, the desktop can request a preview with the same locale and validated selection used for starting the idea. For example, a built-in idea that takes no parameters accepts this call.

```ts
const { draft } = await client.previewIdea(idea, crypto.randomUUID(), {}, 'en');
```

This sets `previewOnly: true` on the idea start request. The host returns the prepared text without sending a chat message, creating follow-up records or consuming a memory suggestion. The desktop sends the displayed text only on an explicit send action. Navigation shortcuts use their registered destinations. A plugin with a selector keeps its own selection flow.

## Create and identify a goal

The client SDK’s `followGoal` sends `POST /v1/goals`. Send the user’s goal definition. The gateway binds the account and assistant from the authenticated request.

```json
{
  "title": "Friday release",
  "description": "Track the remaining release checks.",
  "rules": ["Keep the checksum task open until it has been verified."]
}
```

The response is a `Goal`. Retain its `goalId` for goal queries and its `revision` for guarded edits. `goalSessionId` identifies the goal’s execution context; `homeConversationId` identifies the home conversation. Let the service assign both.

## Save a manual goal edit

Goal titles are limited to 120 characters. For an active or paused goal, read `GET /v1/goals/{goalId}` when opening the editor. Send the complete form to `POST /v1/goals/{goalId}/edit` with the revision you read. Use an empty array to clear the rules. Pause, resume and end remain separate actions.

```json
{
  "title": "Friday release",
  "description": "Review the remaining checks and flag any release risk.",
  "rules": ["Wait for test results before approving the release."],
  "expectedRevision": 3
}
```

A changed form advances the revision once. On HTTP 409, keep the draft and fetch the latest goal before reconciling changes. A rejected or unchanged form sends no edit event.

The service delivers the changes as platform context to Main and the owning goal conversation with `wake: next`. Saving does not start a run. A successful response with a nonempty `notificationUnconfirmed` lists the destinations whose delivery is uncertain. Keep the saved revision and avoid resubmitting the edit.

## Know which record to read

| Record   | Fields that identify it                                               | What a client can conclude                                                             |
| -------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Goal     | `goalId`, `goalSessionId`, `state`, `revision`                        | An active goal can receive follow-up. An individual run can still be idle.             |
| Task     | `taskId`, `goalId` or `conversationId`, `worker`, `state`, `revision` | Exactly one owner is set. `worker` identifies who has primary responsibility.          |
| Progress | `progressId`, `subject`, `summary`, `content`, `recordedAt`, `actor`  | A published, append-only update. Publishing it leaves the task and goal states intact. |

## Trace the read back to the UI

1. Read open work through `GET /v1/goals/{goalId}/tasks`. Use each task’s own revision when editing it.
2. The goal conversation can ask its executor to read those tasks and publish progress. A normal chat reply and a saved progress record are distinct results.
3. Read `GET /v1/goals/{goalId}/progress` and match `subject.id` to the goal. Progress groups records by day and shows goal and task names when available. Select either name to open the corresponding entry in Goals.

Tasks opens on work that needs your attention. Each status group loads its own pages in a single scrolling list. Select a status to scroll to the group. The selected status follows the list as you scroll. Select a row to open its details and select it again to return to the list. Confirm a proposal or request changes from either view. Requesting changes from the list opens both the task details and the feedback field. Escape closes the field first. Both send the original confirmation ID and expected task revision to `POST /v1/tasks/{taskId}/confirm`. If delivery is uncertain, retry the same reply. For other tasks in active or paused goals, Edit uses the same revision-checked task endpoint as Goals. Tasks and rules in achieved or cancelled goals are read-only. A new reply returns a conflict and leaves the task unchanged.

Send task fields and the full list of completion criteria together to `POST /v1/goals/{goalId}/tasks`. For example, use `{"action":"update","taskId":"task-1","expectedRevision":3,"patch":{"description":"Check release notes","doneWhen":{"set":["Record the result"]}}}`. An empty array clears the criteria. A successful change advances the revision once. A version conflict leaves every field unchanged.

To change a task’s state, send `{"state":"done","expectedRevision":3}` to `POST /v1/tasks/{taskId}/state`. For a goal task, Main and the owning goal conversation receive the change. A task with a `conversationId` sends it only to that conversation. Both paths use `wake: next`. A delivery warning in `notificationWarnings` means the state is already saved. Check the conversation before taking further action.

For an executable example of the last two steps, see `tests/goals/goal-execution-progress.e2e.test.mjs`. It uses a controlled model response. The record definitions are in `packages/contracts/src/goal.ts` and `task.ts`; the client calls are in `packages/client-sdk/src/chat.ts`.

### Review scheduled runs

When filtering schedules by `goalId`, both the desktop and `schedules_list` use the target goal session. Only legacy schedules without a target use `source.goalId`.

To review a goal schedule, call `GET /v1/schedules/{scheduleId}/runs`. A page includes up to ten occurrences from the currently targeted goal conversation, newest first. URL-encode the returned `nextCursor` as `cursor` for the same schedule. Each occurrence shows its original input and recorded execution state. A trigger without a confirmed result does not count as success. This read never dispatches a run.

In the desktop goal workspace, open **Schedules** and expand an execution to see its recorded timing and instruction summary. Choose **Original instructions** for the exact input, including any scheduler context. Earlier runs load automatically as you scroll.

### Read progress by scope

With `goalId`, the first history page returns `totalCount` for all goal and task reports visible to the caller under that goal, independent of page size and day limits. The desktop workspace loads at most 20 reports across two active days per page by default. Scrolling, retrying and switching tabs leave the count unchanged. Each new report increases it once.

- Add `goalId` to filter before pagination. For example, `client.goalUpdatesFeedV2({ goalId, limit: 30 })` returns only that goal’s updates. Keep the same filter for older pages and incremental requests. Reset both cursor and sequence when switching goals.
- Use `GET /v1/goals/{goalId}/progress?scope=goal_only&limit=20` for overall updates. Only display the page as goal-wide when `scopeApplied` is `goal_only`. Older runtimes can ignore the filter. Omitting the scope returns mixed history. If `hasLegacy` is true, request `scope=legacy_only` separately for the read-only archive.
- Use `GET /v1/tasks/{taskId}/progress?goalId={goalId}&limit=20` for a single task. Keep filters fixed and return the opaque `nextCursor` unchanged as `cursor`. Sort formal updates by descending recording time, then by descending sequence for ties.
- For the global feed, start with `GET /v1/goal-updates/v2/feed?tz=Asia%2FShanghai&days=2&limit=30`. Use `afterSeq` with the last processed `latestSeq` for new writes, including backdated entries. Deliver each successful batch to open timelines even if a later request fails. History pagination must not move this watermark.

### Publish and open an update

A Goal agent calls `goals_publish_progress` with its `goalId` and a standalone `summary`. Pass `kind` (`update`, `insight` or `risk`) and one matching `emoji`. Supply `taskId` only for a specific task in this goal. Keep optional Markdown `content` within 800 UTF-16 code units. Attach longer material as Markdown or static HTML. Old entries remain readable.

```json
{
  "goalId": "example-goal",
  "kind": "update",
  "emoji": "📊",
  "summary": "The weekly usage report is ready.",
  "attachments": [{ "path": "reports/weekly.md", "title": "Weekly usage" }]
}
```

Use authorized workspace files. References depend on the original files remaining available. Read details from `GET /v1/goal-updates/v2/items/{progressId}` and use the returned attachment reference for `GET /v1/goal-updates/v2/items/{progressId}/attachments/{ref}/preview`. The daily count in the receipt is informational. A routine check with no useful change does not require a publication.

### Edit a goal schedule

Send `POST /v1/schedules/{scheduleId}/edit` with the stored version, for example `{"expectedVersion":1,"patch":{"state":"paused"}}`. The patch accepts `instruction`, `rule`, `timezone` and `state` (active or paused). Saving preserves the destination and does not trigger a run. Check for notification warnings before retrying.

A change to the time zone alone also notifies Main and the owning goal conversation. Previews, unchanged values and rejected edits send no notification.

To preview daily runs at 11:30 and 18:15 in Shanghai, send the following body to the same endpoint.

```json
{
  "expectedVersion": 1,
  "preview": {
    "rule": {
      "kind": "cron",
      "expression": "30 11 * * *",
      "additionalExpressions": ["15 18 * * *"]
    },
    "timezone": "Asia/Shanghai"
  }
}
```

The response contains `upcoming` with up to three UTC timestamps. A preview changes neither the schedule nor its conversations. Replace `preview` with `patch` to save. The two fields are mutually exclusive. The optional `additionalExpressions` array accepts up to 59 more cron expressions. Matching instants trigger only once.

## Switch a sidechat Runtime

For an idle sidechat, choose a profile from `ChatSnapshot.sidechatRuntimeIds` and send `POST /v1/chat/conversations/{conversationId}/runtime` with a body such as `{"profileId":"pi","model":{"id":"example"}}`. If the list is absent, keep the current profile. A pending turn blocks a switch.

The thread and its saved messages stay together. When the latest native session belongs to another profile or driver, the next turn starts a fresh session with up to 36,000 characters of recent saved chat. For longer histories, the Runtime also supplies a read-only snapshot under its data directory, limited to the latest 1,000,000 characters. Returning to a previously used profile after a turn elsewhere starts another fresh session.

Native copy and fork actions are unavailable when the saved thread spans multiple Runtimes. A single native session cannot verify the full timeline.
