"""Maps the tool ids on the Agents settings page to the MCP tools the Bifrost gateway exposes.

The gateway exposes every tool of every approved server to the virtual key (writes included), so all
restriction happens here and in the tool guard:

- Only tools mapped from an enabled settings id are ever loaded; everything else is never shown to a model.
- A tool matches only by its exact name, or that name prefixed with one of the code servers
  (``RHIZEL_MCP_CODE_SERVERS``, default ``github``), e.g. ``github-get_file_contents``. A tool with the
  same name on another server (``gitlab-get_file_contents``) does not match.
- ``select()`` is strictly read-only: anything whose name looks like a write (create/update/delete/push/merge…)
  is refused even if a misconfigured mapping points at it, so investigation nodes never see write tools.
- ``select_write()`` is a separate, explicit allowlist used only inside the post-approval ``open_pr`` step.
  Destructive or out-of-scope writes (merge, delete, force-push, close…) are refused there too.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterable
from typing import Optional

from langchain_core.tools import BaseTool

log = logging.getLogger("rhizel_ai.tools")

#: read-only defaults for the GitHub MCP server; override with RHIZEL_MCP_TOOL_NAMES ("read_file=get_file_contents,blame=")
DEFAULT_CODE_TOOLS: dict[str, tuple[str, ...]] = {
    "read_file": ("get_file_contents",),
    "search_code": ("search_code",),
    "list_commits": ("list_commits",),
    "blame": (),  # the GitHub MCP server has no blame tool
}

#: write tools allowed only inside `open_pr` after human approval, mapped from `open_pull_request`
DEFAULT_WRITE_CODE_TOOLS: dict[str, tuple[str, ...]] = {
    "open_pull_request": ("create_branch", "create_or_update_file", "push_files", "create_pull_request"),
}

BRANCH_WRITE_NAMES: tuple[str, ...] = ("create_branch",)
FILE_WRITE_NAMES: tuple[str, ...] = ("create_or_update_file", "push_files")
PR_OPEN_NAMES: tuple[str, ...] = ("create_pull_request",)

#: code tools whose `query` is a GitHub search string (repository scope is enforced on the query)
SEARCH_QUERY_IDS = frozenset({"search_code"})
READ_FILE_IDS = frozenset({"read_file"})

DEFAULT_SERVERS: tuple[str, ...] = ("github",)
_SEPARATORS = ("__", "-", "_", ".", "/", ":")
_WRITE = re.compile(
    r"(?:^|[-_.:/])(create|update|delete|remove|push|merge|write|edit|add|set|close|reopen|fork|dismiss|assign|"
    r"request|submit|approve|rerun|cancel|run|trigger|enable|disable|lock|unlock|transfer|archive|star|unstar|"
    r"execute|insert|drop|alter|truncate|grant|revoke)(?:[-_.:/]|$)",
    re.I,
)
_FORBIDDEN_WRITE = re.compile(
    r"(?:^|[-_.:/])(delete|remove|merge|force|close|reopen|fork|dismiss|transfer|archive|lock|unlock|"
    r"rerun|cancel|execute|insert|drop|alter|truncate|grant|revoke)(?:[-_.:/]|$)",
    re.I,
)


def tool_names(override: Optional[str]) -> dict[str, tuple[str, ...]]:
    names = {**DEFAULT_CODE_TOOLS, **DEFAULT_WRITE_CODE_TOOLS}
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


def is_forbidden_write_tool(name: str) -> bool:
    """Writes that are never allowed in any step (merge, delete, force, close, SQL DDL/DML…)."""
    return bool(_FORBIDDEN_WRITE.search(name))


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
    """Read-only gateway tools for the enabled ids, keyed by the gateway's tool name; write tools are refused."""
    code_servers = tuple(code_servers)
    out: dict[str, BaseTool] = {}
    pool = list(tools)
    for tool_id in enabled_ids:
        if tool_id not in DEFAULT_CODE_TOOLS:
            continue
        for wanted in names.get(tool_id, ()):
            for t in pool:
                if not _matches(t.name, wanted, code_servers):
                    continue
                if is_write_tool(t.name):
                    log.warning("refusing MCP tool %s mapped from %s: it looks like a write tool", t.name, tool_id)
                    continue
                out[t.name] = t
    return out


def select_write(
    tools: Iterable[BaseTool],
    enabled_ids: Iterable[str],
    names: dict[str, tuple[str, ...]],
    code_servers: Iterable[str] = DEFAULT_SERVERS,
) -> dict[str, BaseTool]:
    """Write tools for the post-approval PR step only, scoped to `code_servers` and refusing destructive writes."""
    code_servers = tuple(code_servers)
    out: dict[str, BaseTool] = {}
    pool = list(tools)
    for tool_id in enabled_ids:
        if tool_id not in DEFAULT_WRITE_CODE_TOOLS:
            continue
        for wanted in names.get(tool_id, ()):
            for t in pool:
                if not _matches(t.name, wanted, code_servers):
                    continue
                if is_forbidden_write_tool(t.name):
                    log.warning("refusing forbidden write tool %s mapped from %s", t.name, tool_id)
                    continue
                out[t.name] = t
    return out


def search_tools(
    selected: dict[str, BaseTool], names: dict[str, tuple[str, ...]], code_servers: Iterable[str] = DEFAULT_SERVERS
) -> frozenset[str]:
    code_servers = tuple(code_servers)
    wanted = [w for i in SEARCH_QUERY_IDS for w in names.get(i, ())]
    return frozenset(n for n in selected if any(_matches(n, w, code_servers) for w in wanted))


def read_file_tools(
    selected: dict[str, BaseTool], names: dict[str, tuple[str, ...]], code_servers: Iterable[str] = DEFAULT_SERVERS
) -> frozenset[str]:
    code_servers = tuple(code_servers)
    wanted = [w for i in READ_FILE_IDS for w in names.get(i, ())]
    return frozenset(n for n in selected if any(_matches(n, w, code_servers) for w in wanted))


def classify_write_tools(
    selected: dict[str, BaseTool], code_servers: Iterable[str] = DEFAULT_SERVERS
) -> tuple[frozenset[str], frozenset[str], frozenset[str]]:
    """Splits selected PR write tools into (branch_create, file_write, pr_open) sets."""
    code_servers = tuple(code_servers)
    branches = frozenset(n for n in selected if any(_matches(n, w, code_servers) for w in BRANCH_WRITE_NAMES))
    files = frozenset(n for n in selected if any(_matches(n, w, code_servers) for w in FILE_WRITE_NAMES))
    prs = frozenset(n for n in selected if any(_matches(n, w, code_servers) for w in PR_OPEN_NAMES))
    return branches, files, prs
