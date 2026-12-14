#!/usr/bin/env python3
"""Deterministic helper for the built-in hh-troubleshoot skill.

Subcommands:
  audit        Scan and redact sensitive data from a draft or log excerpt.
  build-links  Build privacy-checked GitHub Issue / mailto links and copyable text.
  collect-env  Collect strictly read-only, non-sensitive local environment details.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode

REPO_URL = "https://github.com/hi-harness/hi-harness"
ISSUES_NEW_URL = "https://github.com/hi-harness/hi-harness/issues/new"
DISCUSSIONS_QA_URL = "https://github.com/hi-harness/hi-harness/discussions/categories/q-a"
OFFICIAL_EMAIL = "hi.harness.official@gmail.com"
MAX_URL_LENGTH = 2000

AREA_OPTIONS = (
    "Client (desktop app and interface)",
    "Runtime (service, tasks, and scheduling)",
    "Context (goals, conversations, and memory)",
    "Decision (event triggers and routing)",
    "Adapter (Codex, Pi, OpenClaw, and OpenCode)",
    "Channels (connected apps and messaging)",
    "Other or not sure",
)

_AUTH_SCHEMES = r"Bearer|Basic|Token|Digest|ApiKey|Api-Key|Bot|OAuth|AWS4-HMAC-SHA256"
_REDACTED_PLACEHOLDERS = frozenset({"[REDACTED]", "<REDACTED_SECRET>", "<REDACTED>"})
_REDACTED_AUTH_SCHEME_RE = re.compile(rf"^(?:{_AUTH_SCHEMES})\s+\[REDACTED\]$", re.IGNORECASE)

_PEM_BLOCK_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
    re.MULTILINE,
)
_URL_CREDENTIALS_RE = re.compile(r"\b(https?|socks5h?)://([^\s/@:]+):([^\s/@]+)@")
_AUTH_HEADER_LINE_RE = re.compile(
    rf"(?im)^([ \t]*(?:[A-Za-z0-9_-]{{0,80}}(?:proxy[-_]?)?)?authorization[ \t]*:[ \t]*)"
    rf"(?:({_AUTH_SCHEMES})[ \t]+(.+)|(.+))$"
)
_AUTH_INLINE_SCHEME_RE = re.compile(
    rf'((?:["\']?)\b[A-Za-z0-9_-]{{0,80}}(?:proxy[_-]?)?authorization(?:["\']?)\s*[:=]\s*)'
    rf'(?:(["\'])({_AUTH_SCHEMES})\s+((?:\\.|(?!\2)[^\\\r\n])+)\2'
    rf'|({_AUTH_SCHEMES})\s+(\[REDACTED\]|[^\s,;&}}\]\r\n]+))',
    re.IGNORECASE,
)
_BEARER_RE = re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE)
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b")
_KNOWN_TOKEN_RE = re.compile(
    r"\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|"
    r"xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b"
)
_COOKIE_HEADER_RE = re.compile(
    r"(?im)^([ \t]*(?:set-cookie|cookie)[ \t]*:[ \t]*)(.+)$",
)
_INLINE_COOKIE_RE = re.compile(
    r'((?:["\']?)\b[A-Za-z0-9_-]{0,80}(?:set-)?cookie(?:["\']?)\s*[:=]\s*)'
    r'(\[REDACTED\]|"(?:\\.|[^"\\\r\n])*"|\'(?:\\.|[^\'\\\r\n])*\'|'
    r'[^\s,;&}\]\r\n]+(?:\s*;\s*[^\s,;&}\]\r\n]+)*)',
    re.IGNORECASE,
)
_SECRET_ASSIGN_RE = re.compile(
    r'((?:["\']?)\b[A-Za-z0-9_-]{0,80}(?:'
    r'token|password|passwd|secret(?:key|id)?|'
    r'access[_-]?key(?:[_-]?id)?|api[_-]?key|'
    r'proxy[_-]?authorization|authorization|(?:set-)?cookie|credentials?'
    r')(?:["\']?)\s*[:=]\s*)'
    rf'((?:{_AUTH_SCHEMES})\s+\[REDACTED\]|\[REDACTED\]|'
    r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|[^\s,;}&\]\r\n]+)',
    re.IGNORECASE,
)
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_POSIX_HOME_RE = re.compile(r"/(?:Users|home)/([^/\s'\"`<>)]+)")
_WIN_HOME_RE = re.compile(r"([A-Za-z]:\\Users\\)([^\\\s'\"`<>)]+)")
_PRIVATE_IP_RE = re.compile(
    r"\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|"
    r"172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2})\b"
)
_PHONE_RE = re.compile(r"(?<!\d)(?:\+\d{1,3}[-.\s]?)?(?:1[3-9]\d{9}|\(\d{3}\)\s*\d{3}[-.\s]\d{4})(?!\d)")


def audit_text(text: str) -> dict[str, Any]:
    """Scan text for sensitive patterns and return structured findings + redacted text."""
    redacted = text
    findings: list[dict[str, Any]] = []

    def apply_rule(category: str, pattern: re.Pattern[str], repl: Any) -> None:
        nonlocal redacted
        count = 0

        def wrapped(match: re.Match[str]) -> str:
            nonlocal count
            replacement = repl(match) if callable(repl) else repl
            if replacement != match.group(0):
                count += 1
            return replacement

        redacted = pattern.sub(wrapped, redacted)
        if count:
            findings.append({"category": category, "count": count, "action": "redacted"})

    apply_rule("private_key", _PEM_BLOCK_RE, "[REDACTED_PRIVATE_KEY]")
    apply_rule(
        "url_credentials",
        _URL_CREDENTIALS_RE,
        lambda m: f"{m.group(1)}://[REDACTED]@".strip(),
    )

    def redact_auth_header_line(match: re.Match[str]) -> str:
        prefix = match.group(1)
        scheme = match.group(2)
        if scheme is not None:
            cred = match.group(3).strip()
            if cred in _REDACTED_PLACEHOLDERS:
                return match.group(0)
            return f"{prefix}{scheme} [REDACTED]"
        raw_val = match.group(4).strip().strip("\"'")
        if raw_val in _REDACTED_PLACEHOLDERS or _REDACTED_AUTH_SCHEME_RE.match(raw_val):
            return match.group(0)
        return f"{prefix}[REDACTED]"

    apply_rule("auth_header", _AUTH_HEADER_LINE_RE, redact_auth_header_line)

    def redact_auth_inline_scheme(match: re.Match[str]) -> str:
        prefix = match.group(1)
        if match.group(2) is not None:
            quote_char, scheme, cred = match.group(2), match.group(3), match.group(4).strip()
            if cred in _REDACTED_PLACEHOLDERS:
                return match.group(0)
            return f"{prefix}{quote_char}{scheme} [REDACTED]{quote_char}"
        scheme, cred = match.group(5), match.group(6).strip()
        if cred in _REDACTED_PLACEHOLDERS:
            return match.group(0)
        return f"{prefix}{scheme} [REDACTED]"

    apply_rule("auth_header", _AUTH_INLINE_SCHEME_RE, redact_auth_inline_scheme)
    apply_rule("bearer_token", _BEARER_RE, "Bearer [REDACTED]")
    apply_rule("jwt", _JWT_RE, "[REDACTED_JWT]")
    apply_rule("api_token", _KNOWN_TOKEN_RE, "[REDACTED]")

    def redact_cookie_header(match: re.Match[str]) -> str:
        value = match.group(2).strip().strip("\"'")
        if value in _REDACTED_PLACEHOLDERS:
            return match.group(0)
        return f"{match.group(1)}[REDACTED]"

    apply_rule("cookie_header", _COOKIE_HEADER_RE, redact_cookie_header)

    def redact_inline_cookie(match: re.Match[str]) -> str:
        value = match.group(2).strip().strip("\"'")
        if value in _REDACTED_PLACEHOLDERS:
            return match.group(0)
        return f'{match.group(1)}"[REDACTED]"'

    apply_rule("cookie_inline", _INLINE_COOKIE_RE, redact_inline_cookie)

    def redact_secret_assign(match: re.Match[str]) -> str:
        value = match.group(2)
        stripped = value.strip("\"'")
        if stripped in _REDACTED_PLACEHOLDERS or _REDACTED_AUTH_SCHEME_RE.match(stripped):
            return match.group(0)
        return f'{match.group(1)}"[REDACTED]"'

    apply_rule("secret_assignment", _SECRET_ASSIGN_RE, redact_secret_assign)

    def redact_email(match: re.Match[str]) -> str:
        addr = match.group(0)
        if addr.lower() == OFFICIAL_EMAIL:
            return addr
        return "<REDACTED_EMAIL>"

    apply_rule("email_address", _EMAIL_RE, redact_email)

    def redact_posix_home(match: re.Match[str]) -> str:
        user = match.group(1)
        if user in {"<user>", "<username>", "<HOME>"}:
            return match.group(0)
        return "<HOME>"

    apply_rule("local_home_path", _POSIX_HOME_RE, redact_posix_home)

    def redact_win_home(match: re.Match[str]) -> str:
        user = match.group(2)
        if user in {"<user>", "<username>", "<HOME>"}:
            return match.group(0)
        return f"{match.group(1)}<USER>"

    apply_rule("windows_home_path", _WIN_HOME_RE, redact_win_home)
    apply_rule("private_ip", _PRIVATE_IP_RE, "<INTERNAL_IP>")
    apply_rule("phone_number", _PHONE_RE, "<REDACTED_PHONE>")

    total = sum(item["count"] for item in findings)
    return {
        "clean": total == 0,
        "findingCount": total,
        "findings": findings,
        "redactedText": redacted,
    }


def _optional_str(payload: dict[str, Any], key: str) -> str:
    value = payload.get(key)
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError(f"{key} must be a string or null")
    return value


def _clean_area(area: Any) -> str:
    if area is None or area == "":
        return "Other or not sure"
    if not isinstance(area, str):
        raise ValueError("area must be a string or null")
    if area not in AREA_OPTIONS:
        raise ValueError(f"Invalid area {area!r}; expected one of: {', '.join(AREA_OPTIONS)}")
    return area


def _format_bug_markdown(payload: dict[str, Any]) -> str:
    sections = [
        ("What happened?", _optional_str(payload, "behavior")),
        ("Steps to reproduce", _optional_str(payload, "reproduction")),
        ("Area", _clean_area(payload.get("area"))),
        ("Version", _optional_str(payload, "version")),
        ("Environment", _optional_str(payload, "environment")),
        ("Logs or screenshots", _optional_str(payload, "evidence")),
    ]
    return "\n\n".join(f"### {label}\n\n{value or '_Not provided_'}" for label, value in sections)


def _format_feature_markdown(payload: dict[str, Any]) -> str:
    sections = [
        ("What problem are you trying to solve?", _optional_str(payload, "problem")),
        ("What would you like to happen?", _optional_str(payload, "outcome")),
        ("Area", _clean_area(payload.get("area"))),
    ]
    return "\n\n".join(f"### {label}\n\n{value or '_Not provided_'}" for label, value in sections)


def _format_email_body(kind: str, payload: dict[str, Any]) -> str:
    version = _optional_str(payload, "version") or "Unknown"
    environment = _optional_str(payload, "environment") or "Unknown"
    if kind == "security":
        impact = _optional_str(payload, "impact") or _optional_str(payload, "behavior")
        return (
            f"Affected Version / Commit: {version}\n"
            f"Environment: {environment}\n\n"
            f"Impact:\n{impact}\n\n"
            f"Minimal Reproduction (test data only):\n{_optional_str(payload, 'reproduction')}\n"
        )
    area = _clean_area(payload.get("area"))
    if kind == "feature":
        return (
            f"Category: Feature request\n"
            f"Area: {area}\n"
            f"Version: {version}\n"
            f"Environment: {environment}\n\n"
            f"What problem are you trying to solve?\n{_optional_str(payload, 'problem')}\n\n"
            f"What would you like to happen?\n{_optional_str(payload, 'outcome')}\n"
        )
    return (
        f"Category: Bug report\n"
        f"Area: {area}\n"
        f"Version: {version}\n"
        f"Environment: {environment}\n\n"
        f"What happened?\n{_optional_str(payload, 'behavior')}\n\n"
        f"Steps to reproduce\n{_optional_str(payload, 'reproduction')}\n\n"
        f"Logs or screenshots\n{_optional_str(payload, 'evidence') or 'None'}\n"
    )


def _build_mailto(subject: str, body: str) -> tuple[str, bool]:
    full = f"mailto:{OFFICIAL_EMAIL}?subject={quote(subject, safe='')}&body={quote(body, safe='')}"
    if len(full) <= MAX_URL_LENGTH:
        return full, False
    fallback = f"mailto:{OFFICIAL_EMAIL}?subject={quote(subject, safe='')}"
    return fallback, True


_SHORT_FIELD_PRIORITY = ("title", "area", "version", "environment")


def _build_github_url(
    template: str, params: dict[str, str]
) -> tuple[str, bool, list[str], list[str]]:
    filtered = {k: v for k, v in params.items() if v}
    full_query = urlencode({"template": template, **filtered})
    full = f"{ISSUES_NEW_URL}?{full_query}"
    if len(full) <= MAX_URL_LENGTH:
        return full, False, list(filtered.keys()), []

    ordered_keys = [k for k in _SHORT_FIELD_PRIORITY if k in filtered] + [
        k for k in filtered if k not in _SHORT_FIELD_PRIORITY
    ]
    kept: dict[str, str] = {"template": template}
    prefilled: list[str] = []
    manual: list[str] = []
    for key in ordered_keys:
        candidate = {**kept, key: filtered[key]}
        if len(f"{ISSUES_NEW_URL}?{urlencode(candidate)}") <= MAX_URL_LENGTH:
            kept[key] = filtered[key]
            prefilled.append(key)
        else:
            manual.append(key)
    return f"{ISSUES_NEW_URL}?{urlencode(kept)}", True, prefilled, manual


def build_links(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate, privacy-audit, and construct GitHub / email delivery links."""
    if not isinstance(payload, dict):
        raise ValueError("payload must be a JSON object")

    kind = _optional_str(payload, "kind").strip().lower()
    if kind not in {"bug", "feature", "security"}:
        raise ValueError("kind must be one of: bug, feature, security")

    area = _clean_area(payload.get("area")) if kind != "security" else None
    title = _optional_str(payload, "title").strip()
    if not title:
        raise ValueError("title is required")

    known_text_keys = (
        "title",
        "behavior",
        "reproduction",
        "problem",
        "outcome",
        "version",
        "environment",
        "evidence",
        "impact",
    )
    for key in known_text_keys:
        _optional_str(payload, key)

    text_fields = {
        key: val
        for key, val in payload.items()
        if isinstance(val, str) and key not in {"kind", "area"}
    }
    combined = "\n".join(text_fields.values())
    audit = audit_text(combined)
    if not audit["clean"]:
        redacted_fields = {k: audit_text(v)["redactedText"] for k, v in text_fields.items()}
        return {
            "blocked": True,
            "reason": "privacy_audit_failed",
            "audit": {
                "clean": False,
                "findingCount": audit["findingCount"],
                "findings": audit["findings"],
            },
            "redactedFields": redacted_fields,
        }

    if kind == "security":
        subject = title if title.startswith("[Security]") else f"[Security] {title}"
        body = _format_email_body("security", payload)
        mailto_url, truncated = _build_mailto(subject, body)
        return {
            "blocked": False,
            "kind": "security",
            "publicIssueAllowed": False,
            "recipient": OFFICIAL_EMAIL,
            "subject": subject,
            "mailtoUrl": mailto_url,
            "mailtoTruncated": truncated,
            "copyableBody": body,
            "audit": {"clean": True, "findingCount": 0, "findings": []},
        }

    if kind == "bug":
        behavior = _optional_str(payload, "behavior").strip()
        reproduction = _optional_str(payload, "reproduction").strip()
        if not behavior or not reproduction:
            raise ValueError("bug reports require non-empty behavior and reproduction")
        template = "bug_report.yml"
        params = {
            "title": title,
            "behavior": behavior,
            "reproduction": reproduction,
            "area": area or "Other or not sure",
            "version": _optional_str(payload, "version").strip(),
            "environment": _optional_str(payload, "environment").strip(),
            "evidence": _optional_str(payload, "evidence").strip(),
        }
        markdown = _format_bug_markdown(payload)
        email_subject = title if title.startswith("[feedback]") else f"[feedback][Effect][{title}]"
    else:
        problem = _optional_str(payload, "problem").strip()
        outcome = _optional_str(payload, "outcome").strip()
        if not problem or not outcome:
            raise ValueError("feature requests require non-empty problem and outcome")
        template = "feature_request.yml"
        params = {
            "title": title,
            "problem": problem,
            "outcome": outcome,
            "area": area or "Other or not sure",
        }
        markdown = _format_feature_markdown(payload)
        email_subject = title if title.startswith("[feedback]") else f"[feedback][Feature][{title}]"

    github_url, github_truncated, prefilled_fields, manual_fields = _build_github_url(
        template, params
    )
    email_body = _format_email_body(kind, payload)
    mailto_url, mailto_truncated = _build_mailto(email_subject, email_body)

    return {
        "blocked": False,
        "kind": kind,
        "publicIssueAllowed": True,
        "github": {
            "template": template,
            "url": github_url,
            "urlTruncated": github_truncated,
            "prefilledFields": prefilled_fields,
            "manualCopyFields": manual_fields,
            "copyableMarkdown": markdown,
        },
        "email": {
            "recipient": OFFICIAL_EMAIL,
            "subject": email_subject,
            "mailtoUrl": mailto_url,
            "mailtoTruncated": mailto_truncated,
            "copyableBody": email_body,
        },
        "discussionsUrl": DISCUSSIONS_QA_URL,
        "audit": {"clean": True, "findingCount": 0, "findings": []},
    }


def _run_readonly(args: list[str], cwd: Path | None = None) -> str | None:
    try:
        completed = subprocess.run(
            args,
            cwd=str(cwd) if cwd else None,
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if completed.returncode != 0:
        return None
    return completed.stdout.strip()


def _detect_repo_info(repo_dir: Path | None) -> dict[str, Any]:
    if repo_dir is None:
        return {"detected": False}
    git_dir = repo_dir / ".git"
    if not git_dir.exists():
        return {"detected": False}
    remote = _run_readonly(["git", "remote", "get-url", "origin"], cwd=repo_dir) or ""
    pkg_file = repo_dir / "package.json"
    is_hi_harness = "hi-harness" in remote.lower()
    if not is_hi_harness and pkg_file.is_file():
        try:
            pkg = json.loads(pkg_file.read_text(encoding="utf-8"))
            is_hi_harness = pkg.get("name") == "hi-harness"
        except (OSError, json.JSONDecodeError):
            pass
    if not is_hi_harness:
        return {"detected": False}

    release_version = None
    release_file = repo_dir / "distributions" / "public" / "config" / "desktop-release.json"
    if release_file.is_file():
        try:
            release_version = json.loads(release_file.read_text(encoding="utf-8")).get("version")
        except (OSError, json.JSONDecodeError):
            pass

    revision = _run_readonly(["git", "rev-parse", "--short", "HEAD"], cwd=repo_dir)
    branch = _run_readonly(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=repo_dir)
    tag = _run_readonly(["git", "describe", "--tags", "--exact-match"], cwd=repo_dir)
    dirty_raw = _run_readonly(["git", "status", "--porcelain"], cwd=repo_dir)
    return {
        "detected": True,
        "releaseVersion": release_version,
        "tag": tag,
        "branch": branch,
        "revision": revision,
        "dirty": bool(dirty_raw) if dirty_raw is not None else None,
    }


def collect_env(repo_path: str | None = None, env: dict[str, str] | None = None) -> dict[str, Any]:
    """Collect strictly non-sensitive local environment metadata (read-only)."""
    source_env = os.environ if env is None else env
    proxy_keys = ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy")
    no_proxy_keys = ("NO_PROXY", "no_proxy")
    node_version = _run_readonly(["node", "--version"]) if shutil.which("node") else None
    gh_installed = shutil.which("gh") is not None
    gh_authenticated = False
    if gh_installed:
        try:
            status = subprocess.run(
                ["gh", "auth", "status"],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            gh_authenticated = status.returncode == 0
        except (OSError, subprocess.SubprocessError):
            gh_authenticated = False

    repo_dir = Path(repo_path).resolve() if repo_path else Path.cwd()
    return {
        "repository": REPO_URL,
        "os": {
            "system": platform.system(),
            "release": platform.release(),
            "machine": platform.machine(),
        },
        "tooling": {
            "python": platform.python_version(),
            "node": node_version,
            "ghInstalled": gh_installed,
            "ghAuthenticated": gh_authenticated,
        },
        "network": {
            "proxyConfigured": any(bool(source_env.get(k)) for k in proxy_keys),
            "noProxyConfigured": any(bool(source_env.get(k)) for k in no_proxy_keys),
        },
        "sourceCheckout": _detect_repo_info(repo_dir),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Helper for hh-troubleshoot skill.")
    sub = parser.add_subparsers(dest="command", required=True)

    audit_p = sub.add_parser("audit", help="Scan and redact sensitive data from text.")
    audit_p.add_argument("--file", help="Path to text file (reads stdin if omitted).")
    audit_p.add_argument("--text", help="Inline text to audit.")

    links_p = sub.add_parser("build-links", help="Build audited GitHub Issue and email links.")
    links_p.add_argument("--input", help="Path to JSON payload file (reads stdin if omitted).")

    env_p = sub.add_parser("collect-env", help="Collect non-sensitive local environment metadata.")
    env_p.add_argument("--repo", help="Optional path to a local hi-harness checkout.")

    args = parser.parse_args(argv)
    if args.command == "audit":
        if args.text is not None:
            raw = args.text
        elif args.file:
            raw = Path(args.file).read_text(encoding="utf-8")
        else:
            raw = sys.stdin.read()
        print(json.dumps(audit_text(raw), ensure_ascii=False, indent=2))
        return 0

    if args.command == "build-links":
        raw_json = Path(args.input).read_text(encoding="utf-8") if args.input else sys.stdin.read()
        payload = json.loads(raw_json)
        print(json.dumps(build_links(payload), ensure_ascii=False, indent=2))
        return 0

    if args.command == "collect-env":
        print(json.dumps(collect_env(args.repo), ensure_ascii=False, indent=2))
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
