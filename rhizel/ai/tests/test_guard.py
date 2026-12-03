import pytest
from langchain_core.tools import StructuredTool

from rhizel_ai.runtime.budget import BudgetExceeded, RunBudget
from rhizel_ai.runtime.guard import GuardError, GuardPolicy, RunScope, ToolGuard, scope_search_query, trim_result, validate_sql
from rhizel_ai.tools.catalog import is_write_tool, search_tools, select, servers, tool_names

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
