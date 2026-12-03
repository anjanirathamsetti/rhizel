# Rhizel AI layer

Plan and implementation status for the agents that investigate production failures (root cause analysis first) and later propose fixes. Start here; each phase has its own doc with the same layout.

## Purpose

Rhizel already records every call in a request. The AI layer will read that evidence plus the application's code, deploys and history, and answer "why did this fail?" with a cause, a confidence and links, live on the Agents page. Later phases add pull requests, more agents and a performance pass.

Phases 0, 1 and 3 are built (Phase 2 is still pending): the queue, the internal API, the checkpoint store, the coordination seams, a Python worker, a real RCA graph that builds a deterministic evidence pack, reuses earlier findings, reads code through guarded tools and records usage, cost and feedback, and approval-gated pull request proposals (`propose_fix` → `approval_gate` → `open_pr`). It has been run end to end only with scripted model replies; **no real model has been called yet** (no Bifrost virtual key). What existed before Phase 0 (UI, schema, run and source APIs) is in [00-existing-foundation.md](00-existing-foundation.md).

## Key decisions

| Area           | Decision                                                                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Runtime        | Python worker service in `rhizel/ai/`. The TypeScript backend owns schema, migrations, UI and API.                                                                                                     |
| Orchestration  | LangGraph as a library only (no LangGraph Platform, no LangSmith). One graph per agent.                                                                                                                |
| Run state      | `ApiCheckpointSaver` (a LangGraph checkpointer) saves through the backend's internal API. The worker never connects to the database.                                                                   |
| Models         | Claude through the corporate Bifrost LLM gateway, tiers small, mid and large. Prompt caching passes through.                                                                                           |
| Tools          | Approved MCP servers (GitHub, Atlassian, Postgres) through the Bifrost MCP gateway. Rhizel-specific data comes from the internal API (Phase 1). Tools always run in the worker, behind the tool guard. |
| Identity       | One Bifrost virtual key per environment for a generic service user, covering LLM and MCP. Never an individual's key. Rhizel records who triggered manual runs.                                         |
| Queue          | `agent_runs` is the queue, claimed with `FOR UPDATE SKIP LOCKED`, with leases, heartbeats and fencing.                                                                                                 |
| Worker auth    | One shared service token (`RHIZEL_AI_SERVICE_TOKEN`). Unset means the internal API returns 404.                                                                                                        |
| Contract       | Shared JSON example payloads in `rhizel/ai/contract/examples`, tested by both the backend and the worker. Not JSON Schema code generation.                                                             |
| Approval gates | Static breakpoints (`interrupt_before`) plus an `approval` state key, not `interrupt()`. See [Phase 0](phase-0-foundations.md#design-decisions-and-deviations-from-the-plan).                          |
| Database       | AWS RDS Postgres in production (pgvector 0.5+ planned for Phase 2). PGlite for dev, demo and single-machine installs.                                                                                  |
| GitHub         | Access through a GitHub App.                                                                                                                                                                           |
| Cache          | Provider prompt caching, an in-process cache and Postgres tables. Redis is the last phase; Phase 0 added the seams. Redis is never the source of truth, queue, checkpoint store or live fan-out.       |

## Architecture

```
 UI (Next.js)
   |  /api/ai/*  (session auth)        SSE <- NOTIFY rhizel_agent_runs
   v
 Backend (TS, rhizel/backend) ------------------------------------+
   |  owns schema, migrations, API, audit                         |
   |  /api/internal/ai/*  (service token + worker id)             |
   v                                                              |
 Postgres (PGlite or RDS)                                         |
   agent_runs (queue), agent_run_steps, ai_checkpoints,           |
   ai_checkpoint_writes, ai_usage, ai_findings, ai_evidence_cache,|
   ai_feedback, coord_counters, coord_slots, coord_cooldowns      |
   (ai_embeddings: Phase 2)                                       |
                                                                  |
 Python worker(s)  rhizel/ai  <-----------------------------------+
   +-- LangGraph graphs, one per agent (RCA, Phase 1)
   +-- Shared runtime: providers, tool guard, budget, redaction,
   |                   reporter, API checkpointer
   |
   +--> Bifrost LLM gateway --> Claude
   +--> Bifrost MCP gateway --> GitHub, Atlassian, Postgres (read-only)
```

## Phase status

| Phase                       | Doc                                                                        | Status  |
| --------------------------- | -------------------------------------------------------------------------- | ------- |
| 0. Foundations              | [phase-0-foundations.md](phase-0-foundations.md)                           | Done    |
| 1. RCA v1                   | [phase-1-rca-v1.md](phase-1-rca-v1.md)                                     | Done    |
| 2. Depth                    | [phase-2-depth.md](phase-2-depth.md)                                       | Planned |
| 3. Fixes                    | [phase-3-fixes.md](phase-3-fixes.md)                                       | Done    |
| 4. More agents              | [phase-4-more-agents.md](phase-4-more-agents.md)                           | Planned |
| 5. Redis and UI performance | [phase-5-redis-and-ui-performance.md](phase-5-redis-and-ui-performance.md) | Planned |

## Running the worker locally

Setup, settings and commands are in [`rhizel/ai/README.md`](../../rhizel/ai/README.md). In short: start Rhizel with `RHIZEL_AI_SERVICE_TOKEN` set, then run `python -m rhizel_ai` (or `--once`) with the same token. The Python tests need no server.

## Glossary

| Term          | Meaning                                                                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run           | One agent investigation: a row in `agent_runs`. Manual runs record who started them; automatic runs come from a trigger such as a new error group.                                                                 |
| Step          | One row in `agent_run_steps`: a graph node or tool call with input, output and duration. Shown live on the run detail page.                                                                                        |
| Lease         | A worker's time-limited lock on a run (`locked_by`, `lease_until`). Heartbeats extend it; if it expires, another worker may claim the run. Every worker write checks it (fencing).                                 |
| Checkpoint    | A saved snapshot of graph state in `ai_checkpoints`, so a run resumes after a worker crash or an approval pause.                                                                                                   |
| Thread        | LangGraph's name for one checkpoint history. One thread per run: `thread_id` is the run id.                                                                                                                        |
| Finding       | A compact conclusion (cause, confidence, evidence references). The final one is stored in `ai_findings` and reused when the same fingerprint and commit recur. Saved and looked up by the RCA agent since Phase 1. |
| Evidence pack | A fixed, token-budgeted, redacted summary of the failure (trace, error, spans, logs, deploys) built by code with no LLM, then cached. Built in Phase 1 (no deploys yet: Rhizel has no deploy data).                |
| Tool guard    | Worker code on every tool call: per-step allowlist, repository scope, read-only SQL validation, result trimming and scrubbing, audit step. Built in Phase 0, used by the RCA agent since Phase 1.                  |
| Approval gate | A graph node the run cannot pass without a person's decision. The run pauses as `awaiting_approval` ("Needs approval") and resumes with the decision. Used from Phase 3.                                           |
