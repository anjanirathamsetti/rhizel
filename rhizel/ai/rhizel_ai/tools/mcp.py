"""Approved marketplace MCP servers (GitHub, Atlassian, Postgres) reached through the Bifrost MCP gateway.

Only the tools named in a step's allowlist are loaded, and callers wrap them with the ToolGuard
before handing them to a model.
"""

from __future__ import annotations

from collections.abc import Iterable

from langchain_core.tools import BaseTool

from ..config import Settings


def bifrost_connection(settings: Settings) -> dict:
    if not settings.bifrost_mcp_url or not settings.bifrost_virtual_key:
        raise RuntimeError("BIFROST_MCP_URL and BIFROST_VIRTUAL_KEY must be set to use MCP tools")
    value = settings.bifrost_virtual_key
    if settings.bifrost_vk_header.lower() == "authorization":
        value = f"Bearer {value}"
    return {"transport": "streamable_http", "url": settings.bifrost_mcp_url, "headers": {settings.bifrost_vk_header: value}}


async def load_tools(settings: Settings, allow: Iterable[str]) -> list[BaseTool]:
    """Tools from the gateway whose names are in `allow` (everything else is never shown to a model)."""
    from langchain_mcp_adapters.client import MultiServerMCPClient

    wanted = set(allow)
    client = MultiServerMCPClient({"bifrost": bifrost_connection(settings)})
    return [t for t in await client.get_tools() if t.name in wanted]


async def list_tools(settings: Settings) -> list[BaseTool]:
    """Every tool the gateway offers this virtual key; empty when no MCP gateway is configured."""
    if not settings.bifrost_mcp_url or not settings.bifrost_virtual_key:
        return []
    from langchain_mcp_adapters.client import MultiServerMCPClient

    return list(await MultiServerMCPClient({"bifrost": bifrost_connection(settings)}).get_tools())
