"""Per-run limits on model tokens and tool calls. Per-app daily limits live in the backend (Phase 2)."""

from __future__ import annotations

from dataclasses import dataclass, field


class BudgetExceeded(Exception):
    pass


@dataclass
class RunBudget:
    max_tokens: int = 200_000
    max_tool_calls: int = 40
    tokens: int = field(default=0, init=False)
    tool_calls: int = field(default=0, init=False)

    def charge_tokens(self, n: int) -> None:
        self.tokens += max(n, 0)
        if self.tokens > self.max_tokens:
            raise BudgetExceeded(f"run used {self.tokens} tokens (limit {self.max_tokens})")

    def charge_tool_call(self) -> None:
        self.tool_calls += 1
        if self.tool_calls > self.max_tool_calls:
            raise BudgetExceeded(f"run made {self.tool_calls} tool calls (limit {self.max_tool_calls})")
