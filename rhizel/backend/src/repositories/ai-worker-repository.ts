import 'server-only';
import type { AgentRun, AgentRunDecisionRequest, AgentRunModelCall, AgentRunOutcome } from '@rhizel/shared/api-types';
import { getDb } from '../db/client';
import { env } from '../env';
import { audit } from './account-repository';
import { addRunStep, getRun, notifyRunsChanged, RUN_OUTCOMES } from './agent-run-repository';
import { getApplicationSources } from './source-repository';

/**
 * The queue side of `agent_runs`, used by the Python AI worker through the internal API.
 *
 * A worker claims the oldest highest-priority queued run (or a running one whose lease expired),
 * keeps it with heartbeats, and finishes it with complete / fail / awaitApproval. Every write checks
 * that the caller still holds the lease, so a worker that lost its run can't overwrite the new owner.
 * Demo runs seeded for the UI carry `locked_by = 'demo-seed'` and are never claimed.
 */

export const DEMO_LOCK = 'demo-seed';

export interface WorkerJob {
  run: AgentRun;
  attempt: number;
  leaseUntil: number;
  graphVersion?: string;
  /** set when a paused run was approved and queued again; passed to the graph as the resume value */
  resume?: unknown;
}

interface ClaimRow {
  id: string;
  attempts: number;
  lease_until: Date | string;
  graph_version: string | null;
  resume_payload: unknown;
}

const WORKER_ID = /^[A-Za-z0-9._:-]{1,100}$/;
export const isWorkerId = (v: unknown): v is string => typeof v === 'string' && WORKER_ID.test(v);

export interface ClaimOptions {
  agents: string[];
  leaseSeconds?: number;
  maxAttempts?: number;
}

/** Claims one run for `workerId`, or returns undefined when nothing is waiting. */
export async function claimJob(workerId: string, opts: ClaimOptions): Promise<WorkerJob | undefined> {
  const db = await getDb();
  const lease = opts.leaseSeconds ?? env.ai.leaseSeconds;
  const maxAttempts = opts.maxAttempts ?? env.ai.maxAttempts;
  const [row] = await db.query<ClaimRow>(
    `with next as (
       select id from agent_runs
       where agent = any($3::text[])
         and attempts < $4
         and locked_by is distinct from '${DEMO_LOCK}'
         and (status = 'queued' or (status = 'running' and lease_until < now()))
       order by priority desc, created_at, id
       limit 1
       for update skip locked
     )
     update agent_runs r
        set status = 'running', locked_by = $1, lease_until = now() + make_interval(secs => $2),
            attempts = r.attempts + 1, started_at = coalesce(r.started_at, now()), error = null
       from next
      where r.id = next.id
     returning r.id, r.attempts, r.lease_until, r.graph_version, r.resume_payload`,
    [workerId, lease, opts.agents, maxAttempts],
  );
  if (!row) return undefined;
  await notifyRunsChanged(db, { id: row.id, status: 'running' });
  const run = await getRun(row.id);
  if (!run) return undefined;
  const { steps: _steps, ...summary } = run;
  return {
    run: summary,
    attempt: row.attempts,
    leaseUntil: new Date(row.lease_until).getTime(),
    graphVersion: row.graph_version ?? undefined,
    resume: row.resume_payload ?? undefined,
  };
}

/** Extends the lease. Returns the new expiry, or undefined when the worker no longer holds the run. */
export async function heartbeat(runId: string, workerId: string, leaseSeconds = env.ai.leaseSeconds): Promise<number | undefined> {
  const db = await getDb();
  const [row] = await db.query<{ lease_until: Date | string }>(
    `update agent_runs set lease_until = now() + make_interval(secs => $3)
      where id = $1 and locked_by = $2 and status = 'running'
      returning lease_until`,
    [runId, workerId, leaseSeconds],
  );
  return row ? new Date(row.lease_until).getTime() : undefined;
}

/** True while `workerId` holds the run's lease. */
export async function holdsLease(runId: string, workerId: string): Promise<boolean> {
  const db = await getDb();
  const rows = await db.query(`select 1 from agent_runs where id = $1 and locked_by = $2 and status = 'running'`, [runId, workerId]);
  return rows.length > 0;
}

export interface RunResult {
  outcome: AgentRunOutcome;
  summary?: string;
  confidence?: number;
  prUrl?: string;
  graphVersion?: string;
}

const GITHUB_PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)$/;

/** Extracts `<owner>/<repo>` from a GitHub pull request URL, or undefined if malformed. */
export function parseGitHubPrRepo(prUrl: string): string | undefined {
  if (prUrl.length > 500) return undefined;
  const m = GITHUB_PR_URL.exec(prUrl);
  return m ? m[1] : undefined;
}

export function validateRunResult(r: Partial<RunResult>): string | undefined {
  if (!RUN_OUTCOMES.includes(r.outcome as AgentRunOutcome)) return 'unknown outcome';
  if (r.summary !== undefined && (typeof r.summary !== 'string' || r.summary.length > 20_000)) return 'invalid summary';
  if (r.confidence !== undefined && (typeof r.confidence !== 'number' || !(r.confidence >= 0 && r.confidence <= 1)))
    return 'confidence must be between 0 and 1';
  if (r.prUrl !== undefined && (typeof r.prUrl !== 'string' || !parseGitHubPrRepo(r.prUrl)))
    return 'prUrl must be an https://github.com/<owner>/<repo>/pull/<n> URL';
  if (r.graphVersion !== undefined && (typeof r.graphVersion !== 'string' || r.graphVersion.length > 100)) return 'invalid graphVersion';
  return undefined;
}

/** Checks that `prUrl` targets a repository source of the run's application with `allowPullRequests: true`. */
export async function validatePrRepositoryForRun(runId: string, prUrl: string): Promise<string | undefined> {
  const repo = parseGitHubPrRepo(prUrl);
  if (!repo) return 'prUrl must be an https://github.com/<owner>/<repo>/pull/<n> URL';
  const run = await getRun(runId);
  if (!run) return 'run not found';
  if (!run.application) return 'pull requests require an application with an allowed repository source';
  const sources = await getApplicationSources(run.application);
  const allowed = (sources?.projects ?? [])
    .flatMap((p) => p.sources)
    .some((s) => s.kind === 'repository' && s.allowPullRequests && s.repo.toLowerCase() === repo.toLowerCase());
  if (!allowed) return `pull requests are not allowed on ${repo} for ${run.application}`;
  return undefined;
}

export function validateDecision(d: Partial<Record<keyof AgentRunDecisionRequest, unknown>> | null | undefined): string | undefined {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return 'expected a JSON object';
  if (typeof d.approve !== 'boolean') return 'approve must be a boolean';
  if (d.reason !== undefined && (typeof d.reason !== 'string' || d.reason.length > 2000)) return 'reason must be at most 2,000 characters';
  return undefined;
}

/** Marks the run succeeded and releases it. False when the worker no longer holds it. */
export async function completeRun(runId: string, workerId: string, r: RunResult): Promise<boolean> {
  if (r.prUrl !== undefined) {
    const problem = await validatePrRepositoryForRun(runId, r.prUrl);
    if (problem) throw new Error(problem);
  }
  const db = await getDb();
  const rows = await db.query<{ id: string; application: string | null }>(
    `update agent_runs
        set status = 'succeeded', outcome = $3, summary = $4, confidence = $5, pr_url = $6,
            graph_version = coalesce($7, graph_version), finished_at = now(),
            locked_by = null, lease_until = null, resume_payload = null, error = null
      where id = $1 and locked_by = $2 and status = 'running'
      returning id, application`,
    [runId, workerId, r.outcome, r.summary ?? null, r.confidence ?? null, r.prUrl ?? null, r.graphVersion ?? null],
  );
  if (rows.length) {
    await notifyRunsChanged(db, { id: runId, status: 'succeeded' });
    if (r.prUrl) {
      await audit(null, 'agent.pr.opened', runId, {
        prUrl: r.prUrl,
        ...(rows[0].application ? { application: rows[0].application } : {}),
      });
    }
  }
  return rows.length > 0;
}

/**
 * Records a failure. Retryable failures go back to the queue until the run has used its attempts;
 * the rest (and the last attempt) end as failed. Returns the resulting status, or undefined when the
 * worker no longer holds the run.
 */
export async function failRun(
  runId: string,
  workerId: string,
  f: { error: string; retryable?: boolean },
  maxAttempts = env.ai.maxAttempts,
): Promise<'queued' | 'failed' | undefined> {
  const db = await getDb();
  const [row] = await db.query<{ status: 'queued' | 'failed' }>(
    `update agent_runs
        set status = case when $4 and attempts < $5 then 'queued' else 'failed' end,
            finished_at = case when $4 and attempts < $5 then null else now() end,
            error = $3, locked_by = null, lease_until = null
      where id = $1 and locked_by = $2 and status = 'running'
      returning status`,
    [runId, workerId, f.error.slice(0, 4000), !!f.retryable, maxAttempts],
  );
  if (row) await notifyRunsChanged(db, { id: runId, status: row.status });
  return row?.status;
}

/** Pauses the run until a person approves; the worker lets go of it. */
export async function awaitApproval(runId: string, workerId: string, summary?: string): Promise<boolean> {
  const db = await getDb();
  const rows = await db.query(
    `update agent_runs
        set status = 'awaiting_approval', summary = coalesce($3, summary), locked_by = null, lease_until = null
      where id = $1 and locked_by = $2 and status = 'running'
      returning id`,
    [runId, workerId, summary ?? null],
  );
  if (rows.length) await notifyRunsChanged(db, { id: runId, status: 'awaiting_approval' });
  return rows.length > 0;
}

/** Queues a paused run again with the person's decision; a worker resumes the graph from its checkpoint. */
export async function resumeRun(runId: string, payload: unknown): Promise<boolean> {
  const db = await getDb();
  const rows = await db.query(
    `update agent_runs set status = 'queued', resume_payload = $2::jsonb, attempts = 0
      where id = $1 and status = 'awaiting_approval'
      returning id`,
    [runId, JSON.stringify(payload ?? null)],
  );
  if (rows.length) await notifyRunsChanged(db, { id: runId, status: 'queued' });
  return rows.length > 0;
}

/** Runs whose worker vanished on its last attempt end as failed (called from the maintenance loop). */
export async function failAbandonedRuns(maxAttempts = env.ai.maxAttempts): Promise<number> {
  const db = await getDb();
  const rows = await db.query<{ id: string }>(
    `update agent_runs
        set status = 'failed', finished_at = now(), locked_by = null, lease_until = null,
            error = 'The AI worker stopped responding on every attempt.'
      where status = 'running' and lease_until < now() and attempts >= $1 and locked_by is distinct from '${DEMO_LOCK}'
      returning id`,
    [maxAttempts],
  );
  for (const r of rows) await notifyRunsChanged(db, { id: r.id, status: 'failed' });
  return rows.length;
}

/* ---------------------------------- steps and usage ---------------------------------- */

export interface WorkerStep {
  tool: string;
  input?: unknown;
  output?: string;
  durationMs?: number;
}

export function validateStep(s: Partial<WorkerStep>): string | undefined {
  if (typeof s.tool !== 'string' || !s.tool.trim() || s.tool.length > 200) return 'tool is required';
  if (s.output !== undefined && (typeof s.output !== 'string' || s.output.length > 20_000)) return 'output is too long';
  if (s.durationMs !== undefined && (typeof s.durationMs !== 'number' || s.durationMs < 0)) return 'invalid durationMs';
  if (s.input !== undefined && JSON.stringify(s.input).length > 20_000) return 'input is too large';
  return undefined;
}

export async function addWorkerStep(runId: string, workerId: string, s: WorkerStep): Promise<boolean> {
  if (!(await holdsLease(runId, workerId))) return false;
  await addRunStep(runId, { tool: s.tool, input: s.input ?? {}, output: s.output, durationMs: s.durationMs });
  return true;
}

export interface UsageEntry {
  node: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  latencyMs?: number;
  costUsd?: number;
}

const count = (v: unknown) => v === undefined || (Number.isInteger(v) && (v as number) >= 0);

export function validateUsage(entries: unknown): string | undefined {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 100) return 'entries must be a list of 1–100 items';
  for (const e of entries as Partial<UsageEntry>[]) {
    for (const k of ['node', 'provider', 'model'] as const)
      if (typeof e?.[k] !== 'string' || !e[k]!.trim() || e[k]!.length > 200) return `${k} is required`;
    if (!Number.isInteger(e.inputTokens) || e.inputTokens! < 0 || !Number.isInteger(e.outputTokens) || e.outputTokens! < 0)
      return 'inputTokens and outputTokens must be non-negative integers';
    if (!count(e.cacheReadTokens) || !count(e.cacheWriteTokens)) return 'cache token counts must be non-negative integers';
    if (e.latencyMs !== undefined && (typeof e.latencyMs !== 'number' || e.latencyMs < 0)) return 'invalid latencyMs';
    if (e.costUsd !== undefined && (typeof e.costUsd !== 'number' || e.costUsd < 0)) return 'invalid costUsd';
  }
  return undefined;
}

export async function recordUsage(runId: string, workerId: string, entries: UsageEntry[]): Promise<boolean> {
  if (!(await holdsLease(runId, workerId))) return false;
  const db = await getDb();
  await db.transaction(async (tx) => {
    for (const e of entries)
      await tx.query(
        `insert into ai_usage (run_id, node, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, latency_ms, cost_usd)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          runId,
          e.node,
          e.provider,
          e.model,
          e.inputTokens,
          e.outputTokens,
          e.cacheReadTokens ?? 0,
          e.cacheWriteTokens ?? 0,
          e.latencyMs ?? null,
          e.costUsd ?? null,
        ],
      );
  });
  return true;
}

export interface RunUsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export async function usageForRun(runId: string): Promise<RunUsageTotals> {
  const db = await getDb();
  const [r] = await db.query<Record<keyof RunUsageTotals, string | number | null>>(
    `select count(*) as "calls", coalesce(sum(input_tokens), 0) as "inputTokens", coalesce(sum(output_tokens), 0) as "outputTokens",
            coalesce(sum(cache_read_tokens), 0) as "cacheReadTokens", coalesce(sum(cache_write_tokens), 0) as "cacheWriteTokens",
            coalesce(sum(cost_usd), 0) as "costUsd"
       from ai_usage where run_id = $1`,
    [runId],
  );
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v ?? 0)])) as unknown as RunUsageTotals;
}

const MAX_MODEL_CALLS = 200;

/** The run's model calls in the order they finished (at most 200), for the step list on the run page. */
export async function modelCallsForRun(runId: string): Promise<AgentRunModelCall[]> {
  const db = await getDb();
  const rows = await db.query<{
    node: string;
    model: string;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    latency_ms: number | null;
    cost_usd: number | null;
    at: Date | string;
  }>(
    `select node, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, latency_ms, cost_usd, at
       from ai_usage where run_id = $1 order by at, id limit $2`,
    [runId, MAX_MODEL_CALLS],
  );
  return rows.map((r) => ({
    node: r.node,
    model: r.model,
    inputTokens: Number(r.input_tokens),
    outputTokens: Number(r.output_tokens),
    cacheReadTokens: Number(r.cache_read_tokens),
    cacheWriteTokens: Number(r.cache_write_tokens),
    latencyMs: r.latency_ms === null ? undefined : Number(r.latency_ms),
    costUsd: r.cost_usd === null ? undefined : Number(r.cost_usd),
    at: new Date(r.at).getTime(),
  }));
}

/* ------------------------------------- checkpoints ------------------------------------- */

/**
 * Storage for the worker's LangGraph checkpointer. One thread per run (`thread_id` = run id).
 * Blobs are the serializer's bytes, carried base64-encoded over the internal API.
 */

export interface CheckpointWrite {
  taskId: string;
  taskPath: string;
  idx: number;
  channel: string;
  type: string;
  value: string; // base64
}

export interface StoredCheckpoint {
  threadId: string;
  checkpointNs: string;
  checkpointId: string;
  parentCheckpointId?: string;
  type: string;
  checkpoint: string; // base64
  metadata: Record<string, unknown>;
  createdAt: number;
  pendingWrites?: CheckpointWrite[];
}

interface CheckpointRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id: string | null;
  type: string;
  checkpoint: Uint8Array;
  metadata: Record<string, unknown>;
  created_at: Date | string;
}

const b64 = (v: Uint8Array) => Buffer.from(v).toString('base64');
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_BLOB = 8 * 1024 * 1024;

const toCheckpoint = (r: CheckpointRow): StoredCheckpoint => ({
  threadId: r.thread_id,
  checkpointNs: r.checkpoint_ns,
  checkpointId: r.checkpoint_id,
  parentCheckpointId: r.parent_checkpoint_id ?? undefined,
  type: r.type,
  checkpoint: b64(r.checkpoint),
  metadata: r.metadata ?? {},
  createdAt: new Date(r.created_at).getTime(),
});

const ident = (v: unknown, max = 200) => typeof v === 'string' && v.length <= max;
const blob = (v: unknown) => typeof v === 'string' && v.length <= MAX_BLOB && BASE64.test(v);

export function validateCheckpoint(c: Partial<StoredCheckpoint>): string | undefined {
  if (!ident(c.checkpointNs ?? '') || !ident(c.checkpointId) || !c.checkpointId) return 'checkpointId is required';
  if (c.parentCheckpointId !== undefined && !ident(c.parentCheckpointId)) return 'invalid parentCheckpointId';
  if (!ident(c.type, 50) || !c.type) return 'type is required';
  if (!blob(c.checkpoint)) return 'checkpoint must be base64 (at most 8 MB)';
  if (c.metadata !== undefined && (typeof c.metadata !== 'object' || c.metadata === null || Array.isArray(c.metadata)))
    return 'metadata must be an object';
  return undefined;
}

export function validateWrites(writes: unknown): string | undefined {
  if (!Array.isArray(writes) || writes.length > 500) return 'writes must be a list of at most 500 items';
  for (const w of writes as Partial<CheckpointWrite>[]) {
    if (!ident(w?.taskId) || !w.taskId || !ident(w.taskPath ?? '', 1000) || !ident(w.channel) || !w.channel) return 'invalid write';
    if (!Number.isInteger(w.idx)) return 'write idx must be an integer';
    if (!ident(w.type, 50) || !w.type || !blob(w.value)) return 'write value must be base64';
  }
  return undefined;
}

/** The latest checkpoint of a thread (or the one named), with the writes recorded against it. */
export async function getCheckpoint(threadId: string, ns: string, checkpointId?: string): Promise<StoredCheckpoint | undefined> {
  const db = await getDb();
  const [row] = await db.query<CheckpointRow>(
    `select * from ai_checkpoints
      where thread_id = $1 and checkpoint_ns = $2 and ($3::text is null or checkpoint_id = $3)
      order by checkpoint_id desc limit 1`,
    [threadId, ns, checkpointId ?? null],
  );
  if (!row) return undefined;
  const writes = await db.query<{ task_id: string; task_path: string; idx: number; channel: string; type: string; value: Uint8Array }>(
    `select task_id, task_path, idx, channel, type, value from ai_checkpoint_writes
      where thread_id = $1 and checkpoint_ns = $2 and checkpoint_id = $3
      order by task_path, task_id, idx`,
    [threadId, ns, row.checkpoint_id],
  );
  return {
    ...toCheckpoint(row),
    pendingWrites: writes.map((w) => ({
      taskId: w.task_id,
      taskPath: w.task_path,
      idx: w.idx,
      channel: w.channel,
      type: w.type,
      value: b64(w.value),
    })),
  };
}

export async function listCheckpoints(
  threadId: string,
  q: { ns?: string; before?: string; limit?: number } = {},
): Promise<StoredCheckpoint[]> {
  const db = await getDb();
  const rows = await db.query<CheckpointRow>(
    `select * from ai_checkpoints
      where thread_id = $1 and ($2::text is null or checkpoint_ns = $2) and ($3::text is null or checkpoint_id < $3)
      order by checkpoint_id desc limit $4`,
    [threadId, q.ns ?? null, q.before ?? null, Math.min(Math.max(q.limit ?? 50, 1), 200)],
  );
  return rows.map(toCheckpoint);
}

export async function putCheckpoint(
  threadId: string,
  c: Pick<StoredCheckpoint, 'checkpointNs' | 'checkpointId' | 'parentCheckpointId' | 'type' | 'checkpoint' | 'metadata'>,
): Promise<void> {
  const db = await getDb();
  await db.query(
    `insert into ai_checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb)
     on conflict (thread_id, checkpoint_ns, checkpoint_id) do update
       set parent_checkpoint_id = excluded.parent_checkpoint_id, type = excluded.type,
           checkpoint = excluded.checkpoint, metadata = excluded.metadata`,
    [
      threadId,
      c.checkpointNs ?? '',
      c.checkpointId,
      c.parentCheckpointId ?? null,
      c.type,
      Buffer.from(c.checkpoint, 'base64'),
      JSON.stringify(c.metadata ?? {}),
    ],
  );
}

/**
 * Saves writes against a checkpoint with LangGraph's rules: a regular write (idx ≥ 0) is kept as first
 * recorded, special writes (errors, interrupts, resumes: idx < 0) replace earlier ones.
 */
export async function putCheckpointWrites(threadId: string, ns: string, checkpointId: string, writes: CheckpointWrite[]): Promise<void> {
  const db = await getDb();
  await db.transaction(async (tx) => {
    for (const w of writes)
      await tx.query(
        `insert into ai_checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, value, task_path)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (thread_id, checkpoint_ns, checkpoint_id, task_id, idx) do update
           set channel = excluded.channel, type = excluded.type, value = excluded.value, task_path = excluded.task_path
           where excluded.idx < 0`,
        [threadId, ns, checkpointId, w.taskId, w.idx, w.channel, w.type, Buffer.from(w.value, 'base64'), w.taskPath ?? ''],
      );
  });
}

export async function deleteThread(threadId: string): Promise<void> {
  const db = await getDb();
  await db.transaction(async (tx) => {
    await tx.query('delete from ai_checkpoint_writes where thread_id = $1', [threadId]);
    await tx.query('delete from ai_checkpoints where thread_id = $1', [threadId]);
  });
}

/* ------------------------------------- retention ------------------------------------- */

/** Drops checkpoints of runs that finished long ago, and expired findings and evidence packs. */
export async function pruneAiData(checkpointDays = env.ai.checkpointRetentionDays): Promise<void> {
  const db = await getDb();
  const finished = `select id from agent_runs where status in ('succeeded', 'failed', 'cancelled') and finished_at < now() - make_interval(days => $1)`;
  await db.query(`delete from ai_checkpoint_writes where thread_id in (${finished})`, [checkpointDays]);
  await db.query(`delete from ai_checkpoints where thread_id in (${finished})`, [checkpointDays]);
  await db.query('delete from ai_findings where expires_at < now()');
  await db.query('delete from ai_evidence_cache where expires_at < now()');
}
