'use client';
import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { PrintDocument, PrintSection, PrintStat } from '@/components/print/print-document';
import { PrintTable } from '@/components/print/print-table';
import { TraceLink } from '@/components/print/trace-link';
import { MAX_PRINT_ROWS, pageOf, printDateTime, type PrintFilter } from '@/components/print/print-query';
import { usePrintData } from '@/components/print/use-print-data';
import { Badge } from '@/components/ui/badge';
import { FailedOutcomePill, OutcomePill, STATUS, StatusPill, TRIGGER_LABEL } from '@/features/ai/components/run-meta';
import { formatMs } from '@/lib/utils';
import { AGENT_TRIGGERS } from '@rhizel/shared/config-defaults';
import type {
  AgentConfig,
  AgentRun,
  AgentRunPage,
  AgentRunStatus,
  ApplicationSources,
  AppSource,
  SourcesResponse,
} from '@rhizel/shared/api-types';

const SORT_LABEL: Record<string, string> = {
  created: 'Started',
  duration: 'Duration',
  status: 'Status',
  application: 'Application',
  confidence: 'Confidence',
};

/* ------------------------------ Agents PDF ------------------------------ */

function AgentsReportInner() {
  const sp = useSearchParams();
  const all = sp.get('scope') === 'all';
  const { page, size } = pageOf(sp, 25);
  const status = sp.get('status') ?? '';
  const trigger = sp.get('trigger') ?? '';
  const app = sp.get('app') ?? '';
  const by = sp.get('by') ?? '';
  const q = sp.get('q') ?? '';
  const sort = SORT_LABEL[sp.get('sort') ?? ''] ? (sp.get('sort') as string) : 'created';
  const dir = sp.get('dir') === 'asc' ? 'asc' : 'desc';

  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries({ status, trigger, app, by, q, sort, dir })) if (v) qs.set(k, v);
  qs.set('page', String(all ? 1 : page));
  qs.set('size', String(all ? MAX_PRINT_ROWS : size));

  const { data, error, fetchedAt } = usePrintData<{
    runs: AgentRunPage;
    agent: { config: AgentConfig };
  }>({
    runs: `/api/ai/runs?${qs}`,
    agent: '/api/config/agent',
  });

  const runs = data?.runs.runs ?? [];
  const total = data?.runs.total ?? runs.length;
  const stats = data?.runs.stats;
  const cfg = data?.agent.config;

  const filters: PrintFilter[] = [];
  if (q) filters.push({ label: 'Search', value: q });
  if (status) filters.push({ label: 'Status', value: STATUS[status as AgentRunStatus]?.label ?? status });
  if (trigger)
    filters.push({
      label: 'Trigger',
      value: trigger === 'auto' ? 'Automatic (any)' : (TRIGGER_LABEL[trigger] ?? trigger),
    });
  if (app) filters.push({ label: 'Application', value: app });
  if (by) filters.push({ label: 'Started by', value: by });
  filters.push({ label: 'Sorted by', value: `${SORT_LABEL[sort]} (${dir === 'asc' ? 'ascending' : 'descending'})` });

  const offset = (page - 1) * size;
  const notes = data
    ? [
        'Trace IDs link directly to the corresponding call tree in Rhizel.',
        all
          ? total > runs.length
            ? `First ${runs.length.toLocaleString()} of ${total.toLocaleString()} matching runs (PDF limit ${MAX_PRINT_ROWS}).`
            : `All ${total.toLocaleString()} matching runs.`
          : total
            ? `Runs ${(offset + 1).toLocaleString()}–${(offset + runs.length).toLocaleString()} of ${total.toLocaleString()} (page ${page}, as shown on screen).`
            : 'No runs match.',
      ]
    : [];

  const enabledTriggers = cfg ? AGENT_TRIGGERS.filter((t) => cfg.triggers[t.id]).map((t) => TRIGGER_LABEL[t.id] ?? t.label) : [];

  return (
    <PrintDocument
      title="AI Agents & Runs"
      subtitle="Autonomous root-cause investigations and outcomes"
      filters={filters}
      notes={notes}
      generatedAt={fetchedAt}
      ready={!!data}
      error={error}
      landscape
    >
      <PrintSection
        title="Summary"
        description={
          cfg
            ? `RCA agent: ${cfg.enabled ? 'Active' : 'Paused'} · Triggers: ${enabledTriggers.length ? enabledTriggers.join(', ') : 'None'}`
            : undefined
        }
        keepTogether
      >
        <div className="grid grid-cols-4 gap-2.5">
          <PrintStat label="Total runs" value={(stats?.all ?? total).toLocaleString()} />
          <PrintStat label="Succeeded" value={(stats?.succeeded ?? 0).toLocaleString()} tone="success" />
          <PrintStat label="PRs opened" value={(stats?.prsOpened ?? 0).toLocaleString()} />
          <PrintStat label="Failed" value={(stats?.failed ?? 0).toLocaleString()} tone={(stats?.failed ?? 0) > 0 ? 'error' : undefined} />
        </div>
      </PrintSection>

      <PrintSection title="Runs">
        <PrintTable<AgentRun>
          rows={runs}
          rowKey={(r) => r.id}
          empty="No agent runs match."
          columns={[
            {
              header: 'Trace ID',
              width: '28%',
              cell: (r) => {
                const tid = r.traceId ?? (r.subjectType === 'trace' ? r.subjectId : undefined);
                return tid ? <TraceLink id={tid} /> : <span className="font-mono">{r.subjectId}</span>;
              },
            },
            {
              header: 'Application',
              width: '13%',
              cell: (r) => <span className="font-mono">{r.application ?? '—'}</span>,
            },
            {
              header: 'Trigger',
              width: '13%',
              cell: (r) =>
                r.trigger === 'manual' ? (
                  <>
                    <div className="font-medium">{r.triggeredBy?.name ?? 'Manual'}</div>
                    <div className="text-[10px] text-muted-foreground">Manual</div>
                  </>
                ) : (
                  <>
                    <div className="font-medium">Automatic</div>
                    <div className="text-[10px] text-muted-foreground">{TRIGGER_LABEL[r.trigger] ?? r.trigger}</div>
                  </>
                ),
            },
            {
              header: 'Status',
              width: '11%',
              cell: (r) => <StatusPill status={r.status} />,
            },
            {
              header: 'Result',
              width: '13%',
              cell: (r) =>
                r.status === 'failed' ? (
                  <FailedOutcomePill error={r.error} />
                ) : r.outcome ? (
                  <OutcomePill outcome={r.outcome} linkPr={false} />
                ) : (
                  <span className="text-muted-foreground">—</span>
                ),
            },
            {
              header: 'Confidence',
              width: '8%',
              align: 'right',
              cell: (r) => <span className="font-mono">{r.confidence !== undefined ? `${Math.round(r.confidence * 100)}%` : '—'}</span>,
            },
            {
              header: 'Duration',
              width: '6%',
              align: 'right',
              cell: (r) => <span className="font-mono">{r.durationMs !== undefined ? formatMs(r.durationMs) : '—'}</span>,
            },
            {
              header: 'Started',
              width: '8%',
              cell: (r) => <span className="text-[10px]">{printDateTime(r.createdAt)}</span>,
            },
          ]}
        />
      </PrintSection>
    </PrintDocument>
  );
}

export function AgentsReport() {
  return (
    <Suspense>
      <AgentsReportInner />
    </Suspense>
  );
}

/* ------------------------------ Sources PDF ------------------------------ */

interface FlatSourceRow {
  key: string;
  application: string;
  projectName: string;
  projectType: string;
  source: AppSource;
}

function sourceDetail(s: AppSource): React.ReactNode {
  if (s.kind === 'repository') {
    return (
      <>
        <div className="font-mono font-medium">
          {s.repo} <span className="font-normal text-muted-foreground">@ {s.branch || 'main'}</span>
        </div>
        {s.paths.length > 0 && <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">Paths: {s.paths.join(', ')}</div>}
      </>
    );
  }
  if (s.kind === 'api') {
    return (
      <>
        <div className="font-medium">{s.name}</div>
        <div className="mt-0.5 break-all font-mono text-[10px] text-muted-foreground">{s.baseUrl}</div>
      </>
    );
  }
  return (
    <>
      <div className="font-medium">{s.title}</div>
      <div className="mt-0.5 break-all font-mono text-[10px] text-muted-foreground">{s.url}</div>
    </>
  );
}

function SourcesReportInner() {
  const sp = useSearchParams();
  const q = (sp.get('q') ?? '').trim();
  const { data, error, fetchedAt } = usePrintData<{ s: SourcesResponse }>({ s: '/api/ai/sources' });

  const allApps: ApplicationSources[] = data?.s.applications ?? [];
  const apps = allApps.filter((a) => !q || a.application.toLowerCase().includes(q.toLowerCase()));

  const rows: FlatSourceRow[] = [];
  for (const app of apps) {
    for (const p of app.projects) {
      for (const s of p.sources) {
        rows.push({
          key: `${app.application}:${p.id}:${s.id}`,
          application: app.application,
          projectName: p.name,
          projectType: p.type,
          source: s,
        });
      }
    }
  }

  const repoCount = rows.filter((r) => r.source.kind === 'repository').length;
  const prRepoCount = rows.filter((r) => r.source.kind === 'repository' && r.source.allowPullRequests).length;
  const projectCount = apps.reduce((n, a) => n + a.projects.length, 0);

  const filters: PrintFilter[] = [];
  if (q) filters.push({ label: 'Application filter', value: q });
  if (data) filters.push({ label: 'GitHub credentials', value: data.s.githubConnected ? 'Configured' : 'Not configured' });

  return (
    <PrintDocument
      title="AI Sources"
      subtitle="Repositories, external APIs and runbooks available to AI agents"
      filters={filters}
      notes={data ? [`${apps.length} applications, ${projectCount} projects, ${rows.length} configured sources.`] : []}
      generatedAt={fetchedAt}
      ready={!!data}
      error={error}
    >
      <div className="grid grid-cols-4 gap-2.5">
        <PrintStat label="Applications" value={apps.length} />
        <PrintStat label="Projects" value={projectCount} />
        <PrintStat label="Repositories" value={repoCount} />
        <PrintStat label="PR-enabled repos" value={prRepoCount} tone={prRepoCount > 0 ? 'success' : undefined} />
      </div>

      <PrintSection title="Configured sources">
        <PrintTable<FlatSourceRow>
          rows={rows}
          rowKey={(r) => r.key}
          empty="No sources match."
          columns={[
            {
              header: 'Application',
              width: '18%',
              cell: (r) => <span className="font-mono font-medium">{r.application}</span>,
            },
            {
              header: 'Project',
              width: '20%',
              cell: (r) => (
                <>
                  <div className="font-mono">{r.projectName}</div>
                  <div className="text-[10px] capitalize text-muted-foreground">{r.projectType}</div>
                </>
              ),
            },
            {
              header: 'Kind',
              width: '13%',
              cell: (r) => (
                <Badge tone="neutral" className="capitalize">
                  {r.source.kind}
                </Badge>
              ),
            },
            {
              header: 'Target',
              width: '35%',
              cell: (r) => sourceDetail(r.source),
            },
            {
              header: 'Access',
              width: '14%',
              cell: (r) =>
                r.source.kind === 'repository' ? (
                  r.source.allowPullRequests ? (
                    <Badge tone="success">Read + PRs</Badge>
                  ) : (
                    <Badge tone="outline">Read-only</Badge>
                  )
                ) : (
                  <span className="text-[10px] text-muted-foreground">Reference</span>
                ),
            },
          ]}
        />
      </PrintSection>
    </PrintDocument>
  );
}

export function SourcesReport() {
  return (
    <Suspense>
      <SourcesReportInner />
    </Suspense>
  );
}
