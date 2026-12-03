import 'server-only';
import { randomUUID } from 'node:crypto';
import type {
  AgentId,
  AgentRun,
  AgentRunDetail,
  AgentRunOutcome,
  AgentRunPage,
  AgentRunSort,
  AgentRunStatus,
  AgentRunStep,
  AgentRunSubject,
  AgentTrigger,
} from '@rhizel/shared/api-types';
import { getDb } from '../db/client';

/** Agent investigations: who or what started them, what they looked at, and what they found. */

export const AGENTS: AgentId[] = ['rca'];
export const RUN_STATUSES: AgentRunStatus[] = ['queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled'];
export const RUN_TRIGGERS: AgentTrigger[] = ['new-error-group', 'regression', 'slo-breach', 'incident', 'manual'];
export const RUN_SUBJECTS: AgentRunSubject[] = ['error-group', 'trace', 'incident', 'slo'];
export const RUN_OUTCOMES: AgentRunOutcome[] = ['root-cause', 'fix-suggested', 'pr-opened', 'no-cause'];
export const RUN_SORTS: AgentRunSort[] = ['created', 'duration', 'status', 'application', 'confidence', 'toolCalls'];
export const PAGE_SIZES = [25, 50, 100, 500];

/** NOTIFY channel for run changes; the runs stream forwards it to the browser (works across replicas). */
export const AGENT_RUNS_CHANNEL = 'rhizel_agent_runs';

/** Tells listeners that runs changed. The payload only names what changed; clients re-read the page they show. */
export async function notifyRunsChanged(
  db: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  change: Record<string, unknown>,
) {
  await db.query('select pg_notify($1, $2)', [AGENT_RUNS_CHANNEL, JSON.stringify(change)]);
}

interface RunRow {
  id: string;
  agent: AgentId;
  trigger: AgentTrigger;
  triggered_by_id: string | null;
  triggered_by_name: string | null;
  application: string | null;
  trace_id: string | null;
  subject_type: AgentRunSubject;
  subject_id: string;
  subject_label: string;
  status: AgentRunStatus;
  outcome: AgentRunOutcome | null;
  summary: string | null;
  confidence: number | null;
  pr_url: string | null;
  tool_calls: number;
  error: string | null;
  created_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
}

const ms = (d: Date | string | null) => (d === null ? undefined : new Date(d).getTime());

const toRun = (r: RunRow): AgentRun => {
  const startedAt = ms(r.started_at);
  const finishedAt = ms(r.finished_at);
  return {
    id: r.id,
    agent: r.agent,
    trigger: r.trigger,
    triggeredBy: r.triggered_by_name ? { id: r.triggered_by_id ?? undefined, name: r.triggered_by_name } : undefined,
    application: r.application ?? undefined,
    traceId: r.trace_id ?? (r.subject_type === 'trace' ? r.subject_id : undefined),
    subjectType: r.subject_type,
    subjectId: r.subject_id,
    subjectLabel: r.subject_label,
    status: r.status,
    outcome: r.outcome ?? undefined,
    summary: r.summary ?? undefined,
    confidence: r.confidence ?? undefined,
    prUrl: r.pr_url ?? undefined,
    toolCalls: r.tool_calls,
    error: r.error ?? undefined,
    createdAt: new Date(r.created_at).getTime(),
    startedAt,
    finishedAt,
    durationMs: startedAt !== undefined && finishedAt !== undefined ? finishedAt - startedAt : undefined,
  };
};

export interface NewRun {
  agent: AgentId;
  trigger: AgentTrigger;
  /** required when trigger is 'manual' */
  triggeredBy?: { id?: string; name: string };
  application?: string;
  traceId?: string;
  subjectType: AgentRunSubject;
  subjectId: string;
  subjectLabel: string;
}

/** Returns an error message, or undefined when the input is valid. */
export function validateRun(r: Partial<NewRun>): string | undefined {
  if (!AGENTS.includes(r.agent as AgentId)) return 'unknown agent';
  if (!RUN_TRIGGERS.includes(r.trigger as AgentTrigger)) return 'unknown trigger';
  if (r.trigger === 'manual' && !r.triggeredBy?.name) return 'manual runs need the person who started them';
  if (!RUN_SUBJECTS.includes(r.subjectType as AgentRunSubject)) return 'subjectType must be error-group, trace, incident or slo';
  if (typeof r.subjectId !== 'string' || !r.subjectId.trim() || r.subjectId.length > 200) return 'subjectId is required';
  if (typeof r.subjectLabel !== 'string' || !r.subjectLabel.trim() || r.subjectLabel.length > 300) return 'subjectLabel is required';
  if (r.application !== undefined && (typeof r.application !== 'string' || r.application.length > 200)) return 'invalid application';
  if (r.traceId !== undefined && (typeof r.traceId !== 'string' || r.traceId.length > 200)) return 'invalid traceId';
  return undefined;
}

export async function createRun(r: NewRun): Promise<AgentRun> {
  const db = await getDb();
  const traceId = r.traceId?.trim() || (r.subjectType === 'trace' ? r.subjectId.trim() : null);
  const [row] = await db.query<RunRow>(
    `insert into agent_runs (id, agent, trigger, triggered_by_id, triggered_by_name, application, trace_id, subject_type, subject_id, subject_label)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning *`,
    [
      randomUUID(),
      r.agent,
      r.trigger,
      r.trigger === 'manual' ? (r.triggeredBy?.id ?? null) : null,
      r.trigger === 'manual' ? r.triggeredBy!.name : null,
      r.application?.trim() || null,
      traceId,
      r.subjectType,
      r.subjectId.trim(),
      r.subjectLabel.trim(),
    ],
  );
  await notifyRunsChanged(db, { id: row.id, status: row.status });
  return toRun(row);
}

export interface RunQuery {
  agent?: string;
  status?: string;
  /** 'auto', 'manual', or one automatic trigger */
  trigger?: string;
  application?: string;
  triggeredBy?: string;
  /** matches the subject, application or the person who started it */
  q?: string;
  sort?: string;
  dir?: string;
  page?: number;
  pageSize?: number;
}

const SORT_SQL: Record<AgentRunSort, string> = {
  created: 'created_at',
  duration: 'extract(epoch from (finished_at - started_at))',
  status: `array_position(array['running','queued','failed','cancelled','succeeded']::text[], status)`,
  application: 'application',
  confidence: 'confidence',
  toolCalls: 'tool_calls',
};

export async function listRuns(q: RunQuery = {}): Promise<AgentRunPage> {
  const db = await getDb();
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replace('?', `$${params.length}`));
  };
  if (q.agent && AGENTS.includes(q.agent as AgentId)) add('agent = ?', q.agent);
  if (q.status && RUN_STATUSES.includes(q.status as AgentRunStatus)) add('status = ?', q.status);
  if (q.trigger === 'auto') where.push(`trigger <> 'manual'`);
  else if (q.trigger && RUN_TRIGGERS.includes(q.trigger as AgentTrigger)) add('trigger = ?', q.trigger);
  if (q.application) add('application = ?', q.application);
  if (q.triggeredBy) add('triggered_by_name = ?', q.triggeredBy);
  if (q.q?.trim()) {
    params.push(`%${q.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    const i = `$${params.length}`;
    where.push(
      `(trace_id ilike ${i} or subject_id ilike ${i} or subject_label ilike ${i} or application ilike ${i} or triggered_by_name ilike ${i})`,
    );
  }
  const whereSql = where.length ? `where ${where.join(' and ')}` : '';
  const sort = RUN_SORTS.includes(q.sort as AgentRunSort) ? (q.sort as AgentRunSort) : 'created';
  const dir = q.dir === 'asc' ? 'asc' : 'desc';
  const pageSize = PAGE_SIZES.includes(Number(q.pageSize)) ? Number(q.pageSize) : 25;
  const page = Math.max(1, Math.floor(Number(q.page) || 1));

  const [rows, [count], apps, people, [stats]] = await Promise.all([
    db.query<RunRow>(
      `select * from agent_runs ${whereSql}
       order by ${SORT_SQL[sort]} ${dir} nulls last, created_at desc, id desc
       limit ${pageSize} offset ${(page - 1) * pageSize}`,
      params,
    ),
    db.query<{ n: string }>(`select count(*) as n from agent_runs ${whereSql}`, params),
    db.query<{ v: string }>(`select distinct application as v from agent_runs where application is not null order by 1 limit 500`),
    db.query<{ v: string }>(
      `select distinct triggered_by_name as v from agent_runs where triggered_by_name is not null order by 1 limit 500`,
    ),
    db.query<{ all_n: string; active_n: string; ok_n: string; pr_n: string; fail_n: string }>(
      `select count(*) as all_n,
              count(*) filter (where status in ('queued', 'running')) as active_n,
              count(*) filter (where status = 'succeeded') as ok_n,
              count(*) filter (where outcome = 'pr-opened') as pr_n,
              count(*) filter (where status = 'failed') as fail_n
       from agent_runs`,
    ),
  ]);
  return {
    runs: rows.map(toRun),
    total: Number(count.n),
    page,
    pageSize,
    facets: { applications: apps.map((r) => r.v), triggeredBy: people.map((r) => r.v) },
    stats: {
      all: Number(stats.all_n),
      active: Number(stats.active_n),
      succeeded: Number(stats.ok_n),
      prsOpened: Number(stats.pr_n),
      failed: Number(stats.fail_n),
    },
  };
}

export async function getRun(id: string): Promise<AgentRunDetail | undefined> {
  const db = await getDb();
  const [row] = await db.query<RunRow>('select * from agent_runs where id = $1', [id]);
  if (!row) return undefined;
  const steps = await db.query<{
    seq: number;
    tool: string;
    input: unknown;
    output: string | null;
    duration_ms: number | null;
    at: Date | string;
  }>('select seq, tool, input, output, duration_ms, at from agent_run_steps where run_id = $1 order by seq', [id]);
  return {
    ...toRun(row),
    steps: steps.map((s) => ({
      seq: s.seq,
      tool: s.tool,
      input: s.input,
      output: s.output ?? undefined,
      durationMs: s.duration_ms ?? undefined,
      at: new Date(s.at).getTime(),
    })),
  };
}

export type RunUpdate = Partial<
  Pick<AgentRun, 'traceId' | 'status' | 'outcome' | 'summary' | 'confidence' | 'prUrl' | 'toolCalls' | 'error' | 'startedAt' | 'finishedAt'>
>;

/** Progress reported by the agent while it works. */
export async function updateRun(id: string, u: RunUpdate): Promise<AgentRun | undefined> {
  const cols: Record<keyof RunUpdate, string> = {
    traceId: 'trace_id',
    status: 'status',
    outcome: 'outcome',
    summary: 'summary',
    confidence: 'confidence',
    prUrl: 'pr_url',
    toolCalls: 'tool_calls',
    error: 'error',
    startedAt: 'started_at',
    finishedAt: 'finished_at',
  };
  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const [k, col] of Object.entries(cols) as [keyof RunUpdate, string][]) {
    if (u[k] === undefined) continue;
    const v = k === 'startedAt' || k === 'finishedAt' ? new Date(u[k] as number) : u[k];
    params.push(v);
    sets.push(`${col} = $${params.length}`);
  }
  if (!sets.length) return (await getRun(id)) ?? undefined;
  const db = await getDb();
  const [row] = await db.query<RunRow>(`update agent_runs set ${sets.join(', ')} where id = $1 returning *`, params);
  if (row) await notifyRunsChanged(db, { id: row.id, status: row.status });
  return row ? toRun(row) : undefined;
}

export async function addRunStep(runId: string, step: Omit<AgentRunStep, 'seq' | 'at'>): Promise<void> {
  const db = await getDb();
  await db.query(
    `insert into agent_run_steps (run_id, seq, tool, input, output, duration_ms)
     values ($1, coalesce((select max(seq) + 1 from agent_run_steps where run_id = $1), 1), $2, $3::jsonb, $4, $5)`,
    [runId, step.tool, JSON.stringify(step.input ?? {}), step.output ?? null, step.durationMs ?? null],
  );
  await db.query('update agent_runs set tool_calls = tool_calls + 1 where id = $1', [runId]);
  await notifyRunsChanged(db, { id: runId, step: step.tool });
}
