"""All worker settings, read once from the environment (mirrors the backend's env.ts)."""

from __future__ import annotations

import os
import socket
from dataclasses import dataclass, field


def _str(name: str, default: str | None = None) -> str | None:
    value = os.environ.get(name, "").strip()
    return value or default


def _int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value >= minimum else default


@dataclass(frozen=True)
class Settings:
    #: Rhizel backend base URL (the internal API lives under /api/internal/ai).
    rhizel_url: str = "http://localhost:4300"
    #: Shared secret, same value as the backend's RHIZEL_AI_SERVICE_TOKEN. Required.
    service_token: str = ""
    #: Unique per worker process; shown as the lock holder on runs.
    worker_id: str = field(default_factory=lambda: f"{socket.gethostname()}-{os.getpid()}")
    #: Agents this worker runs.
    agents: tuple[str, ...] = ("rca",)
    #: Long-poll wait per claim request (the backend caps it at 25).
    poll_seconds: int = 20
    #: How often to extend the lease while a run executes (keep well under the backend's lease).
    heartbeat_seconds: int = 15
    #: Concurrent runs per worker process.
    concurrency: int = 2

    #: Bifrost LLM gateway (Anthropic-compatible endpoint) and the service user's virtual key.
    bifrost_base_url: str | None = None
    bifrost_virtual_key: str | None = None
    #: Header carrying the virtual key on MCP requests (confirm with the Bifrost team).
    bifrost_vk_header: str = "Authorization"
    #: Bifrost MCP gateway endpoint (streamable HTTP).
    bifrost_mcp_url: str | None = None

    #: Model per tier; names as the gateway expects them.
    model_small: str = "claude-haiku-5-5"
    model_mid: str = "claude-sonnet-5-5"
    model_large: str = "claude-opus-5-5"
    #: USD per million tokens per tier, "input,output[,cache_read,cache_write]" (e.g. your Bifrost
    #: contract prices). Unset means runs record tokens but no cost.
    price_small: str | None = None
    price_mid: str | None = None
    price_large: str | None = None
    #: MCP tool names as the gateway exposes them, per Rhizel tool id ("read_file=get_file_contents,...").
    #: Defaults match the GitHub MCP server; a gateway prefix such as "github-" or "github__" is matched too.
    mcp_tool_names: str | None = None
    #: MCP server name(s) code tools must come from when the gateway prefixes tool names (comma-separated)
    mcp_code_servers: str | None = None

    @classmethod
    def from_env(cls) -> "Settings":
        agents = tuple(a.strip() for a in (_str("RHIZEL_WORKER_AGENTS", "rca") or "rca").split(",") if a.strip())
        defaults = cls()
        return cls(
            rhizel_url=(_str("RHIZEL_URL", defaults.rhizel_url) or defaults.rhizel_url).rstrip("/"),
            service_token=_str("RHIZEL_AI_SERVICE_TOKEN", "") or "",
            worker_id=_str("RHIZEL_WORKER_ID") or defaults.worker_id,
            agents=agents,
            poll_seconds=min(_int("RHIZEL_WORKER_POLL_SECONDS", 20, 0), 25),
            heartbeat_seconds=_int("RHIZEL_WORKER_HEARTBEAT_SECONDS", 15),
            concurrency=_int("RHIZEL_WORKER_CONCURRENCY", 2),
            bifrost_base_url=_str("BIFROST_BASE_URL"),
            bifrost_virtual_key=_str("BIFROST_VIRTUAL_KEY"),
            bifrost_vk_header=_str("BIFROST_VK_HEADER", "Authorization") or "Authorization",
            bifrost_mcp_url=_str("BIFROST_MCP_URL"),
            model_small=_str("RHIZEL_MODEL_SMALL", defaults.model_small) or defaults.model_small,
            model_mid=_str("RHIZEL_MODEL_MID", defaults.model_mid) or defaults.model_mid,
            model_large=_str("RHIZEL_MODEL_LARGE", defaults.model_large) or defaults.model_large,
            price_small=_str("RHIZEL_PRICE_SMALL"),
            price_mid=_str("RHIZEL_PRICE_MID"),
            price_large=_str("RHIZEL_PRICE_LARGE"),
            mcp_tool_names=_str("RHIZEL_MCP_TOOL_NAMES"),
            mcp_code_servers=_str("RHIZEL_MCP_CODE_SERVERS"),
        )

    def __repr__(self) -> str:  # never print secrets
        return f"Settings(rhizel_url={self.rhizel_url!r}, worker_id={self.worker_id!r}, agents={self.agents!r})"
