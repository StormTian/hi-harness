# Feishu Project (飞书项目) Channel Plugin

Dedicated Feishu Project (Meegle) channel built on top of `@hi-harness/mcp-client`.

## Capabilities

- **Dual MCP Connection Modes**:
  - **Remote Feishu Project MCP** (`preset: 'remote-mcp'`): Streamable HTTP (with SSE fallback) using Bearer token, custom secret headers, or OAuth 2.1 (PKCE).
  - **Local Meegle / Feishu Project MCP CLI** (`preset: 'meegle-cli'`): a user-installed Stdio MCP server on the Runtime host with isolated credentials (`FS_PROJ_PLUGIN_ID`, `FS_PROJ_PLUGIN_SECRET`, `FS_PROJ_USER_KEY`, etc.).
- **On-Demand Tool Discovery & Write Gating**: Exposes Feishu Project MCP tools via `connections_discover` and `connections_execute`. Read tools are enabled by default; write/mutating tools are opt-in per assistant.
- **Incremental Work-Item Sync**: Runs a background `ChannelWorker` over watched spaces/views, builds a quiet baseline on first sync, and emits idempotent `feishu-project.work_items` events (with `source_conversation_id = "<projectKey>:<workItemId>"`) for assignment, workflow node transition, status, schedule, and comment changes.
- **Webhook Ingress**: Also supports `receive(body)` for real-time Feishu Project workflow automation webhooks, deduplicated with polling by project, work item and update timestamp when both include that revision.

## Sync requirements

Use a read-only query tool with a project key and structured rows containing an ID and title. Provide a User Key for assignment filtering. The tool must support the requested filters or return verifiable owner keys and type information. Multiple views are merged by work item ID. Optional MQL is supplied per space. Supported pagination includes cursor, page number and single-group MQL session paging with structured item rows. Unsupported or incomplete pages fail that space without advancing its checkpoint. Testing enabled watches reads the configured queries without committing events.

A page-number tool must expose a page size: a full page without `has_more`, a next cursor or a total is followed until a short page, and a space whose completeness cannot be proven fails without advancing its checkpoint. Replacing credentials or authentication settings starts a quiet baseline again, while a routine access-token refresh keeps the saved one. The connection form saves connection fields only; watched spaces and the sync schedule are saved by the watch contribution.
