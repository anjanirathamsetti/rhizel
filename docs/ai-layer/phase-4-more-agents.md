# Phase 4: More agents

## Status

Planned. Depends on [Phase 1](phase-1-rca-v1.md); can run in parallel with Phases 2 and 3. Back to [README](README.md).

## Goal

Reuse the Phase 0 runtime for other jobs: each new agent is a graph with its own prompts and tool allowlist.

## Scope

- Slowdown analysis: why a route or span got slower.
- Anomaly detection over traces and errors.
- Digests: scheduled summaries (builds on the existing daily digest).
- Register each through `agents/registry.py`, extend `AgentId` and the backend `AGENTS` list, and give each its own `graph_version`.
- Agent settings pages like the existing RCA one, and filters on the Agents page.
- Per-agent concurrency in `RHIZEL_WORKER_AGENTS`.

## Builds on

| Phase 0 piece | Path |
|---|---|
| Agent registry and spec | `rhizel/ai/rhizel_ai/agents/registry.py`, `agents/base.py` |
| Worker serves a list of agents | `rhizel/ai/rhizel_ai/config.py` (`RHIZEL_WORKER_AGENTS`), `worker.py` |
| Claim filters by agent | `claimJob` in `rhizel/backend/src/repositories/ai-worker-repository.ts` |
| Allowed agent ids | `AGENTS` in `rhizel/backend/src/repositories/agent-run-repository.ts`, `AgentId` in `packages/shared/src/api-types.ts` |
| Guard, budget, reporter, usage | `rhizel/ai/rhizel_ai/runtime/` |
| Rhizel data tools from Phase 1 | `rhizel/ai/rhizel_ai/tools/rhizel.py` |
| Agent settings UI to copy | `rhizel/frontend/src/features/ai/agent-page.tsx` |

## Done when

- Each new agent runs end to end from a trigger or a manual run, with live steps, usage and a result on the Agents page.
- Adding an agent needs no change to the worker loop, queue or checkpointer.
- Each agent has its own allowlist test and an eval or smoke set.

## Open questions

- Which of the three agents comes first?
- Do digests run as agent runs (visible on the Agents page) or stay separate jobs?
- What triggers anomaly detection: a schedule or ingest events?
- Should agents get separate virtual keys or share the environment's?
