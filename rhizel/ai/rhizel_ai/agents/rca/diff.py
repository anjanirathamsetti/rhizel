"""Unified diff validation and in-memory patch application for RCA PR proposals.

Phase 3 limits automated pull requests to small, reviewable patches against files the agent actually
read during `investigate`. Anything larger, ambiguous, unread or failing to apply cleanly falls back
to `fix-suggested` with no pause and no write calls.
"""

from __future__ import annotations

import base64
import json
import re
from dataclasses import dataclass
from typing import Any

from ...contract import EvidenceSource

#: at most 3 files modified in a single automated PR proposal
MAX_PATCH_FILES = 3
#: at most 80 added + removed lines across all hunks in the diff
MAX_PATCH_LINES = 80
#: files larger than 64 KB are not held in graph state for automated patching
MAX_PATCHABLE_FILE_CHARS = 64_000

_HUNK_HEADER = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
_NUMBERED_LINE = re.compile(r"^ *(\d+)  (.*)$")
_FENCE = re.compile(r"^```[a-zA-Z0-9_-]*\n(.*?)\n?```$", re.S)


class DiffError(Exception):
    """The model's `fix_diff` cannot be turned into a safe pull request proposal."""


@dataclass(frozen=True)
class Hunk:
    old_start: int
    lines: tuple[str, ...]


@dataclass(frozen=True)
class FileDiff:
    path: str
    hunks: tuple[Hunk, ...]
    changed_lines: int


def normalize_file_content(raw: Any) -> str:
    """Extracts clean file text from an MCP `get_file_contents` response (JSON, base64 or numbered text)."""
    if isinstance(raw, dict):
        data = raw
    elif isinstance(raw, str):
        stripped = raw.strip()
        if stripped.startswith("{"):
            try:
                parsed = json.loads(stripped)
                data = parsed if isinstance(parsed, dict) else None
            except ValueError:
                data = None
        else:
            data = None
    else:
        data = None

    if isinstance(data, dict) and isinstance(data.get("content"), str):
        content = data["content"]
        if data.get("encoding") == "base64":
            try:
                text = base64.b64decode(content).decode("utf-8")
            except Exception as e:
                raise DiffError(f"could not decode base64 file content: {e}") from None
        else:
            text = content
    else:
        text = raw if isinstance(raw, str) else str(raw)

    lines = text.splitlines()
    if lines:
        unnumbered: list[str] = []
        for idx, line in enumerate(lines, 1):
            m = _NUMBERED_LINE.match(line)
            if not m or int(m.group(1)) != idx:
                unnumbered = []
                break
            unnumbered.append(m.group(2))
        if unnumbered:
            return "\n".join(unnumbered) + ("\n" if text.endswith("\n") else "")
    return text


def _clean_diff_path(header_line: str, prefix: str) -> str:
    raw = header_line[len(prefix) :].split("\t", 1)[0].strip()
    if raw == "/dev/null":
        raise DiffError("creating or deleting whole files is not allowed in Phase 3")
    if (prefix == "--- " and raw.startswith("a/")) or (prefix == "+++ " and raw.startswith("b/")):
        raw = raw[2:]
    elif raw.startswith(("a/", "b/")):
        raw = raw[2:]
    raw = raw.strip("/") if False else raw
    if not raw or raw.startswith("/") or "\\" in raw or ".." in raw.split("/"):
        raise DiffError(f"invalid file path in diff header: {raw!r}")
    return raw


def strip_diff_fence(diff_text: str) -> str:
    stripped = diff_text.strip()
    m = _FENCE.match(stripped)
    return m.group(1).strip("\r\n") if m else stripped


def parse_unified_diff(diff_text: str) -> tuple[str, list[FileDiff]]:
    """Parses a unified diff and enforces file/line limits. Returns `(normalized_diff, file_diffs)`."""
    cleaned = strip_diff_fence(diff_text)
    if not cleaned:
        raise DiffError("diff is empty")
    lines = cleaned.splitlines()
    i = 0
    files: list[FileDiff] = []
    seen_paths: set[str] = set()
    total_changed = 0

    while i < len(lines):
        line = lines[i]
        if not line.strip() or line.startswith(("diff --git ", "index ")):
            i += 1
            continue
        if not line.startswith("--- "):
            raise DiffError("diff must be in unified format with `--- a/<path>` and `+++ b/<path>` headers")
        if i + 1 >= len(lines) or not lines[i + 1].startswith("+++ "):
            raise DiffError("missing `+++ b/<path>` header after `---`")
        old_path = _clean_diff_path(line, "--- ")
        new_path = _clean_diff_path(lines[i + 1], "+++ ")
        if old_path != new_path:
            raise DiffError("renaming files is not allowed")
        if new_path in seen_paths:
            raise DiffError(f"duplicate file entry in diff: {new_path}")
        seen_paths.add(new_path)
        i += 2

        hunks: list[Hunk] = []
        file_changed = 0
        while i < len(lines) and not lines[i].startswith(("diff --git ", "--- ")):
            if not lines[i].strip() and i == len(lines) - 1:
                i += 1
                break
            m = _HUNK_HEADER.match(lines[i])
            if not m:
                raise DiffError(f"expected `@@ -line,count +line,count @@` hunk header in {new_path}")
            old_start = int(m.group(1))
            if old_start < 1:
                raise DiffError(f"invalid hunk line number in {new_path}")
            i += 1
            hunk_lines: list[str] = []
            hunk_changed = 0
            while i < len(lines):
                hline = lines[i]
                if hline.startswith(("diff --git ", "--- ", "@@ ")):
                    break
                if hline.startswith("\\ No newline at end of file"):
                    i += 1
                    continue
                if not hline or hline[0] not in (" ", "+", "-"):
                    raise DiffError(f"invalid diff line in {new_path}: {hline[:60]!r}")
                if hline[0] in ("+", "-"):
                    hunk_changed += 1
                hunk_lines.append(hline)
                i += 1
            if not hunk_lines or hunk_changed == 0:
                raise DiffError(f"empty or unchanged hunk in {new_path}")
            file_changed += hunk_changed
            hunks.append(Hunk(old_start=old_start, lines=tuple(hunk_lines)))

        if not hunks:
            raise DiffError(f"no hunks found for {new_path}")
        total_changed += file_changed
        files.append(FileDiff(path=new_path, hunks=tuple(hunks), changed_lines=file_changed))
        if len(files) > MAX_PATCH_FILES:
            raise DiffError(f"diff touches more than {MAX_PATCH_FILES} files")
        if total_changed > MAX_PATCH_LINES:
            raise DiffError(f"diff changes more than {MAX_PATCH_LINES} lines ({total_changed})")

    if not files:
        raise DiffError("diff contains no file changes")
    return cleaned, files


def apply_file_diff(original: str, file_diff: FileDiff) -> str:
    """Applies `file_diff` to `original` cleanly, or raises `DiffError`."""
    had_trailing_newline = original.endswith("\n")
    orig_lines = original.splitlines()
    out: list[str] = []
    cursor = 0

    for hunk in file_diff.hunks:
        old_chunk = [hl[1:] for hl in hunk.lines if hl[0] in (" ", "-")]
        if not old_chunk:
            raise DiffError(f"hunk in {file_diff.path} has no context or removed lines to anchor against")
        expected = hunk.old_start - 1
        pos: int | None = None
        if cursor <= expected <= len(orig_lines) - len(old_chunk) and orig_lines[expected : expected + len(old_chunk)] == old_chunk:
            pos = expected
        else:
            # tolerate a small +/- 3 line offset in model-generated hunk headers when the match is unique
            candidates = [
                cand
                for cand in range(max(cursor, expected - 3), min(len(orig_lines) - len(old_chunk), expected + 3) + 1)
                if orig_lines[cand : cand + len(old_chunk)] == old_chunk
            ]
            if len(candidates) == 1:
                pos = candidates[0]
        if pos is None:
            raise DiffError(f"diff hunk at line {hunk.old_start} does not apply cleanly to {file_diff.path}")

        out.extend(orig_lines[cursor:pos])
        for hl in hunk.lines:
            if hl[0] in (" ", "+"):
                out.append(hl[1:])
        cursor = pos + len(old_chunk)

    out.extend(orig_lines[cursor:])
    joined = "\n".join(out)
    return joined + ("\n" if had_trailing_newline or original == "" else "")


def build_patch_plan(
    diff_text: str,
    read_files: dict[str, dict[str, str]],
    pr_sources: list[EvidenceSource],
) -> dict[str, Any]:
    """Validates `diff_text` against `read_files` (`{repo_lower: {path: content}}`) and `pr_sources`.

    Returns a JSON-serializable proposal fragment: `{repo, base_branch, diff, files: [{path, content}], changed_lines}`.
    """
    if not pr_sources:
        raise DiffError("no repository source allows pull requests")
    normalized_diff, file_diffs = parse_unified_diff(diff_text)

    sources_by_repo: dict[str, list[EvidenceSource]] = {}
    for src in pr_sources:
        if src.repo and src.allow_pull_requests:
            sources_by_repo.setdefault(src.repo.lower(), []).append(src)
    if not sources_by_repo:
        raise DiffError("no repository source allows pull requests")

    wanted_paths = [fd.path for fd in file_diffs]
    for path in wanted_paths:
        if not any(path in repo_files for repo_files in read_files.values()):
            raise DiffError(f"file {path} was not read during this investigation")

    candidate_repos = [repo for repo, repo_files in read_files.items() if all(p in repo_files for p in wanted_paths)]
    if not candidate_repos:
        raise DiffError("diff spans multiple repositories")
    allowed_candidates = [repo for repo in candidate_repos if repo in sources_by_repo]
    if not allowed_candidates:
        raise DiffError(f"pull requests are not allowed on repository {candidate_repos[0]}")
    if len(allowed_candidates) > 1:
        raise DiffError("diff matches multiple repositories ambiguously")

    repo_lower = allowed_candidates[0]
    matched_sources = sources_by_repo[repo_lower]
    canonical_repo = matched_sources[0].repo or repo_lower
    base_branch = matched_sources[0].branch or "main"

    # If every allowed source for this repo restricts `paths`, ensure patched files fall under them.
    if all(bool(s.paths) for s in matched_sources):
        prefixes = [p.strip("/") for s in matched_sources for p in (s.paths or []) if p.strip("/")]
        for path in wanted_paths:
            if prefixes and not any(path == pref or path.startswith(pref + "/") for pref in prefixes):
                raise DiffError(f"file {path} is outside the configured paths for {canonical_repo}")

    repo_files = read_files[repo_lower]
    patched_files: list[dict[str, str]] = []
    for fd in file_diffs:
        original = repo_files[fd.path]
        if original == "__too_large__":
            raise DiffError(f"file {fd.path} exceeds the {MAX_PATCHABLE_FILE_CHARS}-character limit for automated patching")
        updated = apply_file_diff(original, fd)
        patched_files.append({"path": fd.path, "content": updated})

    return {
        "repo": canonical_repo,
        "base_branch": base_branch,
        "diff": normalized_diff,
        "files": patched_files,
        "changed_lines": sum(fd.changed_lines for fd in file_diffs),
    }
