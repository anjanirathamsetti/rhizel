'use client';
import { Suspense } from 'react';
import Link from 'next/link';
import { ArrowLeft, Check, CircleDashed, Construction } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { SaveBar } from '@/components/layout/save-bar';
import { Field, Section, SettingsPage } from '@/components/layout/settings-ui';
import { useFacets } from '@/components/layout/filter-bar';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { useConfigDraft } from '@/lib/use-config';
import { useResource } from '@/lib/use-resource';
import { AGENT_TOOLS, AGENT_TRIGGERS } from '@rhizel/shared/config-defaults';
import type { AgentConfig, AiConfig, ReposConfig } from '@rhizel/shared/api-types';
import { cn } from '@/lib/utils';

const AUTONOMY: { id: AgentConfig['autonomy']; label: string; hint: string }[] = [
  { id: 'report', label: 'Report only', hint: 'Root cause, evidence and the exact line. No code changes.' },
  { id: 'suggest-fix', label: 'Suggest a fix', hint: 'Adds a proposed diff to the report for someone to apply.' },
  { id: 'draft-pr', label: 'Draft pull request', hint: 'Opens a draft PR in repositories that allow it.' },
];

const SHORT_TRIGGER: Record<string, string> = {
  'new-error-group': 'New error',
  regression: 'Regression',
  'slo-breach': 'SLO breach',
  incident: 'Incident opened',
  manual: 'On request',
};

/** A toggle chip for multi-select options. */
function Chip({ on, onClick, children, title }: { on: boolean; onClick: () => void; children: React.ReactNode; title?: string }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      title={title}
      onClick={onClick}
      className={cn(
        'inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors',
        on ? 'border-brand/50 bg-brand/[0.07] text-foreground' : 'text-muted-foreground hover:text-foreground',
      )}
    >
      {on && <Check className="size-3" />}
      {children}
    </button>
  );
}

function Prereq({ done, label, href }: { done: boolean; label: string; href: string }) {
  return (
    <Link href={href} className="inline-flex items-center gap-1.5 text-xs hover:underline">
      {done ? <Check className="size-3.5 text-success" /> : <CircleDashed className="size-3.5 text-muted-foreground" />}
      <span className={done ? 'text-foreground' : 'text-muted-foreground'}>{label}</span>
    </Link>
  );
}

function AgentInner() {
  const { draft: cfg, update, dirty, save, saving, discard } = useConfigDraft('agent');
  const { data: ai } = useResource<{ config: AiConfig }>('/api/config/ai');
  const { data: repos } = useResource<{ config: ReposConfig }>('/api/config/repos');
  const facets = useFacets();
  const repoCount = repos?.config.mappings.length ?? 0;
  const environments = facets?.environments ?? ['production'];
  const autonomy = AUTONOMY.find((a) => a.id === cfg.autonomy) ?? AUTONOMY[0];

  return (
    <>
      <PageHeader title="RCA agent" description="Finds the root cause of an error, the exact line, and proposes a fix">
        <Badge tone="neutral">
          <Construction className="size-3" /> Preview
        </Badge>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <SettingsPage>
          <Link href="/ai/agents" className="-mb-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-3.5" /> All agents
          </Link>

          <Section title="Status">
            <div className="flex items-center gap-4">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{cfg.enabled ? 'On' : 'Off'}</div>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                  <Prereq done={!!ai?.config.model} label="Model connected" href="/ai/models" />
                  <Prereq
                    done={repoCount > 0}
                    label={repoCount ? `${repoCount} ${repoCount === 1 ? 'repository' : 'repositories'} mapped` : 'Map repositories'}
                    href="/ai/repositories"
                  />
                </div>
              </div>
              <Switch checked={cfg.enabled} onCheckedChange={(enabled) => update({ enabled })} aria-label="Turn on the RCA agent" />
            </div>
          </Section>

          <Section title="Behaviour" description="When it runs and how far it may go. It never pushes to a protected branch.">
            <Field label="Start a run on">
              <div className="flex flex-wrap gap-1.5">
                {AGENT_TRIGGERS.map((t) => (
                  <Chip
                    key={t.id}
                    on={cfg.triggers[t.id]}
                    title={t.description}
                    onClick={() => update((c) => ({ triggers: { ...c.triggers, [t.id]: !c.triggers[t.id] } }))}
                  >
                    {SHORT_TRIGGER[t.id] ?? t.label}
                  </Chip>
                ))}
              </div>
            </Field>
            <Field label="Output" hint={autonomy.hint}>
              <div className="inline-flex flex-wrap rounded-lg border bg-muted/40 p-0.5">
                {AUTONOMY.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    aria-pressed={cfg.autonomy === a.id}
                    onClick={() => update({ autonomy: a.id })}
                    className={cn(
                      'cursor-pointer rounded-md px-3 py-1 text-xs font-medium transition-colors',
                      cfg.autonomy === a.id ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {a.label}
                  </button>
                ))}
              </div>
            </Field>
            <Field label="Approval" hint="Nothing is pushed until someone approves it">
              <Switch
                checked={cfg.requireApproval}
                onCheckedChange={(requireApproval) => update({ requireApproval })}
                aria-label="Require approval"
              />
            </Field>
            <Field label="Tools" hint="Amber dot: the tool changes things">
              <div className="flex flex-wrap gap-1.5">
                {AGENT_TOOLS.map((t) => (
                  <Chip
                    key={t.id}
                    on={cfg.tools[t.id]}
                    title={t.description}
                    onClick={() => update((c) => ({ tools: { ...c.tools, [t.id]: !c.tools[t.id] } }))}
                  >
                    {t.writes && <span className="size-1.5 rounded-full bg-amber-500" />}
                    {t.label}
                  </Chip>
                ))}
              </div>
            </Field>
          </Section>

          <Section title="Pull requests and limits">
            <Field label="Branch prefix">
              <Input
                value={cfg.pullRequests.branchPrefix}
                onChange={(e) => update((c) => ({ pullRequests: { ...c.pullRequests, branchPrefix: e.target.value.trim() } }))}
                className="font-mono text-xs"
              />
            </Field>
            <Field label="Reviewers" hint="Users or teams, comma separated">
              <Input
                value={cfg.pullRequests.reviewers}
                placeholder="@acme/backend, alice"
                onChange={(e) => update((c) => ({ pullRequests: { ...c.pullRequests, reviewers: e.target.value } }))}
                className="font-mono text-xs"
              />
            </Field>
            <Field label="Open as draft">
              <Switch
                checked={cfg.pullRequests.draft}
                onCheckedChange={(draft) => update((c) => ({ pullRequests: { ...c.pullRequests, draft } }))}
                aria-label="Open as draft"
              />
            </Field>
            <Field label="Limits" hint="Tool calls per run · minutes per run · runs per day">
              <div className="flex gap-2">
                {(
                  [
                    ['maxToolCalls', 'Tool calls per run', 5, 200],
                    ['maxMinutes', 'Minutes per run', 1, 60],
                    ['maxRunsPerDay', 'Runs per day', 1, 500],
                  ] as const
                ).map(([k, label, min, max]) => (
                  <Input
                    key={k}
                    type="number"
                    min={min}
                    max={max}
                    aria-label={label}
                    title={label}
                    value={cfg.limits[k]}
                    onChange={(e) => update((c) => ({ limits: { ...c.limits, [k]: Number(e.target.value) } }))}
                    className="w-20 text-right font-mono text-xs"
                  />
                ))}
              </div>
            </Field>
            <Field label="Environments" hint="None selected means all">
              <div className="flex flex-wrap gap-1.5">
                {environments.map((env) => {
                  const on = cfg.environments.includes(env);
                  return (
                    <Chip
                      key={env}
                      on={on}
                      onClick={() =>
                        update((c) => ({ environments: on ? c.environments.filter((e) => e !== env) : [...c.environments, env] }))
                      }
                    >
                      <span className="font-mono">{env}</span>
                    </Chip>
                  );
                })}
              </div>
            </Field>
          </Section>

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
