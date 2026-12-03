"""Model calls from graph nodes: one place that times them, records usage and cost, and charges the run budget.

Nodes never call a chat model directly; they go through :class:`Llm`, so usage is recorded per node for
every agent the same way, and a run that blows its token budget stops at the next call.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Optional, TypeVar

from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.tools import BaseTool
from pydantic import BaseModel

from ..contract import UsageEntry
from .budget import RunBudget
from .providers import Tier, usage_entry

T = TypeVar("T", bound=BaseModel)


@dataclass(frozen=True)
class Price:
    """USD per million tokens."""

    input: float
    output: float
    cache_read: float = 0.0
    cache_write: float = 0.0

    def cost(self, e: UsageEntry) -> float:
        return round(
            (
                e.input_tokens * self.input
                + e.output_tokens * self.output
                + (e.cache_read_tokens or 0) * self.cache_read
                + (e.cache_write_tokens or 0) * self.cache_write
            )
            / 1_000_000,
            6,
        )


@dataclass(frozen=True)
class ModelChoice:
    model: BaseChatModel
    name: str
    price: Optional[Price] = None


#: tier → chat model (the worker passes one built on the Bifrost gateway; tests pass scripted fakes)
ModelFactory = Callable[[Tier, Optional[int]], ModelChoice]

UsageSink = Callable[[list[UsageEntry]], Any]


class StructuredOutputError(Exception):
    pass


class Llm:
    def __init__(self, factory: ModelFactory, record: UsageSink, budget: RunBudget):
        self._factory, self._record, self.budget = factory, record, budget

    async def _account(self, msg: AIMessage, choice: ModelChoice, node: str, started: float) -> None:
        entry = usage_entry(msg, node=node, model=choice.name, latency_ms=round((time.perf_counter() - started) * 1000, 1))
        if choice.price:
            entry.cost_usd = choice.price.cost(entry)
        await self._record([entry])
        self.budget.charge_tokens(entry.input_tokens + entry.output_tokens + (entry.cache_write_tokens or 0))

    async def chat(
        self, tier: Tier, node: str, messages: Sequence[BaseMessage], *, tools: Sequence[BaseTool] = (), max_tokens: Optional[int] = None
    ) -> AIMessage:
        choice = self._factory(tier, max_tokens)
        model: Any = choice.model.bind_tools(list(tools)) if tools else choice.model
        started = time.perf_counter()
        msg = await model.ainvoke(list(messages))
        await self._account(msg, choice, node, started)
        return msg

    async def structured(
        self, tier: Tier, node: str, schema: type[T], messages: Sequence[BaseMessage], *, max_tokens: Optional[int] = None
    ) -> T:
        """A reply forced into `schema` (a tool call the model must make). One retry on a malformed reply."""
        choice = self._factory(tier, max_tokens)
        model: Any = choice.model.with_structured_output(schema, include_raw=True)
        last_error: Any = None
        for _ in range(2):
            started = time.perf_counter()
            out = await model.ainvoke(list(messages))
            raw = out.get("raw")
            if isinstance(raw, AIMessage):
                await self._account(raw, choice, node, started)
            parsed = out.get("parsed")
            if isinstance(parsed, schema):
                return parsed
            last_error = out.get("parsing_error") or "no structured reply"
        raise StructuredOutputError(f"{node}: the model did not return a valid {schema.__name__}: {last_error}")
