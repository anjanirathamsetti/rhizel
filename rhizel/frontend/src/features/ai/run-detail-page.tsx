'use client';
import { Suspense, use, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowLeft,
  Boxes,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  ExternalLink,
  GitPullRequest,
  Loader2,
  type LucideIcon,
  RefreshCw,
  Search,
  User,
  Workflow,
  Wrench,
  XCircle,
  Zap,
} from 'lucide-react';
import { CopyButton, JsonView, toPlain } from '@/components/data-display/json-view';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { AiMark } from '@/features/ai/components/ai-primitives';
import { FormattedFindings } from '@/features/ai/components/formatted-findings';
import { RunApproval } from '@/features/ai/components/run-approval';
import { RunFeedback } from '@/features/ai/components/run-feedback';
import {
  ConfidenceBar,
  ErrorBadge,
  OutcomePill,
  parseSubjectHeadline,
  StatusPill,
  SUBJECT,
  TRIGGER_LABEL,
  TriggerCell,
} from '@/features/ai/components/run-meta';
import { setCached, useResource } from '@/lib/use-resource';
import { cn, formatDateTime, formatMs, SEVERITY, timeAgo } from '@/lib/utils';
import { AGENT_TOOLS } from '@rhizel/shared/config-defaults';
import type { AgentRunDetail, AgentRunFeedback, AgentRunStep, AgentRunSubject, AgentRunUsage } from '@rhizel/shared/api-types';

const TOOL_BY_ID = new Map<string, (typeof AGENT_TOOLS)[number]>(AGENT_TOOLS.map((t) => [t.id, t]));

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

function Meta({ icon: Icon, children }: { icon: LucideIcon; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Icon className="size-3.5 text-muted-foreground" />
      {children}
    </span>
  );
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="border-r px-5 py-3 last:border-r-0">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-0.5 font-mono text-[15px] font-semibold tabular-nums">{children}</div>
    </div>
  );
}

/** One-line preview of a step's input so collapsed rows still show what the tool looked at. */
function summarizeInput(input: unknown): string {
  if (input === null || input === undefined) return '';
  if (typeof input === 'string') return input;
  if (typeof input !== 'object') return String(input);
  const entries = Object.entries(input as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (!entries.length) return '';
  return entries
    .slice(0, 3)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ');
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 py-2.5 text-xs first:pt-0 last:pb-0">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <div className="min-w-0 text-right">{children}</div>
    </div>
  );
}

function StepRow({ step, originAt, open, onToggle }: { step: AgentRunStep; originAt: number; open: boolean; onToggle: () => void }) {
  const meta = TOOL_BY_ID.get(step.tool);
  const preview = useMemo(() => summarizeInput(step.input), [step.input]);
  const parsedOutput = useMemo(() => (step.output ? tryParseJson(step.output) : { ok: false as const }), [step.output]);
  const hasInput =
    step.input !== undefined &&
    step.input !== null &&
    !(typeof step.input === 'object' && !Array.isArray(step.input) && Object.keys(step.input as object).length === 0);
  const offsetMs = Math.max(0, step.at - originAt);

  return (
    <div className="border-b last:border-0">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-accent/30"
      >
        {open ? (
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="w-6 shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">#{step.seq}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs font-semibold">{step.tool}</span>
            {meta && <span className="text-xs text-muted-foreground">{meta.label}</span>}
            {meta?.writes && <Badge tone="warning">write</Badge>}
          </div>
          {!open && preview && <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{preview}</div>}
        </div>
        <div className="flex shrink-0 items-center gap-3 font-mono text-[11px] tabular-nums text-muted-foreground">
          {step.durationMs !== undefined && <span>{formatMs(step.durationMs)}</span>}
          <Tooltip content={formatDateTime(step.at, '12h', true)}>
            <span className="w-14 text-right">+{formatMs(offsetMs)}</span>
          </Tooltip>
        </div>
      </button>

      {open && (
        <div className="grid gap-3 border-t bg-muted/20 px-4 py-3">
          <div>
            <div className="mb-1 flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              <span>Arguments</span>
              {hasInput && <CopyButton text={JSON.stringify(toPlain(step.input), null, 2)} />}
            </div>
            {hasInput ? (
              <div className="overflow-x-auto rounded-md border bg-card p-2.5">
                <JsonView value={step.input} defaultOpen={2} />
              </div>
            ) : (
              <div className="text-xs text-muted-foreground">No arguments</div>
            )}
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              <span>Output</span>
              {step.output && <CopyButton text={step.output} />}
            </div>
            {!step.output ? (
              <div className="text-xs text-muted-foreground">No output recorded</div>
            ) : parsedOutput.ok ? (
              <div className="max-h-96 overflow-auto rounded-md border bg-card p-2.5">
                <JsonView value={parsedOutput.value} defaultOpen={2} />
              </div>
            ) : (
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-card p-3 font-mono text-xs leading-relaxed">
                {step.output}
              </pre>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const compact = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** Model tokens and cost of the run; cost shows only when the worker has prices configured. */
function UsageStats({ usage }: { usage: AgentRunUsage }) {
  const input = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const cachedShare = input ? Math.round((usage.cacheReadTokens / input) * 100) : 0;
  return (
    <>
      <Stat label="Model tokens">
        <Tooltip
          content={`${usage.calls} model call${usage.calls === 1 ? '' : 's'} · ${usage.inputTokens.toLocaleString()} input, ${usage.cacheReadTokens.toLocaleString()} read from the prompt cache, ${usage.cacheWriteTokens.toLocaleString()} written to it, ${usage.outputTokens.toLocaleString()} output`}
        >
          <span>
            {compact(input)} in · {compact(usage.outputTokens)} out
            {cachedShare > 0 && <span className="text-muted-foreground"> · {cachedShare}% cached</span>}
          </span>
        </Tooltip>
      </Stat>
      <Stat label="Cost">
        {usage.costUsd > 0 ? (
          `$${usage.costUsd < 0.01 ? usage.costUsd.toFixed(4) : usage.costUsd.toFixed(2)}`
        ) : (
          <Tooltip content="The AI worker has no model prices configured (RHIZEL_PRICE_SMALL / _MID / _LARGE).">
            <span className="text-muted-foreground">not priced</span>
          </Tooltip>
        )}
      </Stat>
    </>
  );
}

/** Findings footer row inside the Summary card, styled like Trace Summary's AI explanation row. */
function FindingsBody({
  run,
  onFeedback,
  onRunChange,
}: {
  run: AgentRunDetail;
  onFeedback: (f: AgentRunFeedback) => void;
  onRunChange: (updated: AgentRunDetail) => void;
}) {
  if (run.status === 'failed') {
    return (
      <div className="border-t bg-destructive/[0.04] px-5 py-4">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="text-sm font-semibold text-destructive">Run failed</div>
            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
              {run.error ?? 'The agent stopped with an unexpected error before producing a report.'}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (run.status === 'awaiting_approval') {
    return (
      <div className="border-t bg-gradient-to-r from-amber-500/[0.04] to-transparent">
        <div className="flex items-center justify-between gap-3 px-5 pb-2 pt-4">
          <div className="flex items-center gap-2.5">
            <AiMark className="size-7 rounded-lg" />
            <h3 className="text-sm font-semibold">Proposed fix</h3>
            <StatusPill status="awaiting_approval" />
          </div>
          {run.summary && <CopyButton text={run.summary} />}
        </div>
        <div className="px-5 pb-5 pt-2 sm:pl-[60px]">
          {run.summary ? (
            <FormattedFindings summary={run.summary} />
          ) : (
            <p className="text-xs text-muted-foreground">This investigation is paused until someone approves its proposed change.</p>
          )}
        </div>
        <RunApproval runId={run.id} onChange={onRunChange} />
      </div>
    );
  }

  if (run.outcome || run.summary) {
    return (
      <div className="border-t bg-gradient-to-r from-violet-500/[0.035] to-transparent">
        <div className="flex items-center justify-between gap-3 px-5 pb-2 pt-4">
          <div className="flex items-center gap-2.5">
            <AiMark className="size-7 rounded-lg" />
            <h3 className="text-sm font-semibold">Findings</h3>
            {run.outcome && <OutcomePill outcome={run.outcome} prUrl={run.prUrl} />}
          </div>
          {run.summary && <CopyButton text={run.summary} />}
        </div>
        <div className="px-5 pb-5 pt-2 sm:pl-[60px]">
          {run.summary ? (
            <FormattedFindings summary={run.summary} prUrl={run.prUrl} />
          ) : (
            <p className="text-xs text-muted-foreground">No written summary was recorded for this run.</p>
          )}
        </div>
        {run.status === 'succeeded' && run.feedback && <RunFeedback runId={run.id} feedback={run.feedback} onChange={onFeedback} />}
      </div>
    );
  }

  if (run.status === 'queued' || run.status === 'running') {
    return (
      <div className="border-t px-5 py-4">
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          {run.status === 'running' ? (
            <Loader2 className="size-4 shrink-0 animate-spin text-sky-500" />
          ) : (
            <Clock className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span>
            {run.status === 'running'
              ? 'This investigation is running. Tool calls and findings appear here automatically as it progresses.'
              : 'This investigation is queued and will start once an agent worker picks it up.'}
          </span>
        </div>
      </div>
    );
  }

  if (run.status === 'cancelled') {
    return (
      <div className="border-t px-5 py-4">
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <XCircle className="size-4 shrink-0" />
          <span>This run was cancelled before producing findings.</span>
        </div>
      </div>
    );
  }

  return (
    <div className="border-t px-5 py-4">
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <CheckCircle2 className="size-4 shrink-0 text-success" />
        <span>Run finished with no summary recorded.</span>
      </div>
    </div>
  );
}

function RunDetailInner({ id }: { id: string }) {
  const url = `/api/ai/runs/${encodeURIComponent(id)}`;
  const { data, error, loading, reload } = useResource<{ run: AgentRunDetail }>(url);
  const run = data?.run;

  const [openSteps, setOpenSteps] = useState<Set<number>>(() => new Set());
  const [query, setQuery] = useState('');

  // keep refreshing while the run is still queued or running
  useEffect(() => {
    if (!run || (run.status !== 'queued' && run.status !== 'running')) return;
    const timer = setInterval(() => void reload(), 3000);
    return () => clearInterval(timer);
  }, [run, reload]);

  const filteredSteps = useMemo(() => {
    const steps = run?.steps ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return steps;
    return steps.filter(
      (s) =>
        s.tool.toLowerCase().includes(q) ||
        JSON.stringify(s.input ?? '')
          .toLowerCase()
          .includes(q) ||
        (s.output ?? '').toLowerCase().includes(q),
    );
  }, [run?.steps, query]);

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
  const parsed = parseSubjectHeadline(run.subjectLabel);
  const originAt = run.startedAt ?? run.createdAt;
  const allExpanded = filteredSteps.length > 0 && filteredSteps.every((s) => openSteps.has(s.seq));

  const toggleStep = (seq: number) =>
    setOpenSteps((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });

  const toggleAll = () => setOpenSteps(allExpanded ? new Set() : new Set(filteredSteps.map((s) => s.seq)));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Header — aligned on a single baseline like Trace Detail */}
      <header className="flex h-14 shrink-0 items-center gap-3 border-b bg-background px-4">
        <Link href="/ai/agents">
          <Button variant="ghost" size="icon-sm" aria-label="Back to agents">
            <ArrowLeft />
          </Button>
        </Link>
        <div className="flex min-w-0 items-center gap-2">
          <Badge tone="brand">{SUBJECT[run.subjectType] ?? run.subjectType}</Badge>
          <h1 className="truncate font-mono text-sm font-semibold">{traceId ?? run.subjectId}</h1>
          <StatusPill status={run.status} />
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="hidden font-mono xl:inline">{formatDateTime(run.createdAt)}</span>
          <Tooltip content="Refresh run">
            <Button variant="outline" size="icon-sm" onClick={() => void reload()} aria-label="Refresh run">
              <RefreshCw className={cn(loading && 'animate-spin')} />
            </Button>
          </Tooltip>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-[76rem] items-start gap-5 p-5 lg:grid-cols-[minmax(0,1fr)_21rem]">
          <div className="min-w-0 space-y-5">
            {/* Summary card — matches Trace Summary layout (eyebrow + headline + meta + stat strip + findings) */}
            <Card className="overflow-hidden">
              <div className="p-5">
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  {parsed.kindLabel ? (
                    <span
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-medium',
                        SEVERITY.error.soft,
                        SEVERITY.error.text,
                      )}
                    >
                      <AlertTriangle className="size-3.5" />
                      {parsed.kindLabel}
                    </span>
                  ) : (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-medium text-muted-foreground">
                      <Workflow className="size-3.5" />
                      {SUBJECT[run.subjectType] ?? run.subjectType}
                    </span>
                  )}
                  {parsed.spanName && (
                    <>
                      <span className="shrink-0 text-muted-foreground">in</span>
                      <span className="truncate font-mono text-foreground">{parsed.spanName}</span>
                    </>
                  )}
                </div>

                <h2 className="mt-2 break-words text-lg font-semibold leading-snug tracking-tight">{parsed.headline}</h2>

                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
                  {run.application && (
                    <Meta icon={Boxes}>
                      <span className="font-mono text-foreground/85">{run.application}</span>
                    </Meta>
                  )}
                  <Meta icon={Workflow}>RCA agent</Meta>
                  {run.trigger === 'manual' ? (
                    <Meta icon={User}>{run.triggeredBy?.name ?? 'Manual'} · Manual</Meta>
                  ) : (
                    <Meta icon={Zap}>Automatic · {TRIGGER_LABEL[run.trigger] ?? run.trigger}</Meta>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center border-t">
                <Stat label="Duration">{run.durationMs !== undefined ? formatMs(run.durationMs) : '—'}</Stat>
                <Stat label="Tool calls">{run.steps.length}</Stat>
                <Stat label="Confidence">{run.confidence !== undefined ? `${Math.round(run.confidence * 100)}%` : '—'}</Stat>
                {run.usage && run.usage.calls > 0 && <UsageStats usage={run.usage} />}
                {(run.outcome || run.status === 'failed') && (
                  <div className="px-5 py-3">
                    <div className="text-[11px] text-muted-foreground">Result</div>
                    <div className="mt-1">
                      {run.status === 'failed' ? (
                        <ErrorBadge error={run.error} />
                      ) : run.outcome ? (
                        <OutcomePill outcome={run.outcome} linkPr={false} />
                      ) : null}
                    </div>
                  </div>
                )}
              </div>

              <FindingsBody
                run={run}
                onFeedback={(feedback) => setCached(url, { run: { ...run, feedback } })}
                onRunChange={(updated) => setCached(url, { run: updated })}
              />
            </Card>

            {/* Tool calls */}
            <Card className="overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
                <div className="flex items-center gap-2">
                  <Wrench className="size-3.5 text-muted-foreground" />
                  <h2 className="text-sm font-semibold">
                    Tool calls
                    <span className="ml-2 font-normal tabular-nums text-muted-foreground">{run.steps.length}</span>
                  </h2>
                </div>
                {run.steps.length > 0 && (
                  <div className="flex items-center gap-2">
                    <div className="relative w-48 sm:w-56">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Filter steps"
                        aria-label="Filter steps"
                        className="h-7 pl-8 text-xs"
                      />
                    </div>
                    <Button variant="ghost" size="sm" onClick={toggleAll}>
                      {allExpanded ? <ChevronsDownUp /> : <ChevronsUpDown />}
                      {allExpanded ? 'Collapse all' : 'Expand all'}
                    </Button>
                  </div>
                )}
              </div>

              {run.steps.length === 0 ? (
                <div className="px-4 py-10 text-center text-xs text-muted-foreground">
                  {run.status === 'queued'
                    ? 'No tool calls yet — this run is still in the queue.'
                    : run.status === 'running'
                      ? 'Waiting for the first tool call…'
                      : 'No tool calls were recorded for this run.'}
                </div>
              ) : filteredSteps.length === 0 ? (
                <div className="px-4 py-10 text-center text-xs text-muted-foreground">No steps match “{query}”.</div>
              ) : (
                <div>
                  {filteredSteps.map((step) => (
                    <StepRow
                      key={step.seq}
                      step={step}
                      originAt={originAt}
                      open={openSteps.has(step.seq)}
                      onToggle={() => toggleStep(step.seq)}
                    />
                  ))}
                </div>
              )}
            </Card>
          </div>

          {/* Run details sidebar — holds all authoritative links */}
          <Card className="p-4">
            <h2 className="mb-3 text-sm font-semibold">Run details</h2>
            <div className="divide-y">
              <DetailRow label="Status">
                <StatusPill status={run.status} />
              </DetailRow>
              {run.outcome && (
                <DetailRow label="Result">
                  <OutcomePill outcome={run.outcome} linkPr={false} />
                </DetailRow>
              )}
              {run.confidence !== undefined && (
                <DetailRow label="Confidence">
                  <ConfidenceBar value={run.confidence} className="justify-end" />
                </DetailRow>
              )}
              {traceId && (
                <DetailRow label="Trace ID">
                  <span className="inline-flex items-center gap-1">
                    <Link
                      href={`/traces/${encodeURIComponent(traceId)}`}
                      className="max-w-40 truncate font-mono text-brand hover:underline"
                      title={traceId}
                    >
                      {traceId}
                    </Link>
                    <CopyButton text={traceId} className="size-5" />
                  </span>
                </DetailRow>
              )}
              {run.subjectType !== 'trace' && (
                <DetailRow label={SUBJECT[run.subjectType] ?? 'Subject'}>
                  <Link
                    href={subjectHref(run.subjectType, run.subjectId)}
                    className="inline-block max-w-44 truncate font-mono text-brand hover:underline"
                    title={run.subjectId}
                  >
                    {run.subjectId}
                  </Link>
                </DetailRow>
              )}
              {run.prUrl && (
                <DetailRow label="Pull request">
                  <a
                    href={run.prUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex max-w-48 items-center gap-1 truncate font-mono text-brand hover:underline"
                    title={run.prUrl}
                  >
                    <GitPullRequest className="size-3 shrink-0" />
                    <span className="truncate">{prLabel(run.prUrl)}</span>
                    <ExternalLink className="size-3 shrink-0" />
                  </a>
                </DetailRow>
              )}
              <DetailRow label="Agent">
                <Link href="/ai/agents/rca" className="font-medium text-brand hover:underline">
                  RCA agent
                </Link>
              </DetailRow>
              <DetailRow label="Application">
                {run.application ? <span className="font-mono">{run.application}</span> : <span className="text-muted-foreground">—</span>}
              </DetailRow>
              <DetailRow label="Trigger">
                <TriggerCell run={run} />
              </DetailRow>
              <DetailRow label="Duration">
                <span className="font-mono tabular-nums">
                  {run.durationMs !== undefined ? formatMs(run.durationMs) : <span className="text-muted-foreground">—</span>}
                </span>
              </DetailRow>
              <DetailRow label="Created">
                <Tooltip content={formatDateTime(run.createdAt)}>
                  <span>{timeAgo(run.createdAt)}</span>
                </Tooltip>
              </DetailRow>
              {run.startedAt !== undefined && (
                <DetailRow label="Started">
                  <span>{formatDateTime(run.startedAt)}</span>
                </DetailRow>
              )}
              {run.finishedAt !== undefined && (
                <DetailRow label="Finished">
                  <span>{formatDateTime(run.finishedAt)}</span>
                </DetailRow>
              )}
              <DetailRow label="Run ID">
                <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
                  <span className="max-w-36 truncate" title={run.id}>
                    {run.id}
                  </span>
                  <CopyButton text={run.id} className="size-5" />
                </span>
              </DetailRow>
            </div>
          </Card>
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
