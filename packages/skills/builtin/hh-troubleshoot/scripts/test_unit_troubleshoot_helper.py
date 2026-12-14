from __future__ import annotations

import unittest
from urllib.parse import parse_qs, urlparse

from troubleshoot_helper import (
    AREA_OPTIONS,
    MAX_URL_LENGTH,
    OFFICIAL_EMAIL,
    audit_text,
    build_links,
    collect_env,
)


class AuditTextTest(unittest.TestCase):
    def test_clean_text_passes_without_findings(self) -> None:
        text = (
            "Bug in desktop client.\n"
            f"Contact {OFFICIAL_EMAIL} for security issues.\n"
            "Path: <HOME>/workspace/project"
        )
        result = audit_text(text)
        self.assertTrue(result["clean"])
        self.assertEqual(result["findingCount"], 0)
        self.assertEqual(result["redactedText"], text)

    def test_redacts_secrets_pii_and_local_paths(self) -> None:
        sample = "\n".join(
            [
                "Authorization: Bearer abcdefgh1234567890",
                "Cookie: sid=cookie-part-1; auth_id=cookie-part-2; csrf=cookie-part-3",
                "OPENAI_API_KEY=sk-proj-1234567890abcdef123456",
                "token: ghp_1234567890abcdefghij1234567890",
                "proxy=http://alice:supersecret@10.20.30.40:8080",
                "user=alice.smith@example.com phone=13812345678",
                "file=/Users/alice/Documents/hi-harness/runtime.log",
                r"win=C:\Users\Bob\AppData\Local\hh\runtime.log",
                "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
            ]
        )
        result = audit_text(sample)
        self.assertFalse(result["clean"])
        self.assertGreaterEqual(result["findingCount"], 7)
        redacted = result["redactedText"]
        for leaked in (
            "abcdefgh1234567890",
            "cookie-part-1",
            "cookie-part-2",
            "cookie-part-3",
            "sk-proj-1234567890abcdef123456",
            "ghp_1234567890abcdefghij1234567890",
            "supersecret",
            "10.20.30.40",
            "alice.smith@example.com",
            "13812345678",
            "/Users/alice/",
            r"C:\Users\Bob",
            "MIIEowIBAAKCAQEA",
        ):
            self.assertNotIn(leaked, redacted)

        # Re-auditing redacted text must be clean and preserve clean Bearer format.
        self.assertIn("Authorization: Bearer [REDACTED]", redacted)
        self.assertIn("Cookie: [REDACTED]", redacted)
        second = audit_text(redacted)
        self.assertTrue(second["clean"], second)
        self.assertEqual(second["redactedText"], redacted)

    def test_redacts_prefixed_api_keys_non_bearer_auth_and_inline_cookies(self) -> None:
        sample = "\n".join(
            [
                "OPENAI_API_KEY=custom-non-sk-openai-key",
                "ANTHROPIC_API_KEY=ant-custom-secret-key",
                "AWS_ACCESS_KEY_ID=CUSTOM_ACCESS_ID_12345",
                "Authorization: Basic dXNlcjpwYXNz",
                "Proxy-Authorization: Token proxy-secret-tok-999",
                "Authorization: Digest username=\"alice\", response=\"deadbeef\"",
                "headers={Authorization: Token inline-tok-777, cookie: a=secret1; b=secret2}",
                'headers={"Proxy-Authorization": "Basic ZGVtbzpwYXNz", "cookie": "c=secret3; d=secret4"}',
            ]
        )
        result = audit_text(sample)
        self.assertFalse(result["clean"])
        redacted = result["redactedText"]
        for leaked in (
            "custom-non-sk-openai-key",
            "ant-custom-secret-key",
            "CUSTOM_ACCESS_ID_12345",
            "dXNlcjpwYXNz",
            "proxy-secret-tok-999",
            "deadbeef",
            "inline-tok-777",
            "secret1",
            "secret2",
            "ZGVtbzpwYXNz",
            "secret3",
            "secret4",
        ):
            self.assertNotIn(leaked, redacted, redacted)
        self.assertIn("Authorization: Basic [REDACTED]", redacted)
        self.assertIn("Proxy-Authorization: Token [REDACTED]", redacted)
        self.assertIn("Authorization: Token [REDACTED]", redacted)
        second = audit_text(redacted)
        self.assertTrue(second["clean"], second)
        self.assertEqual(second["redactedText"], redacted)


class BuildLinksTest(unittest.TestCase):
    def test_blocks_unredacted_payload(self) -> None:
        res = build_links(
            {
                "kind": "bug",
                "title": "Crash on startup",
                "behavior": "Failed with key sk-1234567890abcdef123456",
                "reproduction": "Run from /Users/alice/dev",
                "area": AREA_OPTIONS[1],
            }
        )
        self.assertTrue(res["blocked"])
        self.assertEqual(res["reason"], "privacy_audit_failed")
        self.assertIn("redactedFields", res)
        self.assertNotIn("sk-1234567890abcdef123456", res["redactedFields"]["behavior"])

    def test_builds_bug_github_and_email_links(self) -> None:
        res = build_links(
            {
                "kind": "bug",
                "title": "Desktop reply freezes",
                "behavior": "Assistant stops streaming mid-reply.",
                "reproduction": "1. Open main chat\n2. Send prompt",
                "area": "Client (desktop app and interface)",
                "version": "1.0.0",
                "environment": "macOS 15, Codex",
                "evidence": "Error: stream closed",
            }
        )
        self.assertFalse(res["blocked"])
        self.assertTrue(res["publicIssueAllowed"])
        parsed = urlparse(res["github"]["url"])
        qs = parse_qs(parsed.query)
        self.assertEqual(qs["template"], ["bug_report.yml"])
        self.assertEqual(qs["area"], ["Client (desktop app and interface)"])
        self.assertEqual(qs["version"], ["1.0.0"])
        self.assertEqual(res["email"]["recipient"], OFFICIAL_EMAIL)
        self.assertEqual(res["email"]["subject"], "[feedback][Effect][Desktop reply freezes]")
        self.assertTrue(res["email"]["mailtoUrl"].startswith(f"mailto:{OFFICIAL_EMAIL}?"))

    def test_long_bug_body_falls_back_under_url_limit(self) -> None:
        res = build_links(
            {
                "kind": "bug",
                "title": "Long stack trace",
                "behavior": "Fails with huge output",
                "reproduction": "Repeat action",
                "area": "Runtime (service, tasks, and scheduling)",
                "version": "1.0.0",
                "environment": "macOS 15, Codex",
                "evidence": "stack line\n" * 400,
            }
        )
        self.assertFalse(res["blocked"])
        self.assertTrue(res["github"]["urlTruncated"])
        self.assertLessEqual(len(res["github"]["url"]), MAX_URL_LENGTH)
        parsed = urlparse(res["github"]["url"])
        qs = parse_qs(parsed.query)
        self.assertEqual(qs["template"], ["bug_report.yml"])
        self.assertEqual(qs["title"], ["Long stack trace"])
        self.assertEqual(qs["area"], ["Runtime (service, tasks, and scheduling)"])
        self.assertEqual(qs["version"], ["1.0.0"])
        self.assertEqual(qs["environment"], ["macOS 15, Codex"])
        self.assertIn("evidence", res["github"]["manualCopyFields"])
        self.assertNotIn("evidence", res["github"]["prefilledFields"])
        self.assertTrue(res["email"]["mailtoTruncated"])
        self.assertLessEqual(len(res["email"]["mailtoUrl"]), MAX_URL_LENGTH)

    def test_feature_request_uses_feature_template_and_subject(self) -> None:
        res = build_links(
            {
                "kind": "feature",
                "title": "Add quick version copy",
                "problem": "Users cannot copy runtime version easily.",
                "outcome": "Add a copy button in settings.",
                "area": "Client (desktop app and interface)",
            }
        )
        self.assertFalse(res["blocked"])
        self.assertIn("template=feature_request.yml", res["github"]["url"])
        self.assertEqual(res["email"]["subject"], "[feedback][Feature][Add quick version copy]")

    def test_security_never_builds_public_issue_link(self) -> None:
        res = build_links(
            {
                "kind": "security",
                "title": "Token handling flaw",
                "area": "Custom Freeform Area",
                "impact": "Could expose session token",
                "reproduction": "Test payload only",
                "version": "main (abc1234)",
            }
        )
        self.assertFalse(res["blocked"])
        self.assertFalse(res["publicIssueAllowed"])
        self.assertNotIn("github", res)
        self.assertEqual(res["subject"], "[Security] Token handling flaw")
        self.assertEqual(res["recipient"], OFFICIAL_EMAIL)

    def test_requires_template_required_fields_and_avoids_double_feedback_prefix(self) -> None:
        with self.assertRaises(ValueError):
            build_links(
                {
                    "kind": "bug",
                    "title": "Missing repro",
                    "behavior": "Something broke",
                    "reproduction": "   ",
                }
            )
        with self.assertRaises(ValueError):
            build_links(
                {
                    "kind": "feature",
                    "title": "Missing outcome",
                    "problem": "Something is hard",
                    "outcome": "",
                }
            )
        prefixed = build_links(
            {
                "kind": "bug",
                "title": "[feedback][Effect][Already prefixed]",
                "behavior": "Stops streaming",
                "reproduction": "Send message",
            }
        )
        self.assertEqual(prefixed["email"]["subject"], "[feedback][Effect][Already prefixed]")

    def test_handles_null_fields_safely_and_validates_types(self) -> None:
        with self.assertRaises(ValueError):
            build_links(
                {
                    "kind": "bug",
                    "title": "Null behavior",
                    "behavior": None,
                    "reproduction": "1. Open app",
                }
            )
        with self.assertRaises(ValueError):
            build_links(
                {
                    "kind": "feature",
                    "title": "Null outcome",
                    "problem": "Need copy button",
                    "outcome": None,
                }
            )
        with self.assertRaises(ValueError):
            build_links(
                {
                    "kind": "bug",
                    "title": "Bad type",
                    "behavior": "Broke",
                    "reproduction": "Steps",
                    "version": 123,
                }
            )
        res = build_links(
            {
                "kind": "bug",
                "title": "Optional nulls",
                "behavior": "Broke",
                "reproduction": "1. Click button",
                "area": None,
                "version": None,
                "environment": None,
                "evidence": None,
            }
        )
        self.assertFalse(res["blocked"])
        parsed = urlparse(res["github"]["url"])
        qs = parse_qs(parsed.query)
        self.assertNotIn("version", qs)
        self.assertNotIn("environment", qs)
        self.assertNotIn("evidence", qs)
        self.assertNotIn("None", res["github"]["url"])
        self.assertEqual(qs["area"], ["Other or not sure"])

    def test_rejects_invalid_area(self) -> None:
        with self.assertRaises(ValueError):
            build_links(
                {
                    "kind": "bug",
                    "title": "Bad area",
                    "behavior": "x",
                    "reproduction": "y",
                    "area": "Nonexistent Area",
                }
            )


class CollectEnvTest(unittest.TestCase):
    def test_collect_env_only_reports_boolean_proxy_flags(self) -> None:
        secret_proxy = "http://user:topsecret@proxy.internal:8080"
        info = collect_env(
            repo_path="/nonexistent-path",
            env={"HTTPS_PROXY": secret_proxy, "NO_PROXY": "corp.internal"},
        )
        serialized = str(info)
        self.assertTrue(info["network"]["proxyConfigured"])
        self.assertTrue(info["network"]["noProxyConfigured"])
        self.assertNotIn("topsecret", serialized)
        self.assertNotIn("proxy.internal", serialized)
        self.assertNotIn("corp.internal", serialized)


if __name__ == "__main__":
    unittest.main()
