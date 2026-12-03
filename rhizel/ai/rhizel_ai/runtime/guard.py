"""The tool guard: every tool call an agent makes passes through here.

Bifrost decides which MCP servers the service user may reach; the guard adds what only Rhizel knows:
which tools each subagent may use, which application's repositories and databases a run may touch,
read-only SQL, result size limits, secret scrubbing, and an audit step per call. Tools always run in
the worker so these checks can't be skipped.
"""

from __future__ import annotations

import json
import re
import time
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from typing import Any, Optional

import sqlglot
from sqlglot import exp
from langchain_core.tools import BaseTool, StructuredTool

from .budget import BudgetExceeded, RunBudget
from .redact import scrub, scrub_deep


class GuardError(Exception):
    """A tool call was refused. The message is safe to show to the model."""


@dataclass
class RunScope:
    """What one run may touch, from the application's sources."""

    application: Optional[str] = None
    repos: frozenset[str] = frozenset()  # "owner/name", lower-case
    #: allowed tables per database connection name, lower-case ("schema.table" or "table")
    databases: dict[str, frozenset[str]] = field(default_factory=dict)


@dataclass
class GuardPolicy:
    allowed_tools: frozenset[str]
    max_result_chars: int = 8_000
    max_rows: int = 50
    #: tools whose `query`/`sql` argument is SQL, mapped to the database connection they reach
    sql_tools: dict[str, str] = field(default_factory=dict)
    #: tools whose `query`/`q` argument is a GitHub search string; it is limited to the run's repositories
    repo_query_tools: frozenset[str] = frozenset()
    #: tools that must name one of the run's repositories (`owner` + `repo`, or `repo` as "owner/name") on every call
    repo_tools: frozenset[str] = frozenset()


AuditFn = Callable[[str, dict[str, Any], str, float], Awaitable[None]]


def validate_sql(sql: str, allowed_tables: Iterable[str], max_rows: int = 50) -> str:
    """Allow exactly one SELECT (or EXPLAIN of one) over allowed tables; add a LIMIT. Returns the SQL to run.

    The read-only database role behind the MCP server is the real protection; this stops obvious
    misuse early and keeps result sizes (and token cost) small.
    """
    allowed = {t.lower() for t in allowed_tables}
    text = sql.strip().rstrip(";")
    explain = False
    if text[:8].lower() == "explain ":
        explain, text = True, text[8:].lstrip()
    try:
        statements = [s for s in sqlglot.parse(text, read="postgres") if s is not None]
    except sqlglot.errors.ParseError as e:
        raise GuardError(f"could not parse the SQL: {e}") from None
    if len(statements) != 1:
        raise GuardError("send exactly one statement")
    tree = statements[0]
    if not isinstance(tree, (exp.Select, exp.Union, exp.Intersect, exp.Except)):
        raise GuardError("only SELECT queries are allowed")
    for node in tree.walk():
        if isinstance(node, (exp.Insert, exp.Update, exp.Delete, exp.Merge, exp.Create, exp.Drop, exp.Alter, exp.Command)):
            raise GuardError("only read-only queries are allowed")
        if isinstance(node, exp.Lock):
            raise GuardError("row locks are not allowed")
    ctes = {c.alias_or_name.lower() for c in tree.find_all(exp.CTE)}
    for table in tree.find_all(exp.Table):
        name = table.name.lower()
        full = f"{table.db.lower()}.{name}" if table.db else name
        if name in ctes and not table.db:
            continue
        if full not in allowed and name not in allowed:
            raise GuardError(f"table {full} is not in this application's allowed tables")
    if not explain and isinstance(tree, exp.Select):
        limit = tree.args.get("limit")
        current = None
        if limit is not None:
            try:
                current = int(limit.expression.name)
            except (AttributeError, ValueError):
                current = None
        if current is None or current > max_rows:
            tree = tree.limit(max_rows)
    out = tree.sql(dialect="postgres")
    return f"EXPLAIN {out}" if explain else out


def _repo_of(args: dict[str, Any]) -> Optional[str]:
    if isinstance(args.get("repo"), str) and "/" in args["repo"]:
        return args["repo"].lower()
    if isinstance(args.get("owner"), str) and isinstance(args.get("repo"), str):
        return f"{args['owner']}/{args['repo']}".lower()
    return None


_QUALIFIER = re.compile(r"(?i)(?<!\S)(repo|org|user|owner):(\S+)")


def scope_search_query(query: str, repos: Iterable[str]) -> str:
    """Limits a GitHub search to `repos`: any repo/org/user qualifier must name an allowed repository;
    without one, a `repo:` qualifier for every allowed repository is added."""
    allowed = sorted({r.lower() for r in repos})
    if not allowed:
        raise GuardError("this application has no repositories to search")
    named = _QUALIFIER.findall(query)
    for kind, value in named:
        if kind.lower() != "repo" or value.lower() not in allowed:
            raise GuardError(f"{kind}:{value} is outside this application's repositories")
    if named:
        return query
    return " ".join([query.strip(), *(f"repo:{r}" for r in allowed)]).strip()


def trim_result(value: Any, max_chars: int, max_rows: int) -> str:
    if isinstance(value, list) and len(value) > max_rows:
        value = value[:max_rows] + [f"... {len(value) - max_rows} more rows not shown"]
    text = value if isinstance(value, str) else json.dumps(value, default=str)
    text = scrub(text)
    if len(text) > max_chars:
        text = text[:max_chars] + f"\n... truncated ({len(text) - max_chars} more characters)"
    return text


class ToolGuard:
    def __init__(self, policy: GuardPolicy, scope: RunScope, budget: RunBudget, audit: Optional[AuditFn] = None):
        self.policy, self.scope, self.budget, self.audit = policy, scope, budget, audit

    def check(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        """Validates (and possibly rewrites) the arguments of a call; raises GuardError when refused."""
        if name not in self.policy.allowed_tools:
            raise GuardError(f"tool {name} is not available to this step")
        repo = _repo_of(args)
        if repo is None and name in self.policy.repo_tools:
            raise GuardError("name the repository (owner and repo) to read from")
        if repo is not None and repo not in self.scope.repos:
            raise GuardError(f"repository {repo} is not one of this application's sources")
        if name in self.policy.repo_query_tools:
            key = "query" if "query" in args else "q"
            if not isinstance(args.get(key), str):
                raise GuardError("the search query is missing")
            args = {**args, key: scope_search_query(args[key], self.scope.repos)}
        if name in self.policy.sql_tools:
            connection = self.policy.sql_tools[name]
            tables = self.scope.databases.get(connection)
            if tables is None:
                raise GuardError(f"database {connection} is not enabled for this application")
            key = "query" if "query" in args else "sql"
            if not isinstance(args.get(key), str):
                raise GuardError("the SQL text is missing")
            args = {**args, key: validate_sql(args[key], tables, self.policy.max_rows)}
        self.budget.charge_tool_call()
        return args

    def wrap(self, tool: BaseTool) -> BaseTool:
        """The same tool (name, description, schema) with every call checked, trimmed, scrubbed and audited."""
        guard = self

        async def run(**args: Any) -> str:
            started = time.perf_counter()
            safe_args = args
            try:
                safe_args = guard.check(tool.name, args)
                raw = await tool.ainvoke(safe_args)
                result = trim_result(raw, guard.policy.max_result_chars, guard.policy.max_rows)
            except GuardError as e:
                result = f"Refused: {e}"
            except BudgetExceeded:
                raise
            except Exception as e:  # the tool itself failed (gateway error, not found…): report it to the model
                result = f"Error: {type(e).__name__}: {scrub(str(e))[:500]}"
            if guard.audit:
                await guard.audit(tool.name, scrub_deep(safe_args), result[:500], (time.perf_counter() - started) * 1000)
            return result

        return StructuredTool.from_function(coroutine=run, name=tool.name, description=tool.description, args_schema=tool.args_schema)

    def wrap_all(self, tools: Iterable[BaseTool]) -> list[BaseTool]:
        return [self.wrap(t) for t in tools if t.name in self.policy.allowed_tools]
