"""What every agent provides to the worker."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Optional

from langchain_core.tools import BaseTool
from langgraph.checkpoint.base import BaseCheckpointSaver

from ..config import Settings
from ..contract import CompleteRequest, Job

if TYPE_CHECKING:
    from ..client import InternalApi
    from ..runtime.budget import RunBudget
    from ..runtime.llm import Llm
    from ..runtime.reporter import Reporter

#: loads the gateway's MCP tools whose names are in the allowlist (empty when no gateway is configured)
McpLoader = Callable[[Iterable[str]], Awaitable[list[BaseTool]]]


async def no_mcp_tools(_allow: Iterable[str]) -> list[BaseTool]:
    return []


@dataclass(frozen=True)
class AgentContext:
    """Passed to graph builders: settings, the run being executed, and the runtime services nodes use."""

    settings: Settings
    job: Job
    api: Optional["InternalApi"] = None
    reporter: Optional["Reporter"] = None
    llm: Optional["Llm"] = None
    budget: Optional["RunBudget"] = None
    #: lists every tool the gateway offers (the agent picks what the admin enabled)
    mcp_tools: Callable[[], Awaitable[list[BaseTool]]] = lambda: no_mcp_tools(())


#: Approval gates: compile the graph with ``interrupt_before=[<gate node>]`` and set ``approval_prompt``
#: in state before reaching it. The run pauses as ``awaiting_approval`` with that prompt; when a person
#: decides, the worker writes their decision to ``approval`` and the gate node reads it. This works on
#: every Python version. (``interrupt()`` inside a node also works, but only on Python 3.11+.)
APPROVAL_KEY = "approval"
APPROVAL_PROMPT_KEY = "approval_prompt"


@dataclass(frozen=True)
class AgentSpec:
    name: str
    #: stored on the run; bump when the graph's nodes or state change (in-flight runs on an older
    #: version start over instead of resuming an incompatible checkpoint)
    graph_version: str
    build: Callable[[AgentContext, BaseCheckpointSaver], Any]
    initial_state: Callable[[Job], dict[str, Any]]
    result: Callable[[dict[str, Any]], CompleteRequest]
    recursion_limit: int = 50
