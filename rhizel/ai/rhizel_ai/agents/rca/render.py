"""Renders RCA results as the markdown the run page shows (### sections, lists, diff fences)."""

from __future__ import annotations

from typing import Any


def _ref(e: dict[str, Any]) -> str:
    return f"`{e.get('ref', '')}`: {e.get('detail', '')}" if e.get("ref") else str(e.get("detail", ""))


def finding_markdown(f: dict[str, Any], *, reused_from: str | None = None) -> str:
    out = ["### Root cause", str(f.get("root_cause", "")).strip()]
    if f.get("chain"):
        out += ["", "### How it got there", *(f"{i}. {step}" for i, step in enumerate(f["chain"], 1))]
    if f.get("evidence"):
        out += ["", "### Evidence", *(f"- {_ref(e)}" for e in f["evidence"])]
    if f.get("fix") or f.get("fix_diff"):
        out += ["", "### Suggested fix"]
        if f.get("fix"):
            out.append(str(f["fix"]).strip())
        if f.get("fix_diff"):
            out += ["```diff", str(f["fix_diff"]).strip("\n"), "```"]
    if f.get("unverified"):
        out += ["", "### Not verified", *(f"- {u}" for u in f["unverified"])]
    if reused_from:
        out += ["", f"_Reused the conclusion of run {reused_from} (same error, same agent version); no model was called._"]
    return "\n".join(out).strip()


def triage_markdown(t: dict[str, Any]) -> str:
    out = ["### Root cause", str(t.get("summary", "")).strip(), "", "### Why no deeper investigation"]
    out.append("The evidence already explains this failure, so no code was read.")
    return "\n".join(out)
