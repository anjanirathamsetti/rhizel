"""Scripted chat models: each call returns the next prepared reply, so graphs and evals run without a real model."""

from __future__ import annotations

from typing import Any, Optional

from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.outputs import ChatGeneration, ChatResult

from rhizel_ai.runtime.llm import ModelChoice, Price

USAGE = {"input_tokens": 1200, "output_tokens": 150, "total_tokens": 1350, "input_token_details": {"cache_read": 1000, "cache_creation": 0}}


def reply(text: str = "", **usage: Any) -> AIMessage:
    return AIMessage(content=text, usage_metadata={**USAGE, **usage})


def call(name: str, args: dict[str, Any], id: Optional[str] = None) -> dict[str, Any]:
    return {"name": name, "args": args, "id": id or f"call_{name}_{abs(hash(str(args))) % 10_000}", "type": "tool_call"}


def tool_reply(*calls: dict[str, Any], text: str = "") -> AIMessage:
    return AIMessage(content=text, tool_calls=list(calls), usage_metadata=dict(USAGE))


class ScriptedChatModel(BaseChatModel):
    replies: list[AIMessage] = []
    #: every message list the model was called with
    seen: list[list[BaseMessage]] = []
    #: tool names bound for each call
    bound: list[list[str]] = []

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(self, tools: Any, **kwargs: Any) -> "ScriptedChatModel":
        self.bound.append([getattr(t, "name", None) or getattr(t, "__name__", str(t)) for t in tools])
        return self

    def _generate(self, messages: list[BaseMessage], stop: Any = None, run_manager: Any = None, **kwargs: Any) -> ChatResult:
        self.seen.append(list(messages))
        if not self.replies:
            raise AssertionError("the model was called more times than scripted")
        return ChatResult(generations=[ChatGeneration(message=self.replies.pop(0))])


class Models:
    """One scripted model per tier; `factory` plugs into Worker(models=...)."""

    def __init__(self, **replies: list[AIMessage]):
        self.by_tier = {tier: ScriptedChatModel(replies=list(replies.get(tier, [])), seen=[], bound=[]) for tier in ("small", "mid", "large")}

    def factory(self, tier: str, max_tokens: Optional[int] = None) -> ModelChoice:
        return ModelChoice(self.by_tier[tier], f"fake-{tier}", Price(input=1.0, output=5.0, cache_read=0.1, cache_write=1.25))

    def calls(self, tier: str) -> int:
        return len(self.by_tier[tier].seen)

    def left(self) -> dict[str, int]:
        return {t: len(m.replies) for t, m in self.by_tier.items() if m.replies}


def no_models(tier: str, max_tokens: Optional[int] = None) -> ModelChoice:
    raise AssertionError(f"no model should be called (asked for {tier})")
