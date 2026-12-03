"""The worker loop end to end against the fake backend."""

import asyncio
import operator
from typing import Annotated, Any, TypedDict

from langgraph.graph import END, START, StateGraph

from rhizel_ai.agents.base import AgentSpec
from rhizel_ai.agents.registry import AGENTS
from rhizel_ai.contract import CompleteRequest
from rhizel_ai.worker import Worker, is_retryable

from .conftest import make_api
from .fake_models import no_models


async def test_runs_the_rca_agent_and_reports_live_steps(backend, settings, api):
    backend.evidence = {**backend.evidence, "trace": None, "errorGroup": None}  # nothing to investigate: no model call
    rid = backend.queue()
    assert await Worker(settings, api, models=no_models).run_once() == rid
    run = backend.runs[rid]
    assert run["status"] == "succeeded"
    assert run["outcome"] == "no-cause"
    assert "Not enough evidence" in run["summary"]
    assert [s["tool"] for s in backend.steps[rid]] == ["load_evidence", "finalize"]
    assert backend.steps[rid][0]["output"].startswith("Evidence: no call tree")
    assert await Worker(settings, api, models=no_models).run_once() is None


class S(TypedDict, total=False):
    log: Annotated[list[str], operator.add]
    note: Annotated[str, lambda _a, b: b]
    approval: dict
    approval_prompt: str


def spec(build, name="rca") -> AgentSpec:
    return AgentSpec(
        name=name,
        graph_version="test-1",
        build=build,
        initial_state=lambda job: {"log": []},
        result=lambda state: CompleteRequest(outcome="root-cause", summary=" > ".join(state.get("log", []))),
    )


def linear(nodes: dict[str, Any], interrupt_before: tuple = ()):
    def build(ctx, saver):
        g = StateGraph(S)
        names = list(nodes)
        for n in names:
            g.add_node(n, nodes[n])
        g.add_edge(START, names[0])
        for a, b in zip(names, names[1:]):
            g.add_edge(a, b)
        g.add_edge(names[-1], END)
        return g.compile(checkpointer=saver, interrupt_before=list(interrupt_before))

    return build


async def test_failure_is_reported_and_transient_ones_retry(backend, settings, api):
    async def boom(state):
        raise ConnectionError("model gateway unreachable")

    rid = backend.queue()
    worker = Worker(settings, api, {"rca": spec(linear({"boom": boom}))})
    await worker.run_once()
    assert backend.runs[rid]["status"] == "queued"  # retryable → back in the queue
    assert "ConnectionError" in backend.runs[rid]["error"]

    async def bad(state):
        raise ValueError("unexpected evidence shape")

    rid2 = backend.queue(createdAt=0)
    await Worker(settings, api, {"rca": spec(linear({"bad": bad}))}).run_once()
    assert backend.runs[rid2]["status"] == "failed"


async def test_crashed_run_resumes_from_its_checkpoint(backend, settings):
    calls: dict[str, int] = {}

    def node(name, crash=False):
        async def run(state):
            calls[name] = calls.get(name, 0) + 1
            if crash and calls[name] == 1:
                raise asyncio.CancelledError()  # the process dies mid-run (no failure is reported)
            return {"log": [name], "note": name}

        return run

    agents = {"rca": spec(linear({"first": node("first"), "second": node("second", crash=True), "third": node("third")}))}
    rid = backend.queue()
    w1 = make_api(backend, "w1")
    await Worker(settings, w1, agents).run_once()
    assert backend.runs[rid]["status"] == "running"  # nobody reported anything

    backend.expire(rid)
    w2 = make_api(backend, "w2")
    await Worker(settings, w2, agents).run_once()
    assert backend.runs[rid]["status"] == "succeeded"
    assert backend.runs[rid]["summary"] == "first > second > third"
    assert calls == {"first": 1, "second": 2, "third": 1}


async def test_pauses_for_approval_then_resumes_with_the_decision(backend, settings, api):
    async def propose(state):
        return {"log": ["proposed"], "note": "Fix proposed", "approval_prompt": "Open a PR with the proposed fix?"}

    async def gate(state):
        return {"log": ["approved" if state["approval"]["approved"] else "declined"]}

    agents = {"rca": spec(linear({"propose": propose, "gate": gate}, interrupt_before=("gate",)))}
    rid = backend.queue()
    await Worker(settings, api, agents).run_once()
    assert backend.runs[rid]["status"] == "awaiting_approval"
    assert backend.runs[rid]["summary"] == "Open a PR with the proposed fix?"

    backend.approve(rid, {"approved": True})
    await Worker(settings, api, agents).run_once()
    assert backend.runs[rid]["status"] == "succeeded"
    assert backend.runs[rid]["summary"] == "proposed > approved"
    assert [s["tool"] for s in backend.steps[rid]] == ["propose", "gate"]


async def test_restarts_runs_checkpointed_by_another_graph_version(backend, settings):
    calls = []

    async def a(state):
        calls.append("a")
        return {"log": ["a"]}

    def crash_then(name):
        async def node(state):
            calls.append(name)
            if calls.count(name) == 1:
                raise asyncio.CancelledError()
            return {"log": [name]}

        return node

    rid = backend.queue()
    old = {"rca": spec(linear({"a": a, "b": crash_then("b")}))}
    await Worker(settings, make_api(backend, "w1"), old).run_once()
    backend.expire(rid)

    new_spec = spec(linear({"a": a, "b": crash_then("b")}))
    new = {"rca": AgentSpec(**{**new_spec.__dict__, "graph_version": "test-2"})}
    await Worker(settings, make_api(backend, "w2"), new).run_once()
    assert backend.runs[rid]["status"] == "succeeded"
    assert calls == ["a", "b", "a", "b"]  # started over instead of resuming the old checkpoint


async def test_stops_when_the_lease_is_lost(backend, settings, api):
    started = asyncio.Event()

    async def slow(state):
        started.set()
        await asyncio.sleep(30)
        return {"log": ["slow"]}

    rid = backend.queue()
    worker = Worker(settings, api, {"rca": spec(linear({"slow": slow}))})
    task = asyncio.create_task(worker.run_once())
    await started.wait()
    backend.expire(rid)  # another worker will take it; the next heartbeat gets 409
    await asyncio.wait_for(task, timeout=5)
    assert backend.runs[rid]["status"] == "running"  # the worker walked away without writing


async def test_run_forever_drains_and_stops(backend, settings, api):
    backend.evidence = {**backend.evidence, "trace": None, "errorGroup": None}
    ids = [backend.queue(createdAt=i) for i in range(3)]
    stop = asyncio.Event()
    worker = Worker(settings, api, models=no_models)
    loop_task = asyncio.create_task(worker.run_forever(stop))
    for _ in range(100):
        if all(backend.runs[i]["status"] == "succeeded" for i in ids):
            break
        await asyncio.sleep(0.05)
    stop.set()
    await asyncio.wait_for(loop_task, timeout=5)
    assert all(backend.runs[i]["status"] == "succeeded" for i in ids)


def test_retryable_errors():
    from rhizel_ai.client import ApiError

    assert is_retryable(ConnectionError())
    assert is_retryable(ApiError(503, "x"))
    assert is_retryable(ApiError(429, "x"))
    assert not is_retryable(ApiError(400, "x"))
    assert not is_retryable(ValueError())


def test_registry_has_rca():
    assert "rca" in AGENTS
