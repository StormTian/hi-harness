# Antigravity Driver

Implements the `DriverPort` contract for Google Antigravity CLI (`agy`) using its Agent Client Protocol (`agy acp`) stdio JSON-RPC server and an authenticated loopback HTTP MCP bridge for SDK extension tools.

## Boundaries

- Depends only on `@hi-harness/harness-adapter` within the hi harness workspace.
- Configuration and plugin types are exported from `./contract`.
- Native capability declarations, model catalog discovery, streaming updates, permission requests, cancellation, and session resume map directly to `agy acp`.
