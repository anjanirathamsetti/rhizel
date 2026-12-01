"""Value-based secret scrubbing (same rules as the Node SDK's ``serialization/secrets.ts``).

Key-based redaction only sees dict keys; this masks secrets that arrive as plain strings anywhere in a
trace: a token passed as a positional argument, an ``Authorization`` value forwarded to a helper, a
JWT inside a log line or an exception message. It runs on every captured string, so a single
pre-check regex decides whether the replacements run at all.
"""

import re
from typing import List, Tuple

_HINT = re.compile(r"bearer|basic|token|digest|eyJ|secret|pass|key|sk[-_]|_live_|gh[pousr]_|github_pat_|xox[abprs]-|AKIA|AIza|rzl_|slk_", re.I)

_RULES: List[Tuple["re.Pattern[str]", str]] = [
    # HTTP auth schemes: keep the scheme, drop the credential
    (re.compile(r"\b(Bearer|Basic|Digest|Token)\s+[A-Za-z0-9\-._~+/]+=*", re.I), r"\1 [REDACTED]"),
    # JSON Web Tokens
    (re.compile(r"\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}"), "[REDACTED]"),
    # well-known key formats (OpenAI/Anthropic-style, Stripe, GitHub, Slack, AWS, Google, Rhizel)
    (
        re.compile(
            r"\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}"
            r"|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|(?:rzl|slk)_[A-Za-z0-9_-]{16,})\b"
        ),
        "[REDACTED]",
    ),
    # key=value / key: value pairs inside text (query strings, log lines, connection strings)
    (
        re.compile(
            r"\b((?:access[_-]?|refresh[_-]?|id[_-]?|auth[_-]?)?token|password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|authorization)"
            r"([\"']?\s*[:=]\s*[\"']?)(?!\[REDACTED\])[^\s\"'&,;}]+",
            re.I,
        ),
        r"\1\2[REDACTED]",
    ),
]


def scrub_secrets(s: str) -> str:
    """Mask secret-shaped substrings. Returns the input unchanged when nothing matches."""
    if len(s) < 8 or not _HINT.search(s):
        return s
    for rx, by in _RULES:
        s = rx.sub(by, s)
    return s


def no_scrub(s: str) -> str:
    return s
