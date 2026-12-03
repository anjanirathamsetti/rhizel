import 'server-only';
import { randomUUID } from 'node:crypto';
import type { AgentRunFeedback } from '@rhizel/shared/api-types';
import { getDb } from '../db/client';
import type { EvidencePack } from '../domain/evidence';

/**
 * Storage for what investigations produce and reuse: evidence packs (cached, rebuilt when they
 * expire), findings (the same error at the same commit is answered without a model call), and
 * people's feedback on runs (feeds the eval set).
 */

/* ----------------------------------- evidence cache ----------------------------------- */

export async function getStoredEvidence(key: string): Promise<EvidencePack | undefined> {
  const db = await getDb();
  const [r] = await db.query<{ pack: EvidencePack }>('select pack from ai_evidence_cache where key = $1 and expires_at > now()', [key]);
  return r?.pack;
}

export async function storeEvidence(key: string, pack: EvidencePack, ttlSeconds: number): Promise<void> {
  const db = await getDb();
  await db.query(
    `insert into ai_evidence_cache (key, application, pack, tokens, expires_at)
     values ($1, $2, $3::jsonb, $4, now() + make_interval(secs => $5))
     on conflict (key) do update set pack = excluded.pack, tokens = excluded.tokens, created_at = now(), expires_at = excluded.expires_at`,
    [key, pack.application, JSON.stringify(pack), pack.tokens, ttlSeconds],
  );
}

/* --------------------------------------- findings --------------------------------------- */

export interface FindingKey {
  agent: string;
  application: string;
  fingerprint: string;
  commitSha: string;
  graphVersion: string;
  promptVersion: string;
}

export interface Finding extends FindingKey {
  id: string;
  cause: Record<string, unknown>;
  confidence?: number;
  runId?: string;
  createdAt: number;
  expiresAt: number;
}

export interface NewFinding extends FindingKey {
  cause: Record<string, unknown>;
  confidence?: number;
  ttlHours?: number;
}

const KEY_FIELDS: (keyof FindingKey)[] = ['agent', 'application', 'fingerprint', 'commitSha', 'graphVersion', 'promptVersion'];
const MAX_CAUSE = 64 * 1024;

export function validateFindingKey(k: Partial<Record<keyof FindingKey, unknown>>): string | undefined {
  for (const f of KEY_FIELDS) {
    const v = k[f];
    if (typeof v !== 'string' || v.length > 200 || (f !== 'commitSha' && !v)) return `invalid ${f}`;
  }
  if (k.commitSha && !/^[0-9a-f]{7,64}$/i.test(k.commitSha as string)) return 'commitSha must be a git SHA';
  return undefined;
}

export function validateFinding(f: Partial<Record<keyof NewFinding, unknown>>): string | undefined {
  const keyProblem = validateFindingKey(f);
  if (keyProblem) return keyProblem;
  if (!f.cause || typeof f.cause !== 'object' || Array.isArray(f.cause)) return 'cause must be an object';
  if (JSON.stringify(f.cause).length > MAX_CAUSE) return 'cause is too large';
  if (f.confidence !== undefined && (typeof f.confidence !== 'number' || !(f.confidence >= 0 && f.confidence <= 1)))
    return 'confidence must be between 0 and 1';
  if (f.ttlHours !== undefined && (!Number.isFinite(f.ttlHours) || (f.ttlHours as number) <= 0 || (f.ttlHours as number) > 24 * 90))
    return 'ttlHours must be between 0 and 2160';
  return undefined;
}

interface FindingRow {
  id: string;
  agent: string;
  application: string;
  fingerprint: string;
  commit_sha: string;
  cause: Record<string, unknown>;
  confidence: number | null;
  graph_version: string;
  prompt_version: string;
  run_id: string | null;
  created_at: Date | string;
  expires_at: Date | string;
}

const toFinding = (r: FindingRow): Finding => ({
  id: r.id,
  agent: r.agent,
  application: r.application,
  fingerprint: r.fingerprint,
  commitSha: r.commit_sha,
  graphVersion: r.graph_version,
  promptVersion: r.prompt_version,
  cause: r.cause,
  confidence: r.confidence ?? undefined,
  runId: r.run_id ?? undefined,
  createdAt: new Date(r.created_at).getTime(),
  expiresAt: new Date(r.expires_at).getTime(),
});

/** A live finding for exactly this error, commit and agent version. */
export async function findFinding(k: FindingKey): Promise<Finding | undefined> {
  const db = await getDb();
  const [r] = await db.query<FindingRow>(
    `select * from ai_findings
      where agent = $1 and application = $2 and fingerprint = $3 and commit_sha = $4 and graph_version = $5 and prompt_version = $6
        and expires_at > now()`,
    [k.agent, k.application, k.fingerprint, k.commitSha, k.graphVersion, k.promptVersion],
  );
  return r ? toFinding(r) : undefined;
}

/** Saves (or replaces) the finding a run reached. Default lifetime 7 days. */
export async function saveFinding(runId: string, f: NewFinding): Promise<Finding> {
  const db = await getDb();
  const [r] = await db.query<FindingRow>(
    `insert into ai_findings (id, agent, application, fingerprint, commit_sha, cause, confidence, graph_version, prompt_version, run_id, expires_at)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, now() + make_interval(hours => $11))
     on conflict (agent, application, fingerprint, commit_sha, graph_version, prompt_version) do update set
       cause = excluded.cause, confidence = excluded.confidence, run_id = excluded.run_id,
       created_at = now(), expires_at = excluded.expires_at
     returning *`,
    [
      randomUUID(),
      f.agent,
      f.application,
      f.fingerprint,
      f.commitSha,
      JSON.stringify(f.cause),
      f.confidence ?? null,
      f.graphVersion,
      f.promptVersion,
      runId,
      Math.round(f.ttlHours ?? 24 * 7),
    ],
  );
  return toFinding(r);
}

/* --------------------------------------- feedback --------------------------------------- */

export function validateFeedback(b: Record<string, unknown> | undefined): string | undefined {
  if (!b || typeof b.helpful !== 'boolean') return 'helpful must be true or false';
  if (
    b.correctedCause !== undefined &&
    b.correctedCause !== null &&
    (typeof b.correctedCause !== 'string' || b.correctedCause.length > 4000)
  )
    return 'correctedCause must be text of at most 4000 characters';
  return undefined;
}

/** One vote per person per run; voting again replaces the earlier vote. */
export async function saveFeedback(
  runId: string,
  user: { id: string; name: string },
  f: { helpful: boolean; correctedCause?: string | null },
): Promise<void> {
  const db = await getDb();
  await db.query(
    `insert into ai_feedback (id, run_id, user_id, user_name, helpful, corrected_cause)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (run_id, user_id) do update set
       user_name = excluded.user_name, helpful = excluded.helpful, corrected_cause = excluded.corrected_cause, at = now()`,
    [randomUUID(), runId, user.id, user.name, f.helpful, f.correctedCause?.trim() || null],
  );
}

export async function feedbackForRun(runId: string, userId?: string): Promise<AgentRunFeedback> {
  const db = await getDb();
  const rows = await db.query<{
    user_id: string | null;
    user_name: string;
    helpful: boolean;
    corrected_cause: string | null;
    at: Date | string;
  }>('select user_id, user_name, helpful, corrected_cause, at from ai_feedback where run_id = $1 order by at desc', [runId]);
  const mine = userId ? rows.find((r) => r.user_id === userId) : undefined;
  return {
    helpful: rows.filter((r) => r.helpful).length,
    notHelpful: rows.filter((r) => !r.helpful).length,
    corrections: rows
      .filter((r) => r.corrected_cause)
      .slice(0, 20)
      .map((r) => ({ by: r.user_name, cause: r.corrected_cause!, at: new Date(r.at).getTime() })),
    mine: mine ? { helpful: mine.helpful, correctedCause: mine.corrected_cause ?? undefined } : undefined,
  };
}
