# @hi-harness/mcp-client

Shared Model Context Protocol (MCP) client library for hi harness channel plugins.

## Capabilities

- **Transports**:
  - **Streamable HTTP** (`type: 'streamable-http'`) with `Mcp-Session-Id` tracking and one safe read retry after session expiry, JSON and `text/event-stream` responses, and optional automatic fallback to legacy HTTP+SSE on HTTP 405.
  - **Legacy SSE** (`type: 'sse'`) with `event: endpoint` negotiation and streaming JSON-RPC responses.
  - **Stdio** (`type: 'stdio'`) for local MCP executables with a minimal environment allowlist, secret env injection, and bounded graceful shutdown.
- **Discovery & Execution**: Bridges MCP `tools/list` and `tools/call` to `hi-harness` `ChannelAdapter.discover` and `invokeTool` contracts, including keyword filtering, cursor pagination, schema validation, read/write classification, and write-safe `unknown_outcome` error handling.
- **OAuth & Secrets**: Integrates with `@hi-harness/credentials` (`createCredentialBroker`) for PKCE OAuth 2.1 flows and per-connection secret storage with scoped cleanup. Tool failures discard untrusted error bodies. Restrict server permissions because tool names and annotations cannot enforce read-only access by themselves.

## Boundaries

- Accepts caller-supplied endpoints, commands, and secret resolvers. Contains no vendor-specific URLs or credentials.
- Performs no direct product file I/O; persistence and credential stores are injected by callers.
