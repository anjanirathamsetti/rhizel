"""The API checkpoint store with real LangGraph graphs: crash recovery and pause/resume across workers."""

import operator
from typing import Annotated, TypedDict

import pytest
from langgraph.graph import END, START, StateGraph

from rhizel_ai.runtime.checkpointer import ApiCheckpointSaver

from .conftest import make_api


class State(TypedDict, total=False):
    log: Annotated[list[str], operator.add]
    approval: dict
    approval_prompt: str


async def build_linear(saver, calls, crash_in):
    def make(name):
        async def node(state):
            calls[name] = calls.get(name, 0) + 1
            if name in crash_in:
                crash_in.discard(name)
                raise RuntimeError(f"worker crashed in {name}")
            return {"log": [name]}

        return node

    g = StateGraph(State)
    for name in ("a", "b", "c"):
        g.add_node(name, make(name))
    g.add_edge(START, "a")
    g.add_edge("a", "b")
    g.add_edge("b", "c")
    g.add_edge("c", END)
    return g.compile(checkpointer=saver)


async def test_resumes_after_a_crash_without_redoing_finished_nodes(backend):
    rid = backend.queue()
    w1 = make_api(backend, "w1")
    assert (await w1.claim(["rca"])).run.id == rid
    calls: dict = {}
    config = {"configurable": {"thread_id": rid}}

    graph = await build_linear(ApiCheckpointSaver(w1), calls, crash_in={"b"})
    with pytest.raises(RuntimeError, match="crashed in b"):
        await graph.ainvoke({"log": []}, config)
    assert calls == {"a": 1, "b": 1}

    # the lease expires; a different worker (fresh process, fresh saver) picks the run up
    backend.expire(rid)
    w2 = make_api(backend, "w2")
    assert (await w2.claim(["rca"])).run.id == rid
    graph2 = await build_linear(ApiCheckpointSaver(w2), calls, crash_in=set())
    final = await graph2.ainvoke(None, config)
    assert final["log"] == ["a", "b", "c"]
    assert calls == {"a": 1, "b": 2, "c": 1}  # "a" was not run again

    # the first worker can no longer write to the thread
    from rhizel_ai.client import LeaseLost

    with pytest.raises(LeaseLost):
        await ApiCheckpointSaver(w1).aget_tuple(config)


async def build_approval(saver):
    async def propose(state):
        return {"log": ["proposed"], "approval_prompt": "Open a PR with the proposed fix?"}

    async def approve(state):
        return {"log": ["decided"]}

    async def finish(state):
        return {"log": ["opened PR" if state.get("approval", {}).get("approved") else "skipped PR"]}

    g = StateGraph(State)
    g.add_node("propose", propose)
    g.add_node("approve", approve)
    g.add_node("finish", finish)
    g.add_edge(START, "propose")
    g.add_edge("propose", "approve")
    g.add_edge("approve", "finish")
    g.add_edge("finish", END)
    return g.compile(checkpointer=saver, interrupt_before=["approve"])


async def test_pause_for_approval_and_resume_on_another_worker(backend):
    rid = backend.queue()
    w1 = make_api(backend, "w1")
    await w1.claim(["rca"])
    config = {"configurable": {"thread_id": rid}}
    graph = await build_approval(ApiCheckpointSaver(w1))
    await graph.ainvoke({"log": []}, config)
    snapshot = await graph.aget_state(config)
    assert snapshot.next == ("approve",)
    assert snapshot.values["approval_prompt"] == "Open a PR with the proposed fix?"
    await w1.await_approval(rid, snapshot.values["approval_prompt"])

    backend.approve(rid, {"approved": True})
    w2 = make_api(backend, "w2")
    job = await w2.claim(["rca"])
    assert job.resume == {"approved": True}
    graph2 = await build_approval(ApiCheckpointSaver(w2))
    await graph2.aupdate_state(config, {"approval": job.resume})
    final = await graph2.ainvoke(None, config)
    assert final["log"] == ["proposed", "decided", "opened PR"]


async def test_lists_history_newest_first(backend):
    rid = backend.queue()
    w1 = make_api(backend, "w1")
    await w1.claim(["rca"])
    saver = ApiCheckpointSaver(w1)
    config = {"configurable": {"thread_id": rid}}
    await (await build_linear(saver, {}, set())).ainvoke({"log": []}, config)
    history = [t async for t in saver.alist(config)]
    assert len(history) >= 4
    ids = [t.config["configurable"]["checkpoint_id"] for t in history]
    assert ids == sorted(ids, reverse=True)
    assert history[0].checkpoint["channel_values"]["log"] == ["a", "b", "c"]
    older = [t async for t in saver.alist(config, before=history[0].config, limit=1)]
    assert older[0].config["configurable"]["checkpoint_id"] == ids[1]


def test_sync_api_is_refused(api):
    with pytest.raises(NotImplementedError):
        ApiCheckpointSaver(api).get_tuple({"configurable": {"thread_id": "x"}})
