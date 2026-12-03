'use client';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  Boxes,
  Check,
  ChevronRight,
  CircleDashed,
  Gauge,
  GitCompareArrows,
  History,
  Loader2,
  type LucideIcon,
  NotebookPen,
  Pause,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Workflow,
  X,
} from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { ExportPdfButton } from '@/components/print/export-pdf-button';
import { CopyButton } from '@/components/data-display/json-view';
import { Pagination, filterKeyOf, usePageState } from '@/components/data-display/pagination';
import { AppBadge } from '@/components/data-display/trace-badges';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { Tooltip } from '@/components/ui/tooltip';
import { useConfigValue } from '@/lib/use-config';
import { invalidate, sendJson, setCached, useResource } from '@/lib/use-resource';
import { useFilters, useLiveRefresh } from '@/lib/url-filters';
import { useLive } from '@/components/layout/providers';
import { cn, formatDateTime, formatMs, SEVERITY, timeAgo } from '@/lib/utils';
import { AGENT_TRIGGERS } from '@rhizel/shared/config-defaults';
import {
  ConfidenceBar,
  extractHighLevelSummary,
  ErrorBadge,
  OutcomePill,
  parseSubjectHeadline,
  renderInlineCode,
  STATUS,
  StatusPill,
  SUBJECT,
  TRIGGER_LABEL,
  TriggerCell,
} from '@/features/ai/components/run-meta';
import type { AgentConfig, AgentRun, AgentRunPage, AgentRunSort, AgentRunStatus, SourcesResponse } from '@rhizel/shared/api-types';

const PROVIDER_LABEL: Record<string, string> = { bedrock: 'Amazon Bedrock', vertex: 'Vertex AI', bifrost: 'Bifrost' };
const AUTONOMY_LABEL: Record<AgentConfig['autonomy'], string> = {
  report: 'Report only',
  'suggest-fix': 'Suggests fixes',
  'draft-pr': 'Opens draft PRs',
};

const PLANNED: { name: string; description: string; icon: LucideIcon }[] = [
  { name: 'Incident scribe', description: 'Keeps incidents updated and drafts the postmortem.', icon: NotebookPen },
  { name: 'Release watch', description: 'Flags the deploy that changed errors or latency.', icon: GitCompareArrows },
  { name: 'Performance tuner', description: 'Proposes fixes for the slowest code paths.', icon: Gauge },
];

/* --------------------------------- pieces --------------------------------- */

function ReadyPill({ ok, label, href }: { ok: boolean; label: string; href: string }) {
  return (
    <Link
      href={href}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors hover:bg-accent',
        ok ? 'border-border bg-card text-foreground' : 'border-dashed text-muted-foreground',
      )}
    >
      {ok ? <Check className="size-3 text-success" /> : <CircleDashed className="size-3 text-muted-foreground" />}
      <span>{label}</span>
    </Link>
  );
}

function ResultCell({ run }: { run: AgentRun }) {
  if (run.status === 'failed') return <ErrorBadge error={run.error} />;
  if (!run.outcome) return <span className="text-xs text-muted-foreground/60">—</span>;
  return <OutcomePill outcome={run.outcome} prUrl={run.prUrl} />;
}

/** Prettified high-level preview shown when hovering a Trace ID cell in the Runs table. */
function TraceHoverPreview({ run, traceId }: { run: AgentRun; traceId: string }) {
  const parsed = parseSubjectHeadline(run.subjectLabel);
  const takeaway = extractHighLevelSummary(run.summary);

  return (
    <div className="w-[24rem] max-w-[85vw] space-y-2.5 p-3.5 text-left">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px]">
          {parsed.kindLabel ? (
            <span
              className={cn(
                'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-medium',
                SEVERITY.error.soft,
                SEVERITY.error.text,
              )}
            >
              <AlertTriangle className="size-3" />
              {parsed.kindLabel}
            </span>
          ) : (
            <Badge tone="brand">{SUBJECT[run.subjectType] ?? run.subjectType}</Badge>
          )}
          {parsed.spanName && (
            <>
              <span className="shrink-0 text-muted-foreground">in</span>
              <span className="truncate font-mono text-foreground">{parsed.spanName}</span>
            </>
          )}
        </div>
        <StatusPill status={run.status} />
      </div>

      <div className="text-[13px] font-semibold leading-snug text-foreground">{parsed.headline}</div>

      {run.status === 'failed' && run.error ? (
        <p className="line-clamp-3 rounded-md border border-destructive/25 bg-destructive/[0.05] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-destructive">
          {run.error}
        </p>
      ) : takeaway ? (
        <p className="line-clamp-3 text-[11.5px] leading-relaxed text-muted-foreground">{renderInlineCode(takeaway)}</p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-[11px] text-muted-foreground">
        <div className="flex items-center gap-2">
          {run.application && (
            <span className="inline-flex items-center gap-1 font-mono text-foreground/85">
              <Boxes className="size-3 text-muted-foreground" />
              {run.application}
            </span>
          )}
          <span className="font-mono text-[10.5px] text-muted-foreground/80">{traceId.slice(0, 12)}…</span>
        </div>
        {run.outcome ? <OutcomePill outcome={run.outcome} linkPr={false} /> : <span>{SUBJECT[run.subjectType] ?? run.subjectType}</span>}
      </div>
    </div>
  );
}

function RunStatPill({
  label,
  value,
  dot,
  active,
  onClick,
}: {
  label: string;
  value: number | undefined;
  dot?: string;
  active?: boolean;
  onClick?: () => void;
}) {
  const Comp = onClick ? 'button' : 'div';
  return (
    <Comp
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      className={cn(
        'flex items-center gap-2 rounded-lg border px-3 py-1.5 text-left text-xs transition-colors',
        onClick && 'cursor-pointer hover:bg-accent/50',
        active ? 'border-brand/50 bg-brand/[0.06] text-foreground' : 'border-transparent bg-muted/40 text-muted-foreground',
      )}
    >
      {dot && <span className={cn('size-1.5 shrink-0 rounded-full', dot)} />}
      <span>{label}</span>
      <span className="font-mono font-semibold tabular-nums text-foreground">{value !== undefined ? value.toLocaleString() : '–'}</span>
    </Comp>
  );
}

function SortTh({
  label,
  k,
  sort,
  dir,
  onSort,
  className,
}: {
  label: string;
  k: AgentRunSort;
  sort: AgentRunSort;
  dir: 'asc' | 'desc';
  onSort: (k: AgentRunSort) => void;
  className?: string;
}) {
  const active = sort === k;
  const Icon = !active ? ArrowUpDown : dir === 'asc' ? ArrowUp : ArrowDown;
  return (
    <th className={cn('h-9 font-medium', className)} aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        onClick={() => onSort(k)}
        className={cn(
          'group -ml-1.5 inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 uppercase tracking-wider transition-colors hover:bg-accent hover:text-foreground',
          active && 'text-foreground',
        )}
      >
        {label}
        <Icon className={cn('size-3', !active && 'opacity-0 group-hover:opacity-60')} />
      </button>
    </th>
  );
}

/* ---------------------------------- runs ---------------------------------- */

function Runs() {
  const router = useRouter();
  const { sp, set } = useFilters();
  const status = sp.get('status') ?? '';
  const trigger = sp.get('trigger') ?? '';
  const app = sp.get('app') ?? '';
  const by = sp.get('by') ?? '';
  const q = sp.get('q') ?? '';
  const sort = (sp.get('sort') as AgentRunSort) || 'created';
  const dir = sp.get('dir') === 'asc' ? 'asc' : 'desc';
  const pg = usePageState(filterKeyOf(sp), 25);

  // search is typed locally and written to the URL after a pause, so each keystroke isn't a request
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  useEffect(() => {
    if (text === q) return;
    const t = setTimeout(() => set({ q: text.trim() || '' }), 300);
    return () => clearTimeout(t);
  }, [text]); // eslint-disable-line react-hooks/exhaustive-deps

  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries({ status, trigger, app, by, q, sort, dir })) if (v) qs.set(k, v);
  qs.set('page', String(pg.page));
  qs.set('size', String(pg.size));
  const { data, loading, reload } = useResource<AgentRunPage>(`/api/ai/runs?${qs}`);
  const [seeding, setSeeding] = useState(false);

  const loadSamples = () => {
    setSeeding(true);
    sendJson<{ applicationsAdded: number; runsAdded: number }>('/api/ai/seed', 'POST')
      .then(async () => {
        await Promise.all([reload(), invalidate('/api/ai/sources')]);
        toast('Sample runs and sources loaded');
      })
      .catch((e: Error) => toast(e.message, 'error'))
      .finally(() => setSeeding(false));
  };
  const [last, setLast] = useState<AgentRunPage>();
  useEffect(() => {
    if (data) setLast(data);
  }, [data]);
  const shown = data ?? last;

  // near real time: re-read this page whenever a run is created or changes (SSE), with a slow poll as fallback
  const { live, setLive } = useLive();
  useLiveRefresh(() => void reload(), live, 15_000, '/api/ai/runs/stream');

  // briefly highlight runs that appear while the same view stays open (not when filters or pages change)
  const viewKey = qs.toString();
  const seen = useRef<{ key: string; ids: Set<string> } | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!data) return;
    const ids = new Set(data.runs.map((r) => r.id));
    const prev = seen.current;
    seen.current = { key: viewKey, ids };
    if (!prev || prev.key !== viewKey) return;
    const added = [...ids].filter((id) => !prev.ids.has(id));
    if (!added.length) return;
    setFresh(new Set(added));
    const t = setTimeout(() => setFresh(new Set()), 2500);
    return () => clearTimeout(t);
  }, [data, viewKey]);

  const filtered = !!(status || trigger || app || by || q);
  const onSort = (k: AgentRunSort) =>
    set(sort === k ? { dir: dir === 'desc' ? 'asc' : '' } : { sort: k === 'created' ? '' : k, dir: k === 'application' ? 'asc' : '' });

  const facets = shown?.facets ?? { applications: [], triggeredBy: [] };
  const stats = shown?.stats;
  const triggerOptions = useMemo(
    () => [
      { value: 'auto', label: 'Automatic (any)' },
      ...AGENT_TRIGGERS.filter((t) => t.id !== 'manual').map((t) => ({ value: t.id, label: `Automatic · ${TRIGGER_LABEL[t.id]}` })),
      { value: 'manual', label: 'Manual' },
    ],
    [],
  );

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 px-0.5">
        <div className="flex items-baseline gap-2">
          <h2 className="text-sm font-semibold">Recent runs</h2>
          {shown && <span className="font-mono text-xs tabular-nums text-muted-foreground">{shown.total.toLocaleString()}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <RunStatPill label="All" value={stats?.all} active={!status} onClick={() => set({ status: '' })} />
          <RunStatPill
            label="Running"
            value={stats?.active}
            dot="bg-sky-500"
            active={status === 'running'}
            onClick={() => set({ status: status === 'running' ? '' : 'running' })}
          />
          <RunStatPill
            label="Succeeded"
            value={stats?.succeeded}
            dot="bg-success"
            active={status === 'succeeded'}
            onClick={() => set({ status: status === 'succeeded' ? '' : 'succeeded' })}
          />
          <RunStatPill
            label="Failed"
            value={stats?.failed}
            dot="bg-destructive"
            active={status === 'failed'}
            onClick={() => set({ status: status === 'failed' ? '' : 'failed' })}
          />
          <RunStatPill label="PRs opened" value={stats?.prsOpened} dot="bg-violet-500" />
        </div>
      </div>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b p-3">
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Search trace ID, error, app or person"
              className="h-8 pl-8 text-xs"
              aria-label="Search runs"
            />
          </div>
          <Select value={status} onChange={(e) => set({ status: e.target.value })} className="h-8 w-36 text-xs" aria-label="Status">
            <option value="">All statuses</option>
            {(Object.keys(STATUS) as AgentRunStatus[]).map((s) => (
              <option key={s} value={s}>
                {STATUS[s].label}
              </option>
            ))}
          </Select>
          <Select
            value={trigger}
            onChange={(e) => set({ trigger: e.target.value, by: e.target.value === 'manual' || !e.target.value ? by : '' })}
            className="h-8 w-48 text-xs"
            aria-label="Trigger"
          >
            <option value="">Automatic and manual</option>
            {triggerOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
          {facets.applications.length > 0 && (
            <Select value={app} onChange={(e) => set({ app: e.target.value })} className="h-8 w-44 text-xs" aria-label="Application">
              <option value="">All applications</option>
              {facets.applications.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </Select>
          )}
          {facets.triggeredBy.length > 0 && trigger !== 'auto' && !AGENT_TRIGGERS.some((t) => t.id === trigger && t.id !== 'manual') && (
            <Select value={by} onChange={(e) => set({ by: e.target.value })} className="h-8 w-44 text-xs" aria-label="Started by">
              <option value="">Anyone</option>
              {facets.triggeredBy.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </Select>
          )}
          {filtered && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setText('');
                set({ status: '', trigger: '', app: '', by: '', q: '' });
              }}
            >
              <X /> Clear
            </Button>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            <Tooltip
              content={live ? 'Live: updates as runs start, progress and finish. Click to pause.' : 'Paused. Click to resume live updates.'}
            >
              <Button variant="outline" size="sm" onClick={() => setLive(!live)} className={cn(live && 'border-success/40')}>
                {live ? (
                  <>
                    <span className="size-1.5 rounded-full bg-success animate-pulse-dot" /> Live <Pause className="text-muted-foreground" />
                  </>
                ) : (
                  <>
                    <Play /> Paused
                  </>
                )}
              </Button>
            </Tooltip>
            <Tooltip content="Refresh runs">
              <Button variant="outline" size="icon" onClick={() => void reload()} aria-label="Refresh runs">
                <RefreshCw className={cn(loading && 'animate-spin')} />
              </Button>
            </Tooltip>
            <ExportPdfButton
              report="ai/agents"
              variant="table"
              noun="runs"
              params={{ q: text.trim() || undefined }}
              disabled={!shown || shown.total === 0}
            />
          </div>
        </div>

        <div className={cn('overflow-x-auto transition-opacity', loading && shown && 'opacity-60')}>
          <table className="w-full min-w-[860px] text-sm">
            <thead>
              <tr className="border-b bg-muted/40 text-left text-[11px] text-muted-foreground">
                <th className="h-9 px-4 font-medium uppercase tracking-wider">Trace ID</th>
                <SortTh label="Application" k="application" sort={sort} dir={dir} onSort={onSort} className="px-3" />
                <th className="h-9 px-3 font-medium uppercase tracking-wider">Trigger</th>
                <SortTh label="Status" k="status" sort={sort} dir={dir} onSort={onSort} className="px-3" />
                <th className="h-9 px-3 font-medium uppercase tracking-wider">Result</th>
                <SortTh label="Confidence" k="confidence" sort={sort} dir={dir} onSort={onSort} className="px-3 text-right" />
                <SortTh label="Duration" k="duration" sort={sort} dir={dir} onSort={onSort} className="px-3 text-right" />
                <SortTh label="Started" k="created" sort={sort} dir={dir} onSort={onSort} className="pl-3 pr-2" />
                <th className="h-9 w-8" />
              </tr>
            </thead>
            <tbody>
              {shown?.runs.map((run) => {
                const href = `/ai/agents/runs/${encodeURIComponent(run.id)}`;
                const traceId = run.traceId ?? (run.subjectType === 'trace' ? run.subjectId : run.subjectId);
                return (
                  <tr
                    key={run.id}
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest('a,button')) return;
                      router.push(href);
                    }}
                    className={cn(
                      'group cursor-pointer border-b align-middle transition-colors duration-700 last:border-0 hover:bg-accent/35',
                      fresh.has(run.id) && 'bg-brand/[0.06]',
                    )}
                  >
                    <td className="max-w-[18rem] px-4 py-2.5">
                      <Tooltip side="bottom" className="max-w-none p-0" content={<TraceHoverPreview run={run} traceId={traceId} />}>
                        <div className="inline-flex max-w-full items-center gap-1.5">
                          <Link
                            href={href}
                            className="truncate font-mono text-[12.5px] font-medium text-foreground group-hover:text-brand group-hover:underline"
                          >
                            {traceId}
                          </Link>
                          <CopyButton text={traceId} className="size-5 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
                        </div>
                      </Tooltip>
                    </td>
                    <td className="px-3 py-2.5">
                      {run.application ? <AppBadge name={run.application} /> : <span className="text-xs text-muted-foreground/60">—</span>}
                    </td>
                    <td className="px-3 py-2.5">
                      <TriggerCell run={run} />
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusPill status={run.status} />
                    </td>
                    <td className="max-w-[14rem] px-3 py-2.5">
                      <ResultCell run={run} />
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      <ConfidenceBar value={run.confidence} className="justify-end" />
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums">
                      {run.durationMs !== undefined ? formatMs(run.durationMs) : <span className="text-muted-foreground/60">—</span>}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pl-3 pr-2 text-xs text-muted-foreground">
                      <Tooltip content={formatDateTime(run.createdAt)}>
                        <span>{timeAgo(run.createdAt)}</span>
                      </Tooltip>
                    </td>
                    <td className="pr-3 text-right text-muted-foreground">
                      <ChevronRight className="inline size-3.5 opacity-0 transition-opacity group-hover:opacity-100" />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {shown && shown.runs.length === 0 && (
            <div className="flex flex-col items-center gap-1.5 px-4 py-12 text-center">
              <History className="size-5 text-muted-foreground" />
              <div className="text-sm font-medium">{filtered ? 'No runs match these filters' : 'No runs yet'}</div>
              <div className="max-w-sm text-xs text-muted-foreground">
                {filtered
                  ? 'Try a different status, trigger or search.'
                  : 'Each investigation appears here with its trace ID, who or what started it, its root cause and any pull request it opened.'}
              </div>
              {!filtered && (
                <Button variant="outline" size="sm" className="mt-2" onClick={loadSamples} disabled={seeding}>
                  {seeding ? <Loader2 className="animate-spin" /> : <Sparkles />}
                  {seeding ? 'Loading…' : 'Load sample runs'}
                </Button>
              )}
            </div>
          )}
          {!shown && <div className="px-4 py-12 text-center text-xs text-muted-foreground">Loading runs…</div>}
        </div>

        {shown && shown.total > 0 && (
          <Pagination page={pg.page} size={pg.size} total={shown.total} onPage={pg.setPage} onSize={pg.setSize} noun="runs" />
        )}
      </Card>
    </section>
  );
}

/* ---------------------------------- page ---------------------------------- */

function AgentsInner() {
  const { config: agent, extras } = useConfigValue('agent');
  const { config: ai } = useConfigValue('ai');
  const { data: sources } = useResource<SourcesResponse>('/api/ai/sources');
  const appCount = sources?.applications.length ?? 0;
  const activeTriggers = AGENT_TRIGGERS.filter((t) => agent.triggers[t.id]);

  const toggle = (enabled: boolean) =>
    sendJson<{ config: AgentConfig }>('/api/config/agent', 'PUT', { config: { ...agent, enabled } })
      .then((r) => {
        setCached('/api/config/agent', { ...extras, ...r });
        toast(enabled ? 'RCA agent turned on' : 'RCA agent turned off');
      })
      .catch((e: Error) => toast(e.message, 'error'));

  return (
    <>
      <PageHeader title="Agents" description="Autonomous agents that investigate production failures and propose fixes">
        <div className="hidden items-center gap-2 sm:flex">
          <ReadyPill ok={!!ai.model} label={ai.model ? PROVIDER_LABEL[ai.provider] : 'Connect a model'} href="/ai/models" />
          <ReadyPill
            ok={appCount > 0}
            label={appCount ? `Sources · ${appCount} ${appCount === 1 ? 'app' : 'apps'}` : 'Add sources'}
            href="/ai/sources"
          />
        </div>
        <ExportPdfButton report="ai/agents" />
      </PageHeader>

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[76rem] space-y-6 px-6 py-8">
          <div className="grid gap-3 lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
            <Card className="relative flex flex-col justify-between gap-4 overflow-hidden p-5">
              <div className="flex items-start gap-3.5">
                <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-violet-500/15 to-viz/15 text-violet-600 ring-1 ring-violet-500/20 dark:text-violet-300">
                  <Workflow className="size-5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href="/ai/agents/rca" className="text-sm font-semibold hover:underline">
                      Root cause analysis (RCA)
                    </Link>
                    <Badge tone={agent.enabled ? 'success' : 'neutral'}>
                      <span className={cn('size-1.5 rounded-full', agent.enabled ? 'bg-success' : 'bg-muted-foreground/50')} />
                      {agent.enabled ? 'Active' : 'Paused'}
                    </Badge>
                    <Badge tone="outline">Preview</Badge>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    Correlates failing call trees with recent commits, pinpoints the offending line, verifies a fix against tests and opens
                    a draft pull request.
                  </p>
                </div>
                <Switch checked={agent.enabled} onCheckedChange={toggle} aria-label="Turn on the RCA agent" />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-0.5 text-[11px] text-muted-foreground">Triggers:</span>
                  {activeTriggers.length > 0 ? (
                    activeTriggers.map((t) => (
                      <span key={t.id} className="rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground/85">
                        {TRIGGER_LABEL[t.id] ?? t.label}
                      </span>
                    ))
                  ) : (
                    <span className="text-[11px] text-muted-foreground">None selected</span>
                  )}
                  <span className="rounded-md border px-2 py-0.5 text-[11px] text-muted-foreground">{AUTONOMY_LABEL[agent.autonomy]}</span>
                </div>
                <Link href="/ai/agents/rca" className="inline-flex shrink-0 items-center gap-1 font-medium text-brand hover:underline">
                  Configure <ArrowRight className="size-3.5" />
                </Link>
              </div>
            </Card>

            <div className="grid gap-2.5 sm:grid-cols-3 lg:grid-cols-1">
              {PLANNED.map((p) => (
                <div key={p.name} className="flex items-start gap-3 rounded-xl border border-dashed bg-muted/15 px-3.5 py-2.5">
                  <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                    <p.icon className="size-3.5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-foreground/85">{p.name}</span>
                      <span className="shrink-0 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Planned</span>
                    </div>
                    <p className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground">{p.description}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <Runs />
        </div>
      </div>
    </>
  );
}

export default function AgentsPage() {
  return (
    <Suspense>
      <AgentsInner />
    </Suspense>
  );
}
