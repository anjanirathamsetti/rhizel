"""Turns graph progress into run steps (shown live on the Agents page) and token usage records."""

from __future__ import annotations

import json
import time
from typing import Any

from ..client import InternalApi
from ..contract import StepRequest, UsageEntry
from .redact import scrub, scrub_deep


def _describe(output: Any) -> str:
    if isinstance(output, dict) and isinstance(output.get("note"), str):
        return output["note"]
    text = output if isinstance(output, str) else json.dumps(output, default=str)
    return text[:500]


class Reporter:
    def __init__(self, api: InternalApi, run_id: str):
        self.api, self.run_id = api, run_id
        self._last = time.perf_counter()

    async def node_finished(self, node: str, output: Any) -> None:
        now = time.perf_counter()
        duration = (now - self._last) * 1000
        self._last = now
        await self.api.add_step(
            self.run_id,
            StepRequest(tool=node, input={"node": node}, output=scrub(_describe(output)), duration_ms=round(duration, 1)),
        )

    async def tool_called(self, tool: str, args: dict[str, Any], result: str, duration_ms: float) -> None:
        await self.api.add_step(
            self.run_id,
            StepRequest(tool=tool, input=scrub_deep(args), output=scrub(result), duration_ms=round(duration_ms, 1)),
        )

    async def usage(self, entries: list[UsageEntry]) -> None:
        await self.api.record_usage(self.run_id, entries)
