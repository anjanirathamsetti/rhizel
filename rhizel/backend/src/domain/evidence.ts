import type { SpanRecord, TraceRecord } from '@rhizel/types';
import type { AgentRunSubject, AppProject, ErrorGroup } from '@rhizel/shared/api-types';
import { errorIdOf } from './trace-summary';
import { redactor, type Redactor } from './redact';

/**
 * Evidence packs: everything an investigation starts from, gathered deterministically from stored
 * traces before any model is called. The pack is small (a token budget), redacted, and the same for
 * the same inputs, so it can be cached and reused, and model calls only see what's in it.
 */

export const EVIDENCE_VERSION = 1;
export const DEFAULT_EVIDENCE_TOKENS = 10_000;

export interface SpanDigest {
  id: string;
  name: string;
  kind: string;
  status: string;
  durationMs: number;
  /** distance from the root span */
  depth: number;
  args?: unknown;
  result?: unknown;
  error?: { name: string; message: string; status?: number };
  logs?: { level: string; message: string; data?: unknown }[];
  outbound?: { method: string; host: string; path: string; statusCode?: number };
  collapsed?: { count: number; errors: number };
}

export interface StackFrame {
  fn?: string;
  file: string;
  line?: number;
  column?: number;
}

export interface EvidenceSource {
  project: string;
  type: string;
  repo?: string;
  branch?: string;
  paths?: string[];
  allowPullRequests?: boolean;
  api?: { name: string; baseUrl: string; docsUrl: string };
  runbook?: { title: string; url: string };
}

export interface EvidencePack {
  version: number;
  builtAt: number;
  subject: { type: AgentRunSubject; id: string; label: string };
  application: string;
  environment?: string;
  /** what makes two investigations "the same problem": the error group id when there is one */
  fingerprint: string;
  errorGroup?: {
    id: string;
    name: string;
    message: string;
    spanName: string;
    status?: number;
    count: number;
    traces: number;
    users: number;
    firstSeen: number;
    lastSeen: number;
    routes: string[];
  };
  trace?: {
    id: string;
    name: string;
    kind: string;
    startTime: number;
    durationMs: number;
    status: string;
    http?: { method: string; route?: string; path: string; statusCode?: number };
    sdk?: { language: string; name: string; version?: string };
    spanCount: number;
    truncated?: boolean;
    failingSpanId?: string;
    /** root → failing span */
    path: SpanDigest[];
    /** calls made by the failing span, and the calls just before it under the same parent */
    around: SpanDigest[];
    outbound: SpanDigest[];
  };
  /** application frames of the failing span's stack (library frames removed) */
  stack: StackFrame[];
  /** a successful request on the same route, limited to the functions on the failing path */
  comparison?: { traceId: string; durationMs: number; path: SpanDigest[] };
  sources: EvidenceSource[];
  /** what was left out or shortened, so the model knows what it isn't seeing */
  notes: string[];
  tokens: number;
}

export interface EvidenceInput {
  subject: { type: AgentRunSubject; id: string; label: string };
  application?: string;
  errorGroup?: ErrorGroup;
  trace?: TraceRecord;
  healthy?: TraceRecord;
  projects?: AppProject[];
  privacy?: { redact: boolean; includeValues: boolean; extraRedactKeys: string };
  maxTokens?: number;
  now?: number;
}

/* ------------------------------------- trimming ------------------------------------- */

interface Limits {
  depth: number;
  str: number;
  items: number;
  keys: number;
}
const FULL: Limits = { depth: 4, str: 300, items: 5, keys: 20 };
const TIGHT: Limits = { depth: 3, str: 120, items: 3, keys: 10 };

/** Shortens a captured value: depth, string length, array items and object keys are all capped. */
export function trimValue(v: unknown, l: Limits = FULL, depth = 0): unknown {
  if (typeof v === 'string') return v.length > l.str ? `${v.slice(0, l.str)}…(+${v.length - l.str} chars)` : v;
  if (v === null || typeof v !== 'object') return v;
  if (depth >= l.depth) return Array.isArray(v) ? `[array(${v.length})]` : '{…}';
  if (Array.isArray(v)) {
    const head = v.slice(0, l.items).map((x) => trimValue(x, l, depth + 1));
    return v.length > l.items ? [...head, `…(+${v.length - l.items} more)`] : head;
  }
  const entries = Object.entries(v);
  const out: Record<string, unknown> = {};
  for (const [k, x] of entries.slice(0, l.keys)) out[k] = trimValue(x, l, depth + 1);
  if (entries.length > l.keys) out['…'] = `+${entries.length - l.keys} more keys`;
  return out;
}

export const estimateTokens = (v: unknown) => Math.ceil(JSON.stringify(v).length / 4);

/* --------------------------------------- stacks --------------------------------------- */

const LIBRARY_FRAME = /node_modules|node:internal|internal\/|site-packages|dist-packages|<frozen |\/lib\/python\d|^node:/;

/** Application frames from a Node or Python stack trace, innermost first, at most `max`. */
export function parseStack(stack: string | undefined, max = 8): StackFrame[] {
  if (!stack) return [];
  const frames: StackFrame[] = [];
  const py: StackFrame[] = [];
  for (const line of stack.split('\n')) {
    let m = /^\s*at (?:(?:async )?(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/.exec(line);
    if (m) {
      frames.push({ fn: m[1], file: m[2], line: Number(m[3]), column: Number(m[4]) });
      continue;
    }
    m = /^\s*File "(.+?)", line (\d+)(?:, in (.+))?/.exec(line);
    if (m) py.push({ file: m[1], line: Number(m[2]), fn: m[3]?.trim() });
  }
  // Python prints the innermost frame last
  const all = [...frames, ...py.reverse()];
  return all.filter((f) => !LIBRARY_FRAME.test(f.file)).slice(0, max);
}

/* --------------------------------------- spans --------------------------------------- */

/** The span where the error started: an errored span none of whose children errored (earliest wins). */
export function failingSpan(trace: TraceRecord, preferName?: string): SpanRecord | undefined {
  const errored = trace.spans.filter((s) => s.status === 'error' || s.error);
  if (!errored.length) return undefined;
  const parents = new Set(errored.map((s) => s.parentId));
  const origins = errored.filter((s) => !parents.has(s.id)).sort((a, b) => a.start - b.start);
  const named = preferName ? (origins.find((s) => s.name === preferName) ?? errored.find((s) => s.name === preferName)) : undefined;
  return named ?? origins[0] ?? errored[0];
}

function pathTo(trace: TraceRecord, span: SpanRecord): SpanRecord[] {
  const byId = new Map(trace.spans.map((s) => [s.id, s]));
  const path: SpanRecord[] = [];
  for (let s: SpanRecord | undefined = span; s && path.length < 50; s = s.parentId ? byId.get(s.parentId) : undefined) path.unshift(s);
  return path;
}

function depthOf(trace: TraceRecord): (s: SpanRecord) => number {
  const byId = new Map(trace.spans.map((s) => [s.id, s]));
  const memo = new Map<string, number>();
  const depth = (s: SpanRecord): number => {
    if (memo.has(s.id)) return memo.get(s.id)!;
    const p = s.parentId ? byId.get(s.parentId) : undefined;
    const d = p && memo.size < 10_000 ? depth(p) + 1 : 0;
    memo.set(s.id, d);
    return d;
  };
  return depth;
}

const pathOnly = (url: string) => {
  try {
    return new URL(url, 'http://x').pathname;
  } catch {
    return url.split('?')[0];
  }
};

interface DigestOpts {
  values: boolean;
  logs: boolean;
  limits: Limits;
  r: Redactor | undefined;
}

function digest(s: SpanRecord, depth: number, o: DigestOpts): SpanDigest {
  const clean = <T>(v: T): T => (o.r ? o.r.value(v) : v);
  const text = (v: string) => (o.r ? o.r.text(v) : v);
  const d: SpanDigest = { id: s.id, name: s.name, kind: s.kind, status: s.status, durationMs: Math.round(s.duration * 10) / 10, depth };
  if (o.values && s.args !== undefined) d.args = trimValue(clean(s.args), o.limits);
  if (o.values && s.result !== undefined) d.result = trimValue(clean(s.result), o.limits);
  if (s.error) d.error = { name: s.error.name, message: text(s.error.message).slice(0, 500), status: s.error.status };
  if (o.logs && s.logs?.length) {
    const ranked = [...s.logs].sort((a, b) => rank(a.level) - rank(b.level)).slice(0, 10);
    d.logs = ranked.map((l) => ({
      level: l.level,
      message: text(l.message).slice(0, o.limits.str),
      ...(o.values && l.data !== undefined ? { data: trimValue(clean(l.data), TIGHT) } : {}),
    }));
  }
  if (s.outbound)
    d.outbound = { method: s.outbound.method, host: s.outbound.host, path: pathOnly(s.outbound.url), statusCode: s.outbound.statusCode };
  if (s.collapsed) d.collapsed = { count: s.collapsed.count, errors: s.collapsed.errors };
  return d;
}

const rank = (level: string) => ({ error: 0, warn: 1, info: 2, log: 3, debug: 4 })[level] ?? 5;

/* -------------------------------------- the pack -------------------------------------- */

function sourcesOf(projects: AppProject[] | undefined): EvidenceSource[] {
  const out: EvidenceSource[] = [];
  for (const p of projects ?? [])
    for (const s of p.sources) {
      if (s.kind === 'repository')
        out.push({
          project: p.name,
          type: p.type,
          repo: s.repo,
          branch: s.branch,
          paths: s.paths,
          allowPullRequests: s.allowPullRequests,
        });
      else if (s.kind === 'api') out.push({ project: p.name, type: p.type, api: { name: s.name, baseUrl: s.baseUrl, docsUrl: s.docsUrl } });
      else out.push({ project: p.name, type: p.type, runbook: { title: s.title, url: s.url } });
    }
  return out;
}

/**
 * Builds the pack, then shrinks it until it fits `maxTokens`: shorter values first, then fewer
 * neighbouring calls, then no comparison request. Each cut is recorded in `notes`.
 */
export function buildEvidencePack(input: EvidenceInput): EvidencePack {
  const privacy = input.privacy ?? { redact: true, includeValues: true, extraRedactKeys: '' };
  const r = privacy.redact ? redactor(privacy.extraRedactKeys) : undefined;
  const maxTokens = input.maxTokens ?? DEFAULT_EVIDENCE_TOKENS;
  const { trace, errorGroup: g, healthy } = input;
  const application = input.application || g?.applications[0] || trace?.application || trace?.service || '';
  const failing = trace ? failingSpan(trace, g?.spanName) : undefined;

  // the innermost span on the failing path that carries an error object names the problem
  const thrower = trace && failing ? [...pathTo(trace, failing)].reverse().find((s) => s.error) : undefined;
  const fingerprint = g
    ? g.id
    : thrower?.error
      ? errorIdOf(application, { spanName: thrower.name, name: thrower.error.name, message: thrower.error.message })
      : `${input.subject.type}:${input.subject.id}`;

  const notes: string[] = [];
  if (!privacy.includeValues) notes.push('Argument and return values are not shared with AI (AI settings → privacy).');
  if (!g && (input.subject.type === 'error-group' || input.subject.type === 'incident'))
    notes.push('The error group was not found in stored traces (it may have been pruned).');
  if (!trace) notes.push(g ? 'No stored call tree for this error group (payloads may have been pruned).' : 'No trace for this subject.');
  if (trace?.truncated) notes.push(`The trace hit the SDK span limit; ${trace.droppedSpans ?? 'some'} calls were not recorded.`);
  if (trace?.valuesTruncated) notes.push('Some arguments were not captured because the trace used up its capture budget.');

  const build = (level: 0 | 1 | 2 | 3): EvidencePack => {
    const o: DigestOpts = { values: privacy.includeValues, logs: level < 3, limits: level === 0 ? FULL : TIGHT, r };
    let traceDigest: EvidencePack['trace'];
    if (trace) {
      const depth = depthOf(trace);
      const path = failing ? pathTo(trace, failing) : trace.spans.slice(0, 1);
      const onPath = new Set(path.map((s) => s.id));
      const aroundMax = [10, 6, 3, 2][level];
      const children = failing ? trace.spans.filter((s) => s.parentId === failing.id) : [];
      const before = failing
        ? trace.spans.filter((s) => s.parentId === failing.parentId && s.id !== failing.id && s.start <= failing.start).slice(-aroundMax)
        : [];
      const around = [...before, ...children].filter((s) => !onPath.has(s.id)).slice(0, aroundMax);
      const outbound = trace.spans
        .filter((s) => s.outbound)
        .sort((a, b) => Number(b.status === 'error') - Number(a.status === 'error') || a.start - b.start)
        .slice(0, [15, 10, 5, 3][level]);
      const http = trace.http;
      traceDigest = {
        id: trace.id,
        name: trace.name,
        kind: trace.kind,
        startTime: trace.startTime,
        durationMs: Math.round(trace.duration),
        status: trace.status,
        http: http ? { method: http.method, route: http.route, path: pathOnly(http.url), statusCode: http.statusCode } : undefined,
        sdk: trace.sdk ? { language: trace.sdk.language, name: trace.sdk.name, version: trace.sdk.version } : undefined,
        spanCount: trace.spans.length,
        truncated: trace.truncated || undefined,
        failingSpanId: failing?.id,
        path: path.map((s) => digest(s, depth(s), o)),
        around: around.map((s) => digest(s, depth(s), { ...o, logs: false })),
        outbound: outbound.map((s) => digest(s, depth(s), { ...o, values: false, logs: false })),
      };
    }
    let comparison: EvidencePack['comparison'];
    if (healthy && trace && failing && level < 3) {
      const names = new Set(pathTo(trace, failing).map((s) => s.name));
      const hd = depthOf(healthy);
      const same = healthy.spans.filter((s) => names.has(s.name)).slice(0, 12);
      if (same.length)
        comparison = {
          traceId: healthy.id,
          durationMs: Math.round(healthy.duration),
          path: same.map((s) => digest(s, hd(s), { ...o, logs: false, limits: level === 0 ? FULL : TIGHT })),
        };
    }
    const pack: EvidencePack = {
      version: EVIDENCE_VERSION,
      builtAt: input.now ?? Date.now(),
      subject: input.subject,
      application,
      environment: trace?.environment,
      fingerprint,
      errorGroup: g && {
        id: g.id,
        name: g.name,
        message: r ? r.text(g.message) : g.message,
        spanName: g.spanName,
        status: g.status,
        count: g.count,
        traces: g.traces,
        users: g.users,
        firstSeen: g.firstSeen,
        lastSeen: g.lastSeen,
        routes: g.routes.filter(Boolean).slice(0, 10),
      },
      trace: traceDigest,
      stack: parseStack(thrower?.error?.stack ? (r ? r.text(thrower.error.stack) : thrower.error.stack) : undefined, level < 2 ? 8 : 4),
      comparison,
      sources: sourcesOf(input.projects),
      notes: [...notes],
      tokens: 0,
    };
    if (level >= 1) pack.notes.push('Values were shortened to fit the evidence budget.');
    if (level >= 2) pack.notes.push('Fewer neighbouring calls and stack frames were kept to fit the evidence budget.');
    if (level >= 3 && healthy) pack.notes.push('The comparison request and log lines were left out to fit the evidence budget.');
    pack.tokens = estimateTokens(pack);
    return pack;
  };

  let pack = build(0);
  for (const level of [1, 2, 3] as const) {
    if (pack.tokens <= maxTokens) break;
    pack = build(level);
  }
  return pack;
}
