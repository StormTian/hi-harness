# Use the Harness Adapter

Use the adapter when your application needs an agent runtime directly. Use the client SDK when you need product records such as goals, tasks and progress in a running hi harness service.

## Caller contract

| Operation                               | Input                                                                          | Return or responsibility                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `createHarness`                         | Selected driver name and that driver’s configuration.                          | A harness instance. The caller that creates it owns disposal.                               |
| `describeActions`                       | Context for the action you want to take.                                       | Action availability and constraints. Check this before offering an operation in your UI.    |
| `createConversation`                    | Optional session options, including working directory or model when supported. | A session with its adapter identity. Use it for subsequent operations.                      |
| `run`                                   | Session ID, input text and optional run options.                               | A `RunResult`. Handle `completed`, `failed`, `cancelled` and `unknown`.                     |
| `getSession`, `closeSession`, `dispose` | The session or harness owned by the caller.                                    | Inspect an uncertain outcome before closing the session. Release the harness when finished. |

## Transfer paginated history

Call `await source.transferConversation(target, nativeId, { model })` to create a new conversation with the visible history in chronological order. A driver returns the newest page first, with messages ordered from oldest to newest within each page. For example, if a correction appears on the newest page and the original instruction on an older page, the target receives the instruction before the correction. The transfer itself makes no model request.

## Resume or fork an older Codex side chat

Codex inherits the original tool declarations on resume and fork. If a thread saved the earlier `memory_get` description with the `M1` and `M3` examples, the Runtime binds that wording for this thread when the input schema matches. The Adapter still checks the full tool list. New threads use the current description.

Continue the original chat without editing its history. Use the tags from the latest recall or an explicit memory path. Expired tags stay expired.

## Runtime instructions in OpenCode 2.x and DeepSeek Harness

These ACP drivers send `systemPrompt` as part of a native user message. A confirmed delivery carries over to later turns and OpenCode forks. After detecting successful context compaction, the driver sends the current instructions with the next prompt.

If a turn ends with `unknown`, a partial reply alone cannot confirm that the CLI saved the instructions. When resuming after a restart or an uncertain delivery, the driver checks the native session’s history. OpenCode checks the fork’s own history if the parent’s delivery is uncertain. If the driver cannot verify delivery, it includes the instructions with the next prompt without replaying the interrupted turn.

Call `setSessionSystemPrompt` between turns to replace the instructions. Passing an empty string withdraws the previous instructions on the next turn if no extension supplies instructions. Earlier messages remain in the native history.

## Continue an OpenCode 1.x side chat

After closing the current binding, call `continueConversation(nativeId, { purpose: 'sidechat', model: { provider, id } })` with the same working directory, tools, instructions and extensions. The driver checks those settings against the original session and sends the selected model on the next message.

## Fork a saved Pi conversation

With an absolute `sessionDir` and a Pi CLI that supports native branching, call `forkConversation` between turns. Pi copies the active path through the current tip into a new native session without a model request. Save the returned session to continue the branch. The original stays available. Both sessions share the working directory and files. Select the branch's model and tools explicitly. A session approval granted in the source does not carry over.

Use the native ID of a saved conversation in the configured directory and working directory. A new empty session has no saved history yet. If the connection drops during creation, check native history before trying again.

```js
const options = { purpose: 'sidechat', model: { provider, id } };
const { actions } = await pi.describeActions({ nativeSessionId, options });
if (actions.forkConversation.available) {
  const branch = await pi.forkConversation(nativeSessionId, options);
  console.log(branch.nativeId);
}
```

## OpenCode tool arguments

OpenCode publishes tool arguments from the registered JSON Schemas. A string field can declare `format: "uri"` or combine multiple patterns with `allOf`. Local references can point to either draft-07 `definitions` or `$defs`, including recursive definitions. The native tool host validates each call against the original schema.

## Reference a session from another runtime

In the chat composer, open **+** or type `@` and a keyword. Choose **More chats** to search, page through results and select up to four conversations across sources. The Runtime checks access to the source profile even when the current chat uses another runtime. It saves a read-only snapshot of the selected text without resuming the original conversation. The message includes the first 3,000 characters and a path to the complete snapshot.

The picker checks for local executables and history files before offering a source. Codex keeps its project library. Pi needs a session log in the current account and profile's native directory. DeepSeek Harness needs a local session archive. It and OpenCode 2.x use ACP session lists. OpenCode 1.x and OpenClaw use their configured endpoints. OpenCode limits history to the configured directory, and OpenClaw needs session listing and chat history access for the bound agent.

On a private single-owner Runtime, Claude Code, Antigravity CLI and Gemini CLI can read local logs without starting a CLI. An owner who keeps the original guest data retains access after signing in, including on devices paired through Direct or Hub. If the guest space is unclaimed, an independent account needs an active pairing approved by the host, with all paired devices belonging to that account. Signing in on a device with a password alone does not grant access.

For example, create a reader with `createHarness('claude-code', { cwd, historyOnly: true })`, call `searchReferences({ query, cursor })` and `readReference(id)`, then dispose of the reader. Antigravity needs the full JSONL transcript. A missing or unreadable log prevents insertion.

## DeepSeek Harness attachments

DSH can receive a file as an ACP resource link. For a PNG added or dropped into the composer, HH sends inline image data when the route advertises image input. Otherwise DSH can use its native image reader on the validated attachment in the workspace.

## Interpret the result

When the Codex app server exits, pending approvals and questions expire. Host tools still waiting for permission cannot start. If reconnection is enabled, another session can reconnect immediately while the adapter reads the remaining output from the old process.

A matching `turn/completed` settles the turn with its final reply. Outside wake recovery, if standard output ends without that event or stays idle for 30 seconds after exit, the result is `unknown` with `runtime_connection_lost`. This idle limit applies only after exit. If the server exits with an unanswered interrupt request, the turn returns the same unknown result immediately.

Claude Code can exit before the adapter reads its final reply. A complete result settles the turn as soon as the adapter reads it. If standard output ends without a result after dispatch, the outcome is `unknown` with `runtime_connection_lost`, even if standard error stays open. If standard output stays open and no result arrives, the idle timeout still applies (three minutes by default). You can also cancel the turn.

A lost connection can leave the caller uncertain whether a tool produced a side effect. Preserve the session and run identity. Use the driver’s reconciliation capability if available. Repeating an instruction that may already have succeeded could perform it twice.

## Read subscription limits

Call `await harness.readRateLimits()` on a connected harness. Each window includes `remainingPercent` and may provide a model or limit name, `windowMinutes`, and `resetsAt` in Unix seconds. Codex reads the current account's limits from its app server. Drivers without a quota source return an empty list. Display missing data as unavailable and keep the provider's limits separate from local token accounting.

## Choose a reference module

Read `packages/harness-adapter/api.html` for the caller API and `packages/harness-adapter/driver-api.html` to implement a driver. Both manuals include an English view. In the same directory, `examples/` contains runnable examples and the README explains how to pack the adapter from a checkout. Driver-specific configuration is owned by the relevant `packages/harness-driver-*/src/contract.ts`. The public driver selection is in `distributions/public/harness.build.json`.

To track a mid-turn instruction, call `harness.steer(runId, instruction, { inputId, attemptId })`. Keep observing that run for a matching `steer.updated` event if delivery is unknown. Keep the same input identity across retries. Use a new attempt ID only after confirmed non-delivery. The run can finish successfully or fail independently of the input receipt.
