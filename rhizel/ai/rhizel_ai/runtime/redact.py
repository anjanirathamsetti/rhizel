"""Secret scrubbing before anything reaches a model or leaves the worker. Same rules as the SDKs."""

from __future__ import annotations

from typing import Any

from rhizel._secrets import scrub_secrets  # shared with the Python SDK (sdks/python-tracer)

__all__ = ["scrub", "scrub_deep"]


def scrub(text: str) -> str:
    return scrub_secrets(text)


def scrub_deep(value: Any, _depth: int = 0) -> Any:
    """Scrub every string inside dicts / lists / tuples."""
    if _depth > 20:
        return value
    if isinstance(value, str):
        return scrub_secrets(value)
    if isinstance(value, dict):
        return {k: scrub_deep(v, _depth + 1) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return type(value)(scrub_deep(v, _depth + 1) for v in value)
    return value
