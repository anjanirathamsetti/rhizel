import 'server-only';
import type { AgentRun, ErrorGroup } from '@rhizel/shared/api-types';
import type { TraceRecord } from '@rhizel/types';
import { buildEvidencePack, DEFAULT_EVIDENCE_TOKENS, EVIDENCE_VERSION, type EvidencePack } from '../domain/evidence';
import { getStoredEvidence, storeEvidence } from '../repositories/ai-evidence-repository';
import { getConfig } from '../repositories/config-repository';
import { getLocalIncident } from '../repositories/incident-repository';
import { getApplicationSources } from '../repositories/source-repository';
import { errorIdsForTrace, getErrorGroup, getTrace, latestHealthyTrace, pageTraces } from '../repositories/trace-repository';
import { cached, cacheKey } from './cache';

/** Packs are rebuilt after this long, so new occurrences and new sources show up. */
export const EVIDENCE_TTL_SECONDS = 15 * 60;

interface Resolved {
  group?: ErrorGroup;
  traceId?: string;
}

/** What the run is about, as an error group and/or one trace. */
async function resolveSubject(run: AgentRun): Promise<Resolved> {
  switch (run.subjectType) {
    case 'error-group': {
      const group = await getErrorGroup(run.subjectId);
      return { group, traceId: run.traceId ?? group?.sampleTraceId };
    }
    case 'trace': {
      const [errorId] = await errorIdsForTrace(run.subjectId);
      return { group: errorId ? await getErrorGroup(errorId) : undefined, traceId: run.subjectId };
    }
    case 'incident': {
      const incident = await getLocalIncident(run.subjectId);
      const group = incident?.errorId ? await getErrorGroup(incident.errorId) : undefined;
      return { group, traceId: run.traceId ?? group?.sampleTraceId };
    }
    default:
      return { traceId: run.traceId };
  }
}

/**
 * The evidence pack for a run, cached in memory and in Postgres (`ai_evidence_cache`) so retries,
 * resumed runs and other replicas don't rebuild it. The key includes the privacy settings, so a
 * settings change never serves a pack built under looser rules.
 */
export async function evidenceForRun(run: AgentRun, maxTokens = DEFAULT_EVIDENCE_TOKENS): Promise<EvidencePack> {
  const { privacy } = await getConfig('ai');
  const settings = { redact: privacy.redact, includeValues: privacy.includeValues, extraRedactKeys: privacy.extraRedactKeys };
  const key = cacheKey(
    'evidence',
    { v: EVIDENCE_VERSION, type: run.subjectType, id: run.subjectId, traceId: run.traceId ?? null, settings, maxTokens },
    { app: run.application ?? '-' },
  );
  return cached(key, EVIDENCE_TTL_SECONDS, async () => {
    const stored = await getStoredEvidence(key);
    if (stored) return stored;
    const { group, traceId } = await resolveSubject(run);
    const trace: TraceRecord | undefined = traceId ? await getTrace(traceId) : undefined;
    const application = run.application || group?.applications[0] || trace?.application || trace?.service || '';
    const healthy =
      trace && application
        ? await latestHealthyTrace({
            application,
            method: trace.http?.method,
            route: trace.http?.route,
            name: trace.name,
            exclude: trace.id,
          })
        : undefined;
    const sources = application ? await getApplicationSources(application) : undefined;
    // the project that produced the trace first, so code reads start in the right place
    const projects = [...(sources?.projects ?? [])].sort((a, b) => Number(b.name === trace?.project) - Number(a.name === trace?.project));
    const pack = buildEvidencePack({
      subject: { type: run.subjectType, id: run.subjectId, label: run.subjectLabel },
      application,
      errorGroup: group,
      trace,
      healthy,
      projects,
      privacy: settings,
      maxTokens,
    });
    await storeEvidence(key, pack, EVIDENCE_TTL_SECONDS);
    return pack;
  });
}

async function privacySettings() {
  const { privacy } = await getConfig('ai');
  return { redact: privacy.redact, includeValues: privacy.includeValues, extraRedactKeys: privacy.extraRedactKeys };
}

export interface TraceHit {
  id: string;
  startTime: number;
  durationMs: number;
  status: string;
  method?: string;
  route?: string;
  statusCode?: number;
  spanCount: number;
  errorCount: number;
  errors: string[];
}

export interface TraceSearch {
  route?: string;
  method?: string;
  status?: 'ok' | 'error';
  from?: number;
  to?: number;
  limit?: number;
}

/** Requests of the run's application only (agents never see other applications' traces). */
export async function searchTracesForRun(run: AgentRun, q: TraceSearch): Promise<TraceHit[]> {
  if (!run.application) return [];
  const { traces } = await pageTraces({
    application: run.application,
    route: q.route,
    method: q.method,
    status: q.status,
    from: q.from,
    to: q.to,
    limit: Math.min(q.limit ?? 10, 20),
    sort: 'time',
    order: 'desc',
  });
  return traces.map((t) => ({
    id: t.id,
    startTime: t.startTime,
    durationMs: Math.round(t.duration),
    status: t.status,
    method: t.method,
    route: t.route,
    statusCode: t.statusCode,
    spanCount: t.spanCount,
    errorCount: t.errorCount,
    errors: t.errors.slice(0, 3).map((e) => `${e.name} in ${e.spanName}`),
  }));
}

/** One call tree of the run's application, digested like the evidence pack (redacted and trimmed). */
export async function traceForRun(run: AgentRun, traceId: string, maxTokens = 4000) {
  const trace = await getTrace(traceId);
  if (!trace || (run.application && (trace.application ?? trace.service) !== run.application)) return undefined;
  const pack = buildEvidencePack({
    subject: { type: 'trace', id: trace.id, label: trace.name },
    application: run.application,
    trace,
    privacy: await privacySettings(),
    maxTokens,
  });
  return { trace: pack.trace!, stack: pack.stack, notes: pack.notes, tokens: pack.tokens };
}
