'use client';
import { Suspense, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  Check,
  CircleDashed,
  ExternalLink,
  Gauge,
  GitCompareArrows,
  History,
  type LucideIcon,
  NotebookPen,
  Search,
  Workflow,
  X,
  Zap,
} from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { Pagination, filterKeyOf, usePageState } from '@/components/data-display/pagination';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { Tooltip } from '@/components/ui/tooltip';
import { useConfigValue } from '@/lib/use-config';
import { sendJson, setCached, useResource } from '@/lib/use-resource';
import { useFilters } from '@/lib/url-filters';
import { cn, formatDateTime, formatMs, timeAgo } from '@/lib/utils';
import { AGENT_TRIGGERS } from '@rhizel/shared/config-defaults';
import type {
  AgentConfig,
  AgentRun,
  AgentRunOutcome,
  AgentRunPage,
  AgentRunSort,
  AgentRunStatus,
  SourcesResponse,
} from '@rhizel/shared/api-types';

const PROVIDER_LABEL: Record<string, string> = { bedrock: 'Amazon Bedrock', vertex: 'Vertex AI', bifrost: 'Bifrost' };

const TRIGGER_LABEL: Record<string, string> = {
  'new-error-group': 'New error',
  regression: 'Regression',
  'slo-breach': 'SLO breach',
  incident: 'Incident',
  manual: 'On request',
};

const STATUS: Record<AgentRunStatus, { label: string; className: string; dot: string }> = {
  queued: { label: 'Queued', className: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground/60' },
  running: { label: 'Running', className: 'bg-sky-500/10 text-sky-700 dark:text-sky-300', dot: 'bg-sky-500 animate-pulse' },
  succeeded: { label: 'Succeeded', className: 'bg-success/12 text-success', dot: 'bg-success' },
  failed: { label: 'Failed', className: 'bg-destructive/12 text-destructive', dot: 'bg-destructive' },
  cancelled: { label: 'Cancelled', className: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground/40' },
};

const OUTCOME: Record<AgentRunOutcome, string> = {
  'root-cause': 'Root cause',
  'fix-suggested': 'Fix suggested',
  'pr-opened': 'PR opened',
  'no-cause': 'No cause found',
};

const SUBJECT: Record<string, string> = { 'error-group': 'Error group', trace: 'Trace', incident: 'Incident', slo: 'SLO' };

const PLANNED: { name: string; description: string; icon: LucideIcon }[] = [
  { name: 'Incident scribe', description: 'Keeps incidents updated and drafts the postmortem.', icon: NotebookPen },
  { name: 'Release watch', description: 'Flags the deploy that changed errors or latency.', icon: GitCompareArrows },
  { name: 'Performance tuner', description: 'Proposes fixes for the slowest code paths.', icon: Gauge },
];

/* --------------------------------- pieces --------------------------------- */

function Ready({ ok, label, href }: { ok: boolean; label: string; href: string }) {
  return (
    <Link href={href} className="inline-flex items-center gap-1.5 text-xs hover:underline">
      {ok ? <Check className="size-3.5 text-success" /> : <CircleDashed className="size-3.5 text-muted-foreground" />}
      <span className={ok ? 'text-foreground' : 'text-muted-foreground'}>{label}</span>
    </Link>
  );
}

function initials(name: string) {
  return name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('');
}

function TriggerCell({ run }: { run: AgentRun }) {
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

function StatusPill({ status }: { status: AgentRunStatus }) {
  const s = STATUS[status];
  return (
    <span className={cn('inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium', s.className)}>
      <span className={cn('size-1.5 rounded-full', s.dot)} />
      {s.label}
    </span>
  );
}

function ResultCell({ run }: { run: AgentRun }) {
  if (run.status === 'failed') return <span className="line-clamp-1 text-xs text-destructive">{run.error ?? 'Run failed'}</span>;
  if (!run.outcome) return <span className="text-xs text-muted-foreground/60">—</span>;
  return (
    <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-xs">
      {run.prUrl ? (
        <a
          href={run.prUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 font-medium text-brand hover:underline"
        >
          {OUTCOME[run.outcome]} <ExternalLink className="size-3" />
        </a>
      ) : (
        <span className="font-medium">{OUTCOME[run.outcome]}</span>
      )}
      {run.confidence !== undefined && <span className="text-muted-foreground">{Math.round(run.confidence * 100)}%</span>}
    </span>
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
  const { data, loading } = useResource<AgentRunPage>(`/api/ai/runs?${qs}`);
  const [last, setLast] = useState<AgentRunPage>();
  useEffect(() => {
    if (data) setLast(data);
  }, [data]);
  const shown = data ?? last;

  const filtered = !!(status || trigger || app || by || q);
  const onSort = (k: AgentRunSort) =>
    set(sort === k ? { dir: dir === 'desc' ? 'asc' : '' } : { sort: k === 'created' ? '' : k, dir: k === 'application' ? 'asc' : '' });

  const facets = shown?.facets ?? { applications: [], triggeredBy: [] };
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
      <div className="flex items-baseline justify-between gap-3 px-0.5">
        <h2 className="text-sm font-semibold">
          Runs
          {shown && <span className="ml-2 font-normal tabular-nums text-muted-foreground">{shown.total.toLocaleString()}</span>}
        </h2>
      </div>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b p-3">
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Search error, application or person"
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
        </div>

        <div className={cn('overflow-x-auto transition-opacity', loading && shown && 'opacity-60')}>
          <table className="w-full min-w-[880px] text-sm">
            <thead>
              <tr className="border-b bg-muted/40 text-left text-[11px] text-muted-foreground">
                <th className="h-9 px-4 font-medium uppercase tracking-wider">Investigated</th>
                <SortTh label="Application" k="application" sort={sort} dir={dir} onSort={onSort} className="px-3" />
                <th className="h-9 px-3 font-medium uppercase tracking-wider">Trigger</th>
                <SortTh label="Status" k="status" sort={sort} dir={dir} onSort={onSort} className="px-3" />
                <th className="h-9 px-3 font-medium uppercase tracking-wider">Result</th>
                <SortTh label="Tools" k="toolCalls" sort={sort} dir={dir} onSort={onSort} className="px-3 text-right" />
                <SortTh label="Duration" k="duration" sort={sort} dir={dir} onSort={onSort} className="px-3 text-right" />
                <SortTh label="Started" k="created" sort={sort} dir={dir} onSort={onSort} className="pl-3 pr-4" />
              </tr>
            </thead>
            <tbody>
              {shown?.runs.map((run) => (
                <tr key={run.id} className="border-b align-middle last:border-0 hover:bg-accent/30">
                  <td className="max-w-[22rem] px-4 py-2.5">
                    <div className="truncate font-mono text-[13px] font-medium" title={run.subjectLabel}>
                      {run.subjectLabel}
                    </div>
                    <div className="text-[11px] text-muted-foreground">{SUBJECT[run.subjectType] ?? run.subjectType} · RCA agent</div>
                  </td>
                  <td className="px-3 py-2.5 font-mono text-xs">
                    {run.application ?? <span className="text-muted-foreground/60">—</span>}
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
                  <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums">{run.toolCalls || '—'}</td>
                  <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums">
                    {run.durationMs !== undefined ? formatMs(run.durationMs) : <span className="text-muted-foreground/60">—</span>}
                  </td>
                  <td className="whitespace-nowrap pl-3 pr-4 py-2.5 text-xs text-muted-foreground">
                    <Tooltip content={formatDateTime(run.createdAt)}>
                      <span>{timeAgo(run.createdAt)}</span>
                    </Tooltip>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {shown && shown.runs.length === 0 && (
            <div className="flex flex-col items-center gap-1.5 px-4 py-12 text-center">
              <History className="size-5 text-muted-foreground" />
              <div className="text-sm font-medium">{filtered ? 'No runs match these filters' : 'No runs yet'}</div>
              <div className="max-w-sm text-xs text-muted-foreground">
                {filtered
                  ? 'Try a different status, trigger or search.'
                  : 'Each investigation appears here with who or what started it, its root cause and any pull request it opened.'}
              </div>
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
  const triggers = AGENT_TRIGGERS.filter((t) => agent.triggers[t.id]).map((t) => TRIGGER_LABEL[t.id]?.toLowerCase() ?? t.label);

  const toggle = (enabled: boolean) =>
    sendJson<{ config: AgentConfig }>('/api/config/agent', 'PUT', { config: { ...agent, enabled } })
      .then((r) => {
        setCached('/api/config/agent', { ...extras, ...r });
        toast(enabled ? 'RCA agent turned on' : 'RCA agent turned off');
      })
      .catch((e: Error) => toast(e.message, 'error'));

  return (
    <>
      <PageHeader title="Agents" description="AI agents that investigate and act on your telemetry">
        <div className="hidden items-center gap-4 sm:flex">
          <Ready ok={!!ai.model} label={ai.model ? PROVIDER_LABEL[ai.provider] : 'Connect a model'} href="/ai/models" />
          <Ready
            ok={appCount > 0}
            label={appCount ? `Sources for ${appCount} ${appCount === 1 ? 'app' : 'apps'}` : 'Add sources'}
            href="/ai/sources"
          />
        </div>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[76rem] space-y-6 px-6 py-8">
          <div className="grid gap-3 md:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))]">
            <Card className="flex flex-col gap-3 p-4">
              <div className="flex items-start gap-3">
                <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-violet-500/10 text-violet-600 dark:text-violet-400">
                  <Workflow className="size-[18px]" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <Link href="/ai/agents/rca" className="text-sm font-semibold hover:underline">
                      RCA agent
                    </Link>
                    <span className="rounded bg-muted px-1.5 py-px text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                      Preview
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">Finds the root cause and the exact line, then proposes a fix.</p>
                </div>
                <Switch checked={agent.enabled} onCheckedChange={toggle} aria-label="Turn on the RCA agent" />
              </div>
              <div className="mt-auto flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span className="truncate">{triggers.length ? `Runs on ${triggers.join(', ')}` : 'No triggers selected'}</span>
                <Link href="/ai/agents/rca" className="inline-flex shrink-0 items-center gap-1 font-medium text-foreground hover:underline">
                  Configure <ArrowRight className="size-3" />
                </Link>
              </div>
            </Card>
            {PLANNED.map((p) => (
              <div key={p.name} className="flex flex-col gap-2 rounded-xl border border-dashed p-4">
                <div className="flex items-center justify-between">
                  <p.icon className="size-4 text-muted-foreground" />
                  <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Planned</span>
                </div>
                <div className="text-sm font-medium">{p.name}</div>
                <div className="text-xs text-muted-foreground">{p.description}</div>
              </div>
            ))}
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
