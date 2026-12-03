"""The tool guard: every tool call an agent makes passes through here.

Bifrost exposes every tool of every approved MCP server to the virtual key (writes included); the guard
is the barrier that enforces what only Rhizel knows: which tools each node may use, which application's
repositories and databases a run may touch, which repositories allow pull requests and on what branches,
read-only SQL, result size limits, secret scrubbing, and an audit step per call. Tools always run in the
worker so these checks can't be skipped.
"""

from __future__ import annotations

import json
import re
import time
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from typing import Any, Optional

import sqlglot
from langchain_core.tools import BaseTool, StructuredTool
from sqlglot import exp

from ..tools.catalog import is_forbidden_write_tool, is_write_tool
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
    #: repositories with `allowPullRequests: true`, mapping lower-case "owner/name" -> configured base branch
    pr_repos: dict[str, str] = field(default_factory=dict)
    #: when set, PR write calls may only create/push/open from this exact head branch
    allowed_head_branch: Optional[str] = None
    #: when non-empty, file commits may only touch these exact relative paths
    allowed_write_paths: frozenset[str] = frozenset()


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
    #: explicit PR write tool roles (only populated inside `open_pr` after human approval)
    branch_create_tools: frozenset[str] = frozenset()
    file_write_tools: frozenset[str] = frozenset()
    pr_open_tools: frozenset[str] = frozenset()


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


def _valid_rel_path(path: Any) -> bool:
    if not isinstance(path, str) or not path.strip():
        return False
    if path.startswith("/") or "\\" in path:
        return False
    return ".." not in path.split("/")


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

    def _check_pr_write(self, name: str, args: dict[str, Any], repo: Optional[str]) -> None:
        if args.get("force") is True or args.get("force_push") is True:
            raise GuardError("force-push is never allowed")
        if repo is None:
            raise GuardError("name the repository (owner and repo) for this pull request step")
        if repo not in self.scope.repos:
            raise GuardError(f"repository {repo} is not one of this application's sources")
        base_branch = self.scope.pr_repos.get(repo)
        if not base_branch:
            raise GuardError(f"pull requests are not allowed on repository {repo}")

        if name in self.policy.branch_create_tools:
            branch = args.get("branch")
            if not isinstance(branch, str) or not branch.strip():
                raise GuardError("target branch name is required")
            if branch == base_branch:
                raise GuardError(f"cannot create or overwrite base branch {base_branch}")
            if self.scope.allowed_head_branch and branch != self.scope.allowed_head_branch:
                raise GuardError(f"branch must be {self.scope.allowed_head_branch}")
            from_branch = args.get("from_branch")
            if from_branch != base_branch:
                raise GuardError(f"branch must be created from configured base branch {base_branch}")
            return

        if name in self.policy.file_write_tools:
            branch = args.get("branch")
            if not isinstance(branch, str) or not branch.strip():
                raise GuardError("target branch is required when committing files")
            if branch == base_branch:
                raise GuardError(f"pushing directly to base branch {base_branch} is forbidden")
            if self.scope.allowed_head_branch and branch != self.scope.allowed_head_branch:
                raise GuardError(f"commits are only allowed on branch {self.scope.allowed_head_branch}")
            if "files" in args:
                files = args.get("files")
                if not isinstance(files, list) or not files:
                    raise GuardError("files must be a non-empty list")
                paths = [f.get("path") if isinstance(f, dict) else None for f in files]
            else:
                paths = [args.get("path")]
            for path in paths:
                if not _valid_rel_path(path):
                    raise GuardError("a valid relative file path is required")
                if self.scope.allowed_write_paths and path not in self.scope.allowed_write_paths:
                    raise GuardError(f"file {path} is not in the approved fix proposal")
            return

        if name in self.policy.pr_open_tools:
            base = args.get("base")
            head = args.get("head")
            if base != base_branch:
                raise GuardError(f"pull request base branch must be {base_branch}")
            if not isinstance(head, str) or not head.strip() or head == base_branch:
                raise GuardError("pull request head branch must be a separate fix branch")
            if self.scope.allowed_head_branch and head != self.scope.allowed_head_branch:
                raise GuardError(f"pull request head branch must be {self.scope.allowed_head_branch}")

    def check(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        """Validates (and possibly rewrites) the arguments of a call; raises GuardError when refused."""
        if is_forbidden_write_tool(name):
            raise GuardError(f"tool {name} performs a forbidden write operation")
        if name not in self.policy.allowed_tools:
            raise GuardError(f"tool {name} is not available to this step")
        pr_write_tools = self.policy.branch_create_tools | self.policy.file_write_tools | self.policy.pr_open_tools
        if is_write_tool(name) and name not in pr_write_tools:
            raise GuardError(f"write tool {name} is not allowed in this step")

        repo = _repo_of(args)
        if name in pr_write_tools:
            self._check_pr_write(name, args, repo)
        else:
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
        return [self.wrap(t) for t in tools if t.name in self.policy.allowed_tools and not is_forbidden_write_tool(t.name)]
