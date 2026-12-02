'use client';
import { Suspense } from 'react';
import Link from 'next/link';
import { AlertCircle, ArrowLeft, Check, Construction, Workflow } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { SaveBar } from '@/components/layout/save-bar';
import { SettingsPage } from '@/components/layout/settings-ui';
import { useFacets } from '@/components/layout/filter-bar';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { useConfigDraft, useConfigValue } from '@/lib/use-config';
import { AGENT_TOOLS, AGENT_TRIGGERS } from '@rhizel/shared/config-defaults';
import type { AgentConfig, SourcesResponse } from '@rhizel/shared/api-types';
import { useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';

const OUTPUTS: { id: AgentConfig['autonomy']; label: string; hint: string }[] = [
  { id: 'report', label: 'Report only', hint: 'Root cause, evidence and the exact line. No code changes.' },
  { id: 'suggest-fix', label: 'Report and suggested fix', hint: 'Adds a diff to the report for someone to apply.' },
  { id: 'draft-pr', label: 'Draft pull request', hint: 'Pushes a branch and opens a draft PR where sources allow it.' },
];

/** A titled card; the right-hand slot holds a summary or an action. */
function Panel({
  title,
  aside,
  children,
  className,
}: {
  title: string;
  aside?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn('overflow-hidden', className)}>
      <div className="flex items-center justify-between gap-3 border-b px-4 py-2.5">
        <h2 className="text-sm font-semibold">{title}</h2>
        {aside && <span className="text-xs text-muted-foreground">{aside}</span>}
      </div>
      {children}
    </Card>
  );
}

function ToggleRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: React.ReactNode;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-4 px-4 py-2.5 hover:bg-accent/30">
      <span className="min-w-0 flex-1">
        <span className="block text-sm">{label}</span>
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </span>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={typeof label === 'string' ? label : undefined} />
    </label>
  );
}

function SideField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs font-medium">{label}</span>
      {children}
    </label>
  );
}

function AgentInner() {
  const { draft: cfg, update, dirty, save, saving, discard } = useConfigDraft('agent');
  const { config: ai } = useConfigValue('ai');
  const { data: sources } = useResource<SourcesResponse>('/api/ai/sources');
  const facets = useFacets();
  const environments = facets?.environments ?? ['production'];
  const repoCount = (sources?.applications ?? []).reduce(
    (n, a) => n + a.projects.reduce((m, p) => m + p.sources.filter((s) => s.kind === 'repository').length, 0),
    0,
  );
  const missing = [
    !ai.model && { label: 'connect a model', href: '/ai/models' },
    repoCount === 0 && { label: 'add a repository in Sources', href: '/ai/sources' },
  ].filter(Boolean) as { label: string; href: string }[];
  const triggerCount = AGENT_TRIGGERS.filter((t) => cfg.triggers[t.id]).length;
  const toolCount = AGENT_TOOLS.filter((t) => cfg.tools[t.id]).length;
  const prs = cfg.autonomy === 'draft-pr';

  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-2">
            <Link href="/ai/agents" aria-label="All agents" className="text-muted-foreground hover:text-foreground">
              <ArrowLeft className="size-4" />
            </Link>
            RCA agent
          </span>
        }
        description="Finds the root cause of an error and the exact line, then proposes a fix"
      >
        <Badge tone="neutral">
          <Construction className="size-3" /> Preview
        </Badge>
        <label className="flex items-center gap-2 text-sm font-medium">
          <Switch checked={cfg.enabled} onCheckedChange={(enabled) => update({ enabled })} aria-label="Turn on the RCA agent" />
          {cfg.enabled ? 'On' : 'Off'}
        </label>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <SettingsPage className="max-w-[72rem]">
          {missing.length > 0 && (
            <div className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/[0.06] px-4 py-2.5 text-xs">
              <AlertCircle className="size-4 shrink-0 text-warning" />
              <span>
                Before it can run,{' '}
                {missing.map((m, i) => (
                  <span key={m.href}>
                    {i > 0 && ' and '}
                    <Link href={m.href} className="font-medium underline-offset-2 hover:underline">
                      {m.label}
                    </Link>
                  </span>
                ))}
                .
              </span>
            </div>
          )}

          <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
            {/* What it does */}
            <div className="space-y-6">
              <Panel title="Start an investigation when" aside={`${triggerCount} of ${AGENT_TRIGGERS.length}`}>
                <div className="divide-y">
                  {AGENT_TRIGGERS.map((t) => (
                    <ToggleRow
                      key={t.id}
                      label={t.label}
                      hint={t.description}
                      checked={cfg.triggers[t.id]}
                      onChange={(v) => update((c) => ({ triggers: { ...c.triggers, [t.id]: v } }))}
                    />
                  ))}
                </div>
              </Panel>

              <Panel title="Output">
                <div className="space-y-1 p-2" role="radiogroup">
                  {OUTPUTS.map((o) => {
                    const on = cfg.autonomy === o.id;
                    return (
                      <button
                        key={o.id}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        onClick={() => update({ autonomy: o.id })}
                        className={cn(
                          'flex w-full cursor-pointer items-start gap-3 rounded-md px-3 py-2.5 text-left transition-colors',
                          on ? 'bg-brand/[0.06]' : 'hover:bg-accent/40',
                        )}
                      >
                        <span
                          className={cn(
                            'mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border',
                            on ? 'border-brand bg-brand text-white' : 'border-muted-foreground/40',
                          )}
                        >
                          {on && <span className="size-1.5 rounded-full bg-white" />}
                        </span>
                        <span>
                          <span className="block text-sm font-medium">{o.label}</span>
                          <span className="block text-xs text-muted-foreground">{o.hint}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
                {prs && (
                  <div className="border-t">
                    <ToggleRow
                      label="Ask a person before opening a pull request"
                      hint="The report shows an Approve button; nothing is pushed until someone clicks it."
                      checked={cfg.requireApproval}
                      onChange={(requireApproval) => update({ requireApproval })}
                    />
                  </div>
                )}
              </Panel>

              <Panel title="Tools it may use" aside={`${toolCount} of ${AGENT_TOOLS.length}`}>
                {(['Read', 'Change'] as const).map((group) => {
                  const tools = AGENT_TOOLS.filter((t) => (group === 'Change') === !!t.writes);
                  return (
                    <div key={group} className="border-b last:border-0">
                      <div className="px-4 pt-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                        {group === 'Read' ? 'Reads' : 'Changes things'}
                      </div>
                      <div className="grid gap-x-2 p-2 sm:grid-cols-2">
                        {tools.map((t) => {
                          const on = cfg.tools[t.id];
                          return (
                            <button
                              key={t.id}
                              type="button"
                              role="checkbox"
                              aria-checked={on}
                              onClick={() => update((c) => ({ tools: { ...c.tools, [t.id]: !on } }))}
                              className="flex cursor-pointer items-start gap-2.5 rounded-md px-2 py-2 text-left hover:bg-accent/40"
                            >
                              <span
                                className={cn(
                                  'mt-0.5 grid size-4 shrink-0 place-items-center rounded border',
                                  on
                                    ? t.writes
                                      ? 'border-warning bg-warning text-white'
                                      : 'border-brand bg-brand text-white'
                                    : 'border-muted-foreground/40',
                                )}
                              >
                                {on && <Check className="size-3" />}
                              </span>
                              <span className="min-w-0">
                                <span className="block text-sm">{t.label}</span>
                                <span className="block text-xs text-muted-foreground">{t.description}</span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </Panel>
            </div>

            {/* Guardrails */}
            <div className="space-y-6 lg:sticky lg:top-6">
              <Panel title="Pull requests" aside={prs ? undefined : 'Not used'}>
                <div className={cn('space-y-3 p-4', !prs && 'pointer-events-none opacity-50')} aria-disabled={!prs}>
                  <SideField label="Branch prefix">
                    <Input
                      value={cfg.pullRequests.branchPrefix}
                      onChange={(e) => update((c) => ({ pullRequests: { ...c.pullRequests, branchPrefix: e.target.value.trim() } }))}
                      className="h-8 font-mono text-xs"
                    />
                  </SideField>
                  <SideField label="Reviewers">
                    <Input
                      value={cfg.pullRequests.reviewers}
                      placeholder="@acme/backend, alice"
                      onChange={(e) => update((c) => ({ pullRequests: { ...c.pullRequests, reviewers: e.target.value } }))}
                      className="h-8 font-mono text-xs"
                    />
                  </SideField>
                  <SideField label="Labels">
                    <Input
                      value={cfg.pullRequests.labels}
                      onChange={(e) => update((c) => ({ pullRequests: { ...c.pullRequests, labels: e.target.value } }))}
                      className="h-8 font-mono text-xs"
                    />
                  </SideField>
                  <label className="flex items-center justify-between text-xs font-medium">
                    Open as draft
                    <Switch
                      checked={cfg.pullRequests.draft}
                      onCheckedChange={(draft) => update((c) => ({ pullRequests: { ...c.pullRequests, draft } }))}
                      aria-label="Open as draft"
                    />
                  </label>
                </div>
                {!prs && (
                  <div className="border-t px-4 py-2 text-[11px] text-muted-foreground">Used when the output is a draft pull request.</div>
                )}
              </Panel>

              <Panel title="Limits">
                <div className="divide-y">
                  {(
                    [
                      ['maxToolCalls', 'Tool calls per run', 5, 200],
                      ['maxMinutes', 'Minutes per run', 1, 60],
                      ['maxRunsPerDay', 'Runs per day', 1, 500],
                    ] as const
                  ).map(([k, label, min, max]) => (
                    <label key={k} className="flex items-center justify-between gap-3 px-4 py-2">
                      <span className="text-xs">{label}</span>
                      <Input
                        type="number"
                        min={min}
                        max={max}
                        value={cfg.limits[k]}
                        onChange={(e) => update((c) => ({ limits: { ...c.limits, [k]: Number(e.target.value) } }))}
                        className="h-7 w-20 text-right font-mono text-xs"
                      />
                    </label>
                  ))}
                </div>
              </Panel>

              <Panel title="Environments" aside={cfg.environments.length ? undefined : 'All'}>
                <div className="flex flex-wrap gap-1.5 p-4">
                  {environments.map((env) => {
                    const on = cfg.environments.includes(env);
                    return (
                      <button
                        key={env}
                        type="button"
                        aria-pressed={on}
                        onClick={() =>
                          update((c) => ({ environments: on ? c.environments.filter((e) => e !== env) : [...c.environments, env] }))
                        }
                        className={cn(
                          'inline-flex cursor-pointer items-center gap-1 rounded-md border px-2.5 py-1 font-mono text-xs transition-colors',
                          on ? 'border-brand/50 bg-brand/[0.07] text-foreground' : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {on && <Check className="size-3" />}
                        {env}
                      </button>
                    );
                  })}
                </div>
              </Panel>

              <div className="flex items-start gap-2 px-1 text-[11px] leading-relaxed text-muted-foreground">
                <Workflow className="mt-0.5 size-3.5 shrink-0" />
                The agent never pushes to a protected branch. Every step and tool call is kept with the report so it can be reviewed.
              </div>
            </div>
          </div>

          <SaveBar
            dirty={dirty}
            saving={saving}
            onDiscard={discard}
            onSave={() =>
              save()
                .then(() => toast('Agent settings saved'))
                .catch((e: Error) => toast(e.message, 'error'))
            }
          />
        </SettingsPage>
      </div>
    </>
  );
}

export default function AgentPage() {
  return (
    <Suspense>
      <AgentInner />
    </Suspense>
  );
}
