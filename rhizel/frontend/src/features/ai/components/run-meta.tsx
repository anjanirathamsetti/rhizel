'use client';
import { AlertTriangle, CircleSlash, ExternalLink, GitPullRequest, type LucideIcon, Sparkles, Target, Zap } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { AgentRun, AgentRunOutcome, AgentRunStatus } from '@rhizel/shared/api-types';

/** Labels, colored badges, and shared helpers for the Runs table, hover card, Run Detail page, and PDF reports. */

export const TRIGGER_LABEL: Record<string, string> = {
  'new-error-group': 'New error',
  regression: 'Regression',
  'slo-breach': 'SLO breach',
  incident: 'Incident',
  manual: 'On request',
};

export const STATUS: Record<AgentRunStatus, { label: string; className: string; dot: string }> = {
  queued: { label: 'Queued', className: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground/60' },
  running: { label: 'Running', className: 'bg-sky-500/10 text-sky-700 dark:text-sky-300', dot: 'bg-sky-500 animate-pulse' },
  awaiting_approval: {
    label: 'Needs approval',
    className: 'bg-amber-500/10 text-amber-700 dark:text-amber-300',
    dot: 'bg-amber-500',
  },
  succeeded: { label: 'Succeeded', className: 'bg-success/12 text-success', dot: 'bg-success' },
  failed: { label: 'Failed', className: 'bg-destructive/12 text-destructive', dot: 'bg-destructive' },
  cancelled: { label: 'Cancelled', className: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground/40' },
};

export const OUTCOME: Record<AgentRunOutcome, string> = {
  'root-cause': 'Root cause',
  'fix-suggested': 'Fix suggested',
  'pr-opened': 'PR opened',
  'no-cause': 'No cause found',
};

export const OUTCOME_STYLE: Record<AgentRunOutcome, { label: string; className: string; icon: LucideIcon }> = {
  'pr-opened': {
    label: 'PR opened',
    className: 'border-emerald-500/25 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
    icon: GitPullRequest,
  },
  'fix-suggested': {
    label: 'Fix suggested',
    className: 'border-violet-500/25 bg-violet-500/12 text-violet-700 dark:text-violet-300',
    icon: Sparkles,
  },
  'root-cause': {
    label: 'Root cause',
    className: 'border-sky-500/25 bg-sky-500/12 text-sky-700 dark:text-sky-300',
    icon: Target,
  },
  'no-cause': {
    label: 'No cause found',
    className: 'border-amber-500/25 bg-amber-500/12 text-amber-700 dark:text-amber-300',
    icon: CircleSlash,
  },
};

export const SUBJECT: Record<string, string> = { 'error-group': 'Error group', trace: 'Trace', incident: 'Incident', slo: 'SLO' };

export function initials(name: string) {
  return name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('');
}

export function TriggerCell({ run }: { run: AgentRun }) {
  if (run.trigger === 'manual')
    return (
      <span className="inline-flex items-center gap-2">
        <span className="grid size-6 shrink-0 place-items-center rounded-full bg-brand/12 text-[10px] font-semibold text-brand">
          {initials(run.triggeredBy?.name ?? '?')}
        </span>
        <span className="min-w-0">
          <span className="block truncate text-xs font-medium">{run.triggeredBy?.name ?? 'Someone'}</span>
          <span className="block text-[11px] text-muted-foreground">Manual</span>
        </span>
      </span>
    );
  return (
    <span className="inline-flex items-center gap-2">
      <span className="grid size-6 shrink-0 place-items-center rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400">
        <Zap className="size-3" />
      </span>
      <span className="min-w-0">
        <span className="block text-xs font-medium">Automatic</span>
        <span className="block whitespace-nowrap text-[11px] text-muted-foreground">{TRIGGER_LABEL[run.trigger] ?? run.trigger}</span>
      </span>
    </span>
  );
}

export function StatusPill({ status }: { status: AgentRunStatus }) {
  const s = STATUS[status];
  return (
    <span className={cn('inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium', s.className)}>
      <span className={cn('size-1.5 rounded-full', s.dot)} />
      {s.label}
    </span>
  );
}

/** Colored badge for every run outcome (`PR opened`, `Fix suggested`, `Root cause`, `No cause found`). */
export function OutcomePill({ outcome, prUrl, linkPr = true }: { outcome: AgentRunOutcome; prUrl?: string; linkPr?: boolean }) {
  const meta = OUTCOME_STYLE[outcome];
  const Icon = meta.icon;
  const cls = cn('inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap', meta.className);
  if (linkPr && prUrl && outcome === 'pr-opened') {
    return (
      <a href={prUrl} target="_blank" rel="noreferrer" className={cn(cls, 'hover:underline')}>
        <Icon className="size-3 shrink-0" />
        {meta.label}
        <ExternalLink className="size-2.5 shrink-0" />
      </a>
    );
  }
  return (
    <span className={cls}>
      <Icon className="size-3 shrink-0" />
      {meta.label}
    </span>
  );
}

export function FailedOutcomePill({ error }: { error?: string }) {
  return (
    <span
      title={error}
      className="inline-flex max-w-full items-center gap-1 rounded-md border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-700 dark:text-rose-300"
    >
      <AlertTriangle className="size-3 shrink-0" />
      <span className="truncate">{error ?? 'Run failed'}</span>
    </span>
  );
}

/** Brief form of an error for a hover card: first line, at most ~160 characters. */
export function briefError(error?: string): string {
  const line =
    (error ?? '')
      .split('\n')
      .find((l) => l.trim())
      ?.trim() ?? '';
  if (!line) return 'The run failed without an error message.';
  return line.length > 160 ? `${line.slice(0, 157).trimEnd()}…` : line;
}

/** A compact "Error" badge for tables; the brief message shows on hover or keyboard focus. */
export function ErrorBadge({ error }: { error?: string }) {
  return (
    <Tooltip
      content={
        <span className="block max-w-[22rem] text-left">
          <span className="block text-[11px] font-semibold">Run failed</span>
          <span className="mt-0.5 block text-[11.5px] leading-relaxed opacity-90">{briefError(error)}</span>
        </span>
      }
    >
      <span
        tabIndex={0}
        aria-label={`Error: ${briefError(error)}`}
        className="inline-flex cursor-default items-center gap-1 rounded-md border border-rose-500/25 bg-rose-500/10 px-1.5 py-0.5 text-[11px] font-medium text-rose-700 outline-none focus-visible:ring-2 focus-visible:ring-rose-500/30 dark:text-rose-300"
      >
        <AlertTriangle className="size-3" />
        Error
      </span>
    </Tooltip>
  );
}

/** Confidence as a quiet percentage: muted text, with a small dot that is only colored when confidence is low. */
export function ConfidenceBar({ value, className }: { value?: number; className?: string }) {
  if (value === undefined) return <span className="text-xs text-muted-foreground/50">—</span>;
  const pct = Math.round(value * 100);
  const level = pct >= 80 ? 'High' : pct >= 55 ? 'Medium' : 'Low';
  return (
    <span
      title={`${level} confidence`}
      className={cn('inline-flex items-center gap-1.5 font-mono text-xs tabular-nums text-muted-foreground', className)}
    >
      <span className={cn('size-1.5 rounded-full', level === 'Low' ? 'bg-amber-500/70' : 'bg-muted-foreground/30')} />
      <span className={level === 'High' ? 'text-foreground/80' : undefined}>{pct}%</span>
    </span>
  );
}

/**
 * Splits a run's `subjectLabel` (e.g. `TypeError: Cannot read properties of null in PriceMapper.toDto`)
 * into `{ kindLabel, spanName, headline }` so it renders like Rhizel's Trace Summary card.
 */
export function parseSubjectHeadline(label: string): { kindLabel?: string; spanName?: string; headline: string } {
  let rest = label.trim();
  let spanName: string | undefined;
  const inMatch = /^(.+?)\s+in\s+([A-Za-z0-9_$.#/-]+\.[A-Za-z0-9_$.#/-]+)$/.exec(rest);
  if (inMatch) {
    rest = inMatch[1]!.trim();
    spanName = inMatch[2]!.trim();
  }
  const errMatch = /^([A-Za-z0-9_]*(?:Error|Exception|Fault|Timeout)):\s+(.+)$/.exec(rest);
  if (errMatch) {
    return { kindLabel: errMatch[1]!, spanName, headline: errMatch[2]!.trim() };
  }
  const incMatch = /^(INC\d+)\s*·\s*(.+)$/.exec(rest);
  if (incMatch) {
    return { kindLabel: incMatch[1]!, spanName, headline: incMatch[2]!.trim() };
  }
  return { spanName, headline: rest };
}

/** Extracts the high-level 1–2 sentence takeaway from a markdown/structured `summary`. */
export function extractHighLevelSummary(summary?: string): string | undefined {
  if (!summary) return undefined;
  const withoutCode = summary.replace(/```[\s\S]*?```/g, ' ');
  for (const rawLine of withoutCode.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || /^[-*•]\s/.test(line) || /^\d+[.)]\s/.test(line)) continue;
    return line.replace(/^(Root cause|Summary):\s*/i, '').trim();
  }
  return undefined;
}

/** Renders inline `` `code` `` spans cleanly inside compact hover cards. */
export function renderInlineCode(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const re = /`([^`]+)`/g;
  let last = 0;
  let k = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(
      <code key={k++} className="rounded border border-border/60 bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
        {m[1]}
      </code>,
    );
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}
