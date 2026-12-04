'use client';
import { Suspense, use, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Clock,
  ExternalLink,
  GitPullRequest,
  Info,
  Loader2,
  RefreshCw,
  X,
  XCircle,
} from 'lucide-react';
import { CopyButton } from '@/components/data-display/json-view';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Textarea } from '@/components/ui/textarea';
import { Tooltip } from '@/components/ui/tooltip';
import { FormattedFindings } from '@/features/ai/components/formatted-findings';
import { useRunDecision } from '@/features/ai/components/run-approval';
import { RunFeedback } from '@/features/ai/components/run-feedback';
import { ErrorBadge, OutcomePill, renderInlineCode, StatusPill, SUBJECT, TriggerCell } from '@/features/ai/components/run-meta';
import { setCached, useResource } from '@/lib/use-resource';
import { cn, formatDateTime, formatMs, timeAgo } from '@/lib/utils';
import {
  buildRunTimeline,
  formatRunOffset,
  isNodeStep,
  parseFindingSummary,
  type FindingParts,
  type RunPhase,
  type RunRow,
  type RunRowKind,
} from '@rhizel/shared/agent-run-steps';
import type { AgentRunDetail, AgentRunSubject, AgentRunUsage } from '@rhizel/shared/api-types';

function subjectHref(type: AgentRunSubject, id: string): string {
  switch (type) {
    case 'trace':
      return `/traces/${encodeURIComponent(id)}`;
    case 'incident':
      return `/incidents?selected=${encodeURIComponent(id)}`;
    case 'slo':
      return '/slos';
    case 'error-group':
      return '/errors';
  }
}

/** Compact label for a GitHub PR URL, e.g. `acme-corp/storefront#418`. */
function prLabel(url: string): string {
  const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(url);
  if (m) return `${m[1]}#${m[2]}`;
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return url;
  }
}

const compact = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const money = (usd: number) => `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;

/** Small all-caps label used for row and section headings on this page. */
function Eyebrow({ children, className }: { children: React.ReactNode; className?: string }) {
  return <span className={cn('text-[11px] font-semibold uppercase tracking-wider text-muted-foreground', className)}>{children}</span>;
}

const KIND_STYLE: Record<RunRowKind, string> = {
  model: 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-300',
  tool: 'bg-muted text-foreground/80',
  write: 'bg-amber-500/12 text-amber-800 dark:text-amber-300',
  step: 'border text-muted-foreground',
};
const KIND_LABEL: Record<RunRowKind, string> = { model: 'model', tool: 'tool', write: 'write', step: 'agent' };

function KindBadge({ kind }: { kind: RunRowKind }) {
  return <span className={cn('rounded-md px-1.5 py-0.5 text-[11px] font-medium', KIND_STYLE[kind])}>{KIND_LABEL[kind]}</span>;
}

function foundClass(row: RunRow) {
  return row.status === 'refused'
    ? 'font-medium text-amber-700 dark:text-amber-400'
    : row.status === 'error'
      ? 'font-medium text-destructive'
      : 'text-foreground/80';
}

/* ------------------------------------------- KPIs ------------------------------------------- */

function Kpi({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 border-b border-r px-4 py-3">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-1 truncate font-mono text-[15px] font-semibold tabular-nums">{children}</div>
    </div>
  );
}

function KpiStrip({ run, toolCalls }: { run: AgentRunDetail; toolCalls: number }) {
  const usage: AgentRunUsage | undefined = run.usage;
  const input = usage ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : 0;
  const cached = usage && input ? Math.round((usage.cacheReadTokens / input) * 100) : 0;
  return (
    <div className="-mb-px -mr-px grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6">
      <div className="min-w-0 border-b border-r px-4 py-3">
        <div className="text-[11px] text-muted-foreground">Result</div>
        <div className="mt-1.5">
          {run.status === 'failed' ? (
            <ErrorBadge error={run.error} />
          ) : run.outcome ? (
            <OutcomePill outcome={run.outcome} linkPr={false} />
          ) : (
            <span className="text-sm text-muted-foreground">
              {run.status === 'running' || run.status === 'queued' ? 'In progress' : '—'}
            </span>
          )}
        </div>
      </div>
      <Kpi label="Confidence">{run.confidence !== undefined ? `${Math.round(run.confidence * 100)}%` : '—'}</Kpi>
      <Kpi label="Duration">{run.durationMs !== undefined ? formatMs(run.durationMs) : '—'}</Kpi>
      <Kpi label="Calls">
        {usage?.calls ?? 0} <span className="text-[11px] font-normal text-muted-foreground">model</span> · {toolCalls}{' '}
        <span className="text-[11px] font-normal text-muted-foreground">tool</span>
      </Kpi>
      <Kpi label="Tokens">
        {usage && usage.calls > 0 ? (
          <Tooltip
            content={`${usage.inputTokens.toLocaleString()} input, ${usage.cacheReadTokens.toLocaleString()} read from the prompt cache, ${usage.cacheWriteTokens.toLocaleString()} written to it, ${usage.outputTokens.toLocaleString()} output`}
          >
            <span>
              {compact(input + usage.outputTokens)}
              {cached > 0 && <span className="text-[11px] font-normal text-muted-foreground"> {cached}% cached</span>}
            </span>
          </Tooltip>
        ) : (
          '—'
        )}
      </Kpi>
      <Kpi label="Cost">
        {usage && usage.costUsd > 0 ? (
          money(usage.costUsd)
        ) : usage && usage.calls > 0 ? (
          <Tooltip content="The AI worker has no model prices configured (RHIZEL_PRICE_SMALL / _MID / _LARGE).">
            <span className="text-sm font-normal text-muted-foreground">not priced</span>
          </Tooltip>
        ) : (
          '—'
        )}
      </Kpi>
    </div>
  );
}

/* ------------------------------------- verdict and fix ------------------------------------- */

/** View full analysis goes to the trace, where the AI explanation lives; runs without a trace open the write-up here. */
function VerdictRow({
  run,
  parts,
  traceId,
  onAnalysis,
}: {
  run: AgentRunDetail;
  parts: FindingParts;
  traceId?: string;
  onAnalysis: () => void;
}) {
  if (run.status === 'failed') {
    return (
      <div className="flex flex-wrap items-start gap-3 border-t bg-destructive/[0.04] px-4 py-3.5">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-destructive">Run failed</div>
          <p className="mt-0.5 whitespace-pre-wrap break-words text-xs leading-relaxed">
            {run.error ?? 'The agent stopped with an unexpected error before producing a report.'}
          </p>
        </div>
      </div>
    );
  }
  if (run.status === 'queued' || run.status === 'running') {
    return (
      <div className="flex items-center gap-3 border-t px-4 py-3.5 text-xs text-muted-foreground">
        {run.status === 'running' ? (
          <Loader2 className="size-4 shrink-0 animate-spin text-sky-500" />
        ) : (
          <Clock className="size-4 shrink-0" />
        )}
        {run.status === 'running'
          ? 'This investigation is running. Steps appear below as it goes.'
          : 'This investigation is queued and will start once an agent worker picks it up.'}
      </div>
    );
  }
  if (run.status === 'cancelled' && !run.summary) {
    return (
      <div className="flex items-center gap-3 border-t px-4 py-3.5 text-xs text-muted-foreground">
        <XCircle className="size-4 shrink-0" /> This run was cancelled before producing findings.
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t px-4 py-3.5">
      <Eyebrow className="w-12 shrink-0">Verdict</Eyebrow>
      <p className="min-w-0 flex-[1_1_28rem] text-sm leading-relaxed">
        {parts.rootCause ? (
          renderInlineCode(parts.rootCause)
        ) : (
          <span className="text-muted-foreground">No written summary was recorded for this run.</span>
        )}
      </p>
      {traceId ? (
        <Link href={`/traces/${encodeURIComponent(traceId)}`}>
          <Button>
            View full analysis <ArrowRight />
          </Button>
        </Link>
      ) : run.summary ? (
        <Button onClick={onAnalysis}>
          View full analysis <ArrowRight />
        </Button>
      ) : null}
    </div>
  );
}

function FixRow({
  run,
  parts,
  onDiff,
  onRunChange,
}: {
  run: AgentRunDetail;
  parts: FindingParts;
  onDiff: () => void;
  onRunChange: (run: AgentRunDetail) => void;
}) {
  const { canDecide, saving, decide } = useRunDecision(run.id, onRunChange);
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  if (!parts.fix && !parts.diff) return null;
  const awaiting = run.status === 'awaiting_approval';
  const meta = [
    parts.repo,
    parts.files.length ? parts.files.join(', ') : undefined,
    parts.diff ? `+${parts.added} −${parts.removed}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="border-t bg-muted/20 px-4 py-3.5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Eyebrow className="w-12 shrink-0">Fix</Eyebrow>
        <div className="min-w-0 flex-[1_1_28rem]">
          {parts.fix && <p className="text-sm leading-relaxed">{renderInlineCode(parts.fix)}</p>}
          {meta && <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{meta}</div>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {parts.diff && (
            <Button variant="outline" onClick={onDiff}>
              View diff
            </Button>
          )}
          {run.prUrl ? (
            <a href={run.prUrl} target="_blank" rel="noreferrer">
              <Button>
                <GitPullRequest /> {prLabel(run.prUrl)} <ExternalLink />
              </Button>
            </a>
          ) : awaiting && canDecide ? (
            <>
              <Button variant="outline" disabled={saving} aria-expanded={declining} onClick={() => setDeclining((v) => !v)}>
                <X /> Decline
              </Button>
              <Button disabled={saving} onClick={() => void decide(true)}>
                <Check /> Approve and open PR
              </Button>
            </>
          ) : awaiting ? (
            <span className="text-xs text-muted-foreground">Waiting for a member to approve or decline</span>
          ) : null}
        </div>
      </div>
      {declining && (
        <div className="mt-3 space-y-2 sm:pl-16">
          <label htmlFor={`decline-reason-${run.id}`} className="text-xs font-medium">
            Reason for declining <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Textarea
            id={`decline-reason-${run.id}`}
            value={reason}
            maxLength={2000}
            rows={2}
            placeholder="e.g. Hold off until after the release freeze"
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="destructive"
              disabled={saving}
              onClick={() => void decide(false, reason).then((ok) => ok && setDeclining(false))}
            >
              Confirm decline
            </Button>
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDeclining(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------------------------------- run details ---------------------------------------- */

function DetailItem({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 border-b py-2.5 text-xs">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-0.5 flex min-w-0 items-center gap-1">{children}</div>
    </div>
  );
}

function RunDetailsPopover({ run, traceId }: { run: AgentRunDetail; traceId?: string }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm">
          <Info /> Run details <ChevronDown />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[30rem] max-w-[calc(100vw-2rem)] px-4 pb-3 pt-2">
        <div className="flex items-center justify-between py-1.5">
          <h2 className="text-sm font-semibold">Run details</h2>
          <PopoverClose asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Close run details">
              <X />
            </Button>
          </PopoverClose>
        </div>
        <div className="grid grid-cols-2 gap-x-6">
          <DetailItem label="Agent">
            <Link href="/ai/agents/rca" className="font-medium text-brand hover:underline">
              RCA agent
            </Link>
          </DetailItem>
          <DetailItem label="Application">
            {run.application ? (
              <span className="truncate font-mono">{run.application}</span>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </DetailItem>
          <DetailItem label="Trigger">
            <TriggerCell run={run} />
          </DetailItem>
          {traceId ? (
            <DetailItem label="Trace">
              <Link
                href={`/traces/${encodeURIComponent(traceId)}`}
                className="truncate font-mono text-brand hover:underline"
                title={traceId}
              >
                {traceId}
              </Link>
              <CopyButton text={traceId} className="size-5 shrink-0" />
            </DetailItem>
          ) : (
            <DetailItem label={SUBJECT[run.subjectType] ?? 'Subject'}>
              <Link
                href={subjectHref(run.subjectType, run.subjectId)}
                className="truncate font-mono text-brand hover:underline"
                title={run.subjectId}
              >
                {run.subjectId}
              </Link>
            </DetailItem>
          )}
          <DetailItem label="Created">
            <Tooltip content={formatDateTime(run.createdAt)}>
              <span>{timeAgo(run.createdAt)}</span>
            </Tooltip>
          </DetailItem>
          <DetailItem label="Duration">
            <span className="font-mono tabular-nums">{run.durationMs !== undefined ? formatMs(run.durationMs) : '—'}</span>
          </DetailItem>
          <DetailItem label="Started">{run.startedAt !== undefined ? formatDateTime(run.startedAt) : '—'}</DetailItem>
          <DetailItem label="Finished">{run.finishedAt !== undefined ? formatDateTime(run.finishedAt) : '—'}</DetailItem>
          <DetailItem label="Model use">
            <span className="truncate font-mono">
              {run.usage && run.usage.calls > 0
                ? `${run.usage.calls} calls · ${compact(run.usage.inputTokens + run.usage.cacheReadTokens + run.usage.cacheWriteTokens + run.usage.outputTokens)} tokens${run.usage.costUsd > 0 ? ` · ${money(run.usage.costUsd)}` : ''}`
                : '—'}
            </span>
          </DetailItem>
          {run.prUrl ? (
            <DetailItem label="Pull request">
              <a
                href={run.prUrl}
                target="_blank"
                rel="noreferrer"
                className="truncate font-mono text-brand hover:underline"
                title={run.prUrl}
              >
                {prLabel(run.prUrl)}
              </a>
            </DetailItem>
          ) : (
            <DetailItem label="Status">
              <StatusPill status={run.status} />
            </DetailItem>
          )}
          <div className="col-span-2">
            <DetailItem label="Run ID">
              <span className="truncate font-mono text-muted-foreground" title={run.id}>
                {run.id}
              </span>
              <CopyButton text={run.id} className="size-5 shrink-0" />
            </DetailItem>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/* ---------------------------------------- steps table ---------------------------------------- */

type Filter = 'all' | 'tools' | 'model' | 'writes';
const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'tools', label: 'Tools' },
  { id: 'model', label: 'Model' },
  { id: 'writes', label: 'Writes' },
];
const matches = (row: RunRow, f: Filter) =>
  f === 'all' ||
  (f === 'tools' && row.kind === 'tool') ||
  (f === 'model' && row.kind === 'model') ||
  (f === 'writes' && row.kind === 'write');

const GRID = 'grid grid-cols-[82px_minmax(0,1.15fr)_minmax(0,1.5fr)_104px_96px] items-center';

function StepsTable({
  run,
  phases,
  filter,
  setFilter,
  selected,
  onSelect,
}: {
  run: AgentRunDetail;
  phases: RunPhase[];
  filter: Filter;
  setFilter: (f: Filter) => void;
  selected?: string;
  onSelect: (key: string) => void;
}) {
  const total = phases.reduce((n, p) => n + p.rows.length, 0);
  const visible = phases.map((p) => ({ ...p, rows: p.rows.filter((r) => matches(r, filter)) })).filter((p) => p.rows.length);

  return (
    <Card className="min-w-0 flex-[999_1_38rem] overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-2.5">
        <h2 className="text-sm font-semibold">
          Steps <span className="ml-1 font-normal tabular-nums text-muted-foreground">{total}</span>
        </h2>
        <div role="group" aria-label="Show steps" className="inline-flex overflow-hidden rounded-md border text-xs">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={cn(
                'h-7 cursor-pointer border-l px-3 first:border-l-0',
                filter === f.id ? 'bg-primary text-primary-foreground' : 'bg-card hover:bg-accent',
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
        {total > 0 && <span className="ml-auto text-xs text-muted-foreground">Select a step to see its details</span>}
      </div>

      {total === 0 ? (
        <div className="px-4 py-10 text-center text-xs text-muted-foreground">
          {run.status === 'queued'
            ? 'No steps yet — this run is still in the queue.'
            : run.status === 'running'
              ? 'Waiting for the first step…'
              : 'No steps were recorded for this run.'}
        </div>
      ) : visible.length === 0 ? (
        <div className="px-4 py-10 text-center text-xs text-muted-foreground">No steps of this kind.</div>
      ) : (
        <div className="overflow-x-auto">
          <div className="min-w-[720px]">
            <div
              className={cn(
                GRID,
                'h-9 border-b bg-muted/30 px-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground [&>span]:whitespace-nowrap [&>span]:px-3',
              )}
            >
              <span>Kind</span>
              <span>What it did</span>
              <span>What it found</span>
              <span className="text-right">Started at</span>
              <span className="text-right">Duration</span>
            </div>
            {visible.map((phase) => (
              <div key={phase.id}>
                <div className="border-b bg-muted/40 px-4 py-1.5 text-[11px] font-semibold text-foreground/75">{phase.label}</div>
                {phase.rows.map((row) => (
                  <button
                    key={row.key}
                    type="button"
                    aria-pressed={selected === row.key}
                    onClick={() => onSelect(row.key)}
                    className={cn(
                      GRID,
                      'min-h-11 w-full cursor-pointer border-b px-1 text-left text-xs transition-colors last:border-b-0 hover:bg-accent/40 [&>span]:min-w-0 [&>span]:px-3 [&>span]:py-2',
                      selected === row.key && 'bg-accent/60 shadow-[inset_2px_0_0_var(--foreground)]',
                    )}
                  >
                    <span>
                      <KindBadge kind={row.kind} />
                    </span>
                    <span className="truncate font-medium">{row.did}</span>
                    <span className={cn('truncate', foundClass(row))}>{row.found}</span>
                    <span className="text-right font-mono tabular-nums text-muted-foreground">{formatRunOffset(row.startMs)}</span>
                    <span className="text-right font-mono tabular-nums text-foreground/70">
                      {row.durationMs !== undefined && row.durationMs > 0 ? formatMs(row.durationMs) : '—'}
                    </span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

/* ---------------------------------------- side panel ---------------------------------------- */

type Panel = { kind: 'step'; key: string } | { kind: 'analysis' } | { kind: 'diff' };

function valueText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '—';
  return JSON.stringify(v);
}

function prettyOutput(text: string): string {
  const t = text.trim();
  if (t[0] !== '{' && t[0] !== '[') return text;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return text;
  }
}

function KeyValues({ entries }: { entries: [string, React.ReactNode][] }) {
  if (!entries.length) return <div className="text-xs text-muted-foreground">Nothing</div>;
  return (
    <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="break-all font-mono">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function StepDetails({ row }: { row: RunRow }) {
  if (row.call) {
    const c = row.call;
    return (
      <div className="px-4 py-3.5">
        <Eyebrow>Model call</Eyebrow>
        <div className="mt-2">
          <KeyValues
            entries={[
              ['Model', c.model],
              ['Graph step', c.node],
              [
                'Input tokens',
                `${(c.inputTokens + c.cacheReadTokens + c.cacheWriteTokens).toLocaleString()}${c.cacheReadTokens ? ` (${c.cacheReadTokens.toLocaleString()} cached)` : ''}`,
              ],
              ['Output tokens', c.outputTokens.toLocaleString()],
              ['Took', c.latencyMs !== undefined ? formatMs(c.latencyMs) : '—'],
              ['Cost', c.costUsd ? money(c.costUsd) : 'not priced'],
            ]}
          />
        </div>
      </div>
    );
  }
  const step = row.step;
  if (!step) return null;
  if (isNodeStep(step)) {
    return (
      <div className="px-4 py-3.5">
        <Eyebrow>Result</Eyebrow>
        <p className="mt-2 whitespace-pre-wrap break-words text-xs leading-relaxed">{step.output || 'Nothing recorded'}</p>
      </div>
    );
  }
  const args =
    step.input && typeof step.input === 'object' && !Array.isArray(step.input)
      ? Object.entries(step.input as Record<string, unknown>).map(([k, v]) => [k, valueText(v)] as [string, React.ReactNode])
      : step.input !== undefined && step.input !== null
        ? ([['input', valueText(step.input)]] as [string, React.ReactNode][])
        : [];
  return (
    <>
      <div className="border-b px-4 py-3.5">
        <Eyebrow>Asked for</Eyebrow>
        <div className="mt-2">
          <KeyValues entries={args} />
        </div>
        <div className="mt-2 font-mono text-[11px] text-muted-foreground">{step.tool}</div>
      </div>
      <div className="px-4 py-3.5">
        <div className="flex items-center justify-between">
          <Eyebrow>Got back</Eyebrow>
          {step.output && <CopyButton text={step.output} />}
        </div>
        {step.output ? (
          <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed">
            {prettyOutput(step.output)}
          </pre>
        ) : (
          <div className="mt-2 text-xs text-muted-foreground">No result recorded</div>
        )}
        <p className="mt-2 text-[11px] text-muted-foreground">
          {row.status === 'refused'
            ? 'Stopped by Rhizel before reaching the tool. Nothing was read or changed.'
            : 'Secrets are redacted and results are cut before the model sees them.'}
        </p>
      </div>
    </>
  );
}

function SidePanel({
  panel,
  run,
  parts,
  rows,
  onClose,
  onSelect,
}: {
  panel: Panel;
  run: AgentRunDetail;
  parts: FindingParts;
  rows: RunRow[];
  onClose: () => void;
  onSelect: (key: string) => void;
}) {
  const close = (
    <Button variant="ghost" size="icon-sm" aria-label="Close panel" onClick={onClose}>
      <X />
    </Button>
  );
  const shell = 'min-w-0 flex-[1_1_22rem] self-start overflow-hidden lg:sticky lg:top-5';

  if (panel.kind !== 'step') {
    const analysis = panel.kind === 'analysis';
    return (
      <Card className={shell} aria-label={analysis ? 'Full analysis' : 'Proposed change'}>
        <div className="flex items-center gap-2 border-b px-4 py-3">
          <h2 className="flex-1 text-sm font-semibold">{analysis ? 'Full analysis' : 'Proposed change'}</h2>
          {analysis && run.summary && <CopyButton text={run.summary} />}
          {close}
        </div>
        <div className="max-h-[calc(100vh-12rem)] overflow-y-auto px-4 py-4">
          {analysis ? (
            <FormattedFindings summary={run.summary ?? ''} prUrl={run.prUrl} />
          ) : (
            <FormattedFindings summary={`\`\`\`diff\n${parts.diff ?? ''}\n\`\`\``} />
          )}
        </div>
      </Card>
    );
  }

  const index = rows.findIndex((r) => r.key === panel.key);
  const row = rows[index];
  if (!row) return null;
  return (
    <Card className={shell} aria-label="Step details">
      <div className="flex items-start gap-2 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="font-mono text-[11px] text-muted-foreground">Step {index + 1}</span>
            <KindBadge kind={row.kind} />
          </div>
          <h2 className="mt-1.5 text-[15px] font-semibold leading-snug">{row.did}</h2>
          <p className={cn('mt-1 text-xs leading-relaxed', foundClass(row))}>{row.found}</p>
          <div className="mt-1.5 font-mono text-[11px] text-muted-foreground">
            Started at {formatRunOffset(row.startMs)}
            {row.durationMs ? ` · took ${formatMs(row.durationMs)}` : ''}
          </div>
        </div>
        {close}
      </div>
      <div className="max-h-[calc(100vh-18rem)] overflow-y-auto">
        <StepDetails row={row} />
      </div>
      <div className="flex gap-2 border-t px-4 py-2.5">
        <Button variant="outline" size="sm" disabled={index <= 0} onClick={() => onSelect(rows[index - 1]!.key)}>
          Previous step
        </Button>
        <Button variant="outline" size="sm" disabled={index >= rows.length - 1} onClick={() => onSelect(rows[index + 1]!.key)}>
          Next step
        </Button>
      </div>
    </Card>
  );
}

/* ------------------------------------------- page ------------------------------------------- */

function RunDetailInner({ id }: { id: string }) {
  const url = `/api/ai/runs/${encodeURIComponent(id)}`;
  const { data, error, loading, reload } = useResource<{ run: AgentRunDetail }>(url);
  const run = data?.run;
  const [panel, setPanel] = useState<Panel | null>(null);
  const [filter, setFilter] = useState<Filter>('all');

  // keep refreshing while the run is still queued or running
  useEffect(() => {
    if (!run || (run.status !== 'queued' && run.status !== 'running')) return;
    const timer = setInterval(() => void reload(), 3000);
    return () => clearInterval(timer);
  }, [run, reload]);

  const phases = useMemo(() => (run ? buildRunTimeline(run) : []), [run]);
  const parts = useMemo(() => parseFindingSummary(run?.summary), [run?.summary]);
  const visibleRows = useMemo(() => phases.flatMap((p) => p.rows.filter((r) => matches(r, filter))), [phases, filter]);

  if (error && !run) {
    return (
      <div className="grid flex-1 place-items-center p-6 text-sm text-muted-foreground">
        <div className="text-center">
          <div className="mb-3">{error === 'run not found' ? 'Run not found.' : `Could not load run: ${error}`}</div>
          <Link href="/ai/agents">
            <Button variant="outline" size="sm">
              <ArrowLeft /> Back to agents
            </Button>
          </Link>
        </div>
      </div>
    );
  }
  if (!run) {
    return (
      <div className="grid flex-1 place-items-center">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const traceId = run.traceId ?? (run.subjectType === 'trace' ? run.subjectId : undefined);
  const headerId = traceId ?? run.subjectId;
  const toolCalls = run.steps.filter((s) => !isNodeStep(s)).length;
  const onRunChange = (updated: AgentRunDetail) => setCached(url, { run: { ...run, ...updated } });
  const selectedKey = panel?.kind === 'step' ? panel.key : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b bg-background px-4">
        <Link href="/ai/agents">
          <Button variant="ghost" size="icon-sm" aria-label="Back to agents">
            <ArrowLeft />
          </Button>
        </Link>
        <div className="flex min-w-0 items-center gap-2">
          <Badge tone="neutral" className="text-xs">
            {traceId ? 'Trace' : (SUBJECT[run.subjectType] ?? run.subjectType)}
          </Badge>
          <h1 className="min-w-0 truncate font-mono text-sm font-semibold">
            <Link
              href={traceId ? `/traces/${encodeURIComponent(traceId)}` : subjectHref(run.subjectType, run.subjectId)}
              className="hover:underline"
              title={headerId}
            >
              {headerId}
            </Link>
          </h1>
          <StatusPill status={run.status} />
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Tooltip content="Refresh run">
            <Button variant="outline" size="icon-sm" onClick={() => void reload()} aria-label="Refresh run">
              <RefreshCw className={cn(loading && 'animate-spin')} />
            </Button>
          </Tooltip>
          <RunDetailsPopover run={run} traceId={traceId} />
        </div>
      </header>

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[84rem] flex-col gap-5 p-5">
          <Card className="overflow-hidden">
            <KpiStrip run={run} toolCalls={toolCalls} />
            <VerdictRow run={run} parts={parts} traceId={traceId} onAnalysis={() => setPanel({ kind: 'analysis' })} />
            <FixRow run={run} parts={parts} onDiff={() => setPanel({ kind: 'diff' })} onRunChange={onRunChange} />
            {run.status === 'succeeded' && run.feedback && (
              <RunFeedback runId={run.id} feedback={run.feedback} onChange={(feedback) => setCached(url, { run: { ...run, feedback } })} />
            )}
          </Card>

          <div className="flex flex-wrap items-start gap-5">
            <StepsTable
              run={run}
              phases={phases}
              filter={filter}
              setFilter={setFilter}
              selected={selectedKey}
              onSelect={(key) => setPanel(selectedKey === key ? null : { kind: 'step', key })}
            />
            {panel && (
              <SidePanel
                panel={panel}
                run={run}
                parts={parts}
                rows={visibleRows}
                onClose={() => setPanel(null)}
                onSelect={(key) => setPanel({ kind: 'step', key })}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function RunDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return (
    <Suspense>
      <RunDetailInner id={id} />
    </Suspense>
  );
}
