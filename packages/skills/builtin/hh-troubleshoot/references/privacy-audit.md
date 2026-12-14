# Privacy Redaction, Audit & Consent Guide

Privacy and information security take priority over diagnostic completeness. If a detail cannot be shared safely, omit or generalize it.

## What Must Be Redacted Before Preview or Submission

1. **Credentials & Secrets** → replace with `[REDACTED]`:
   - API keys (`sk-...`, `ghp_...`, `gho_...`, `github_pat_...`, `xoxb-...`, `AIza...`, `AKIA...`, etc.)
   - `Bearer ...` headers, JWTs (`eyJ...`), OAuth tokens, cookies, `Set-Cookie`, session IDs, webhook secrets
   - Key/value pairs matching `token`, `password`, `secret`, `api_key`, `access_key`, `authorization`, `cookie`
   - PEM private key blocks (`-----BEGIN ... PRIVATE KEY-----`)
   - Proxy URLs containing credentials (`http://user:pass@host:port`)

2. **Private Messages & Business Content** → remove verbatim text and summarize generically:
   - Never copy raw chat messages, Feishu/DingTalk/Slack/email bodies, private Goal/Task descriptions, or desktop notification text.
   - Replace with a minimal abstract description (e.g., "triggered after receiving a multi-line group message").

3. **PII & Identity** → replace with `<REDACTED_EMAIL>`, `<REDACTED_PHONE>`, `<REDACTED_USER>`, `<INTERNAL_HOST>`:
   - Personal email addresses (keep only the official recipient `hi.harness.official@gmail.com`)
   - Real names, phone numbers, employee/tenant/account IDs (`open_id`, `user_id`, custom account handles)
   - Private/corporate hostnames, internal URLs, and RFC1918 private IPs (`10.x.x.x`, `172.16-31.x.x`, `192.168.x.x`)

4. **Local Paths & Device Identifiers** → replace with `<HOME>/...` or `<HOST>`:
   - macOS/Linux paths like `/Users/<username>/...` or `/home/<username>/...`
   - Windows paths like `C:\Users\<username>\...`
   - Hostnames and device UUIDs

5. **Logs, Attachments & Screenshots (Strict Minimization)**:
   - Include only the smallest log excerpt around the error (typically 15–40 lines), never full log files.
   - **Do not include attachments, images, or screenshots unless strictly necessary**—prefer minimal redacted text whenever text alone is sufficient to reproduce or explain the issue.
   - Whenever an attachment, image, or screenshot is strictly necessary, it **must** be explicitly reviewed for private/sensitive information (sidebar names, chat previews, URLs, account avatars/emails, tokens, cookies, file paths, or internal hostnames) before submission.
   - If you cannot directly inspect an attachment or image, **never** treat or report it as privacy-cleared; explicitly tell the user it was not inspected and ask them to manually review, crop/redact, or omit it before sharing.

## Standalone Privacy Audit Step (Mandatory)

Before asking the user to approve any outbound report (GitHub Issue, GitHub comment, or email):

1. **Best-effort automated pre-check** (when shell access is available):
   ```sh
   python3 <skillRoot>/scripts/troubleshoot_helper.py audit < draft.txt
   ```
   (Or pass `--text` / `--file`). Resolve every flagged finding until `clean` is `true`.
   - **Important limitation**: Regex/script auditing can never catch all sensitive data. `clean: true` is **only a best-effort pre-check and does not guarantee safety**.
2. **Mandatory manual review of final outbound content**:
   - Manually read the exact final title, body, environment info, log excerpts, and any attachments to verify nothing private remains (such as private conversation snippets, custom/non-standard tokens, internal project/company names, account identifiers, or sensitive visuals).
3. **Present an explicit Privacy Audit Summary** alongside the full draft:
   - What was checked (both automated pre-check and manual review of title, body, environment info, log excerpts, and attachments).
   - What sensitive items were removed/redacted (or confirm none were found in inspected text).
   - Explicitly flag any uninspected attachments/screenshots and ask the user to review or omit them.

## Visibility & Trade-Off Disclosure (Mandatory)

Before requesting approval, clearly tell the user:

- **Why it helps**: Sharing the sanitized report helps the maintainers reproduce and fix the issue (or prioritize the feature) faster.
- **Who can see what**:
  - **GitHub Issue / Comment**: Publicly visible to everyone on the internet, including the title, description, environment info, logs, and any screenshots attached.
  - **Email (`hi.harness.official@gmail.com`)**: Sent privately to the `hi harness` maintainers (not publicly indexed), containing the subject, body, and any attachments the user includes.
- **Confirmation prompt**: Ask the user to review the full redacted draft and explicitly confirm the chosen channel and wording before generating/handing off final links or taking any outbound action. Never auto-submit via CLI or browser automation, and never send email silently.
