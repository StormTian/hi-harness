# MCP Server Channel Plugin

Generic Model Context Protocol (MCP) connector for hi harness.

## Capabilities

- Create one or more named MCP Server connections under **Settings → Connections → Discover → MCP Server**.
- Supports **Streamable HTTP** (with automatic fallback to legacy SSE on HTTP 405), **Legacy SSE**, and **Stdio** local executables.
- Supports **None**, **Bearer Token**, **Secret Headers**, and **OAuth 2.1 (PKCE)** authentication, storing all tokens and sensitive environment variables in `@hi-harness/credentials`.
- Exposes remote tools via `toolExposure: 'discovery'` (`connections_discover` and `connections_execute`), keeping large tool catalogs out of prompt context until needed.
- Gates write/mutating tools behind a per-connection toggle (off by default) and maps unknown write failures to `unknown_outcome`.

## Connection lifecycle

A new named connection starts disconnected. Saving an endpoint connects through the host. For OAuth, save first and select **Connect** to authorize. Test requests can reuse saved credentials only for the same transport and authentication configuration. Editing secret headers on the same endpoint keeps the values that were not touched; enter `NAME=` to delete one. Changing the endpoint or the authentication mode still resets the stored credentials. Clearing credentials stops the session, including any Stdio process, and removes its local OAuth grant.
