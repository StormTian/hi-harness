# Official Templates & Reporting Channels

All fields and routing rules below align with `.github/ISSUE_TEMPLATE/` and `SECURITY.md` in `hi-harness/hi-harness`.

## Official `Area` Options

Always pick one of these exact options from `bug_report.yml` / `feature_request.yml`:

- `Client (desktop app and interface)`
- `Runtime (service, tasks, and scheduling)`
- `Context (goals, conversations, and memory)`
- `Decision (event triggers and routing)`
- `Adapter (Codex, Pi, OpenClaw, and OpenCode)`
- `Channels (connected apps and messaging)`
- `Other or not sure`

## 1. Security Vulnerability (`SECURITY.md`)

- **Never** submit to public GitHub Issues or Discussions.
- **Recipient**: `hi.harness.official@gmail.com`
- **Subject**: `[Security] <Brief description>`
- **Body**: Affected version or commit (use `main` + tested commit if pre-release), security impact, and a minimal reproduction using fictional/test data only. Strip all credentials, private keys, and personal information.

## 2. General Usage Question (`.github/ISSUE_TEMPLATE/config.yml`)

- Direct to GitHub Discussions Q&A:
  `https://github.com/hi-harness/hi-harness/discussions/categories/q-a`
- Note: Blank issues are disabled (`blank_issues_enabled: false`).

## 3. Bug Report (`.github/ISSUE_TEMPLATE/bug_report.yml`)

- **Template parameter**: `template=bug_report.yml`
- **Label**: `bug`
- **Fields (ID → Label)**:
  - `behavior` → **What happened?** (required): What was tried, what was expected, and what happened instead.
  - `reproduction` → **Steps to reproduce** (required): Clear steps, or what the user was doing when it happened intermittently.
  - `area` → **Area**: One of the exact `Area` options above.
  - `version` → **Version**: hi harness release version (app & runtime) or git commit SHA.
  - `environment` → **Environment**: OS/arch, active Harness Adapter, deployment mode, network environment (e.g. proxy enabled/disabled, local vs. remote runtime — never proxy credentials/URLs), and non-sensitive model config (provider/model name only).
  - `evidence` → **Logs or screenshots**: Minimal relevant redacted excerpt only, plus reminder to verify screenshots contain no private data.

### GitHub Pre-Filled URL Construction

Base URL:
`https://github.com/hi-harness/hi-harness/issues/new?template=bug_report.yml`

Append URL-encoded query parameters (`title`, `behavior`, `reproduction`, `area`, `version`, `environment`, `evidence`).

- **Length cap**: Keep the full URL <= 2000 characters to avoid browser/client truncation.
- **Long-body fallback**: If the full URL exceeds 2000 characters, greedily keep short fields (`template`, `title`, `area`, `version`, `environment`) within the 2000-character budget and provide the remaining long fields in a copyable Markdown block.

## 4. Feature Request (`.github/ISSUE_TEMPLATE/feature_request.yml`)

- **Template parameter**: `template=feature_request.yml`
- **Label**: `enhancement`
- **Fields (ID → Label)**:
  - `problem` → **What problem are you trying to solve?** (required)
  - `outcome` → **What would you like to happen?** (required)
  - `area` → **Area**: One of the exact `Area` options above.

Base URL:
`https://github.com/hi-harness/hi-harness/issues/new?template=feature_request.yml`

Append URL-encoded query parameters (`title`, `problem`, `outcome`, `area`), applying the same 2000-character fallback rule.

## 5. Email Feedback (`hi.harness.official@gmail.com`)

- **Recipient**: `hi.harness.official@gmail.com`
- **Subject format**: `[feedback][Effect/Feature][Brief description]`
  - Use `[feedback][Effect][<Brief description>]` for bug / behavior / quality issues.
  - Use `[feedback][Feature][<Brief description>]` for feature requests or improvements.
- **Body template (Bug / Effect)**:

```text
Category: Bug report
Area: <Area>
Version: <App / Runtime version or commit>
Environment: <OS/arch, Harness Adapter, deployment mode, network setup, non-sensitive model config>

What happened?
<Redacted description>

Steps to reproduce
<Redacted steps>

Logs or screenshots
<Minimal redacted log excerpt, or note about reviewed screenshots>
```

- **Body template (Feature)**:

```text
Category: Feature request
Area: <Area>
Version: <App / Runtime version or commit>
Environment: <OS/arch, Harness Adapter>

What problem are you trying to solve?
<Redacted description>

What would you like to happen?
<Redacted expected behavior>
```

- **Delivery**: Provide a `mailto:hi.harness.official@gmail.com?subject=...&body=...` link (if <= 2000 characters; otherwise provide `mailto:hi.harness.official@gmail.com?subject=...` plus the copy-ready plain text body). Never send automatically even if an email tool is available.

## 6. Commenting on an Existing Unresolved Issue

When a matching issue already exists in `hi-harness/hi-harness` without a fix:

- Do **not** open a duplicate issue.
- Draft a concise, redacted comment containing:
  - Version & Environment (app/runtime version, OS, harness, network setup, non-sensitive model config)
  - Additional symptoms or reproduction notes that add new signal
  - Minimal redacted log excerpt (if helpful)
- Run the exact same privacy audit, visibility disclosure, and explicit consent step, then provide the direct issue URL plus copy-ready redacted comment text for the user to review and post.
