import 'server-only';
import fs from 'node:fs';
import path from 'node:path';
import type { Incident, TraceRecord, TraceSummary } from '@rhizel/shared/api-types';
import type { Db } from '../db/client';
import { env } from '../env';
import { insertIncidentRows } from '../repositories/incident-repository';
import { insertTraces } from '../repositories/trace-repository';
import { summarize } from '../domain/trace-summary';
import { maybeSendScheduledDigest } from './digest-service';
import { hashPassword } from '../auth/password';
import { audit, countUsers, createFirstAdmin, pruneSessions } from '../repositories/account-repository';
import { failAbandonedRuns, pruneAiData } from '../repositories/ai-worker-repository';
import { pruneCoordination } from '../repositories/coordination-repository';

const RETENTION_LOCK = 7_041_913;
const g = globalThis as unknown as { __rhizelMaintenance?: NodeJS.Timeout };

/** Start the minute loop (retention, scheduled digest) and the one-time legacy import. Idempotent. */
export function startMaintenance(db: Db): void {
  if (g.__rhizelMaintenance) return;
  const run = () => {
    applyRetention(db).catch((e) => console.warn('[rhizel] retention failed:', (e as Error).message));
    maybeSendScheduledDigest().catch((e) => console.warn('[rhizel] digest failed:', (e as Error).message));
    pruneSessions().catch(() => {});
    failAbandonedRuns().catch((e) => console.warn('[rhizel] abandoned-run check failed:', (e as Error).message));
    pruneAiData().catch(() => {});
    pruneCoordination().catch(() => {});
  };
  g.__rhizelMaintenance = setInterval(run, 60_000);
  g.__rhizelMaintenance.unref?.();
  setTimeout(run, 5_000).unref?.();
  importLegacyJson(db).catch((e) => console.warn('[rhizel] legacy import failed:', (e as Error).message));
  bootstrapAdmin().catch((e) => console.warn('[rhizel] admin bootstrap failed:', (e as Error).message));
}

/** RHIZEL_ADMIN_EMAIL + RHIZEL_ADMIN_PASSWORD create the first admin when there are no accounts. */
export async function bootstrapAdmin(): Promise<void> {
  const { email, password } = env.bootstrapAdmin;
  if (!email || !password) {
    if ((await countUsers()) === 0)
      console.warn(
        '[rhizel] no accounts yet: the first person to open /welcome becomes admin. ' +
          'On a reachable server, set RHIZEL_ADMIN_EMAIL and RHIZEL_ADMIN_PASSWORD instead.',
      );
    return;
  }
  const user = await createFirstAdmin({ email, name: email.split('@')[0], passwordHash: await hashPassword(password) });
  if (user) {
    await audit(null, 'setup.admin_bootstrapped', user.email);
    console.log(`[rhizel] created admin ${user.email} from RHIZEL_ADMIN_EMAIL`);
  }
}

/**
 * Keep the newest N healthy call trees and M call trees with errors (older ones keep their summary
 * but lose the payload), and drop summaries past the retention window or the summary cap.
 * Guarded by an advisory lock so only one replica prunes at a time.
 */
export async function applyRetention(db: Db): Promise<void> {
  const [{ locked }] = await db.query<{ locked: boolean }>('select pg_try_advisory_lock($1) as locked', [RETENTION_LOCK]);
  if (!locked) return;
  try {
    for (const [hasError, keep] of [
      [false, env.maxTraces],
      [true, env.maxErrorTraces],
    ] as const) {
      await db.query(
        `update traces set payload = null
         where id in (select id from traces where payload is not null and has_error = $1 order by start_time desc offset $2)`,
        [hasError, keep],
      );
    }
    await db.query(`delete from traces where start_time < now() - make_interval(days => $1)`, [env.retentionDays]);
    await db.query(`delete from traces where id in (select id from traces order by start_time desc offset $1)`, [env.maxSummaries]);
  } finally {
    await db.query('select pg_advisory_unlock($1)', [RETENTION_LOCK]);
  }
}

/**
 * Before PostgreSQL, Rhizel kept data in JSON files in the data folder. Import them once,
 * then rename the files to `*.imported.json`.
 */
export async function importLegacyJson(db: Db): Promise<void> {
  const [done] = await db.query('select 1 from rhizel_meta where key = $1', ['legacy_json_import']);
  if (done) return;
  const file = (name: string) => path.join(env.dataDir, name);
  const read = <T>(name: string): T | undefined => {
    try {
      return JSON.parse(fs.readFileSync(file(name), 'utf8')) as T;
    } catch {
      return undefined;
    }
  };
  // Runs once (guarded by rhizel_meta). Live ingest may already be writing; inserts are idempotent on id.
  const summaries = read<TraceSummary[]>('summaries.json');
  const traces = read<TraceRecord[]>('traces.json');
  const incidents = read<{ incidents: Incident[] }>('incidents.json')?.incidents;

  if (summaries?.length || traces?.length || incidents?.length) {
    const started = Date.now();
    const full = new Map((traces ?? []).map((t) => [t.id, t]));
    const records = (summaries ?? []).map((s) => ({
      summary: { ...s, errors: s.errors ?? [], kindTime: s.kindTime ?? {} },
      payload: full.get(s.id) ?? null,
    }));
    const seen = new Set(records.map((r) => r.summary.id));
    for (const t of full.values()) if (!seen.has(t.id)) records.push({ summary: summarize(t), payload: t });
    for (let i = 0; i < records.length; i += 1000) await insertTraces(records.slice(i, i + 1000), db);
    if (incidents?.length) await insertIncidentRows(db, incidents);
    for (const name of ['summaries.json', 'traces.json', 'incidents.json']) {
      if (fs.existsSync(file(name))) fs.renameSync(file(name), file(name.replace('.json', '.imported.json')));
    }
    console.log(
      `[rhizel] imported ${records.length} traces and ${incidents?.length ?? 0} incidents from JSON in ${Date.now() - started}ms`,
    );
  }
  await db.query(`insert into rhizel_meta (key, value) values ($1, $2) on conflict (key) do nothing`, [
    'legacy_json_import',
    JSON.stringify({ at: new Date().toISOString() }),
  ]);
}
