# What existed before Phase 0

State of branch `feat/ai-settings-rca-redaction` before Phase 0 started, checked against the code. This is the UI, schema and API around agent runs. There was no worker and no model call. Phase 0 builds on all of it; see [phase-0-foundations.md](phase-0-foundations.md).

## Database

Migrations are in `rhizel/backend/src/db/migrations.ts` (forward-only).

| Migration | Adds |
|---|---|
| 7 `agent runs and application sources` | `agent_runs`, `agent_run_steps`, `source_projects`, `project_sources`, and the import from the old `app_config` `sources` key |
| 8 `trace id on agent runs` | `agent_runs.trace_id` plus a partial index |

### `agent_runs`

| Column group | Details |
|---|---|
| Identity | `id` (text), `agent` (only `rca` is accepted today), `trigger`, `application`, `trace_id` |
| Who | `triggered_by_id` (FK to `users`, `on delete set null`) and `triggered_by_name` (kept after the user is deleted). Check: `trigger <> 'manual' or triggered_by_name is not null`, so manual runs require a name. Automatic runs store neither. |
| Subject | `subject_type` (`error-group`, `trace`, `incident`, `slo`), `subject_id`, `subject_label` |
| Status | `queued` (default), `running`, `succeeded`, `failed`, `cancelled` |
| Result | `outcome` (`root-cause`, `fix-suggested`, `pr-opened`, `no-cause`), `summary`, `confidence` (real, 0 to 1), `pr_url`, `tool_calls`, `error` |
| Timing | `created_at`, `started_at`, `finished_at` |

Triggers: `new-error-group`, `regression`, `slo-breach`, `incident`, `manual`. `outcome` and `status` are validated by TypeScript types, not by a DB check (only `status` has a check constraint). `trace_id` falls back to `subject_id` when the subject is a trace.

Indexes: created (desc), status, application, subject, and a partial one on `trace_id`.

### `agent_run_steps`

Primary key `(run_id, seq)`; columns `tool`, `input` (jsonb), `output` (text), `duration_ms`, `at`. Cascades on run delete. Steps are tool-call shaped, not graph-node shaped.

### `source_projects` and `project_sources`

An application has projects; each project has sources.

| Table | Notes |
|---|---|
| `source_projects` | `application`, `name`, `type` (`backend`, `frontend`, `worker`, `library`, `other`), `position`; unique on `(application, name)` |
| `project_sources` | `kind` is `repository`, `api` or `runbook`; `repo` (`owner/name`, indexed case-insensitively, repositories only); `details` jsonb holds the kind's other fields |

Migration 7 moves the old `app_config` document (key `sources`) into these tables, handling both the project-layer shape and the older flat `applications[].sources` shape (wrapped into one project named after the application), then deletes the `sources` and `repos` keys. There is no `database` source kind yet.

## Repositories

| File | Contents |
|---|---|
| `rhizel/backend/src/repositories/agent-run-repository.ts` | `createRun`, `validateRun`, `listRuns`, `getRun`, `updateRun`, `addRunStep`, `notifyRunsChanged` |
| `rhizel/backend/src/repositories/source-repository.ts` | `listApplicationSources`, `getApplicationSources`, `projectsForRepo`, `saveApplicationSources` (replaces one app), `deleteApplicationSources`, `validateApplicationSources` |
| `rhizel/backend/src/repositories/ai-seed-repository.ts`, `services/ai-sample-data.ts` | Demo sources and runs |

`listRuns` filters by agent, status, trigger (`auto`, `manual` or one trigger), application, person and free text. Sort keys are whitelisted (`created`, `duration`, `status`, `application`, `confidence`, `toolCalls`) and page sizes are 25, 50, 100, 500. It also returns facets and overall stats. `createRun`, `updateRun` and `addRunStep` call `notifyRunsChanged`, which does `pg_notify('rhizel_agent_runs', ...)`; the payload only names what changed. `addRunStep` also increments `tool_calls`. Before Phase 0, `updateRun` and `addRunStep` were called only by tests and seeding.

## HTTP

Handlers live in `rhizel/backend/src/http/ai/`; the frontend API routes re-export them.

| Route | Handler | Role | Notes |
|---|---|---|---|
| `GET /api/ai/runs` | `runs.ts` | viewer | Filters, sort, paging |
| `POST /api/ai/runs` | `runs.ts` | member | Forces `trigger: 'manual'` and sets `triggeredBy` to the signed-in user; defaults `agent` to `rca`; audited as `agent.run.started` |
| `GET /api/ai/runs/[id]` | `runs/_id.ts` | viewer | Run plus steps |
| `GET /api/ai/runs/stream` | `runs/stream.ts` | viewer | SSE via `notifyStream(req, AGENT_RUNS_CHANNEL)` in `http/stream.ts`, which wraps LISTEN/NOTIFY with a 15s ping |
| `GET /api/ai/sources` | `sources.ts` | viewer | Applications, `canEdit`, `githubConnected` |
| `PUT /api/ai/sources/[application]` | `sources/_application.ts` | admin | Replaces one app; 256 KiB cap; audited `sources.updated` |
| `DELETE /api/ai/sources/[application]` | same | admin | Audited `sources.removed`; 404 if absent |

Also present, not in your list: `POST /api/ai/models/test` (admin, rate limited, one-token model check), `POST /api/ai/github/test` (checks GitHub credentials and each source repo), and `POST /api/ai/seed` (admin, sample data).

## UI

`rhizel/frontend/src/features/ai/`:

| Page | File | Highlights |
|---|---|---|
| Agents | `agents-page.tsx` | Live runs table (SSE with a 15s fallback refresh), error badge with hover message (`ErrorBadge` in `components/run-meta.tsx`), light confidence column (`ConfidenceBar`), filters, sort, pagination, trace-id hover preview |
| Run detail | `run-detail-page.tsx` | Routes `/ai/runs/[id]` and `/ai/agents/runs/[id]` |
| Models | `ai-page.tsx` (route `/ai/models`) | Provider settings (`bedrock`, `vertex`, `bifrost`) and connection test |
| RCA agent settings | `agent-page.tsx` (route `/ai/agents/rca`) | Triggers, tool toggles, autonomy, limits. This is configuration only; the agent is not built. |
| Sources | `sources-page.tsx` | Applications, projects and sources with a dialog editor |

Nav: `rhizel/frontend/src/components/layout/nav-config.ts` has an `ai` group with Agents, Models and Sources.

## Shared types and defaults

`packages/shared/src/api-types.ts`: `AgentRun`, `AgentRunDetail`, `AgentRunStep`, `AgentRunPage`, `AgentRunSort`, `AgentId`, `AgentRunStatus`, `AgentRunOutcome`, `AgentRunSubject`, `AgentTrigger`, `AgentConfig`, `AgentToolId`, source types (`RepositorySource` with `allowPullRequests`, `ApiSource`, `RunbookSource`, `AppProject`, `ApplicationSources`), `AiConfig`, `AiProvider`. Defaults (`DEFAULT_AGENT`, `AGENT_TOOLS`, `AGENT_TRIGGERS`) are in `packages/shared/src/config-defaults.ts`.

## SDK secret redaction

Both SDKs mask secret-shaped strings (Bearer/Basic/Digest/Token credentials, JWTs, known key formats, `token=` pairs):

| SDK | File |
|---|---|
| Python | `sdks/python-tracer/src/rhizel/_secrets.py` (`scrub_secrets`, `no_scrub`), tests in `sdks/python-tracer/tests/test_redaction.py` |
| Node | `sdks/node-tracer/src/serialization/secrets.ts` |

The Python scrubber is the one the worker will reuse for evidence packs.

## Tests

`rhizel/backend/test/agents.test.ts` covers: automatic vs manual runs, rejecting a manual run without a person, keeping a deleted user's name, filters, sort and paging, NOTIFY on create, status and step, step ordering and tool-call counts, sources save, read, replace, repo lookup and delete, validation, migration 7 for both old shapes, and idempotent sample-data seeding.

## Not built at that point

- No model calls. Models page and connection test only check connectivity.
- No worker service and no `rhizel/ai/` directory.
- No queue claiming, leases or retries; `queued` runs stayed queued.
- No internal (service token) API, checkpoints, usage, findings or evidence cache tables.
- No `awaiting_approval` status.
- Runs on the Agents page were seeded demo runs, or manual runs that nothing picked up.
