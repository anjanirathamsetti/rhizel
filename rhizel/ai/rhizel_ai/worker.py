"""The worker loop: claim a run, execute its graph with checkpoints, report steps, finish it.

- Long-polls the backend for runs of the agents it serves, up to ``concurrency`` at a time.
- A heartbeat keeps the lease; if the backend says the lease is gone (409), the run is abandoned at once.
- Fresh runs start from the agent's initial state; a run that was interrupted by a crash resumes from
  its last checkpoint; a run approved after a pause resumes with ``Command(resume=decision)``.
- A graph that stops before an approval node pauses the run (``awaiting_approval``); the person's
  decision comes back as ``job.resume`` and is written to the ``approval`` state key before continuing.
- Errors fail the run, retryably when transient.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Awaitable, Callable
from typing import Any, Optional

import httpx
from langchain_core.tools import BaseTool
from langgraph.types import Command

from .agents.base import APPROVAL_KEY, APPROVAL_PROMPT_KEY, AgentContext, AgentSpec
from .agents.registry import AGENTS
from .client import ApiError, InternalApi, LeaseLost
from .config import Settings
from .contract import Job
from .runtime.budget import RunBudget
from .runtime.checkpointer import ApiCheckpointSaver
from .runtime.llm import Llm, ModelFactory
from .runtime.providers import bifrost_models
from .runtime.redact import scrub
from .runtime.reporter import Reporter
from .tools.mcp import list_tools

log = logging.getLogger("rhizel_ai.worker")

#: errors worth another attempt (the backend re-queues until the run runs out of attempts)
TRANSIENT = (httpx.TransportError, asyncio.TimeoutError, ConnectionError)


def is_retryable(e: BaseException) -> bool:
    if isinstance(e, TRANSIENT):
        return True
    if isinstance(e, ApiError):
        return e.status == 0 or e.status >= 500 or e.status == 429
    status = getattr(e, "status_code", None)  # model SDK errors (rate limits, overload)
    return isinstance(status, int) and (status == 429 or status >= 500)


class Worker:
    def __init__(
        self,
        settings: Settings,
        api: InternalApi,
        agents: Optional[dict[str, AgentSpec]] = None,
        *,
        models: Optional[ModelFactory] = None,
        mcp_tools: Optional[Callable[[], Awaitable[list[BaseTool]]]] = None,
    ):
        self.settings, self.api = settings, api
        self.agents = agents if agents is not None else AGENTS
        self.models = models or bifrost_models(settings)
        self.mcp_tools = mcp_tools or (lambda: list_tools(settings))
        unknown = [a for a in settings.agents if a not in self.agents]
        if unknown:
            raise ValueError(f"unknown agents: {', '.join(unknown)}")

    async def run_forever(self, stop: asyncio.Event) -> None:
        """Keeps up to `concurrency` runs going until `stop` is set, then lets running ones finish."""
        running: set[asyncio.Task] = set()
        while not stop.is_set():
            if len(running) >= self.settings.concurrency:
                await asyncio.wait(running, return_when=asyncio.FIRST_COMPLETED)
                continue
            try:
                job = await self.api.claim(list(self.settings.agents), wait_seconds=self.settings.poll_seconds)
            except ApiError as e:
                log.warning("claim failed: %s", e)
                await _sleep_or_stop(stop, 5)
                continue
            if job:
                task = asyncio.create_task(self.process(job))
                running.add(task)
                task.add_done_callback(running.discard)
            elif self.settings.poll_seconds == 0:
                await _sleep_or_stop(stop, 0.2)  # no long poll: don't hammer the backend (or starve running tasks)
        if running:
            await asyncio.wait(running)

    async def run_once(self, wait_seconds: float = 0) -> Optional[str]:
        """Claims and executes one run (tests and `--once`). Returns its id, or None when the queue was empty."""
        job = await self.api.claim(list(self.settings.agents), wait_seconds=wait_seconds)
        if not job:
            return None
        await self.process(job)
        return job.run.id

    async def process(self, job: Job) -> None:
        run_id = job.run.id
        work = asyncio.create_task(self._execute(job))
        beat = asyncio.create_task(self._heartbeat(run_id, work))
        try:
            await work
        except asyncio.CancelledError:
            log.warning("run %s abandoned: the lease was lost", run_id)
        except LeaseLost:
            log.warning("run %s abandoned: another worker holds it now", run_id)
        except Exception as e:  # report the failure; never crash the worker loop
            log.exception("run %s failed", run_id)
            with contextlib.suppress(ApiError):
                await self.api.fail(run_id, scrub(f"{type(e).__name__}: {e}")[:2000], retryable=is_retryable(e))
        finally:
            beat.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await beat

    async def _heartbeat(self, run_id: str, work: asyncio.Task) -> None:
        while not work.done():
            await asyncio.sleep(self.settings.heartbeat_seconds)
            try:
                await self.api.heartbeat(run_id)
            except LeaseLost:
                work.cancel()
                return
            except ApiError as e:  # a missed beat is fine; the lease outlives a few of them
                log.warning("heartbeat for %s failed: %s", run_id, e)

    async def _execute(self, job: Job) -> None:
        spec = self.agents[job.run.agent]
        saver = ApiCheckpointSaver(self.api)
        reporter = Reporter(self.api, job.run.id)
        budget = RunBudget()
        ctx = AgentContext(
            settings=self.settings,
            job=job,
            api=self.api,
            reporter=reporter,
            llm=Llm(self.models, reporter.usage, budget),
            budget=budget,
            mcp_tools=self.mcp_tools,
        )
        graph = spec.build(ctx, saver)
        config: Any = {
            "configurable": {"thread_id": job.run.id},
            "recursion_limit": spec.recursion_limit,
            # saved in every checkpoint's metadata, so a resume can tell which graph wrote it
            "metadata": {"graph_version": spec.graph_version},
        }

        existing = await saver.aget_tuple(config)
        if existing and existing.metadata.get("graph_version") != spec.graph_version:
            # checkpoint from another graph version: start over rather than resume an incompatible state
            await saver.adelete_thread(job.run.id)
            existing = None

        if existing and job.resume is not None:
            paused = await graph.aget_state(config)
            if paused.interrupts:  # paused inside a node by interrupt() (Python 3.11+)
                graph_input: Any = Command(resume=job.resume)
            else:  # paused before an approval node (interrupt_before): hand it the decision through state
                await graph.aupdate_state(config, {APPROVAL_KEY: job.resume})
                graph_input = None
        elif existing:
            graph_input = None  # continue from the last checkpoint (the previous worker crashed)
        else:
            graph_input = spec.initial_state(job)

        async for update in graph.astream(graph_input, config, stream_mode="updates"):
            for node, output in (update or {}).items():
                if node != "__interrupt__":
                    await reporter.node_finished(node, output)

        snapshot = await graph.aget_state(config)
        if snapshot.next:  # stopped at an approval point
            prompt = snapshot.interrupts[0].value if snapshot.interrupts else snapshot.values.get(APPROVAL_PROMPT_KEY)
            await self.api.await_approval(job.run.id, summary=prompt if isinstance(prompt, str) else None)
            return
        await self.api.complete(job.run.id, spec.result(dict(snapshot.values)))


async def _sleep_or_stop(stop: asyncio.Event, seconds: float) -> None:
    with contextlib.suppress(asyncio.TimeoutError):
        await asyncio.wait_for(stop.wait(), timeout=seconds)
