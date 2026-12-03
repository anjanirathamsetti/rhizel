# Phase 2: Depth

## Status

Planned. Depends on [Phase 1](phase-1-rca-v1.md). Back to [README](README.md).

## Goal

Raise accuracy on hard failures with parallel subagents and data checks, without raising average cost per run.

## Scope

- Parallel subagents with LangGraph `Send` (code, changes, dependency, history). Each has its own tool allowlist, call cap and timeout, and returns a compact finding of about 300 tokens or less.
- A `data_check` loop on the Postgres MCP that confirms or rejects hypotheses, at most 2 loops.
- A Database source kind on the Sources page (Bifrost MCP connection, allowed tables, blocked columns), off by default.
- Atlassian MCP runbooks.
- Similar incidents with pgvector: add `ai_embeddings` with an HNSW index (needs pgvector above 0.5 on RDS).
- Escalate to the large model on low confidence or high severity.
- Per-app daily token limits, run slots and per-fingerprint cooldowns through the Phase 0 seams.

## Builds on

| Earlier piece | Path |
|---|---|
| SQL validation, allowed tables, repository scope | `rhizel/ai/rhizel_ai/runtime/guard.py` (`validate_sql`, `RunScope`). Blocked columns and `UNION` limits still need adding. |
| Model tiers and calls | `rhizel/ai/rhizel_ai/runtime/providers.py` (`large` tier), `runtime/llm.py` (`Llm.chat`/`structured`, usage and cost per node) |
| Rhizel tools, tool-name catalog, RCA graph to extend | `rhizel/ai/rhizel_ai/tools/rhizel.py`, `tools/catalog.py`, `agents/rca/graph.py` |
| Eval set and runner (baseline to beat) | `rhizel/ai/evals/`, `rhizel/ai/rhizel_ai/evals/` (see [Phase 1](phase-1-rca-v1.md#evals)) |
| Per-run budget | `rhizel/ai/rhizel_ai/runtime/budget.py` (tokens are charged by `runtime/llm.py` since Phase 1) |
| Counters, slots, cooldowns | `rhizel/backend/src/services/cache/index.ts`, `repositories/coordination-repository.ts` |
| Checkpoints for parallel branches | `rhizel/ai/rhizel_ai/runtime/checkpointer.py` |
| Sources model and editor | `rhizel/backend/src/repositories/source-repository.ts`, `rhizel/frontend/src/features/ai/sources-page.tsx` (see [00-existing-foundation.md](00-existing-foundation.md)) |
| Migration pattern | `rhizel/backend/src/db/migrations.ts` (new migration for `ai_embeddings`) |

## Done when

- On the Phase 1 eval set, accuracy beats Phase 1 at the same or lower average cost.
- A hypothesis is confirmed or rejected by a guarded read-only query, and the query appears as a step.
- Daily token limits stop runs for an app that is over budget, and slots stop an error storm from starting unbounded runs.
- The Database source is off until an admin enables it.

## Open questions

- Which Postgres MCP server is approved, and does it have a read-only mode?
- Can Bifrost filter tools per virtual key?
- What are sensible default daily token limits per app?
- Is pgvector above 0.5 enabled on the production RDS instance?
