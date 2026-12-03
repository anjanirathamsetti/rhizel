"""The RCA graph end to end against the fake backend, with scripted models and fake MCP tools."""

from __future__ import annotations

from typing import Optional

from langchain_core.tools import StructuredTool
from pydantic import BaseModel

from rhizel_ai.agents.rca.graph import GRAPH_VERSION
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

    monkeypatch.setattr(prompts, "PROMPT_VERSION", "rca-prompts-2")
    m = models_for_full_run()
    rid = backend.queue()
    await Worker(settings, api, models=m.factory, mcp_tools=fake_github(record)).run_once()
    assert backend.runs[rid]["status"] == "succeeded"
    assert m.calls("small") == 1  # a new prompt version investigates again
    assert len(backend.findings) == 2
