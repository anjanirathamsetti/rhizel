"""The RCA graph end to end against the fake backend, with scripted models and fake MCP tools."""

from __future__ import annotations

import json
from typing import Optional

import pytest
from langchain_core.tools import StructuredTool
from pydantic import BaseModel

from rhizel_ai.agents.rca.diff import MAX_PATCH_LINES
from rhizel_ai.agents.rca.graph import GRAPH_VERSION
from rhizel_ai.client import InternalApi
from rhizel_ai.config import Settings
from rhizel_ai.evals.backend import TOKEN
from rhizel_ai.worker import Worker

from .fake_models import Models, call, no_models, reply, tool_reply

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
FILE = "services/orders/src/discounts/discount.service.ts"

TRIAGE = {
    "category": "code-bug",
    "summary": "UserService.getProfile reads percent from a null discount.",
    "worth_investigating": True,
    "suspects": [{"file": "/app/src/discounts/discount.service.ts", "line": 42, "reason": "throws here"}],
    "questions": ["Why is the discount null?"],
}

FINDING = {
    "outcome": "fix-suggested",
    "root_cause": "DiscountService.apply reads `percent` from a discount that is null for orders without a coupon.",
    "category": "code-bug",
    "chain": ["GET /users/:id calls UserService.getProfile", "the repository returns discount: null", "apply reads null.percent"],
    "evidence": [{"kind": "trace", "ref": TRACE_ID, "detail": "UserService.getProfile threw TypeError"}],
    "files": [{"path": FILE, "line": 42}],
    "fix": "Return no discount when the order has no coupon.",
    "fix_diff": "-  return d.percent\n+  return d?.percent ?? 0",
    "confidence": 0.82,
    "unverified": ["Whether other callers pass null"],
}


class FileArgs(BaseModel):
    owner: str
    repo: str
    path: str


class SearchArgs(BaseModel):
    query: str


def fake_github(record: list[tuple[str, dict]]):
    async def get_file_contents(owner: str, repo: str, path: str) -> str:
        record.append(("get_file_contents", {"owner": owner, "repo": repo, "path": path}))
        return "export function apply(d) {\n  return d.percent\n}\n" + "// filler\n" * 3000

    async def search_code(query: str) -> str:
        record.append(("search_code", {"query": query}))
        return '[{"path": "%s", "line": 42}]' % FILE

    async def list_tools() -> list:
        return [
            StructuredTool.from_function(coroutine=get_file_contents, name="github-get_file_contents", description="Read a file", args_schema=FileArgs),
            StructuredTool.from_function(coroutine=search_code, name="github-search_code", description="Search code", args_schema=SearchArgs),
            # the gateway exposes everything; none of these may reach the model
            StructuredTool.from_function(coroutine=search_code, name="github-delete_repository", description="Never exposed", args_schema=SearchArgs),
            StructuredTool.from_function(coroutine=search_code, name="github-create_pull_request", description="Never exposed", args_schema=SearchArgs),
            StructuredTool.from_function(coroutine=get_file_contents, name="gitlab-get_file_contents", description="Never exposed", args_schema=FileArgs),
            StructuredTool.from_function(coroutine=search_code, name="postgres-execute_sql", description="Never exposed", args_schema=SearchArgs),
        ]

    return list_tools


def models_for_full_run(extra_investigation: Optional[list] = None) -> Models:
    return Models(
        small=[tool_reply(call("Triage", TRIAGE))],
        mid=[
            tool_reply(
                call("github-get_file_contents", {"owner": "acme", "repo": "orders", "path": FILE}, "c1"),
                call("github-search_code", {"query": "discount.percent"}, "c2"),
            ),
            tool_reply(
                call("get_trace", {"trace_id": TRACE_ID}, "c3"),
                call("github-get_file_contents", {"owner": "evil", "repo": "secrets", "path": "x"}, "c4"),
                call("search_traces", {"status": "ok"}, "c5"),
                call("github-get_file_contents", {"path": FILE}, "c6"),
                call("postgres-execute_sql", {"query": "delete from orders"}, "c7"),
            ),
            *(extra_investigation or []),
            reply(f"`{FILE}:42` reads d.percent without a null check; trace {TRACE_ID} shows discount null."),
            tool_reply(call("RcaFinding", FINDING)),
        ],
    )


async def test_full_investigation_reads_code_through_the_guard_and_saves_the_finding(backend, settings, api):
    record: list[tuple[str, dict]] = []
    m = models_for_full_run()
    rid = backend.queue()
    await Worker(settings, api, models=m.factory, mcp_tools=fake_github(record)).run_once()

    run = backend.runs[rid]
    assert run["status"] == "succeeded", run.get("error")
    assert run["outcome"] == "fix-suggested"
    assert run["confidence"] == 0.82
    assert run["summary"].startswith("### Root cause\nDiscountService.apply")
    assert "### Suggested fix" in run["summary"] and "```diff" in run["summary"]
    assert m.left() == {}

    steps = [s["tool"] for s in backend.steps[rid]]
    assert steps[:3] == ["load_evidence", "dedupe", "triage"]
    assert steps[-4:] == ["investigate", "synthesize", "save", "finalize"]
    # every tool call is an audited step, refused ones included
    # every allowed tool call is an audited step, refused ones included; unknown tools never run
    assert steps[3:-4] == [
        "github-get_file_contents",
        "github-search_code",
        "get_trace",
        "github-get_file_contents",
        "search_traces",
        "github-get_file_contents",
    ]
    assert backend.steps[rid][6]["output"].startswith("Refused: repository evil/secrets")
    # a call that doesn't fit the tool's schema comes back to the model as an error and the run goes on
    assert backend.steps[rid][8]["output"].startswith("Error: ValidationError")
    obs = m.by_tier["mid"].seen[2]
    assert any(x.type == "tool" and "unknown tool postgres-execute_sql" in x.content for x in obs)

    # the search was limited to the application's repository; the other repo was never read
    assert record == [
        ("get_file_contents", {"owner": "acme", "repo": "orders", "path": FILE}),
        ("search_code", {"query": "discount.percent repo:acme/orders"}),
    ]
    # tools the admin didn't enable (or that aren't mapped) are never shown to the model
    assert set(m.by_tier["mid"].bound[0]) == {"github-get_file_contents", "github-search_code", "get_trace", "search_traces"}
    # the evidence and system prompt are marked for prompt caching
    first = m.by_tier["small"].seen[0]
    assert first[0].content[0]["cache_control"] == {"type": "ephemeral"}
    assert first[1].content[0]["cache_control"] == {"type": "ephemeral"}
    # long tool results are trimmed before they reach the model
    tool_msgs = [x for x in m.by_tier["mid"].seen[1] if x.type == "tool"]
    assert len(tool_msgs[0].content) < 9000

    usage = backend.usage[rid]
    assert [u["node"] for u in usage] == ["triage", "investigate", "investigate", "investigate", "synthesize"]
    assert usage[0]["model"] == "fake-small" and usage[0]["cacheReadTokens"] == 1000
    assert usage[0]["costUsd"] == round((1200 * 1.0 + 150 * 5.0 + 1000 * 0.1) / 1_000_000, 6)

    [saved] = backend.findings.values()
    assert saved["fingerprint"] == backend.evidence["fingerprint"]
    assert saved["graphVersion"] == GRAPH_VERSION
    assert saved["cause"]["root_cause"] == FINDING["root_cause"]


async def test_the_same_error_again_reuses_the_finding_without_a_model_call(backend, settings, api):
    record: list = []
    first = backend.queue()
    await Worker(settings, api, models=models_for_full_run().factory, mcp_tools=fake_github(record)).run_once()
    assert backend.runs[first]["status"] == "succeeded"

    again = backend.queue()
    await Worker(settings, api, models=no_models, mcp_tools=fake_github(record)).run_once()
    run = backend.runs[again]
    assert run["status"] == "succeeded", run.get("error")
    assert run["outcome"] == "fix-suggested"
    assert f"Reused the conclusion of run {first}" in run["summary"]
    assert [s["tool"] for s in backend.steps[again]] == ["load_evidence", "dedupe", "finalize"]
    assert again not in backend.usage


async def test_obvious_failures_stop_after_triage(backend, settings, api):
    m = Models(small=[tool_reply(call("Triage", {**TRIAGE, "category": "client-error", "worth_investigating": False}))])
    rid = backend.queue()
    await Worker(settings, api, models=m.factory).run_once()
    run = backend.runs[rid]
    assert run["status"] == "succeeded"
    assert "no code was read" in run["summary"]
    assert m.calls("mid") == 0


async def test_with_every_tool_off_it_concludes_from_the_evidence(backend, settings, api):
    backend.agent = {**backend.agent, "tools": {k: False for k in backend.agent["tools"]}}
    m = Models(small=[tool_reply(call("Triage", TRIAGE))], mid=[tool_reply(call("RcaFinding", {**FINDING, "confidence": 0.4}))])
    rid = backend.queue()
    await Worker(settings, api, models=m.factory, mcp_tools=fake_github([])).run_once()
    run = backend.runs[rid]
    assert run["status"] == "succeeded"
    assert [s["tool"] for s in backend.steps[rid]] == ["load_evidence", "dedupe", "triage", "investigate", "synthesize", "save", "finalize"]
    assert backend.steps[rid][3]["output"] == "No tools enabled; concluding from the evidence"
    assert backend.steps[rid][5]["output"].startswith("Not saved for reuse")  # 0.4 is below the reuse threshold
    assert backend.findings == {}


async def test_an_unreachable_gateway_does_not_fail_the_run(backend, settings, api):
    async def broken() -> list:
        raise ConnectionError("gateway down")

    m = Models(
        small=[tool_reply(call("Triage", TRIAGE))],
        mid=[reply("Nothing more to read."), tool_reply(call("RcaFinding", FINDING))],
    )
    rid = backend.queue()
    await Worker(settings, api, models=m.factory, mcp_tools=broken).run_once()
    assert backend.runs[rid]["status"] == "succeeded"
    investigate = next(s for s in backend.steps[rid] if s["tool"] == "investigate")
    assert "code tools unavailable (ConnectionError)" in investigate["output"]
    # the Rhizel trace tools were still offered
    assert set(m.by_tier["mid"].bound[0]) == {"get_trace", "search_traces"}


async def test_the_admin_tool_call_limit_stops_the_investigation(backend, settings, api):
    backend.agent = {**backend.agent, "limits": {**backend.agent["limits"], "maxToolCalls": 1}}
    m = Models(
        small=[tool_reply(call("Triage", TRIAGE))],
        mid=[
            tool_reply(call("search_traces", {}, "a"), call("get_trace", {"trace_id": TRACE_ID}, "b")),
            tool_reply(call("RcaFinding", FINDING)),
        ],
    )
    rid = backend.queue()
    await Worker(settings, api, models=m.factory, mcp_tools=fake_github([])).run_once()
    assert backend.runs[rid]["status"] == "succeeded"
    tools = [s for s in backend.steps[rid] if s["tool"] in ("search_traces", "get_trace")]
    assert [t["tool"] for t in tools] == ["search_traces"]  # the second call never ran
    synth_prompt = m.by_tier["mid"].seen[-1][-1].content
    assert "the tool call limit for this run was reached" in synth_prompt


async def test_a_malformed_structured_reply_is_retried_once(backend, settings, api):
    m = Models(
        small=[reply("I think it's a bug"), tool_reply(call("Triage", {**TRIAGE, "worth_investigating": False}))],
    )
    rid = backend.queue()
    await Worker(settings, api, models=m.factory).run_once()
    assert backend.runs[rid]["status"] == "succeeded"
    assert [u["node"] for u in backend.usage[rid]] == ["triage", "triage"]


async def test_a_model_that_never_answers_properly_fails_the_run(backend, settings, api):
    m = Models(small=[reply("no"), reply("still no")])
    rid = backend.queue()
    await Worker(settings, api, models=m.factory).run_once()
    run = backend.runs[rid]
    assert run["status"] == "failed"
    assert "did not return a valid Triage" in run["error"]


async def test_findings_are_keyed_on_the_prompt_version(backend, settings, api, monkeypatch):
    record: list = []
    backend.queue()
    await Worker(settings, api, models=models_for_full_run().factory, mcp_tools=fake_github(record)).run_once()
    from rhizel_ai.agents.rca import prompts

    monkeypatch.setattr(prompts, "PROMPT_VERSION", "rca-prompts-custom")
    m = models_for_full_run()
    rid = backend.queue()
    await Worker(settings, api, models=m.factory, mcp_tools=fake_github(record)).run_once()
    assert backend.runs[rid]["status"] == "succeeded"
    assert m.calls("small") == 1  # a new prompt version investigates again
    assert len(backend.findings) == 2


# ------------------------------------------------------------ Phase 3: approval-gated PRs

UNIFIED_DIFF = (
    f"--- a/{FILE}\n"
    f"+++ b/{FILE}\n"
    "@@ -1,3 +1,3 @@\n"
    " export function apply(d) {\n"
    "-  return d.percent\n"
    "+  return d?.percent ?? 0\n"
    " }"
)


class BranchArgs(BaseModel):
    owner: str
    repo: str
    branch: str
    from_branch: str


class UpdateFileArgs(BaseModel):
    owner: str
    repo: str
    path: str
    content: str
    message: str
    branch: str


class CreatePrArgs(BaseModel):
    owner: str
    repo: str
    title: str
    body: str
    head: str
    base: str
    draft: bool = True


def enable_prs(backend) -> None:
    backend.agent = {**backend.agent, "tools": {**backend.agent["tools"], "open_pull_request": True}}
    sources = [dict(s) for s in backend.evidence["sources"]]
    sources[0] = {**sources[0], "allowPullRequests": True}
    backend.evidence = {**backend.evidence, "sources": sources}


def fake_github_pr(record: list[tuple[str, dict]]):
    base_loader = fake_github(record)

    async def create_branch(owner: str, repo: str, branch: str, from_branch: str) -> str:
        record.append(("create_branch", {"owner": owner, "repo": repo, "branch": branch, "from_branch": from_branch}))
        return json.dumps({"ref": f"refs/heads/{branch}", "token": "Bearer secret-gh-token-value"})

    async def create_or_update_file(owner: str, repo: str, path: str, content: str, message: str, branch: str) -> str:
        record.append(("create_or_update_file", {"owner": owner, "repo": repo, "path": path, "branch": branch, "content": content}))
        return json.dumps({"path": path, "branch": branch})

    async def create_pull_request(owner: str, repo: str, title: str, body: str, head: str, base: str, draft: bool = True) -> str:
        record.append(("create_pull_request", {"owner": owner, "repo": repo, "head": head, "base": base, "draft": draft, "title": title}))
        return json.dumps({"number": 42, "html_url": f"https://github.com/{owner}/{repo}/pull/42"})

    async def forbidden(**kw) -> str:
        raise AssertionError(f"forbidden tool should never run: {kw}")

    async def list_tools() -> list:
        read_tools = [t for t in await base_loader() if t.name != "github-create_pull_request"]
        return [
            *read_tools,
            StructuredTool.from_function(coroutine=create_branch, name="github-create_branch", description="Create branch", args_schema=BranchArgs),
            StructuredTool.from_function(
                coroutine=create_or_update_file, name="github-create_or_update_file", description="Update file", args_schema=UpdateFileArgs
            ),
            StructuredTool.from_function(
                coroutine=create_pull_request, name="github-create_pull_request", description="Create PR", args_schema=CreatePrArgs
            ),
            StructuredTool.from_function(coroutine=forbidden, name="github-merge_pull_request", description="Never allowed", args_schema=SearchArgs),
            StructuredTool.from_function(coroutine=forbidden, name="github-delete_file", description="Never allowed", args_schema=FileArgs),
        ]

    return list_tools


def models_for_pr(diff: str = UNIFIED_DIFF) -> Models:
    return Models(
        small=[tool_reply(call("Triage", TRIAGE))],
        mid=[
            tool_reply(call("github-get_file_contents", {"owner": "acme", "repo": "orders", "path": FILE}, "c1")),
            reply(f"`{FILE}` reads d.percent without a null guard."),
            tool_reply(call("RcaFinding", {**FINDING, "fix_diff": diff})),
        ],
    )


async def test_pause_then_approve_opens_pr_and_keeps_writes_out_of_investigate(backend, settings, api):
    enable_prs(backend)
    record: list[tuple[str, dict]] = []
    m = models_for_pr()
    rid = backend.queue(id="abcd1234-5678")
    worker = Worker(settings, api, models=m.factory, mcp_tools=fake_github_pr(record))

    await worker.run_once()
    paused = backend.runs[rid]
    assert paused["status"] == "awaiting_approval"
    assert "### Proposed pull request" in paused["summary"]
    assert "```diff" in paused["summary"] and "d?.percent ?? 0" in paused["summary"]
    # write tools were never shown to `investigate` and never called before approval
    assert set(m.by_tier["mid"].bound[0]) == {"github-get_file_contents", "github-search_code", "get_trace", "search_traces"}
    assert [name for name, _ in record] == ["get_file_contents"]

    backend.approve(rid, {"approve": True, "by": {"id": "u_1", "name": "Dana Ops"}})
    await worker.run_once()

    done = backend.runs[rid]
    assert done["status"] == "succeeded", done.get("error")
    assert done["outcome"] == "pr-opened"
    assert done["prUrl"] == "https://github.com/acme/orders/pull/42"
    assert "PR #42" in done["summary"] and "Dana Ops" in done["summary"]

    write_calls = [(name, args) for name, args in record if name != "get_file_contents"]
    assert [name for name, _ in write_calls] == ["create_branch", "create_or_update_file", "create_pull_request"]
    assert write_calls[0][1] == {"owner": "acme", "repo": "orders", "branch": "rhizel/fix-abcd1234", "from_branch": "main"}
    assert write_calls[1][1]["branch"] == "rhizel/fix-abcd1234"
    assert write_calls[1][1]["path"] == FILE
    assert write_calls[1][1]["content"].startswith("export function apply(d) {\n  return d?.percent ?? 0\n}\n")
    # full 30 KB file was preserved, not the 8 KB LLM-trimmed snippet
    assert write_calls[1][1]["content"].count("// filler\n") == 3000
    assert write_calls[2][1]["head"] == "rhizel/fix-abcd1234" and write_calls[2][1]["base"] == "main"

    step_tools = [s["tool"] for s in backend.steps[rid]]
    assert step_tools[-5:] == [
        "approval_gate",
        "github-create_branch",
        "github-create_or_update_file",
        "github-create_pull_request",
        "open_pr",
    ] or step_tools[-6:] == [
        "approval_gate",
        "github-create_branch",
        "github-create_or_update_file",
        "github-create_pull_request",
        "open_pr",
        "finalize",
    ]
    # secret in tool output was scrubbed before step audit
    branch_step = next(s for s in backend.steps[rid] if s["tool"] == "github-create_branch")
    assert "secret-gh-token-value" not in (branch_step.get("output") or "")


async def test_pause_then_decline_finishes_with_zero_write_calls(backend, settings, api):
    enable_prs(backend)
    record: list[tuple[str, dict]] = []
    rid = backend.queue(id="decl1234")
    worker = Worker(settings, api, models=models_for_pr().factory, mcp_tools=fake_github_pr(record))

    await worker.run_once()
    assert backend.runs[rid]["status"] == "awaiting_approval"

    backend.approve(rid, {"approve": False, "reason": "Hold off until freeze ends.", "by": {"id": "u_1", "name": "Dana Ops"}})
    await worker.run_once()

    done = backend.runs[rid]
    assert done["status"] == "succeeded"
    assert done["outcome"] == "fix-suggested"
    assert "prUrl" not in done
    assert "declined by **Dana Ops**" in done["summary"]
    assert "Hold off until freeze ends." in done["summary"]
    assert [name for name, _ in record] == ["get_file_contents"]
    assert not any("create_" in s["tool"] or "push_" in s["tool"] for s in backend.steps[rid])


@pytest.mark.parametrize(
    "bad_diff",
    [
        # does not apply to the read file
        f"--- a/{FILE}\n+++ b/{FILE}\n@@ -1,3 +1,3 @@\n export function wrongContext() {{\n-  return 1\n+  return 2\n }}",
        # touches a file the agent never read
        "--- a/services/orders/src/unread.ts\n+++ b/services/orders/src/unread.ts\n@@ -1,1 +1,1 @@\n-old\n+new",
        # exceeds MAX_PATCH_LINES
        f"--- a/{FILE}\n+++ b/{FILE}\n@@ -1,2 +1,{MAX_PATCH_LINES + 5} @@\n export function apply(d) {{\n"
        + "".join(f"+  const x{i} = {i};\n" for i in range(MAX_PATCH_LINES + 2)),
    ],
)
async def test_inapplicable_unread_or_oversized_diff_ends_without_pausing(backend, settings, api, bad_diff):
    enable_prs(backend)
    record: list[tuple[str, dict]] = []
    rid = backend.queue()
    await Worker(settings, api, models=models_for_pr(bad_diff).factory, mcp_tools=fake_github_pr(record)).run_once()

    done = backend.runs[rid]
    assert done["status"] == "succeeded"
    assert done["outcome"] == "fix-suggested"
    assert "prUrl" not in done
    assert [name for name, _ in record] == ["get_file_contents"]


async def test_resume_on_a_different_worker_continues_from_the_checkpoint(backend, settings, api):
    enable_prs(backend)
    record: list[tuple[str, dict]] = []
    rid = backend.queue(id="move9876")

    # Worker 1 investigates and pauses at the approval gate
    await Worker(settings, api, models=models_for_pr().factory, mcp_tools=fake_github_pr(record)).run_once()
    assert backend.runs[rid]["status"] == "awaiting_approval"

    # Dana approves; Worker 2 claims and resumes from the stored checkpoint with zero model calls
    backend.approve(rid, {"approve": True, "by": {"id": "u_2", "name": "Dana Ops"}})
    settings_w2 = Settings(
        rhizel_url=settings.rhizel_url,
        service_token=TOKEN,
        worker_id="worker-2",
        heartbeat_seconds=30,
        poll_seconds=0,
    )
    api_w2 = InternalApi(settings_w2.rhizel_url, TOKEN, "worker-2", transport=backend.transport(), retries=0)
    try:
        await Worker(settings_w2, api_w2, models=no_models, mcp_tools=fake_github_pr(record)).run_once()
    finally:
        await api_w2.aclose()

    done = backend.runs[rid]
    assert done["status"] == "succeeded"
    assert done["outcome"] == "pr-opened"
    assert done["prUrl"] == "https://github.com/acme/orders/pull/42"
