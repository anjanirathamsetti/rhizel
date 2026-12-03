"""Rhizel's own data as agent tools: other requests of the same application, and their call trees.

They call the backend's internal API, which only returns the run's own application and applies the
same redaction and trimming as the evidence pack. Tool names match the ids on the Agents settings page.
"""

from __future__ import annotations

import json
from typing import Literal, Optional

from langchain_core.tools import BaseTool, StructuredTool
from pydantic import BaseModel, Field

from ..client import InternalApi

RHIZEL_TOOL_IDS = ("search_traces", "get_trace")


class SearchTracesArgs(BaseModel):
    route: Optional[str] = Field(default=None, description="Route pattern, e.g. /orders/:id")
    method: Optional[str] = Field(default=None, description="HTTP method, e.g. POST")
    status: Optional[Literal["ok", "error"]] = Field(default=None, description="Only failing or only successful requests")
    limit: int = Field(default=10, ge=1, le=20)


class GetTraceArgs(BaseModel):
    trace_id: str = Field(description="Trace id from search_traces or the evidence")


def rhizel_tools(api: InternalApi, run_id: str, enabled: set[str]) -> list[BaseTool]:
    async def search_traces(route: Optional[str] = None, method: Optional[str] = None, status: Optional[str] = None, limit: int = 10) -> str:
        hits = await api.search_traces(run_id, route=route, method=method, status=status, limit=limit)
        return json.dumps([h.wire() for h in hits])

    async def get_trace(trace_id: str) -> str:
        found = await api.get_trace(run_id, trace_id)
        return json.dumps(found.wire()) if found else f"No trace {trace_id} in this application."

    tools = {
        "search_traces": StructuredTool.from_function(
            coroutine=search_traces,
            name="search_traces",
            description="Recent requests of this application (newest first), to compare failing and successful calls.",
            args_schema=SearchTracesArgs,
        ),
        "get_trace": StructuredTool.from_function(
            coroutine=get_trace,
            name="get_trace",
            description="The call path, arguments, errors and outbound calls of one request of this application.",
            args_schema=GetTraceArgs,
        ),
    }
    return [t for name, t in tools.items() if name in enabled]
