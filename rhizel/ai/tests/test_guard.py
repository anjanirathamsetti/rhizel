import pytest
from langchain_core.tools import StructuredTool

from rhizel_ai.runtime.budget import BudgetExceeded, RunBudget
from rhizel_ai.runtime.guard import GuardError, GuardPolicy, RunScope, ToolGuard, scope_search_query, trim_result, validate_sql
from rhizel_ai.tools.catalog import (
    classify_write_tools,
    is_forbidden_write_tool,
    is_write_tool,
    search_tools,
    select,
    select_write,
    servers,
    tool_names,
)

TABLES = {"orders", "public.customers"}


@pytest.mark.parametrize(
    "sql,expected",
    [
        ("select id from orders", "SELECT id FROM orders LIMIT 50"),
        ("select id from orders limit 10", "SELECT id FROM orders LIMIT 10"),
        ("select id from orders limit 5000", "SELECT id FROM orders LIMIT 50"),
        ("select * from public.customers c join orders o on o.cid = c.id", None),
        ("with recent as (select * from orders) select count(*) from recent", None),
        ("explain select * from orders", "EXPLAIN SELECT * FROM orders"),
    ],
)
def test_allows_read_only_selects(sql, expected):
    out = validate_sql(sql, TABLES)
    if expected:
        assert out == expected


@pytest.mark.parametrize(
    "sql,message",
    [
        ("delete from orders", "only SELECT"),
        ("update orders set x = 1", "only SELECT"),
        ("select 1; drop table orders", "exactly one"),
        ("select * from secrets", "not in this application's allowed tables"),
        ("select * from orders for update", "locks"),
        ("with x as (delete from orders returning *) select * from x", "read-only"),
        ("select * from (select * from pg_shadow) s", "pg_shadow"),
    ],
)
def test_refuses_writes_and_unknown_tables(sql, message):
    with pytest.raises(GuardError, match=message):
        validate_sql(sql, TABLES)


def test_trims_and_scrubs_results():
    rows = [{"id": i, "token": "Bearer abcdefghijklmnop"} for i in range(80)]
    out = trim_result(rows, max_chars=100_000, max_rows=50)
    assert "30 more rows not shown" in out
    assert "abcdefghijklmnop" not in out
    assert trim_result("x" * 50, max_chars=10, max_rows=50).endswith("(40 more characters)")


async def test_wrapped_tools_are_checked_audited_and_budgeted():
    async def get_file(owner: str, repo: str, path: str) -> str:
        return f"contents of {path} with api_key=supersecretvalue"

    async def query(sql: str) -> list:
        return [{"sql": sql}]

    audit = []

    async def record(tool, args, result, ms):
        audit.append((tool, args, result))

    guard = ToolGuard(
        GuardPolicy(allowed_tools=frozenset({"get_file", "query"}), sql_tools={"query": "orders-db"}),
        RunScope(application="orders-api", repos=frozenset({"acme/orders"}), databases={"orders-db": frozenset({"orders"})}),
        RunBudget(max_tool_calls=2),  # refused calls don't count
        audit=record,
    )
    tools = {t.name: t for t in guard.wrap_all([
        StructuredTool.from_function(coroutine=get_file, name="get_file", description="read a file"),
        StructuredTool.from_function(coroutine=query, name="query", description="run sql"),
        StructuredTool.from_function(coroutine=query, name="drop_everything", description="not allowed"),
    ])}
    assert set(tools) == {"get_file", "query"}

    ok = await tools["get_file"].ainvoke({"owner": "acme", "repo": "orders", "path": "a.py"})
    assert "supersecretvalue" not in ok and "contents of a.py" in ok
    refused = await tools["get_file"].ainvoke({"owner": "evil", "repo": "other", "path": "a.py"})
    assert refused.startswith("Refused: repository evil/other")
    q = await tools["query"].ainvoke({"sql": "select * from orders"})
    assert "LIMIT 50" in q
    assert [a[0] for a in audit] == ["get_file", "get_file", "query"]

    with pytest.raises(BudgetExceeded):
        await tools["query"].ainvoke({"sql": "select 1 from orders"})


# ------------------------------------------------------------------ code search scope



def test_search_queries_are_limited_to_the_applications_repositories():
    repos = ["Acme/Orders", "acme/web"]
    assert scope_search_query("discount.percent", repos) == "discount.percent repo:acme/orders repo:acme/web"
    assert scope_search_query("x repo:acme/orders", repos) == "x repo:acme/orders"
    for bad in ("x repo:evil/secrets", "x org:acme", "x user:someone", "x owner:acme"):
        with pytest.raises(GuardError):
            scope_search_query(bad, repos)
    with pytest.raises(GuardError):
        scope_search_query("x", [])


def test_tool_ids_map_to_gateway_names_with_or_without_a_prefix():
    class T:
        def __init__(self, name):
            self.name = name

    pool = [T("github-get_file_contents"), T("github__search_code"), T("search_code_v2"), T("list_commits"), T("delete_repository")]
    names = tool_names(None)
    got = select(pool, ["read_file", "search_code", "list_commits", "blame"], names)
    assert sorted(got) == ["github-get_file_contents", "github__search_code", "list_commits"]
    assert search_tools(got, names) == frozenset({"github__search_code"})
    custom = tool_names("read_file=fetch_file|cat, blame=git_blame")
    assert custom["read_file"] == ("fetch_file", "cat") and custom["blame"] == ("git_blame",)


def test_a_gateway_exposing_every_server_only_yields_mapped_read_tools():
    class T:
        def __init__(self, name):
            self.name = name

    everything = [
        T("github-get_file_contents"),
        T("github-search_code"),
        T("github-create_pull_request"),
        T("github-push_files"),
        T("github-delete_file"),
        T("gitlab-get_file_contents"),  # same name, another server
        T("postgres-execute_sql"),
        T("atlassian-search"),
        T("get_file_contents_and_delete"),
    ]
    names = tool_names(None)
    assert sorted(select(everything, ["read_file", "search_code", "list_commits", "blame"], names)) == [
        "github-get_file_contents",
        "github-search_code",
    ]
    # a mapping that points at a write tool is refused, whatever the settings say
    assert select(everything, ["read_file"], tool_names("read_file=create_pull_request|push_files")) == {}
    # other servers only when configured
    assert sorted(select(everything, ["read_file"], names, servers("github,gitlab"))) == ["github-get_file_contents", "gitlab-get_file_contents"]
    assert servers(None) == ("github",)
    assert is_write_tool("github-merge_pull_request") and not is_write_tool("github-get_file_contents")


async def test_code_tools_must_name_an_allowed_repository():
    async def read(**kw):
        return "content"

    tool = StructuredTool.from_function(coroutine=read, name="github-get_file_contents", description="read")
    guard = ToolGuard(
        GuardPolicy(allowed_tools=frozenset({tool.name}), repo_tools=frozenset({tool.name})),
        RunScope(repos=frozenset({"acme/orders"})),
        RunBudget(),
    )
    with pytest.raises(GuardError, match="name the repository"):
        guard.check(tool.name, {"path": "src/a.ts"})
    with pytest.raises(GuardError, match="not one of this application's sources"):
        guard.check(tool.name, {"owner": "acme", "repo": "billing", "path": "a"})
    assert guard.check(tool.name, {"owner": "Acme", "repo": "Orders", "path": "a"})["path"] == "a"


async def test_a_failing_tool_is_reported_to_the_model_not_raised():
    async def boom(owner: str, repo: str, path: str):
        raise RuntimeError("gateway 502 token=abc123secretvalue")

    tool = StructuredTool.from_function(coroutine=boom, name="github-get_file_contents", description="read")
    audited = []

    async def audit(*a):
        audited.append(a)

    guard = ToolGuard(GuardPolicy(allowed_tools=frozenset({tool.name})), RunScope(repos=frozenset({"acme/orders"})), RunBudget(), audit)
    out = await guard.wrap(tool).ainvoke({"owner": "acme", "repo": "orders", "path": "a"})
    assert out.startswith("Error: RuntimeError: gateway 502")
    assert len(audited) == 1


def test_write_allowlist_is_separate_from_read_catalog_and_refuses_destructive_tools():
    class T:
        def __init__(self, name):
            self.name = name

    gateway = [
        T("github-get_file_contents"),
        T("github-search_code"),
        T("github-create_branch"),
        T("github-create_or_update_file"),
        T("github-push_files"),
        T("github-create_pull_request"),
        T("github-merge_pull_request"),
        T("github-delete_file"),
        T("gitlab-create_pull_request"),
    ]
    names = tool_names(None)
    all_enabled = ["read_file", "search_code", "open_pull_request"]

    # read selection never yields write tools, even when open_pull_request is enabled
    assert sorted(select(gateway, all_enabled, names)) == ["github-get_file_contents", "github-search_code"]

    # write selection only yields mapped PR tools on RHIZEL_MCP_CODE_SERVERS
    writes = select_write(gateway, all_enabled, names)
    assert sorted(writes) == [
        "github-create_branch",
        "github-create_or_update_file",
        "github-create_pull_request",
        "github-push_files",
    ]
    branches, files, prs = classify_write_tools(writes)
    assert branches == frozenset({"github-create_branch"})
    assert files == frozenset({"github-create_or_update_file", "github-push_files"})
    assert prs == frozenset({"github-create_pull_request"})

    # misconfigured mapping to merge or delete is still refused
    bad_names = tool_names("open_pull_request=merge_pull_request|delete_file|create_pull_request")
    assert sorted(select_write(gateway, ["open_pull_request"], bad_names)) == ["github-create_pull_request"]
    assert is_forbidden_write_tool("github-merge_pull_request")
    assert is_forbidden_write_tool("github-delete_file")


async def test_pr_guard_enforces_allowed_repo_branches_paths_and_blocks_merge_or_delete():
    async def ok(**kw):
        return {"ok": True, "token": "Bearer supersecrettokenvalue"}

    tools = [
        StructuredTool.from_function(coroutine=ok, name="github-create_branch", description="branch"),
        StructuredTool.from_function(coroutine=ok, name="github-create_or_update_file", description="commit"),
        StructuredTool.from_function(coroutine=ok, name="github-create_pull_request", description="pr"),
        StructuredTool.from_function(coroutine=ok, name="github-merge_pull_request", description="merge"),
        StructuredTool.from_function(coroutine=ok, name="github-delete_file", description="delete"),
    ]

    # Pre-approval / read-only guard refuses write tools even if accidentally listed in allowed_tools
    read_guard = ToolGuard(
        GuardPolicy(allowed_tools=frozenset({"github-create_pull_request"})),
        RunScope(repos=frozenset({"acme/orders"}), pr_repos={"acme/orders": "main"}),
        RunBudget(),
    )
    with pytest.raises(GuardError, match="write tool"):
        read_guard.check("github-create_pull_request", {"owner": "acme", "repo": "orders", "head": "fix", "base": "main"})

    audited = []

    async def record_audit(name, args, out, ms):
        audited.append((name, args, out))

    pr_guard = ToolGuard(
        GuardPolicy(
            allowed_tools=frozenset(t.name for t in tools),
            branch_create_tools=frozenset({"github-create_branch"}),
            file_write_tools=frozenset({"github-create_or_update_file"}),
            pr_open_tools=frozenset({"github-create_pull_request"}),
        ),
        RunScope(
            application="orders-api",
            repos=frozenset({"acme/orders", "acme/orders-readonly"}),
            pr_repos={"acme/orders": "main"},
            allowed_head_branch="rhizel/fix-1234abcd",
            allowed_write_paths=frozenset({"src/discount.ts"}),
        ),
        RunBudget(),
        audit=record_audit,
    )

    # merge and delete are always refused (and excluded from wrap_all)
    assert "github-merge_pull_request" not in {t.name for t in pr_guard.wrap_all(tools)}
    assert "github-delete_file" not in {t.name for t in pr_guard.wrap_all(tools)}
    with pytest.raises(GuardError, match="forbidden write"):
        pr_guard.check("github-merge_pull_request", {"owner": "acme", "repo": "orders", "pull_number": 1})
    with pytest.raises(GuardError, match="forbidden write"):
        pr_guard.check("github-delete_file", {"owner": "acme", "repo": "orders", "path": "src/discount.ts", "branch": "rhizel/fix-1234abcd"})

    # repo of another application -> refused
    with pytest.raises(GuardError, match="not one of this application's sources"):
        pr_guard.check(
            "github-create_branch",
            {"owner": "acme", "repo": "billing", "branch": "rhizel/fix-1234abcd", "from_branch": "main"},
        )

    # repo of this application without allowPullRequests -> refused
    with pytest.raises(GuardError, match="pull requests are not allowed"):
        pr_guard.check(
            "github-create_branch",
            {"owner": "acme", "repo": "orders-readonly", "branch": "rhizel/fix-1234abcd", "from_branch": "main"},
        )

    # branching from non-base branch or overwriting base branch -> refused
    with pytest.raises(GuardError, match="configured base branch main"):
        pr_guard.check(
            "github-create_branch",
            {"owner": "acme", "repo": "orders", "branch": "rhizel/fix-1234abcd", "from_branch": "develop"},
        )
    with pytest.raises(GuardError, match="base branch main"):
        pr_guard.check("github-create_branch", {"owner": "acme", "repo": "orders", "branch": "main", "from_branch": "main"})

    # pushing directly to base branch, wrong fix branch, unapproved file or force-push -> refused
    with pytest.raises(GuardError, match="pushing directly to base branch main"):
        pr_guard.check(
            "github-create_or_update_file",
            {"owner": "acme", "repo": "orders", "branch": "main", "path": "src/discount.ts", "content": "x"},
        )
    with pytest.raises(GuardError, match="not in the approved fix proposal"):
        pr_guard.check(
            "github-create_or_update_file",
            {"owner": "acme", "repo": "orders", "branch": "rhizel/fix-1234abcd", "path": "src/other.ts", "content": "x"},
        )
    with pytest.raises(GuardError, match="force-push"):
        pr_guard.check(
            "github-create_or_update_file",
            {"owner": "acme", "repo": "orders", "branch": "rhizel/fix-1234abcd", "path": "src/discount.ts", "force": True},
        )

    # PR targeting wrong base or wrong head -> refused
    with pytest.raises(GuardError, match="base branch must be main"):
        pr_guard.check(
            "github-create_pull_request",
            {"owner": "acme", "repo": "orders", "head": "rhizel/fix-1234abcd", "base": "develop"},
        )
    with pytest.raises(GuardError, match="separate fix branch"):
        pr_guard.check("github-create_pull_request", {"owner": "acme", "repo": "orders", "head": "main", "base": "main"})

    # valid branch + commit + PR calls pass, scrub secrets and record audit steps
    wrapped = {t.name: t for t in pr_guard.wrap_all(tools)}
    out = await wrapped["github-create_branch"].ainvoke(
        {"owner": "acme", "repo": "orders", "branch": "rhizel/fix-1234abcd", "from_branch": "main"}
    )
    assert "supersecrettokenvalue" not in out
    await wrapped["github-create_or_update_file"].ainvoke(
        {"owner": "acme", "repo": "orders", "branch": "rhizel/fix-1234abcd", "path": "src/discount.ts", "content": "ok"}
    )
    await wrapped["github-create_pull_request"].ainvoke(
        {"owner": "acme", "repo": "orders", "head": "rhizel/fix-1234abcd", "base": "main", "title": "fix"}
    )
    assert [a[0] for a in audited] == ["github-create_branch", "github-create_or_update_file", "github-create_pull_request"]
