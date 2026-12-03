"""The eval harness: every seed case runs through the real graph (scripted models) and grading catches wrong answers."""

import copy

from rhizel_ai.evals.__main__ import main
from rhizel_ai.evals.harness import grade, load_cases, run_case, summarize


async def test_every_seed_case_passes_with_its_scripted_answers():
    cases = load_cases()
    assert len(cases) >= 6
    results = [await run_case(c) for c in cases]
    assert [r.id for r in results if not r.passed] == []
    s = summarize(results)
    assert s["accuracy"] == 1.0 and s["failed_runs"] == 0
    assert 0 < s["cache_hit_rate"] < 1
    # the obvious client error stops after triage: one model call, no code read
    email = next(r for r in results if r.id == "users-invalid-email-400")
    assert email.model_calls == 1 and email.tool_calls == 0
    # the PR-proposal case pauses at awaiting_approval, gets approved, and opens a PR via fake write tools
    pr_case = next(r for r in results if r.id == "inventory-off-by-one-pr")
    assert pr_case.outcome == "pr-opened" and pr_case.checks.get("proposal") is True
    assert any(t.startswith("pr acme/inventory:") for t in pr_case.tools_used)


async def test_a_wrong_conclusion_fails_grading():
    case = copy.deepcopy(next(c for c in load_cases() if c.id == "orders-null-discount"))
    wrong = case.scripted["mid"][-1]["tool_calls"][0]["args"]
    wrong.update(category="infrastructure", root_cause="The database was slow.", files=[{"path": "src/db.ts", "line": 1}], fix="Add an index.")
    result = await run_case(case)
    assert not result.passed
    assert result.checks == {"category": False, "cause": False, "files": False, "outcome": True}


def test_grading_rules():
    case = next(c for c in load_cases() if c.id == "shipping-ups-html-maintenance")
    good = {"category": "downstream", "root_cause": "UPS sent an HTML 503 page", "files": [{"path": "src/carriers/ups-client.ts"}]}
    assert all(grade(case, good, "").values())
    assert grade(case, {**good, "root_cause": "UPS was down"}, "")["cause"] is False


def test_cli_exit_codes(capsys):
    assert main(["--only", "users-invalid"]) == 0
    assert "accuracy: 1.0" in capsys.readouterr().out
    assert main(["--only", "no-such-case"]) == 2
