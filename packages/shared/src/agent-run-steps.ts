/**
 * Turns an agent run's recorded steps and model calls into the plain-English step list the run page
 * shows, grouped by phase, and pulls the high-level parts (root cause, fix, diff) out of its summary.
 *
 * The worker records three kinds of entries:
 * - a step per finished graph node (`tool` = node name, `input` = `{ node }`, `output` = its note),
 * - a step per guarded tool call (`tool` = gateway or Rhizel tool name),
 * - a usage row per model call (`node`, `model`, tokens, latency), exposed as `modelCalls`.
 * Tool steps are recorded before the node they ran in finishes, so each belongs to the next node step.
 */
import type { AgentRunDetail, AgentRunModelCall, AgentRunOutcome, AgentRunStep } from './api-types';
import { AGENT_TOOLS } from './config-defaults';

export type RunRowKind = 'model' | 'tool' | 'write' | 'step';
export type RunRowStatus = 'ok' | 'refused' | 'error';
export type RunPhaseId = 'evidence' | 'investigate' | 'synthesize' | 'pr' | 'other';

export interface RunRow {
  key: string;
  kind: RunRowKind;
  status: RunRowStatus;
  /** what the agent did, in plain English */
  did: string;
  /** what came of it, in plain English */
  found: string;
  /** milliseconds after the run started */
  startMs: number;
  durationMs?: number;
  /** the recorded step (tool calls and graph nodes) */
  step?: AgentRunStep;
  /** the model call (model rows) */
  call?: AgentRunModelCall;
  /** graph node the row belongs to, when known */
  node?: string;
}

export interface RunPhase {
  id: RunPhaseId;
  label: string;
  rows: RunRow[];
}

const PHASES: { id: RunPhaseId; label: string }[] = [
  { id: 'evidence', label: 'Evidence and triage' },
  { id: 'investigate', label: 'Investigate' },
  { id: 'synthesize', label: 'Synthesize' },
  { id: 'pr', label: 'Pull request' },
  { id: 'other', label: 'Other' },
];

const NODE_PHASE: Record<string, RunPhaseId> = {
  load_evidence: 'evidence',
  dedupe: 'evidence',
  triage: 'evidence',
  investigate: 'investigate',
  synthesize: 'synthesize',
  save: 'synthesize',
  propose_fix: 'pr',
  approval_gate: 'pr',
  open_pr: 'pr',
  finalize: 'other',
};

/** graph nodes whose work is shown by their model calls, so the node's own row is left out when those exist */
const MODEL_NODES = new Set(['triage', 'investigate', 'synthesize']);
const HIDDEN_NODES = new Set(['finalize']);

const OUTCOME_WORDS: Record<AgentRunOutcome, string> = {
  'root-cause': 'Root cause found',
  'fix-suggested': 'Fix suggested',
  'pr-opened': 'Pull request opened',
  'no-cause': 'No cause found',
};

const TOOL_LABEL = new Map<string, { label: string; writes?: boolean }>(AGENT_TOOLS.map((t) => [t.id, t]));

/* ----------------------------------------- helpers ----------------------------------------- */

export function isNodeStep(step: AgentRunStep): boolean {
  const input = step.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const keys = Object.keys(input);
  return keys.length === 1 && (input as Record<string, unknown>).node === step.tool;
}

/** `github-get_file_contents` → `get_file_contents`; names without a server prefix are unchanged */
export function bareToolName(name: string): string {
  const m = /^[a-z0-9]+(?:__|[-.:/])(.+)$/i.exec(name);
  return m ? m[1]! : name;
}

function field(input: unknown, ...keys: string[]): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  for (const k of keys) {
    const v = (input as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  return undefined;
}

const baseName = (path: string) => path.split('/').filter(Boolean).pop() ?? path;
const shortId = (id: string) => (id.length > 12 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id);
const humanize = (name: string) => {
  const words = name.replace(/[_\-.:/]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
};
const clip = (text: string, max = 160) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

export function stepStatus(output?: string): RunRowStatus {
  if (!output) return 'ok';
  if (/^refused\b/i.test(output.trimStart())) return 'refused';
  if (/^error\b/i.test(output.trimStart())) return 'error';
  return 'ok';
}

/** A short, plain description of a tool's result. */
export function describeResult(output: string | undefined, bare?: string): string {
  if (output === undefined || output === '') return 'No result recorded';
  const text = output.trim();
  const status = stepStatus(text);
  if (status === 'refused') return `Blocked: ${clip(text.replace(/^refused[:\s]*/i, ''))}`;
  if (status === 'error') return `Failed: ${clip(text.replace(/^error[:\s]*/i, ''))}`;
  if (text[0] === '[' || text[0] === '{') {
    try {
      const v = JSON.parse(text) as unknown;
      if (Array.isArray(v)) return plural(v.length, 'result');
      if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (typeof o.total_count === 'number') return plural(o.total_count, 'result');
        for (const k of ['items', 'results', 'traces', 'commits', 'spans']) {
          if (Array.isArray(o[k])) return plural((o[k] as unknown[]).length, k === 'items' || k === 'results' ? 'result' : k.slice(0, -1));
        }
        for (const k of ['html_url', 'url', 'title', 'message']) {
          if (typeof o[k] === 'string' && o[k]) return clip(o[k] as string);
        }
        const scalars = Object.entries(o)
          .filter(([, v]) => typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 60))
          .slice(0, 3)
          .map(([k, v]) => `${humanize(k.replace(/([a-z])([A-Z])/g, '$1 $2')).toLowerCase()}: ${String(v)}`);
        if (scalars.length) return clip(scalars.join(' · '));
      }
      return 'Returned data';
    } catch {
      // not JSON after all: fall through to text
    }
  }
  if (bare === 'get_file_contents' || bare === 'read_file') {
    const lines = text.split(/\r?\n/).length;
    return plural(lines, 'line');
  }
  return clip(firstLine(text));
}

function toolKind(name: string, bare: string): RunRowKind {
  if (TOOL_LABEL.get(bare)?.writes || TOOL_LABEL.get(name)?.writes) return 'write';
  return /^(create|update|delete|push|merge|fork|add|remove|close)(_|$)/i.test(bare) ? 'write' : 'tool';
}

/** What a tool call did, in plain English. */
export function describeToolCall(name: string, input: unknown): string {
  const bare = bareToolName(name);
  const path = field(input, 'path', 'file');
  const repo = field(input, 'repo') && field(input, 'owner') ? `${field(input, 'owner')}/${field(input, 'repo')}` : field(input, 'repo');
  switch (bare) {
    case 'search_traces': {
      const route = field(input, 'route');
      const method = field(input, 'method');
      const failing = field(input, 'status') === 'error';
      return `Searched recent ${failing ? 'failed ' : ''}requests${route ? ` to ${method ? `${method} ` : ''}${route}` : ''}`;
    }
    case 'get_trace': {
      const id = field(input, 'trace_id', 'traceId', 'id');
      return id ? `Opened trace ${shortId(id)}` : 'Opened a trace';
    }
    case 'get_error_group':
      return 'Read the error group';
    case 'get_file_contents':
    case 'read_file':
      return path ? `Read ${baseName(path)}${repo ? ` in ${repo}` : ''}` : 'Read a file';
    case 'search_code': {
      const q = field(input, 'query', 'q')
        ?.replace(/\b(repo|org|user):\S+/g, '')
        .trim();
      return q ? `Searched code for “${clip(q, 60)}”` : 'Searched code';
    }
    case 'list_commits':
      return `Checked recent commits${path ? ` to ${baseName(path)}` : repo ? ` in ${repo}` : ''}`;
    case 'create_branch': {
      const branch = field(input, 'branch', 'ref');
      return branch ? `Created branch ${branch}` : 'Created a branch';
    }
    case 'create_or_update_file':
    case 'push_files':
      return path ? `Committed a change to ${baseName(path)}` : 'Committed the change';
    case 'create_pull_request': {
      const title = field(input, 'title');
      return title ? `Opened a pull request: ${clip(title, 70)}` : 'Opened a pull request';
    }
    default:
      return TOOL_LABEL.get(bare)?.label ?? humanize(bare);
  }
}

function findingFromNote(note: string): string {
  const m = /^([a-z-]+) \((\d+)%\)/i.exec(note);
  if (m && m[1]! in OUTCOME_WORDS) return `${OUTCOME_WORDS[m[1] as AgentRunOutcome]}, ${m[2]}% confident`;
  return clip(note);
}

const NODE_DID: Record<string, string> = {
  load_evidence: 'Gathered the evidence',
  dedupe: 'Looked for an earlier answer to this error',
  triage: 'Checked whether this error needs investigating',
  investigate: 'Investigated',
  synthesize: 'Wrote the finding',
  save: 'Stored the finding for reuse',
  propose_fix: 'Prepared a pull request',
  approval_gate: 'Waited for approval',
  open_pr: 'Opened the pull request',
};

function nodeFound(node: string, note: string): string {
  if (!note) return 'Done';
  if (node === 'load_evidence') return clip(note.replace(/^evidence:\s*/i, ''));
  if (node === 'triage') return clip(note.replace(/^triage:\s*/i, ''));
  if (node === 'synthesize') return findingFromNote(note);
  return clip(note);
}

/* ----------------------------------------- timeline ----------------------------------------- */

/** The run's steps and model calls as phases of plain-English rows, each phase in time order. */
export function buildRunTimeline(run: Pick<AgentRunDetail, 'steps' | 'modelCalls' | 'startedAt' | 'createdAt'>): RunPhase[] {
  const origin = run.startedAt ?? run.createdAt;
  const offset = (end: number, duration = 0) => Math.max(0, end - duration - origin);
  const rows = new Map<RunPhaseId, RunRow[]>();
  const push = (phase: RunPhaseId, row: RunRow) => rows.set(phase, [...(rows.get(phase) ?? []), row]);

  const calls = run.modelCalls ?? [];
  const nodesWithCalls = new Set(calls.map((c) => c.node));
  const notes = new Map<string, string>();

  const steps = [...run.steps].sort((a, b) => a.seq - b.seq);
  let pending: RunRow[] = [];
  for (const step of steps) {
    if (isNodeStep(step)) {
      const node = step.tool;
      const phase = NODE_PHASE[node] ?? 'other';
      for (const row of pending) push(phase, { ...row, node });
      pending = [];
      notes.set(node, step.output ?? '');
      if (HIDDEN_NODES.has(node) || (MODEL_NODES.has(node) && nodesWithCalls.has(node))) continue;
      push(phase, {
        key: `s${step.seq}`,
        kind: 'step',
        status: 'ok',
        did: NODE_DID[node] ?? humanize(node),
        found: nodeFound(node, step.output ?? ''),
        startMs: offset(step.at, step.durationMs),
        durationMs: step.durationMs,
        step,
        node,
      });
      continue;
    }
    const bare = bareToolName(step.tool);
    pending.push({
      key: `s${step.seq}`,
      kind: toolKind(step.tool, bare),
      status: stepStatus(step.output),
      did: describeToolCall(step.tool, step.input),
      found: describeResult(step.output, bare),
      startMs: offset(step.at, step.durationMs),
      durationMs: step.durationMs || undefined,
      step,
    });
  }
  // tool calls of a node that has not finished yet (the run is still going)
  for (const row of pending) push(row.kind === 'write' ? 'pr' : 'investigate', row);

  // model calls, described with what followed them
  const investigateTools = (rows.get('investigate') ?? []).filter((r) => r.kind !== 'step').map((r) => r.startMs);
  const investigateCalls = calls.filter((c) => c.node === 'investigate').map((c) => c.at);
  let investigateIndex = 0;
  calls.forEach((call, i) => {
    const phase = NODE_PHASE[call.node] ?? 'other';
    const startMs = offset(call.at, call.latencyMs);
    const lastOfNode = !calls.slice(i + 1).some((c) => c.node === call.node);
    let did = NODE_DID[call.node] ?? `Model call in ${humanize(call.node)}`;
    let found = lastOfNode && notes.get(call.node) ? nodeFound(call.node, notes.get(call.node)!) : call.model;
    if (call.node === 'investigate') {
      const k = investigateIndex++;
      const next = investigateCalls[k + 1] ?? Infinity;
      const end = call.at - origin;
      const asked = investigateTools.filter((t) => t >= end - 5 && t < next - origin).length;
      did = k === 0 ? 'Planned the investigation' : 'Decided what to look at next';
      found = asked ? `Asked for ${plural(asked, 'tool call')}` : 'Finished investigating';
    }
    push(phase, { key: `m${i}`, kind: 'model', status: 'ok', did, found, startMs, durationMs: call.latencyMs, call, node: call.node });
  });

  return PHASES.flatMap(({ id, label }) => {
    const list = rows.get(id);
    if (!list?.length) return [];
    // stable sort by start time; ties keep recording order
    const sorted = list.map((r, i) => [r, i] as const).sort((a, b) => a[0].startMs - b[0].startMs || a[1] - b[1]);
    return [{ id, label, rows: sorted.map(([r]) => r) }];
  });
}

/** Time after the run started: `4.2s` under a minute, `m:ss` from there on. */
export function formatRunOffset(ms: number): string {
  if (ms < 60_000) return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/* ------------------------------------------ summary ------------------------------------------ */

export interface FindingParts {
  rootCause?: string;
  fix?: string;
  diff?: string;
  files: string[];
  added: number;
  removed: number;
  repo?: string;
}

function sections(markdown: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = markdown.split(/^###\s+(.+)$/m);
  for (let i = 1; i < parts.length; i += 2) out.set(parts[i]!.trim().toLowerCase(), (parts[i + 1] ?? '').trim());
  return out;
}

const withoutFences = (text: string) => text.replace(/```[\s\S]*?```/g, '').trim();

/** The headline parts of an RCA summary: root cause, fix in words, diff and its size, target repository. */
export function parseFindingSummary(summary?: string): FindingParts {
  const parts: FindingParts = { files: [], added: 0, removed: 0 };
  if (!summary) return parts;
  const s = sections(summary);
  const root = s.get('root cause');
  if (root)
    parts.rootCause = withoutFences(root)
      .split(/\n\s*\n/)[0]!
      .trim();
  else {
    const line = withoutFences(summary)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && !/^[-*•]\s/.test(l) && !/^\d+[.)]\s/.test(l));
    if (line) parts.rootCause = line.replace(/^(Root cause|Summary):\s*/i, '');
  }
  const fixSection = s.get('suggested fix') ?? s.get('proposed pull request');
  if (fixSection) {
    const words = withoutFences(fixSection)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^[-*•]\s/.test(l));
    if (words.length) parts.fix = words.join(' ');
  }
  const diff = /```diff\n([\s\S]*?)```/.exec(summary)?.[1];
  if (diff?.trim()) {
    parts.diff = diff.replace(/\n$/, '');
    for (const line of parts.diff.split('\n')) {
      if (line.startsWith('+++ ')) {
        const path = line.slice(4).replace(/^b\//, '').trim();
        if (path && path !== '/dev/null') parts.files.push(path);
      } else if (line.startsWith('+') && !line.startsWith('+++')) parts.added++;
      else if (line.startsWith('-') && !line.startsWith('---')) parts.removed++;
    }
  }
  parts.repo = /\*\*Repository:\*\*\s*`([^`]+)`/.exec(summary)?.[1];
  return parts;
}
