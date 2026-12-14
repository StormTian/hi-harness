# hi harness Official Repository Knowledge Map

Official repository: `https://github.com/hi-harness/hi-harness`

## Version-Pinning Strategy

Always align answers with the version the user is actually running:

1. **Local source checkout**: If the user is running `hi harness` from a local clone, inspect files directly in that checkout.
2. **Release tag**: If a release version (e.g. `v1.0.0`) is known, inspect `https://github.com/hi-harness/hi-harness/blob/<tag>/<path>` (use `raw.githubusercontent.com` only for programmatic text reads; always give users clickable `github.com/.../blob/<ref>/...` links).
3. **Git commit**: If a commit SHA is known, pin reads to that exact commit SHA (`<sha>`).
4. **Fallback (`main`)**: Only fall back to `main` when neither tag nor commit is available, and explicitly tell the user that `main` may differ from their installed build.
5. **Offline / unreachable**: If GitHub is unreachable and no local source is available, state clearly that you could not verify against the repository and avoid inventing config keys, flags, or UI labels.

When `gh` CLI is available, prefer read-only queries such as:

- `gh api repos/hi-harness/hi-harness/contents/<path>?ref=<ref>`
- `gh issue list -R hi-harness/hi-harness --state all --search "<keywords>" --limit 10`

## Documentation Index

English docs live under `docs/`; Simplified Chinese mirrors live under `docs/zh/`.

- **Project overview & setup**: `README.md`, `README.zh-CN.md`
- **Installation & getting started**: `docs/guides/install.md`, `docs/guides/first-goal.md`
- **Core features**:
  - Goals & tasks: `docs/guides/goals.md`
  - Memory: `docs/guides/memory.md`
  - Runtime & model configuration: `docs/guides/runtime-model.md`
  - Schedules: `docs/guides/schedules.md`
  - Connected sources / channels: `docs/guides/sources.md`
  - Approvals & permissions: `docs/guides/approvals.md`
- **Reference**:
  - Configuration (`hh.json` / env vars): `docs/reference/config.md`
  - Runtimes & Harness Adapters: `docs/reference/runtimes.md`
  - SDK: `docs/reference/sdk.md`
- **Built-in troubleshooting guides**:
  - Service will not start: `docs/troubleshooting/startup.md`
  - Assistant does not reply: `docs/troubleshooting/no-reply.md`
  - Goal did not react to events: `docs/troubleshooting/no-event.md`
- **Developer & contributor docs**:
  - File layout: `docs/developers/file-layout.md`
  - Source development: `docs/developers/source-dev.md`
  - Harness Adapters: `docs/developers/adapter.md`
  - Plugins: `docs/developers/plugin.md`
  - Contributing & security: `CONTRIBUTING.md`, `SECURITY.md`

## Codebase Area Map

Use this map to locate source files quickly and choose the right `Area` label when filing an issue:

- **Client (desktop app and interface)**: `apps/desktop/` (UI pages, i18n, macOS/Windows native bridges), `packages/client-sdk/`, `packages/design-tokens/`
- **Runtime (service, tasks, and scheduling)**: `apps/runtime-service/`, `packages/runtime/`, `packages/execution/`, `packages/scheduler/`, `packages/gateway/`, `packages/diagnostics/`, `packages/storage/`
- **Context (goals, conversations, and memory)**: `packages/context/`, `packages/conversations/`, `packages/goals/`, `packages/memory/`, `packages/memory-access/`, `packages/prompts/`, `packages/skills/`
- **Decision (event triggers and routing)**: `packages/events/`, `packages/notifications/`, `plugins/decisions/`
- **Adapter (Codex, Pi, OpenClaw, and OpenCode)**: `packages/harness-adapter/`, `packages/harness-driver-codex/`, `packages/harness-driver-pi/`, `packages/harness-driver-openclaw/`, `packages/harness-driver-opencode/`
- **Channels (connected apps and messaging)**: `packages/channel-host/`, `packages/plugin-sdk/`, `plugins/`
- **Distribution & packaging**: `distributions/public/`, `scripts/build/`
