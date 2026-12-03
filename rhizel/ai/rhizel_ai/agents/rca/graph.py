"""RCA agent graph (Phase 1).

    load_evidence ─┬─ (nothing to go on) ───────────────────────────────┐
                   └─ dedupe ─┬─ (same error answered before) ──────────┤
                              └─ triage ─┬─ (evidence explains it) ─────┤
                                         └─ investigate ─ synthesize ─ save ─ finalize

- The evidence pack is built by the backend (deterministic, redacted, cached); models only see it and
  tool results.
- dedupe: a finding for the same fingerprint, commit and agent/prompt version is reused with no model call.
- triage: small model, structured output. investigate: mid model with guarded tools (Rhizel traces and
  GitHub code reads, as enabled on the Agents settings page); with no tools it passes straight through.
  synthesize: mid model, structured output.
- State holds only JSON-safe, compact values, so every checkpoint stays small.
"""

from __future__ import annotations

import logging
import operator
from typing import Annotated, Any, Literal, Optional, TypedDict

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage
from langchain_core.tools import BaseTool
from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.graph import END, START, StateGraph

from ...contract import CompleteRequest, EvidencePack, FindingKey, FindingPut, Job
from ...runtime.budget import BudgetExceeded
from ...runtime.guard import GuardPolicy, RunScope, ToolGuard
from ...runtime.providers import cached_system
from ...runtime.redact import scrub, scrub_deep
from ...tools.catalog import DEFAULT_CODE_TOOLS, search_tools, select, servers, tool_names
from ...tools.rhizel import RHIZEL_TOOL_IDS, rhizel_tools
from ..base import AgentContext, AgentSpec
from . import prompts
from .render import finding_markdown, triage_markdown
from .schemas import RcaFinding, Triage

log = logging.getLogger("rhizel_ai.rca")

GRAPH_VERSION = "rca-1.0.0"
AGENT = "rca"
#: findings below this confidence are not reused for later runs
MIN_CONFIDENCE_TO_SAVE = 0.5
#: without a known commit a finding may go stale with the next deploy, so it lives a day
FINDING_TTL_HOURS = 24
#: model turns in the investigation loop, and the most tool calls it may make (also capped by the admin's limit)
MAX_TURNS = 8
MAX_CALLS = 12
MAX_OBSERVATION_CHARS = 1500


class RcaState(TypedDict, total=False):
    run_id: str
    application: Optional[str]
    subject: dict[str, Any]
    notes: Annotated[list[str], operator.add]
    #: one-line description of the step that just ran; the worker reports it as the step's output
    note: Annotated[str, lambda _old, new: new]
    evidence: dict[str, Any]
    fingerprint: str
    commit_sha: str
    #: tool ids enabled on the Agents settings page when the run started
    tools: list[str]
    max_tool_calls: int
    insufficient: bool
    reused: Optional[dict[str, Any]]
    triage: dict[str, Any]
    observations: list[dict[str, Any]]
    investigation_summary: str
    finding: dict[str, Any]
    result: dict[str, Any]


def initial_state(job: Job) -> dict[str, Any]:
    run = job.run
    return {
        "run_id": run.id,
        "application": run.application,
        "subject": {"type": run.subject_type, "id": run.subject_id, "label": run.subject_label, "traceId": run.trace_id},
        "notes": [],
        "commit_sha": "",
    }


def _text(msg: BaseMessage) -> str:
    c = msg.content
    if isinstance(c, str):
        return c
    return " ".join(b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text").strip()


def build(ctx: AgentContext, checkpointer: BaseCheckpointSaver):
    api, llm, reporter, budget = ctx.api, ctx.llm, ctx.reporter, ctx.budget
    assert api and llm and reporter and budget, "the RCA agent needs the worker's runtime services"
    names = tool_names(ctx.settings.mcp_tool_names)
    code_servers = servers(ctx.settings.mcp_code_servers)

    def base_messages(state: RcaState) -> list[BaseMessage]:
        return [cached_system(prompts.SYSTEM), prompts.evidence_message(state["evidence"])]

    def finding_key(state: RcaState) -> FindingKey:
        return FindingKey(
            agent=AGENT,
            application=state.get("application") or "-",
            fingerprint=state["fingerprint"],
            commit_sha=state.get("commit_sha", ""),
            graph_version=GRAPH_VERSION,
            prompt_version=prompts.PROMPT_VERSION,
        )

    async def code_tools(enabled: set[str], pack: EvidencePack, notes: list[str]) -> dict[str, BaseTool]:
        ids = [i for i in DEFAULT_CODE_TOOLS if i in enabled]
        if not ids:
            return {}
        if not pack.repos:
            notes.append("code tools are on but this application has no repository source")
            return {}
        try:
            return select(await ctx.mcp_tools(), ids, names, code_servers)
        except Exception as e:  # the gateway being down must not fail the run
            log.warning("could not load MCP tools: %s", e)
            notes.append(f"code tools unavailable ({type(e).__name__})")
            return {}

    # ------------------------------------------------------------------ nodes

    async def load_evidence(state: RcaState) -> dict[str, Any]:
        agent = await api.agent_settings()
        pack = await api.get_evidence(state["run_id"])
        insufficient = pack.trace is None and pack.error_group is None
        where = pack.trace.path[-1].name if pack.trace and pack.trace.path else "no call tree"
        return {
            "evidence": pack.wire(),
            "fingerprint": pack.fingerprint,
            "application": pack.application or state.get("application"),
            "tools": sorted(k for k, on in agent.tools.items() if on),
            "max_tool_calls": agent.limits.max_tool_calls,
            "insufficient": insufficient,
            "note": f"Evidence: {where}, {len(pack.sources)} sources, ~{pack.tokens} tokens"
            + (" (not enough to investigate)" if insufficient else ""),
        }

    async def dedupe(state: RcaState) -> dict[str, Any]:
        found = await api.find_finding(finding_key(state))
        if not found:
            return {"reused": None, "note": f"No earlier finding for {state['fingerprint']}"}
        return {"reused": found.wire(), "note": f"Reusing the finding from run {found.run_id or 'unknown'}"}

    async def triage(state: RcaState) -> dict[str, Any]:
        t = await llm.structured("small", "triage", Triage, [*base_messages(state), HumanMessage(prompts.TRIAGE)])
        return {"triage": t.model_dump(), "note": f"Triage: {t.category}. {t.summary}"[:500]}

    async def investigate(state: RcaState) -> dict[str, Any]:
        budget.max_tool_calls = state.get("max_tool_calls", budget.max_tool_calls)
        pack = EvidencePack.model_validate(state["evidence"])
        enabled = set(state.get("tools", []))
        notes: list[str] = []
        tools: dict[str, BaseTool] = {t.name: t for t in rhizel_tools(api, state["run_id"], enabled & set(RHIZEL_TOOL_IDS))}
        selected = await code_tools(enabled, pack, notes)
        tools.update(selected)
        if not tools:
            return {"observations": [], "investigation_summary": "", "note": "No tools enabled; concluding from the evidence"}

        guard = ToolGuard(
            GuardPolicy(
                allowed_tools=frozenset(tools),
                repo_query_tools=(searches := search_tools(selected, names, code_servers)),
                repo_tools=frozenset(selected) - searches,
            ),
            RunScope(application=pack.application, repos=frozenset(r.lower() for r in pack.repos)),
            budget,
            audit=reporter.tool_called,
        )
        wrapped = {name: guard.wrap(t) for name, t in tools.items()}
        max_calls = max(1, min(budget.max_tool_calls, MAX_CALLS))
        messages: list[BaseMessage] = [*base_messages(state), HumanMessage(prompts.investigate(state["triage"], sorted(wrapped), max_calls))]
        observations: list[dict[str, Any]] = []
        summary, calls, stop = "", 0, False
        for _ in range(MAX_TURNS):
            ai: AIMessage = await llm.chat("mid", "investigate", messages, tools=list(wrapped.values()))
            messages.append(ai)
            if not ai.tool_calls:
                summary = _text(ai)
                break
            for call in ai.tool_calls:
                if stop or calls >= max_calls:
                    result, stop = "Refused: the tool call limit for this run was reached.", True
                elif call["name"] not in wrapped:
                    result = f"Refused: unknown tool {call['name']}."
                else:
                    calls += 1
                    try:
                        result = str(await wrapped[call["name"]].ainvoke(call["args"]))
                    except BudgetExceeded as e:
                        result, stop = f"Refused: {e}", True
                    except Exception as e:  # bad arguments or a failing tool: tell the model, keep the run going
                        result = f"Error: {type(e).__name__}: {scrub(str(e))[:500]}"
                        await reporter.tool_called(call["name"], scrub_deep(call["args"]), result, 0.0)
                observations.append({"tool": call["name"], "args": scrub_deep(call["args"]), "result": scrub(result)[:MAX_OBSERVATION_CHARS]})
                messages.append(ToolMessage(content=result, tool_call_id=call["id"]))
            if stop:
                break
        note = f"Investigated with {calls} tool call{'' if calls == 1 else 's'}" + (f"; {'; '.join(notes)}" if notes else "")
        return {"observations": observations, "investigation_summary": summary[:4000], "note": note}

    async def synthesize(state: RcaState) -> dict[str, Any]:
        ask = prompts.synthesize(state["triage"], state.get("observations", []), state.get("investigation_summary", ""))
        f = await llm.structured("mid", "synthesize", RcaFinding, [*base_messages(state), HumanMessage(ask)])
        return {"finding": f.model_dump(), "note": f"{f.outcome} ({f.confidence:.0%}): {f.root_cause}"[:500]}

    async def save(state: RcaState) -> dict[str, Any]:
        f = state["finding"]
        if f["outcome"] == "no-cause" or f["confidence"] < MIN_CONFIDENCE_TO_SAVE:
            return {"note": "Not saved for reuse (low confidence or no cause)"}
        key = finding_key(state)
        await api.save_finding(state["run_id"], FindingPut(**key.model_dump(), cause=f, confidence=f["confidence"], ttl_hours=FINDING_TTL_HOURS))
        return {"note": f"Saved for reuse for {FINDING_TTL_HOURS}h"}

    async def finalize(state: RcaState) -> dict[str, Any]:
        if state.get("insufficient"):
            result: dict[str, Any] = {
                "outcome": "no-cause",
                "summary": "### Root cause\nNot enough evidence: no stored error group or call tree was found for this subject "
                "(it may have been pruned). Start a run from a recent failing trace instead.",
            }
        elif state.get("reused"):
            r = state["reused"]
            cause = r["cause"]
            result = {
                "outcome": cause.get("outcome", "root-cause"),
                "summary": finding_markdown(cause, reused_from=r.get("runId")),
                "confidence": r.get("confidence"),
            }
        elif state.get("finding"):
            f = state["finding"]
            result = {"outcome": f["outcome"], "summary": finding_markdown(f), "confidence": f["confidence"]}
        else:  # triage found nothing worth investigating
            result = {"outcome": "root-cause", "summary": triage_markdown(state.get("triage", {})), "confidence": 0.6}
        return {"result": result, "note": "Finished"}

    # ----------------------------------------------------------------- routing

    def after_load(state: RcaState) -> Literal["dedupe", "finalize"]:
        return "finalize" if state.get("insufficient") else "dedupe"

    def after_dedupe(state: RcaState) -> Literal["triage", "finalize"]:
        return "finalize" if state.get("reused") else "triage"

    def after_triage(state: RcaState) -> Literal["investigate", "finalize"]:
        return "investigate" if state["triage"].get("worth_investigating", True) else "finalize"

    graph = StateGraph(RcaState)
    for name, fn in [
        ("load_evidence", load_evidence),
        ("dedupe", dedupe),
        ("triage", triage),
        ("investigate", investigate),
        ("synthesize", synthesize),
        ("save", save),
        ("finalize", finalize),
    ]:
        graph.add_node(name, fn)
    graph.add_edge(START, "load_evidence")
    graph.add_conditional_edges("load_evidence", after_load)
    graph.add_conditional_edges("dedupe", after_dedupe)
    graph.add_conditional_edges("triage", after_triage)
    graph.add_edge("investigate", "synthesize")
    graph.add_edge("synthesize", "save")
    graph.add_edge("save", "finalize")
    graph.add_edge("finalize", END)
    return graph.compile(checkpointer=checkpointer)


def result(state: dict[str, Any]) -> CompleteRequest:
    r = state.get("result") or {"outcome": "no-cause"}
    return CompleteRequest(outcome=r["outcome"], summary=r.get("summary"), confidence=r.get("confidence"), graph_version=GRAPH_VERSION)


SPEC = AgentSpec(name=AGENT, graph_version=GRAPH_VERSION, build=build, initial_state=initial_state, result=result, recursion_limit=30)
