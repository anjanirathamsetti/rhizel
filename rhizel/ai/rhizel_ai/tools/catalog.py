"""Maps the tool ids on the Agents settings page to the MCP tools the Bifrost gateway exposes.

The gateway exposes every tool of every approved server to the virtual key (writes included), so all
restriction happens here and in the tool guard:

- Only tools mapped from an enabled settings id are ever loaded; everything else is never shown to a model.
- A tool matches only by its exact name, or that name prefixed with one of the code servers
  (``RHIZEL_MCP_CODE_SERVERS``, default ``github``), e.g. ``github-get_file_contents``. A tool with the
  same name on another server (``gitlab-get_file_contents``) does not match.
- Anything whose name looks like a write (create/update/delete/push/merge…) is refused even if a
  misconfigured mapping points at it: the RCA agent only reads.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterable
from typing import Optional

from langchain_core.tools import BaseTool

log = logging.getLogger("rhizel_ai.tools")

#: defaults for the GitHub MCP server; override with RHIZEL_MCP_TOOL_NAMES ("read_file=get_file_contents,blame=")
DEFAULT_CODE_TOOLS: dict[str, tuple[str, ...]] = {
    "read_file": ("get_file_contents",),
    "search_code": ("search_code",),
    "list_commits": ("list_commits",),
    "blame": (),  # the GitHub MCP server has no blame tool
}

#: code tools whose `query` is a GitHub search string (repository scope is enforced on the query)
SEARCH_QUERY_IDS = frozenset({"search_code"})

DEFAULT_SERVERS: tuple[str, ...] = ("github",)
_SEPARATORS = ("__", "-", "_", ".", "/", ":")
_WRITE = re.compile(
    r"(?:^|[-_.:/])(create|update|delete|remove|push|merge|write|edit|add|set|close|reopen|fork|dismiss|assign|"
    r"request|submit|approve|rerun|cancel|run|trigger|enable|disable|lock|unlock|transfer|archive|star|unstar|"
    r"execute|insert|drop|alter|truncate|grant|revoke)(?:[-_.:/]|$)",
    re.I,
)


def tool_names(override: Optional[str]) -> dict[str, tuple[str, ...]]:
    names = dict(DEFAULT_CODE_TOOLS)
    for part in (override or "").split(","):
        if "=" in part:
            key, value = (x.strip() for x in part.split("=", 1))
            if key:
                names[key] = tuple(v for v in value.split("|") if v)
    return names


def servers(override: Optional[str]) -> tuple[str, ...]:
    parsed = tuple(s.strip() for s in (override or "").split(",") if s.strip())
    return parsed or DEFAULT_SERVERS


def is_write_tool(name: str) -> bool:
    return bool(_WRITE.search(name))


def _matches(tool_name: str, wanted: str, code_servers: Iterable[str]) -> bool:
    if tool_name == wanted:
        return True
    return any(tool_name == f"{server}{sep}{wanted}" for server in code_servers for sep in _SEPARATORS)


def select(
    tools: Iterable[BaseTool],
    enabled_ids: Iterable[str],
    names: dict[str, tuple[str, ...]],
    code_servers: Iterable[str] = DEFAULT_SERVERS,
) -> dict[str, BaseTool]:
    """Gateway tools for the enabled ids, keyed by the gateway's tool name; ids with no match are skipped."""
    code_servers = tuple(code_servers)
    out: dict[str, BaseTool] = {}
    pool = list(tools)
    for tool_id in enabled_ids:
        for wanted in names.get(tool_id, ()):
            for t in pool:
                if not _matches(t.name, wanted, code_servers):
                    continue
                if is_write_tool(t.name):
                    log.warning("refusing MCP tool %s mapped from %s: it looks like a write tool", t.name, tool_id)
                    continue
                out[t.name] = t
    return out


def search_tools(
    selected: dict[str, BaseTool], names: dict[str, tuple[str, ...]], code_servers: Iterable[str] = DEFAULT_SERVERS
) -> frozenset[str]:
    code_servers = tuple(code_servers)
    wanted = [w for i in SEARCH_QUERY_IDS for w in names.get(i, ())]
    return frozenset(n for n in selected if any(_matches(n, w, code_servers) for w in wanted))
