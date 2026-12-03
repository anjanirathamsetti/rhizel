"""RCA agent graph (Phases 1 + 3: evidence-backed root cause and approval-gated pull requests).

    load_evidence ─┬─ (nothing to go on) ──────────────────────────────────────────────────────────┐
                   └─ dedupe ─┬─ (same error answered before) ─────────────────────────────────────┤
                              └─ triage ─┬─ (evidence explains it) ────────────────────────────────┤
                                         └─ investigate ─ synthesize ─ save ─┬─ (no PR eligible) ──┤
                                                                             └─ propose_fix        │
                                                                                ├─ (diff rejected) ┤
                                                                                └─ approval_gate   │
                                                                                   ├─ (declined) ──┤
                                                                                   └─ open_pr ─────┴─ finalize

- The evidence pack is built by the backend (deterministic, redacted, cached); models only see it and
  tool results.
- dedupe: a finding for the same fingerprint, commit and agent/prompt version is reused with no model call.
- triage: small model, structured output. investigate: mid model with guarded read-only tools (Rhizel traces
  and GitHub code reads, as enabled on the Agents settings page); write tools are never loaded here.
- propose_fix: validates `fix_diff` against the files read in `investigate`, size limits and `allowPullRequests`.
- approval_gate: compiled with `interrupt_before=["approval_gate"]` so the run pauses as `awaiting_approval`.
- open_pr: loads MCP write tools for this node only, guarded by a PR-specific `GuardPolicy` and `RunScope`.
- State holds only JSON-safe, compact values, so every checkpoint stays small.
"""

from __future__ import annotations

import json
import logging
import operator
import re
from typing import Annotated, Any, Literal, Optional, TypedDict

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage
from langchain_core.tools import BaseTool, StructuredTool
from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.graph import END, START, StateGraph

from ...contract import CompleteRequest, EvidencePack, FindingKey, FindingPut, Job
from ...runtime.budget import BudgetExceeded
from ...runtime.guard import GuardPolicy, RunScope, ToolGuard
from ...runtime.providers import cached_system
from ...runtime.redact import scrub, scrub_deep
from ...tools.catalog import (
    DEFAULT_CODE_TOOLS,
    classify_write_tools,
    read_file_tools,
    search_tools,
    select,
    select_write,
    servers,
    tool_names,
)
from ...tools.rhizel import RHIZEL_TOOL_IDS, rhizel_tools
from ..base import APPROVAL_KEY, APPROVAL_PROMPT_KEY, AgentContext, AgentSpec
from . import prompts
from .diff import MAX_PATCHABLE_FILE_CHARS, DiffError, build_patch_plan, normalize_file_content
from .render import finding_markdown, proposal_markdown, triage_markdown
from .schemas import RcaFinding, Triage

log = logging.getLogger("rhizel_ai.rca")

GRAPH_VERSION = "rca-1.1.0"
AGENT = "rca"
#: findings below this confidence are not reused for later runs
MIN_CONFIDENCE_TO_SAVE = 0.5
#: without a known commit a finding may go stale with the next deploy, so it lives a day
FINDING_TTL_HOURS = 24
#: model turns in the investigation loop, and the most tool calls it may make (also capped by the admin's limit)
MAX_TURNS = 8
MAX_CALLS = 12
MAX_OBSERVATION_CHARS = 1500

_PR_URL_RE = re.compile(r"https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/([1-9]\d*)")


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
    pr_settings: dict[str, Any]
    max_tool_calls: int
    insufficient: bool
    reused: Optional[dict[str, Any]]
    triage: dict[str, Any]
    observations: list[dict[str, Any]]
    #: files read during `investigate`, keyed by `{repo_lower: {rel_path: content}}`
    read_files: dict[str, dict[str, str]]
    investigation_summary: str
    finding: dict[str, Any]
    proposal: Optional[dict[str, Any]]
    approval_prompt: Optional[str]
    approval: Optional[dict[str, Any]]
    pr_url: Optional[str]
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


def _repo_key(args: dict[str, Any]) -> Optional[str]:
    if isinstance(args.get("repo"), str) and "/" in args["repo"]:
        return args["repo"].lower()
    if isinstance(args.get("owner"), str) and isinstance(args.get("repo"), str):
        return f"{args['owner']}/{args['repo']}".lower()
    return None


def _branch_name(prefix: str, run_id: str, base_branch: str) -> str:
    clean_prefix = re.sub(r"[^A-Za-z0-9/_.-]", "-", (prefix or "rhizel/fix-").strip()).strip(".")
    if not clean_prefix or ".." in clean_prefix:
        clean_prefix = "rhizel/fix-"
    short = re.sub(r"[^a-zA-Z0-9]", "", run_id)[:8].lower() or "fix"
    branch = f"{clean_prefix}{short}"
    return f"{branch}-fix" if branch == base_branch else branch


def _pr_title(finding: dict[str, Any], pack: EvidencePack) -> str:
    raw = str(finding.get("fix") or finding.get("root_cause") or pack.subject.label).splitlines()[0].strip().rstrip(".")
    headline = scrub(raw)[:90]
    prefix = f"fix({pack.application}): " if pack.application else "fix: "
    return (prefix + headline)[:120]


def _pr_body(run_id: str, finding: dict[str, Any]) -> str:
    lines = ["## Root cause", scrub(str(finding.get("root_cause", "")).strip())]
    if finding.get("fix"):
        lines += ["", "## Fix", scrub(str(finding["fix"]).strip())]
    if finding.get("evidence"):
        lines += [
            "",
            "## Evidence",
            *(
                f"- `{scrub(str(e.get('ref', '')))}`: {scrub(str(e.get('detail', '')))}"
                if e.get("ref")
                else f"- {scrub(str(e.get('detail', '')))}"
                for e in finding["evidence"]
            ),
        ]
    lines += ["", f"_Opened by Rhizel RCA run `{run_id}` after human approval._"]
    return "\n".join(lines).strip()


def _extract_pr_url(raw_output: str, expected_repo: str) -> str:
    candidates: list[str] = []
    stripped = raw_output.strip()
    if stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
            if isinstance(parsed, dict):
                for key in ("html_url", "pr_url", "prUrl", "url"):
                    val = parsed.get(key)
                    if isinstance(val, str):
                        candidates.append(val)
        except ValueError:
            pass
    for match in _PR_URL_RE.finditer(raw_output):
        candidates.append(match.group(0))
    for url in candidates:
        m = _PR_URL_RE.fullmatch(url.strip())
        if m and m.group(1).lower() == expected_repo.lower():
            return m.group(0)
    raise RuntimeError(f"create_pull_request did not return a valid pull request URL for {expected_repo}")


def _capture_file_reads(tool: BaseTool, store: dict[str, dict[str, str]]) -> BaseTool:
    """Records untruncated file contents read by `get_file_contents` (up to `MAX_PATCHABLE_FILE_CHARS`)."""

    async def read_and_record(**args: Any) -> Any:
        raw = await tool.ainvoke(args)
        repo = _repo_key(args)
        path = args.get("path")
        if repo and isinstance(path, str) and path.strip():
            norm_path = path.strip().lstrip("/")
            try:
                clean = normalize_file_content(raw)
                store.setdefault(repo, {})[norm_path] = (
                    clean if len(clean) <= MAX_PATCHABLE_FILE_CHARS else "__too_large__"
                )
            except DiffError:
                pass
        return raw

    return StructuredTool.from_function(
        coroutine=read_and_record,
        name=tool.name,
        description=tool.description,
        args_schema=tool.args_schema,
    )


def _is_approved(decision: Any) -> bool:
    if not isinstance(decision, dict):
        return False
    if "approve" in decision:
        return bool(decision["approve"])
    return bool(decision.get("approved"))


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
        pr_cfg = agent.pull_requests.wire() if agent.pull_requests else {"branchPrefix": "rhizel/fix-", "draft": True}
        return {
            "evidence": pack.wire(),
            "fingerprint": pack.fingerprint,
            "application": pack.application or state.get("application"),
            "tools": sorted(k for k, on in agent.tools.items() if on),
            "pr_settings": pr_cfg,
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
        read_files: dict[str, dict[str, str]] = {}
        file_readers = read_file_tools(selected, names, code_servers)
        for tool_name, tool_obj in selected.items():
            tools[tool_name] = _capture_file_reads(tool_obj, read_files) if tool_name in file_readers else tool_obj
        if not tools:
            return {
                "observations": [],
                "read_files": {},
                "investigation_summary": "",
                "note": "No tools enabled; concluding from the evidence",
            }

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
        return {
            "observations": observations,
            "read_files": read_files,
            "investigation_summary": summary[:4000],
            "note": note,
        }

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

    async def propose_fix(state: RcaState) -> dict[str, Any]:
        f = state["finding"]
        pack = EvidencePack.model_validate(state["evidence"])
        try:
            plan = build_patch_plan(f.get("fix_diff") or "", state.get("read_files") or {}, pack.pr_sources)
        except DiffError as e:
            return {"proposal": None, "note": f"Skipped PR proposal: {e}"[:500]}

        pr_cfg = state.get("pr_settings") or {}
        branch = _branch_name(str(pr_cfg.get("branchPrefix") or "rhizel/fix-"), state["run_id"], plan["base_branch"])
        proposal = {
            "repo": plan["repo"],
            "base_branch": plan["base_branch"],
            "branch": branch,
            "title": _pr_title(f, pack),
            "body": _pr_body(state["run_id"], f),
            "draft": bool(pr_cfg.get("draft", True)),
            "diff": scrub(plan["diff"]),
            "files": plan["files"],
            "changed_lines": plan["changed_lines"],
        }
        return {
            "proposal": proposal,
            APPROVAL_PROMPT_KEY: proposal_markdown(f, proposal),
            "note": f"Proposed PR on {proposal['repo']} ({branch} → {plan['base_branch']})"[:500],
        }

    async def approval_gate(state: RcaState) -> dict[str, Any]:
        decision = state.get(APPROVAL_KEY) or {}
        by = decision.get("by") if isinstance(decision, dict) else None
        who = str(by.get("name")) if isinstance(by, dict) and by.get("name") else "reviewer"
        if _is_approved(decision):
            return {"note": f"Approved by {who}"[:500]}
        reason = str(decision.get("reason") or "").strip() if isinstance(decision, dict) else ""
        return {"note": (f"Declined by {who}: {reason}" if reason else f"Declined by {who}")[:500]}

    async def open_pr(state: RcaState) -> dict[str, Any]:
        proposal = state.get("proposal")
        assert proposal, "open_pr requires a validated proposal in state"
        pack = EvidencePack.model_validate(state["evidence"])
        enabled = set(state.get("tools", []))
        budget.max_tool_calls = max(state.get("max_tool_calls", budget.max_tool_calls), len(proposal["files"]) + 4)

        selected_write = select_write(await ctx.mcp_tools(), enabled, names, code_servers)
        branch_tools, file_tools, pr_tools = classify_write_tools(selected_write, code_servers)
        if not branch_tools or not file_tools or not pr_tools:
            raise RuntimeError("MCP write tools for branch creation, file commit and pull request creation are not available")

        pr_guard = ToolGuard(
            GuardPolicy(
                allowed_tools=frozenset(selected_write),
                branch_create_tools=branch_tools,
                file_write_tools=file_tools,
                pr_open_tools=pr_tools,
            ),
            RunScope(
                application=pack.application,
                repos=frozenset(r.lower() for r in pack.repos),
                pr_repos={s.repo.lower(): (s.branch or "main") for s in pack.pr_sources if s.repo},
                allowed_head_branch=proposal["branch"],
                allowed_write_paths=frozenset(item["path"] for item in proposal["files"]),
            ),
            budget,
            audit=reporter.tool_called,
        )
        wrapped = {name: pr_guard.wrap(t) for name, t in selected_write.items()}
        owner, repo_name = proposal["repo"].split("/", 1)

        async def invoke_checked(tool_name: str, call_args: dict[str, Any]) -> str:
            out = str(await wrapped[tool_name].ainvoke(call_args))
            if out.startswith(("Refused:", "Error:")):
                raise RuntimeError(f"{tool_name} failed: {out}")
            return out

        branch_tool = sorted(branch_tools)[0]
        await invoke_checked(
            branch_tool,
            {"owner": owner, "repo": repo_name, "branch": proposal["branch"], "from_branch": proposal["base_branch"]},
        )

        push_multi = next((n for n in sorted(file_tools) if n.endswith("push_files")), None)
        single_file = next((n for n in sorted(file_tools) if n != push_multi), None)
        if push_multi and (len(proposal["files"]) > 1 or not single_file):
            await invoke_checked(
                push_multi,
                {
                    "owner": owner,
                    "repo": repo_name,
                    "branch": proposal["branch"],
                    "files": proposal["files"],
                    "message": proposal["title"],
                },
            )
        else:
            assert single_file is not None
            for item in proposal["files"]:
                await invoke_checked(
                    single_file,
                    {
                        "owner": owner,
                        "repo": repo_name,
                        "branch": proposal["branch"],
                        "path": item["path"],
                        "content": item["content"],
                        "message": proposal["title"],
                    },
                )

        pr_tool = sorted(pr_tools)[0]
        pr_raw = await invoke_checked(
            pr_tool,
            {
                "owner": owner,
                "repo": repo_name,
                "title": proposal["title"],
                "body": proposal["body"],
                "head": proposal["branch"],
                "base": proposal["base_branch"],
                "draft": proposal["draft"],
            },
        )
        pr_url = _extract_pr_url(pr_raw, proposal["repo"])
        return {"pr_url": pr_url, "note": f"Opened pull request {pr_url}"[:500]}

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
            pr_url = state.get("pr_url")
            proposal = state.get("proposal")
            decision = state.get(APPROVAL_KEY)
            outcome = "pr-opened" if pr_url else f["outcome"]
            summary = finding_markdown(f, proposal=proposal, decision=decision, pr_url=pr_url)
            result = {
                "outcome": outcome,
                "summary": summary,
                "confidence": f["confidence"],
                **({"pr_url": pr_url} if pr_url else {}),
            }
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

    def after_save(state: RcaState) -> Literal["propose_fix", "finalize"]:
        f = state.get("finding") or {}
        if f.get("outcome") != "fix-suggested" or not (f.get("fix_diff") or "").strip():
            return "finalize"
        if "open_pull_request" not in set(state.get("tools", [])):
            return "finalize"
        pack = EvidencePack.model_validate(state["evidence"])
        if not pack.pr_sources:
            return "finalize"
        return "propose_fix"

    def after_propose(state: RcaState) -> Literal["approval_gate", "finalize"]:
        return "approval_gate" if state.get("proposal") else "finalize"

    def after_approval(state: RcaState) -> Literal["open_pr", "finalize"]:
        return "open_pr" if _is_approved(state.get(APPROVAL_KEY)) else "finalize"

    graph = StateGraph(RcaState)
    for name, fn in [
        ("load_evidence", load_evidence),
        ("dedupe", dedupe),
        ("triage", triage),
        ("investigate", investigate),
        ("synthesize", synthesize),
        ("save", save),
        ("propose_fix", propose_fix),
        ("approval_gate", approval_gate),
        ("open_pr", open_pr),
        ("finalize", finalize),
    ]:
        graph.add_node(name, fn)
    graph.add_edge(START, "load_evidence")
    graph.add_conditional_edges("load_evidence", after_load)
    graph.add_conditional_edges("dedupe", after_dedupe)
    graph.add_conditional_edges("triage", after_triage)
    graph.add_edge("investigate", "synthesize")
    graph.add_edge("synthesize", "save")
    graph.add_conditional_edges("save", after_save)
    graph.add_conditional_edges("propose_fix", after_propose)
    graph.add_conditional_edges("approval_gate", after_approval)
    graph.add_edge("open_pr", "finalize")
    graph.add_edge("finalize", END)
    return graph.compile(checkpointer=checkpointer, interrupt_before=["approval_gate"])


def result(state: dict[str, Any]) -> CompleteRequest:
    r = state.get("result") or {"outcome": "no-cause"}
    return CompleteRequest(
        outcome=r["outcome"],
        summary=r.get("summary"),
        confidence=r.get("confidence"),
        pr_url=r.get("pr_url"),
        graph_version=GRAPH_VERSION,
    )


SPEC = AgentSpec(name=AGENT, graph_version=GRAPH_VERSION, build=build, initial_state=initial_state, result=result, recursion_limit=40)
