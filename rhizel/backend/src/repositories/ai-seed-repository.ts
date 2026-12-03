import 'server-only';
import { randomUUID } from 'node:crypto';
import type {
  AgentId,
  AgentRunOutcome,
  AgentRunStatus,
  AgentRunSubject,
  AgentTrigger,
  AppSource,
  ApplicationSources,
} from '@rhizel/shared/api-types';
import type { Db } from '../db/client';
import { notifyRunsChanged } from './agent-run-repository';

/**
 * Parameterised SQL helpers used when seeding sample AI sources and agent runs. Accepts an explicit
 * `Db` handle so callers (startup dev hook, admin endpoint, CLI script) never recurse into `getDb()`.
 */

export interface TraceSeedRef {
  id: string;
  application: string;
  method?: string;
  route?: string;
  name: string;
  hasError: boolean;
}

export interface SeedContext {
  apps: { application: string; project: string }[];
  configuredApps: Set<string>;
  traces: TraceSeedRef[];
  incidentSample?: { sysId: string; number: string; label: string };
  sloSample?: { id: string; application: string; label: string };
  userSample?: { id: string; name: string };
}

export interface SeedStepInput {
  tool: string;
  input: Record<string, unknown>;
  output?: string;
  durationMs?: number;
  at: number;
}

export interface SeedRunInput {
  id: string;
  agent: AgentId;
  trigger: AgentTrigger;
  triggeredBy?: { id?: string; name: string };
  application?: string;
  traceId: string;
  subjectType: AgentRunSubject;
  subjectId: string;
  subjectLabel: string;
  status: AgentRunStatus;
  outcome?: AgentRunOutcome;
  summary?: string;
  confidence?: number;
  prUrl?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  steps: SeedStepInput[];
}

function sourceDetails(s: AppSource): Record<string, unknown> {
  if (s.kind === 'repository') return { repo: s.repo, branch: s.branch, paths: s.paths, allowPullRequests: s.allowPullRequests };
  if (s.kind === 'api') return { name: s.name, baseUrl: s.baseUrl, docsUrl: s.docsUrl };
  return { title: s.title, url: s.url };
}

export async function hasMetaFlag(db: Db, key: string): Promise<boolean> {
  const [row] = await db.query('select 1 from rhizel_meta where key = $1', [key]);
  return !!row;
}

export async function setMetaFlag(db: Db, key: string, value: Record<string, unknown>): Promise<void> {
  await db.query('insert into rhizel_meta (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value', [
    key,
    JSON.stringify(value),
  ]);
}

export async function hasNonDemoRuns(db: Db): Promise<boolean> {
  const [runs] = await db.query<{ n: string }>("select count(*) as n from agent_runs where id not like 'demo-rca-%'");
  return Number(runs?.n ?? 0) > 0;
}

export async function readSeedContext(db: Db): Promise<SeedContext> {
  const [apps, configured, traces, incidents, slos, users] = await Promise.all([
    db.query<{ application: string; project: string }>(
      'select distinct application, project from traces order by application, project limit 50',
    ),
    db.query<{ application: string }>('select distinct application from source_projects'),
    db.query<{ id: string; application: string; method: string | null; route: string | null; name: string; has_error: boolean }>(
      'select id, application, method, route, name, has_error from traces order by has_error desc, start_time desc limit 12',
    ),
    db.query<{ sys_id: string; number: string; short_description: string }>(
      'select sys_id, number, short_description from incidents order by opened_at desc limit 1',
    ),
    db.query<{ id: string; name: string; application: string }>('select id, name, application from slos order by created_at desc limit 1'),
    db.query<{ id: string; name: string }>('select id, name from users where not disabled order by created_at asc limit 1'),
  ]);

  const inc = incidents[0];
  const slo = slos[0];

  return {
    apps,
    configuredApps: new Set(configured.map((r) => r.application)),
    traces: traces.map((t) => ({
      id: t.id,
      application: t.application,
      method: t.method ?? undefined,
      route: t.route ?? undefined,
      name: t.name,
      hasError: t.has_error,
    })),
    incidentSample: inc
      ? {
          sysId: inc.sys_id,
          number: inc.number,
          label: `${inc.number} · ${inc.short_description}`.slice(0, 280),
        }
      : undefined,
    sloSample: slo ? { id: slo.id, application: slo.application, label: slo.name.slice(0, 280) } : undefined,
    userSample: users[0],
  };
}

export async function insertSeedSources(db: Db, entries: ApplicationSources[]): Promise<number> {
  let added = 0;
  await db.transaction(async (tx) => {
    for (const entry of entries) {
      const [exists] = await tx.query('select 1 from source_projects where application = $1 limit 1', [entry.application]);
      if (exists) continue;
      added++;
      for (const [pi, p] of entry.projects.entries()) {
        const projectId = p.id || randomUUID();
        await tx.query('insert into source_projects (id, application, name, type, position) values ($1, $2, $3, $4, $5)', [
          projectId,
          entry.application,
          p.name,
          p.type,
          pi,
        ]);
        for (const [si, s] of p.sources.entries()) {
          await tx.query(
            'insert into project_sources (id, project_id, kind, position, repo, details) values ($1, $2, $3, $4, $5, $6::jsonb)',
            [s.id || randomUUID(), projectId, s.kind, si, s.kind === 'repository' ? s.repo : null, JSON.stringify(sourceDetails(s))],
          );
        }
      }
    }
  });
  return added;
}

export async function insertSeedRuns(db: Db, runs: SeedRunInput[], opts: { upsertDemo?: boolean } = {}): Promise<number> {
  let added = 0;
  await db.transaction(async (tx) => {
    for (const r of runs) {
      const existing = await tx.query<{ id: string }>('select id from agent_runs where id = $1', [r.id]);
      if (existing.length && !opts.upsertDemo) continue;
      if (!existing.length) added++;
      await tx.query(
        `insert into agent_runs (
           id, agent, trigger, triggered_by_id, triggered_by_name, application, trace_id,
           subject_type, subject_id, subject_label, status, outcome, summary,
           confidence, pr_url, tool_calls, error, created_at, started_at, finished_at, locked_by
         ) values (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12, $13,
           $14, $15, $16, $17, $18, $19, $20, 'demo-seed'
         )
         on conflict (id) do update set
           locked_by = 'demo-seed',
           trace_id = excluded.trace_id,
           application = excluded.application,
           subject_type = excluded.subject_type,
           subject_id = excluded.subject_id,
           subject_label = excluded.subject_label,
           status = excluded.status,
           outcome = excluded.outcome,
           summary = excluded.summary,
           confidence = excluded.confidence,
           pr_url = excluded.pr_url,
           tool_calls = excluded.tool_calls,
           error = excluded.error`,
        [
          r.id,
          r.agent,
          r.trigger,
          r.trigger === 'manual' ? (r.triggeredBy?.id ?? null) : null,
          r.trigger === 'manual' ? (r.triggeredBy?.name ?? 'Alex Rivera') : null,
          r.application ?? null,
          r.traceId,
          r.subjectType,
          r.subjectId,
          r.subjectLabel,
          r.status,
          r.outcome ?? null,
          r.summary ?? null,
          r.confidence ?? null,
          r.prUrl ?? null,
          r.steps.length,
          r.error ?? null,
          new Date(r.createdAt),
          r.startedAt !== undefined ? new Date(r.startedAt) : null,
          r.finishedAt !== undefined ? new Date(r.finishedAt) : null,
        ],
      );
      await tx.query('delete from agent_run_steps where run_id = $1', [r.id]);
      for (const [idx, step] of r.steps.entries()) {
        await tx.query(
          `insert into agent_run_steps (run_id, seq, tool, input, output, duration_ms, at)
           values ($1, $2, $3, $4::jsonb, $5, $6, $7)`,
          [r.id, idx + 1, step.tool, JSON.stringify(step.input), step.output ?? null, step.durationMs ?? null, new Date(step.at)],
        );
      }
    }
  });
  if (runs.length) await notifyRunsChanged(db, { seeded: runs.length });
  return added;
}
