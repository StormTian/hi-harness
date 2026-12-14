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

## Continue an OpenCode 1.x side chat

After closing the current binding, call `continueConversation(nativeId, { purpose: 'sidechat', model: { provider, id } })` with the same working directory, tools, instructions and extensions. The driver checks those settings against the original session and sends the selected model on the next message.

## OpenCode tool arguments

OpenCode publishes tool arguments from the registered JSON Schemas. A string field can declare `format: "uri"` or combine multiple patterns with `allOf`. Local references can point to either draft-07 `definitions` or `$defs`, including recursive definitions. The native tool host validates each call against the original schema.

## DeepSeek Harness attachments and history

In a main or side chat using DeepSeek Harness, open **+ → More chats** under DeepSeek Harness to browse the selected profile's native sessions by project. Selecting a session adds a read-only snapshot of its user and assistant text from the DSH session log on the Runtime host. The message includes the first 3,000 characters and a path to the complete snapshot. A missing or unreadable log prevents the reference from being added.

DSH can receive a file as an ACP resource link. For a PNG added or dropped into the composer, HH sends inline image data when the route advertises image input. Otherwise DSH can use its native image reader on the validated attachment in the workspace.

## Interpret the result

A lost connection can leave the caller uncertain whether a tool produced a side effect. Preserve the session and run identity. Use the driver’s reconciliation capability if available. Repeating an instruction that may already have succeeded could perform it twice.

## Choose a reference module

Read `packages/harness-adapter/api.html` for the caller API and `packages/harness-adapter/driver-api.html` to implement a driver. Both manuals include an English view. In the same directory, `examples/` contains runnable examples and the README explains how to pack the adapter from a checkout. Driver-specific configuration is owned by the relevant `packages/harness-driver-*/src/contract.ts`. The public driver selection is in `distributions/public/harness.build.json`.
