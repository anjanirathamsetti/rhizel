"""Model access through the Bifrost LLM gateway, with prompt caching and usage accounting in one place.

Every model call in every agent goes through ``chat_model(tier)`` so the gateway URL, virtual key,
cache markers and token accounting can't drift between agents.
"""

from __future__ import annotations

from typing import Any, Literal, Optional

from langchain_core.messages import AIMessage, SystemMessage

from ..config import Settings
from ..contract import UsageEntry

Tier = Literal["small", "mid", "large"]

#: Output cap per tier unless a node asks for less (keeps runaway answers from costing money).
DEFAULT_MAX_TOKENS: dict[Tier, int] = {"small": 1024, "mid": 4096, "large": 8192}


def model_for(settings: Settings, tier: Tier) -> str:
    return {"small": settings.model_small, "mid": settings.model_mid, "large": settings.model_large}[tier]


def chat_model(settings: Settings, tier: Tier, *, max_tokens: Optional[int] = None, **kwargs: Any):
    """A Claude chat model pointed at Bifrost with the environment's service-user virtual key."""
    if not settings.bifrost_base_url or not settings.bifrost_virtual_key:
        raise RuntimeError("BIFROST_BASE_URL and BIFROST_VIRTUAL_KEY must be set to call models")
    from langchain_anthropic import ChatAnthropic  # imported lazily: tests and stub graphs don't need it

    return ChatAnthropic(
        model=model_for(settings, tier),
        base_url=settings.bifrost_base_url,
        api_key=settings.bifrost_virtual_key,
        max_tokens=max_tokens or DEFAULT_MAX_TOKENS[tier],
        max_retries=2,
        **kwargs,
    )


def cached_system(text: str) -> SystemMessage:
    """System prompt marked for prompt caching. Put the stable part (instructions, tool list) here and
    the per-run evidence after it, so repeated runs reuse the cached prefix."""
    return SystemMessage(content=[{"type": "text", "text": text, "cache_control": {"type": "ephemeral"}}])


def usage_entry(message: AIMessage, *, node: str, model: str, latency_ms: Optional[float] = None, provider: str = "bifrost") -> UsageEntry:
    """Token usage of one model reply, including prompt-cache reads and writes."""
    usage = getattr(message, "usage_metadata", None) or {}
    details = usage.get("input_token_details") or {}
    return UsageEntry(
        node=node,
        provider=provider,
        model=model,
        input_tokens=int(usage.get("input_tokens") or 0),
        output_tokens=int(usage.get("output_tokens") or 0),
        cache_read_tokens=int(details.get("cache_read") or 0),
        cache_write_tokens=int(details.get("cache_creation") or 0),
        latency_ms=latency_ms,
    )


def parse_price(raw: Optional[str]):
    """"3,15,0.3,3.75" → Price (USD per million tokens). None when unset or malformed."""
    from .llm import Price

    if not raw:
        return None
    try:
        parts = [float(p) for p in raw.split(",")]
    except ValueError:
        return None
    if len(parts) not in (2, 4) or any(p < 0 for p in parts):
        return None
    return Price(*parts)


def bifrost_models(settings: Settings):
    """The worker's model factory: Claude through Bifrost, priced from settings when prices are configured."""
    from .llm import ModelChoice

    prices = {"small": settings.price_small, "mid": settings.price_mid, "large": settings.price_large}

    def factory(tier: Tier, max_tokens: Optional[int] = None) -> ModelChoice:
        return ModelChoice(chat_model(settings, tier, max_tokens=max_tokens), model_for(settings, tier), parse_price(prices[tier]))

    return factory
