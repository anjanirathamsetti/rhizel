# Phase 0: Foundations

## Status

**Done** on 2026-12-02. Not committed yet: everything is in the working tree of branch `feat/ai-settings-rca-redaction`. Back to [README](README.md).

## Goal

Build everything an agent needs except the agent itself: a durable job queue, a service-to-service API, a checkpoint store, usage and finding tables, cache and coordination seams, and a Python worker that claims runs, executes a LangGraph graph with crash resume and approval pauses, and reports live steps. The RCA graph is a stub with no model calls, so the whole pipeline can be proven before any model cost or prompt work.

## What was built

### Backend (`rhizel/backend/src`)

| Item | Files | What it does and why |
|---|---|---|
| Migration 9 | `db/migrations.ts` | Adds queue columns to `agent_runs`, allows `awaiting_approval`, adds claim and lease indexes, and creates the AI and coordination tables. See [Data model](#data-model). `ai_embeddings` and pgvector are not added; they wait for Phase 2. |
| Queue repository | `repositories/ai-worker-repository.ts` | `claimJob` picks the highest priority, oldest queued run with `FOR UPDATE SKIP LOCKED`, also takes `running` runs whose lease expired, skips runs at max attempts and never claims demo runs. Also `heartbeat`, `holdsLease`, `completeRun`, `failRun`, `awaitApproval`, `resumeRun`, `failAbandonedRuns`. Every write checks the caller holds the lease (fencing), so a worker that lost a run cannot overwrite the new owner. |
| Steps and usage | same file | `addWorkerStep` and `recordUsage` (both lease-checked), `usageForRun` totals. Steps reuse `addRunStep`, so the live Agents page works unchanged. |
| Checkpoint storage | same file | `getCheckpoint`, `listCheckpoints`, `putCheckpoint`, `putCheckpointWrites`, `deleteThread`. Regular writes (`idx >= 0`) keep the first value; special writes (`idx < 0`: errors, interrupts, resumes) replace earlier ones. Writes are read back ordered by `task_path, task_id, idx`, as LangGraph expects. Blobs travel as base64 (8 MB cap). |
| Retention | same file (`pruneAiData`) | Deletes checkpoints of runs finished more than N days ago, plus expired findings and evidence packs. |
| Demo runs | `repositories/ai-seed-repository.ts` | Seeded demo runs get `locked_by = 'demo-seed'`, so a worker never picks them up and the abandoned-run check ignores them. |
| Coordination | `repositories/coordination-repository.ts` | Postgres counters (windowed), slots (one advisory transaction lock per key so two replicas cannot take the last slot) and cooldowns, plus `pruneCoordination`. |
| Cache seams | `services/cache/index.ts`, `memory-cache.ts` | Interfaces `Cache`, `Counter`, `Slots`, `Cooldown`, `Coordination`. `getCoordination()` returns memory cache plus Postgres coordination; Redis will slot in here. `cacheKey()` builds `rhizel:{namespace}:{app}:{kind}:{hash}` and folds the permission scope into the hash. Per-app version keys (`appVersion`, `bumpAppVersion`), `cached()` read-through with single-flight and hit/miss stats. `MemoryCache` is LRU with TTL and stores JSON copies, so callers behave as they would with a networked cache. |
| Service auth | `auth/service-token.ts` | `withServiceToken` returns 404 when `RHIZEL_AI_SERVICE_TOKEN` is unset, checks the bearer token in constant time (SHA-256 digests with `timingSafeEqual`) and requires an `X-Rhizel-Worker` header naming the worker. |
| Internal API | `http/internal/ai/*` | Handlers for claim (long poll), run read, heartbeat, complete, fail, await-approval, steps, usage and checkpoints. See [Internal API reference](#internal-api-reference). |
| Settings | `env.ts` | `ai.serviceToken`, `ai.leaseSeconds` (60), `ai.maxAttempts` (3), `ai.checkpointRetentionDays` (7), `cache.namespace`, `cache.maxEntries`. |
| Maintenance | `services/maintenance.ts` | The existing minute loop now also runs `failAbandonedRuns`, `pruneAiData` and `pruneCoordination`. |

### Worker (`rhizel/ai`)

Python 3.10 or newer. Dependencies are pinned to minor versions in `pyproject.toml` (langgraph 1.2.x, langgraph-checkpoint 4.3.x, langchain-core and langchain-anthropic 1.7.x, langchain-mcp-adapters 0.3.x, pydantic 2, httpx, sqlglot) plus the local `rhizel-python-tracer` for secret scrubbing.

| Item | Files | What it does and why |
|---|---|---|
| Settings | `rhizel_ai/config.py` | Reads all settings from the environment; `repr` hides secrets. |
| Wire models and client | `rhizel_ai/contract.py`, `client.py` | Pydantic models (camelCase on the wire, unknown fields rejected). `InternalApi` retries transport errors and 5xx twice with backoff and turns a 409 into `LeaseLost`. |
| Checkpointer | `runtime/checkpointer.py` | `ApiCheckpointSaver`, an async-only `BaseCheckpointSaver` that saves through the internal API. It stores the whole serialized checkpoint plus metadata (not LangGraph's per-channel blobs) and uses string channel versions like `InMemorySaver`. Sync methods raise `NotImplementedError`. |
| Model access | `runtime/providers.py` | `chat_model(settings, tier)` builds `ChatAnthropic` against Bifrost with the virtual key. `cached_system()` marks a system prompt for prompt caching. `usage_entry()` reads cache read and creation tokens from a reply. Not called by the stub graph. |
| Tool guard | `runtime/guard.py` | `ToolGuard` enforces a per-step tool allowlist and the run's repository scope, validates SQL with sqlglot (`validate_sql`: one SELECT or EXPLAIN, allowed tables only, CTE aware, no writes or locks, `LIMIT` capped at 50), trims and scrubs results, and sends an audit callback per call. `wrap()` returns a tool with the same name, description and schema. |
| Budget | `runtime/budget.py` | `RunBudget` caps tokens (200,000) and tool calls (40) per run. The guard charges tool calls; nothing charges tokens yet. |
| Redaction | `runtime/redact.py` | `scrub` and `scrub_deep` reuse the SDK's `scrub_secrets`, so the worker and SDKs mask the same patterns. |
| Reporter | `runtime/reporter.py` | Turns node outputs and tool calls into run steps (scrubbed) and posts usage. |
| Tools | `tools/mcp.py`, `tools/rhizel.py` | `load_tools` connects to the Bifrost MCP gateway over streamable HTTP and loads only allowlisted tools; the key header name is configurable (`BIFROST_VK_HEADER`). `tools/rhizel.py` is a placeholder for the Phase 1 data tools. |
| Agent plumbing | `agents/base.py`, `agents/registry.py` | `AgentSpec`, `AgentContext`, and the approval convention (`APPROVAL_KEY = "approval"`, `APPROVAL_PROMPT_KEY = "approval_prompt"`). A new agent is a graph module plus one line in the registry. |
| RCA stub graph | `agents/rca/graph.py` | `load_context -> triage -> finalize`, no model calls, `GRAPH_VERSION = "rca-0.0.1-stub"`. Completes with outcome `no-cause` and a summary saying it is a Phase 0 wiring check. |
| Worker loop | `rhizel_ai/worker.py` | Claim loop with concurrency and graceful stop; a heartbeat task that cancels the run on `LeaseLost`; fresh start, crash resume or approval resume; graph-version check; pause when the graph stops before a gate; failures reported with a retryable flag (transport errors, 5xx and 429 retry). |
| Entry point and docs | `rhizel_ai/__main__.py`, `rhizel/ai/README.md` | `python -m rhizel_ai [--once]`, with httpx request logging quieted. |

### Contract (`rhizel/ai/contract`)

`examples/*.json` (nine payloads) plus a README. Both sides test against the same files: backend `test/ai-worker.test.ts` validates the request examples and checks that real responses only use fields present in the response examples; worker `tests/test_contract.py` parses every example into Pydantic models that forbid unknown fields.

### UI

| Item | Files | What it does and why |
|---|---|---|
| `AgentRunStatus` | `packages/shared/src/api-types.ts` | Now includes `awaiting_approval`. |
| Status label | `rhizel/frontend/src/features/ai/components/run-meta.tsx` | Shows "Needs approval" with an amber badge. |
| Run detail | `rhizel/frontend/src/features/ai/run-detail-page.tsx` | A paused run shows "This investigation is paused until someone approves its next step." |
| Next adapters | `rhizel/frontend/src/app/api/internal/ai/**/route.ts` | One-line re-exports of the backend handlers, like the other API routes. |
| Proxy | `rhizel/frontend/src/proxy.ts` | `/api/internal/` skips the session-cookie gate; each handler checks the token itself. |

### CI and docs

- `.github/workflows/ci.yml`: new `ai-worker` job (Python 3.10 and 3.13, `pip install` the SDK and worker, `pytest`) with its own paths filter (`rhizel/ai/**`, `sdks/python-tracer/**`, the workflow file).
- `docs/deployment.md` env table and `rhizel/frontend/.env.example`: the new settings.
- `rhizel/backend/vitest.config.ts` sets a fake service token so the internal API is on in tests.

## Data model

Migration 9, `AI worker queue, checkpoints, usage, findings and coordination`.

| Table or column | Details |
|---|---|
| `agent_runs.priority` | integer, default 0; higher is claimed first |
| `agent_runs.attempts` | claims so far; reset to 0 by `resumeRun` |
| `agent_runs.locked_by`, `lease_until` | the lease; `locked_by = 'demo-seed'` marks demo runs |
| `agent_runs.idempotency_key` | unique partial index (non-null keys only). Column and index exist; nothing sets it yet |
| `agent_runs.graph_version` | written on completion, returned on claim; the worker's restart check uses checkpoint metadata instead |
| `agent_runs.resume_payload` | jsonb decision handed to the graph on resume; cleared on completion |
| `agent_runs_status_check` | now also allows `awaiting_approval` |
| Indexes | `agent_runs_claim_idx` (priority desc, created_at, where queued), `agent_runs_lease_idx` (where running) |
| `ai_checkpoints` | PK `(thread_id, checkpoint_ns, checkpoint_id)`; `thread_id` references `agent_runs` and cascades; `parent_checkpoint_id`, `type`, `checkpoint` bytea, `metadata` jsonb |
| `ai_checkpoint_writes` | PK `(thread_id, checkpoint_ns, checkpoint_id, task_id, idx)`; cascades with the run; `channel`, `type`, `value` bytea, `task_path` |
| `ai_usage` | per model call: `run_id` (cascade), `node`, `provider`, `model`, input, output, cache read and cache write tokens, `latency_ms`, `cost_usd` |
| `ai_findings` | reusable conclusions; unique on `(agent, application, fingerprint, commit_sha, graph_version, prompt_version)`; `cause` jsonb, `confidence`, `expires_at` |
| `ai_evidence_cache` | `key` PK, `application`, `pack` jsonb, `tokens`, `expires_at` |
| `ai_feedback` | `run_id` (cascade), `user_id` (set null on delete), `user_name`, `helpful`, `corrected_cause` |
| `coord_counters`, `coord_slots`, `coord_cooldowns` | Postgres backing for the `Counter`, `Slots` and `Cooldown` seams, each with an expiry |

## Internal API reference

Base path `/api/internal/ai`. All routes need `Authorization: Bearer <service token>` and `X-Rhizel-Worker: <id>`. Common answers: 404 when the token is not configured, 401 for a wrong token, 400 for a missing or malformed worker id or body. A 409 means the worker no longer holds the run and must stop.

| Endpoint | Method | Purpose | Status codes |
|---|---|---|---|
| `/jobs/claim` | POST | Claim the next run for `agents`; `waitSeconds` (0 to 25) long-polls, woken by NOTIFY and re-checking every 3s | 200 `{ job }`, 204 nothing to do, 400 |
| `/runs/{id}` | GET | The run with its steps (no lease check) | 200, 404 |
| `/runs/{id}/heartbeat` | POST | Extend the lease | 200 `{ leaseUntil }`, 409 |
| `/runs/{id}/steps` | POST | Append a step | 200, 400, 409 |
| `/runs/{id}/usage` | POST | Record 1 to 100 model usage entries | 200, 400, 409 |
| `/runs/{id}/complete` | POST | Finish the run with outcome, summary, confidence, `prUrl`, `graphVersion` | 200, 400, 409 |
| `/runs/{id}/fail` | POST | Record a failure; `retryable` re-queues until attempts run out | 200 `{ status }` (`queued` or `failed`), 400, 409 |
| `/runs/{id}/await-approval` | POST | Pause the run for a person's decision and release the lease | 200, 400, 409 |
| `/checkpoints/{thread}` | GET | Latest checkpoint (`?ns=`) or a specific one (`?id=`), with pending writes | 200, 404 no checkpoint, 409 |
| `/checkpoints/{thread}` | PUT | Save a checkpoint | 200, 400, 409 |
| `/checkpoints/{thread}` | DELETE | Drop all checkpoints of the thread | 200, 409 |
| `/checkpoints/{thread}/writes` | POST | Save writes against a checkpoint | 200, 400, 409 |
| `/checkpoints/{thread}/list` | GET | Checkpoints newest first (`?ns=&before=&limit=`, limit capped at 200) | 200, 409 |

## How a run flows end to end

1. A person starts a manual run (`POST /api/ai/runs`) or, later, a trigger creates one. The row is `queued`, and a NOTIFY on `rhizel_agent_runs` is sent.
2. A worker long-polls `POST /jobs/claim`. The backend sets the run to `running`, stamps `locked_by`, `lease_until` and `attempts + 1`, and returns the job.
3. The worker builds the agent's graph with `ApiCheckpointSaver` and looks for a checkpoint. None means a fresh start from `initial_state`. One written by another `graph_version` is deleted and the run starts over. One from the same version means a crashed worker, so it continues from there. A job with `resume` set after a pause writes the decision into state first.
4. A heartbeat task extends the lease every 15 seconds (default). A 409 cancels the run.
5. Each finished node becomes a step (`POST /steps`), shown live on the Agents page. Each graph step saves a checkpoint and its writes through the API.
6. If the graph stops before a gate, the worker posts `await-approval` with the prompt. The run shows "Needs approval" and the lease is released. `resumeRun()` queues it again with the decision and any worker can pick it up.
7. Otherwise the worker posts `complete` with the result and `graphVersion`.
8. On an error the worker posts `fail` with `retryable` set for transport errors, 5xx and 429. The run goes back to `queued` until `attempts` reaches 3, then `failed`.
9. If a worker dies silently, its lease expires and another worker reclaims the run. After the last attempt the minute loop marks it `failed` ("The AI worker stopped responding on every attempt.").
10. A week after a run finishes, maintenance deletes its checkpoints. The run, steps and usage stay.

## Design decisions and deviations from the plan

1. **Contract by shared JSON examples, not JSON Schema plus generated Pydantic.** The plan was to export JSON Schema and generate models. Shared examples tested on both sides need no new build tooling and still fail CI on drift. The cost is that models are written by hand.
2. **Approval gates use `interrupt_before` plus an `approval` state key, not `interrupt()`.** In LangGraph 1.2 on Python 3.10, `interrupt()` fails inside async graphs ("Called get_config outside of a runnable context"), even in sync nodes. The worker still handles `interrupt()` (it resumes with `Command(resume=...)` when the state shows interrupts) for 3.11+ deployments. The development machine only has Python 3.9 and 3.10 (Anaconda); production images should use 3.12 or newer.
3. **Graph version lives in checkpoint metadata.** The plan stored it on the run at claim time. The worker stamps it into every checkpoint's metadata and compares on resume, which is where a mismatch matters. The run row only gets `graph_version` on completion (the claim response returns it, but the worker does not use it).
4. **No HTTP resume endpoint yet.** `resumeRun()` exists and is tested, but the UI approve and decline endpoint arrives with Phase 3.
5. **`ai_embeddings` and pgvector deferred to Phase 2.** Nothing reads them before similar-incident search.
6. **Redis is only seams.** The interfaces and `getCoordination()` are in place; Redis itself is Phase 5. Counters, slots and cooldowns use Postgres because they must agree across replicas.
7. **Checkpoints store whole serialized checkpoints.** Simpler than splitting channel values into blobs, and fine while state holds only references and compact findings. Revisit if state grows.

## Testing and verification

| Check | Result |
|---|---|
| Backend vitest | 108 passed, 1 skipped. New: `ai-worker.test.ts` (17) and `coordination.test.ts` (12, one contract suite per seam). Re-run while writing this doc: same numbers. |
| Backend on real Postgres | Suites run through `test/drivers.ts` with an isolated schema per suite when `TEST_DATABASE_URL` is set (CI). Not run locally: no Postgres is installed. |
| Worker pytest | 44 passed (re-run while writing this doc), against an in-memory fake backend (`tests/fake_backend.py`). |
| What the tests prove | Crash resume without redoing finished nodes; pause, approve and resume on a different worker; lease loss stops the worker; graph-version restart; guard SQL rules; contract examples match on both sides; coordination limits hold under concurrency. |
| End to end | Against a real dev server on a separate port with embedded PGlite: a manual run was queued through the public API, `python -m rhizel_ai --once` claimed it, posted 3 steps (`load_context`, `triage`, `finalize`), saved checkpoints and completed it. The run detail page showed it as Succeeded. A queued demo run was left untouched. (Reported by the implementer; not repeated while writing this doc.) |
| Other | Prettier, lint (0 errors, 21 existing warnings), typecheck, frontend and shared tests, Python SDK tests (108) and the production build all passed. (Reported, not repeated here.) |

## Not done / follow-ups

- The LangGraph path has not been run against real Bifrost: prompt caching through `ChatAnthropic`, structured output and MCP through the gateway all need a dev virtual key.
- No Dockerfile or compose service for the worker.
- No per-run usage or cost display in the UI. `usageForRun` exists but nothing exposes it.
- `ai_findings`, `ai_evidence_cache` and `ai_feedback` have no repository functions beyond pruning (Phase 1).
- `idempotency_key` and `priority` are columns only; no code sets them.
- Nothing charges `RunBudget` tokens yet, and the guard does not enforce blocked columns or add a `LIMIT` to `UNION` queries or `EXPLAIN` (only plain `SELECT`).
- The Postgres path is verified only in CI.
- Nothing is committed.

## Open questions

For the Bifrost team:

1. Which Postgres MCP server is approved, and does it have a read-only mode?
2. Can tools be filtered per virtual key (to hide write tools)?
3. Is per-request metadata (run id, app, hashed user) supported?
4. Which Claude-compatible endpoint path and virtual-key header name should be used?
