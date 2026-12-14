# Claude Code Driver

Implements the `DriverPort` contract for the locally installed Claude Code CLI (`claude`) using its bidirectional `stream-json` stdio control protocol (`claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio`) and in-process SDK MCP tool bridging (`mcp_message`).

## Boundaries

- Depends only on `@hi-harness/harness-adapter` within the hi harness workspace, with zero additional runtime dependencies.
- Configuration and plugin types are exported from `./contract`.
- Preserves Claude Code's native authentication (OAuth login, `ANTHROPIC_API_KEY`, Bedrock, Vertex, Foundry), native tools, and permission settings when no session permission override is selected.
- Maps session permission overrides (`ask` / `auto` / `full`), interactive tool approvals (`can_use_tool`), `AskUserQuestion` user-input requests, streaming updates, token usage, compaction, cancellation, native session resume, and native session fork directly to Claude Code's control protocol.

## Native test

With Claude Code installed, run the native test against an isolated synthetic Anthropic Messages endpoint after building the Adapter:

```sh
HH_NATIVE_CLAUDE_CODE=1 node --test packages/harness-driver-claude-code/tests/conversation.native.test.mjs
```

Set `HH_CLAUDE_CODE_COMMAND` to test a non-default executable.
