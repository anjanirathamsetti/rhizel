"""Renders RCA results as the markdown the run page shows (### sections, lists, diff fences)."""

from __future__ import annotations

import re
from typing import Any


def _ref(e: dict[str, Any]) -> str:
    return f"`{e.get('ref', '')}`: {e.get('detail', '')}" if e.get("ref") else str(e.get("detail", ""))


def _pr_number(pr_url: str) -> str | None:
    m = re.search(r"/pull/(\d+)$", pr_url)
    return m.group(1) if m else None


def _decision_approved(decision: dict[str, Any]) -> bool:
    if "approve" in decision:
        return bool(decision["approve"])
    return bool(decision.get("approved"))


def _decision_by(decision: dict[str, Any]) -> str:
    by = decision.get("by")
    if isinstance(by, dict) and by.get("name"):
        return str(by["name"])
    if isinstance(by, str) and by.strip():
        return by.strip()
    return "a team member"


def proposal_markdown(f: dict[str, Any], proposal: dict[str, Any]) -> str:
    """Markdown summary shown while the run is paused at `awaiting_approval`."""
    files = ", ".join(f"`{item['path']}`" for item in proposal.get("files", []))
    draft_label = "Draft pull request" if proposal.get("draft", True) else "Pull request"
    out = [
        "### Root cause",
        str(f.get("root_cause", "")).strip(),
        "",
        "### Proposed pull request",
        f"- **Repository:** `{proposal['repo']}` (`{proposal['branch']}` → `{proposal['base_branch']}`)",
        f"- **Title:** {proposal['title']} ({draft_label})",
    ]
    if files:
        out.append(f"- **Files:** {files} ({proposal.get('changed_lines', 0)} changed lines)")
    if f.get("fix"):
        out += ["", str(f["fix"]).strip()]
    out += ["```diff", str(proposal.get("diff") or f.get("fix_diff") or "").strip("\n"), "```"]
    if f.get("evidence"):
        out += ["", "### Evidence", *(f"- {_ref(e)}" for e in f["evidence"])]
    if f.get("unverified"):
        out += ["", "### Not verified", *(f"- {u}" for u in f["unverified"])]
    return "\n".join(out).strip()


def finding_markdown(
    f: dict[str, Any],
    *,
    reused_from: str | None = None,
    proposal: dict[str, Any] | None = None,
    decision: dict[str, Any] | None = None,
    pr_url: str | None = None,
) -> str:
    out = ["### Root cause", str(f.get("root_cause", "")).strip()]
    if f.get("chain"):
        out += ["", "### How it got there", *(f"{i}. {step}" for i, step in enumerate(f["chain"], 1))]
    if f.get("evidence"):
        out += ["", "### Evidence", *(f"- {_ref(e)}" for e in f["evidence"])]
    diff_text = (proposal or {}).get("diff") or f.get("fix_diff")
    if f.get("fix") or diff_text:
        out += ["", "### Suggested fix"]
        if f.get("fix"):
            out.append(str(f["fix"]).strip())
        if diff_text:
            out += ["```diff", str(diff_text).strip("\n"), "```"]
    if pr_url and proposal:
        pr_num = _pr_number(pr_url)
        pr_ref = f"PR #{pr_num}" if pr_num else pr_url
        approver = f" after approval by **{_decision_by(decision)}**" if decision else ""
        out += [
            "",
            "### Pull request",
            f"Opened {pr_ref} on `{proposal['repo']}` (`{proposal['branch']}` → `{proposal['base_branch']}`){approver}.",
        ]
    elif decision is not None and not _decision_approved(decision):
        who = _decision_by(decision)
        reason = str(decision.get("reason") or "").strip()
        line = f"Pull request proposal declined by **{who}**; no repository changes were made."
        if reason:
            line += f" Reason: {reason}"
        out += ["", "### Approval decision", line]
    if f.get("unverified"):
        out += ["", "### Not verified", *(f"- {u}" for u in f["unverified"])]
    if reused_from:
        out += ["", f"_Reused the conclusion of run {reused_from} (same error, same agent version); no model was called._"]
    return "\n".join(out).strip()


def triage_markdown(t: dict[str, Any]) -> str:
    out = ["### Root cause", str(t.get("summary", "")).strip(), "", "### Why no deeper investigation"]
    out.append("The evidence already explains this failure, so no code was read.")
    return "\n".join(out)
