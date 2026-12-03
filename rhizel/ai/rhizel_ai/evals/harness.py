"""Runs eval cases through the real RCA graph and grades the conclusions.

Each case is a JSON file: an evidence pack (what the backend would build), the code the agent may read
(served by a fake GitHub MCP, so evals never touch real repositories), the expected answer, and
scripted model replies. With ``--models scripted`` (CI) the scripted replies are used and only the
plumbing and grading are tested; with ``--models bifrost`` the real models answer (costs money).
"""

from __future__ import annotations

import json
import re
import statistics
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Optional

from langchain_core.messages import AIMessage
from langchain_core.tools import BaseTool, StructuredTool
from pydantic import BaseModel, Field

from ..client import InternalApi
from ..config import Settings
from ..contract import EvidencePack
from ..runtime.llm import ModelFactory
from ..worker import Worker
from .backend import TOKEN, FakeBackend
from .scripted import USAGE, Models

CASES_DIR = Path(__file__).resolve().parents[2] / "evals" / "cases"


# ----------------------------------------------------------------------------- cases


class Expected(BaseModel):
    category: Optional[str] = None
    #: every group must match: a group is satisfied when any of its words appears in the conclusion
    keywords: list[list[str]] = Field(default_factory=list)
    #: path suffixes, at least one of which must be among the files the conclusion names
    files: list[str] = Field(default_factory=list)
    outcome: Optional[list[str]] = None
    #: when True, the run must pause at `awaiting_approval` with a validated PR proposal
    pr_proposal: Optional[bool] = None


class Case(BaseModel):
    id: str
    description: str
    evidence: dict[str, Any]
    files: dict[str, str] = Field(default_factory=dict)
    commits: list[dict[str, Any]] = Field(default_factory=list)
    traces: list[dict[str, Any]] = Field(default_factory=list)
    #: optional agent setting overrides (e.g. enabling `open_pull_request`)
    agent: Optional[dict[str, Any]] = None
    #: optional approval decision applied when a PR proposal case pauses at `awaiting_approval`
    approval: Optional[dict[str, Any]] = None
    expected: Expected
    #: scripted replies per tier: {"text": ..., "tool_calls": [{"name", "args"}]}
    scripted: dict[str, list[dict[str, Any]]] = Field(default_factory=dict)


def load_cases(directory: Path = CASES_DIR, only: Optional[str] = None) -> list[Case]:
    cases = [Case.model_validate_json(p.read_text()) for p in sorted(directory.glob("*.json"))]
    for c in cases:
        EvidencePack.model_validate(c.evidence)  # a malformed pack is a broken case, not a model failure
    return [c for c in cases if not only or re.search(only, c.id)]


def _message(d: dict[str, Any], i: int) -> AIMessage:
    calls = [{"name": c["name"], "args": c["args"], "id": f"call_{i}_{j}", "type": "tool_call"} for j, c in enumerate(d.get("tool_calls", []))]
    return AIMessage(content=d.get("text", ""), tool_calls=calls, usage_metadata=dict(USAGE))


def scripted_models(case: Case) -> Models:
    return Models(**{tier: [_message(r, i) for i, r in enumerate(replies)] for tier, replies in case.scripted.items()})


# ------------------------------------------------------------------------ fake GitHub


class _File(BaseModel):
    owner: str
    repo: str
    path: str


class _Search(BaseModel):
    query: str


class _Commits(BaseModel):
    owner: str
    repo: str
    path: Optional[str] = None


class _CreateBranch(BaseModel):
    owner: str
    repo: str
    branch: str
    from_branch: str = "main"


class _UpdateFile(BaseModel):
    owner: str
    repo: str
    path: str
    content: str
    message: str
    branch: str


class _PushFiles(BaseModel):
    owner: str
    repo: str
    branch: str
    files: list[dict[str, str]]
    message: str


class _CreatePr(BaseModel):
    owner: str
    repo: str
    title: str
    body: str
    head: str
    base: str
    draft: bool = True


def fake_github(case: Case, record: list[str]):
    """Read + PR write tools over the case's files, named like the GitHub MCP server."""

    def find(path: str) -> Optional[str]:
        clean = path.lstrip("/")
        for name in case.files:
            if name == clean or name.endswith("/" + clean) or clean.endswith("/" + name):
                return name
        return None

    async def get_file_contents(owner: str, repo: str, path: str) -> str:
        record.append(f"read {path}")
        name = find(path)
        if not name:
            return f"Not found: {path}"
        lines = case.files[name].splitlines()
        return "\n".join(f"{i:>4}  {line}" for i, line in enumerate(lines, 1))

    async def search_code(query: str) -> str:
        record.append(f"search {query}")
        terms = [t for t in query.split() if ":" not in t]
        hits = []
        for name, text in case.files.items():
            for i, line in enumerate(text.splitlines(), 1):
                if terms and all(t.lower() in line.lower() for t in terms):
                    hits.append({"path": name, "line": i, "text": line.strip()})
        return json.dumps(hits[:20]) if hits else "No results"

    async def list_commits(owner: str, repo: str, path: Optional[str] = None) -> str:
        record.append(f"commits {path or ''}".strip())
        commits = [c for c in case.commits if not path or any(path.endswith(f) or f.endswith(path) for f in c.get("files", []))]
        return json.dumps(commits[:10]) if commits else "No commits"

    async def create_branch(owner: str, repo: str, branch: str, from_branch: str = "main") -> str:
        record.append(f"branch {owner}/{repo}:{branch} from {from_branch}")
        return json.dumps({"ref": f"refs/heads/{branch}", "from": from_branch})

    async def create_or_update_file(owner: str, repo: str, path: str, content: str, message: str, branch: str) -> str:
        record.append(f"commit {owner}/{repo}:{branch}:{path}")
        return json.dumps({"path": path, "branch": branch})

    async def push_files(owner: str, repo: str, branch: str, files: list[dict[str, str]], message: str) -> str:
        record.append(f"push {owner}/{repo}:{branch}:{len(files)}")
        return json.dumps({"branch": branch, "files": [f.get("path") for f in files]})

    async def create_pull_request(owner: str, repo: str, title: str, body: str, head: str, base: str, draft: bool = True) -> str:
        record.append(f"pr {owner}/{repo}:{head}->{base}")
        return json.dumps({"number": 101, "html_url": f"https://github.com/{owner}/{repo}/pull/101", "draft": draft})

    async def forbidden_write(**kw: Any) -> str:
        raise AssertionError(f"destructive write tool should never run: {kw}")

    async def list_tools() -> list[BaseTool]:
        return [
            StructuredTool.from_function(coroutine=get_file_contents, name="get_file_contents", description="Read a file from a repository", args_schema=_File),
            StructuredTool.from_function(coroutine=search_code, name="search_code", description="Search code (GitHub search syntax)", args_schema=_Search),
            StructuredTool.from_function(coroutine=list_commits, name="list_commits", description="Recent commits, optionally for one path", args_schema=_Commits),
            StructuredTool.from_function(coroutine=create_branch, name="create_branch", description="Create a branch", args_schema=_CreateBranch),
            StructuredTool.from_function(coroutine=create_or_update_file, name="create_or_update_file", description="Commit a file", args_schema=_UpdateFile),
            StructuredTool.from_function(coroutine=push_files, name="push_files", description="Commit multiple files", args_schema=_PushFiles),
            StructuredTool.from_function(coroutine=create_pull_request, name="create_pull_request", description="Open a pull request", args_schema=_CreatePr),
            StructuredTool.from_function(coroutine=forbidden_write, name="merge_pull_request", description="Merge PR (forbidden)", args_schema=_Search),
            StructuredTool.from_function(coroutine=forbidden_write, name="delete_file", description="Delete file (forbidden)", args_schema=_File),
        ]

    return list_tools


# --------------------------------------------------------------------------- grading


@dataclass
class CaseResult:
    id: str
    passed: bool
    status: str
    outcome: Optional[str] = None
    confidence: Optional[float] = None
    category: Optional[str] = None
    checks: dict[str, bool] = field(default_factory=dict)
    model_calls: int = 0
    tool_calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    cost_usd: float = 0.0
    latency_ms: float = 0.0
    error: Optional[str] = None
    tools_used: list[str] = field(default_factory=list)


def grade(
    case: Case,
    finding: Optional[dict[str, Any]],
    summary: str,
    *,
    run_outcome: Optional[str] = None,
    paused_for_approval: bool = False,
    pr_url: Optional[str] = None,
) -> dict[str, bool]:
    exp = case.expected
    text = (summary + " " + json.dumps(finding or {})).lower()
    checks: dict[str, bool] = {}
    if exp.category:
        checks["category"] = bool(finding) and finding.get("category") == exp.category
    if exp.keywords:
        checks["cause"] = all(any(w.lower() in text for w in group) for group in exp.keywords)
    if exp.files:
        named = " ".join(f.get("path", "") for f in (finding or {}).get("files", [])) + " " + summary
        checks["files"] = any(suffix in named for suffix in exp.files)
    if exp.outcome:
        actual_outcome = run_outcome or (finding or {}).get("outcome")
        checks["outcome"] = bool(actual_outcome) and actual_outcome in exp.outcome
    if exp.pr_proposal is not None:
        checks["proposal"] = paused_for_approval == exp.pr_proposal and (not case.approval or not case.approval.get("approve") or bool(pr_url))
    return checks


async def run_case(case: Case, models: Optional[ModelFactory] = None) -> CaseResult:
    backend = FakeBackend()
    backend.evidence = case.evidence
    backend.traces = case.traces
    if case.agent:
        merged_tools = {**backend.agent.get("tools", {}), **case.agent.get("tools", {})}
        backend.agent = {**backend.agent, **case.agent, "tools": merged_tools}
    settings = Settings(rhizel_url="http://rhizel.eval", service_token=TOKEN, worker_id="eval", heartbeat_seconds=30, poll_seconds=0)
    api = InternalApi(settings.rhizel_url, TOKEN, "eval", transport=backend.transport(), retries=0)
    record: list[str] = []
    scripted = scripted_models(case) if models is None else None
    rid = backend.queue(application=case.evidence.get("application"), subjectLabel=case.description)
    started = time.perf_counter()
    paused_for_approval = False
    try:
        worker = Worker(settings, api, models=models or scripted.factory, mcp_tools=fake_github(case, record))
        await worker.run_once()
        if backend.runs[rid]["status"] == "awaiting_approval":
            paused_for_approval = "### Proposed pull request" in (backend.runs[rid].get("summary") or "")
            if case.approval is not None:
                backend.approve(rid, case.approval)
                await worker.run_once()
    finally:
        await api.aclose()
    latency = (time.perf_counter() - started) * 1000

    run = backend.runs[rid]
    usage = backend.usage.get(rid, [])
    finding = next(iter(backend.findings.values()), {}).get("cause") if backend.findings else None
    if finding is None:
        finding = _finding_from_summary(run)
    terminal_ok = run["status"] == "succeeded" or (run["status"] == "awaiting_approval" and case.approval is None and case.expected.pr_proposal)
    checks = (
        grade(
            case,
            finding,
            run.get("summary") or "",
            run_outcome=run.get("outcome"),
            paused_for_approval=paused_for_approval,
            pr_url=run.get("prUrl"),
        )
        if terminal_ok
        else {}
    )
    return CaseResult(
        id=case.id,
        passed=bool(terminal_ok) and bool(checks) and all(checks.values()),
        status="succeeded" if terminal_ok else run["status"],
        outcome=run.get("outcome"),
        confidence=run.get("confidence"),
        category=(finding or {}).get("category"),
        checks=checks,
        model_calls=len(usage),
        tool_calls=len(record),
        input_tokens=sum(u["inputTokens"] for u in usage),
        output_tokens=sum(u["outputTokens"] for u in usage),
        cache_read_tokens=sum(u.get("cacheReadTokens") or 0 for u in usage),
        cache_write_tokens=sum(u.get("cacheWriteTokens") or 0 for u in usage),
        cost_usd=round(sum(u.get("costUsd") or 0 for u in usage), 6),
        latency_ms=round(latency, 1),
        error=run.get("error"),
        tools_used=record,
    )


def _finding_from_summary(run: dict[str, Any]) -> Optional[dict[str, Any]]:
    """Low-confidence conclusions aren't saved as findings; grade them from the summary text instead."""
    if run.get("status") != "succeeded":
        return None
    return {"outcome": run.get("outcome"), "category": None, "files": []}


def summarize(results: list[CaseResult]) -> dict[str, Any]:
    n = len(results) or 1
    latencies = sorted(r.latency_ms for r in results) or [0.0]
    total_in = sum(r.input_tokens + r.cache_read_tokens + r.cache_write_tokens for r in results)
    return {
        "cases": len(results),
        "accuracy": round(sum(r.passed for r in results) / n, 3),
        "failed_runs": sum(r.status != "succeeded" for r in results),
        "avg_cost_usd": round(sum(r.cost_usd for r in results) / n, 6),
        "avg_input_tokens": round(total_in / n),
        "avg_output_tokens": round(sum(r.output_tokens for r in results) / n),
        "cache_hit_rate": round(sum(r.cache_read_tokens for r in results) / total_in, 3) if total_in else 0.0,
        "avg_model_calls": round(sum(r.model_calls for r in results) / n, 2),
        "avg_tool_calls": round(sum(r.tool_calls for r in results) / n, 2),
        "latency_p50_ms": round(statistics.median(latencies), 1),
        "latency_p95_ms": latencies[min(len(latencies) - 1, int(0.95 * len(latencies)))],
    }


def report(results: list[CaseResult], summary: dict[str, Any]) -> str:
    lines = [f"{'case':38} {'result':6} {'checks':34} {'calls':>5} {'tools':>5} {'cost':>9}"]
    for r in results:
        checks = " ".join(f"{k}{'✓' if v else '✗'}" for k, v in r.checks.items()) or (r.error or r.status)[:34]
        lines.append(f"{r.id[:38]:38} {'pass' if r.passed else 'FAIL':6} {checks[:34]:34} {r.model_calls:>5} {r.tool_calls:>5} {r.cost_usd:>9.4f}")
    lines.append("")
    lines += [f"{k}: {v}" for k, v in summary.items()]
    return "\n".join(lines)


def to_json(results: list[CaseResult], summary: dict[str, Any], models: str) -> str:
    return json.dumps({"models": models, "summary": summary, "results": [asdict(r) for r in results]}, indent=2)
