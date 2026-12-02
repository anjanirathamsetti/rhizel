'use client';
import Link from 'next/link';
import { ArrowRight, Check, CircleDashed, Gauge, GitCompareArrows, type LucideIcon, NotebookPen, Workflow } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { SettingsPage } from '@/components/layout/settings-ui';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { useConfigValue } from '@/lib/use-config';
import { cn } from '@/lib/utils';

interface AgentMeta {
  id: string;
  name: string;
  description: string;
  icon: LucideIcon;
  tint: string;
  href?: string;
}

/** Every agent Rhizel offers. Those without a page are planned and shown so the roadmap is visible. */
const AGENTS: AgentMeta[] = [
  {
    id: 'rca',
    name: 'RCA agent',
    description: 'Investigates an error on its own: root cause, the exact line, and a proposed fix or draft pull request.',
    icon: Workflow,
    tint: 'text-violet-600 dark:text-violet-400 bg-violet-500/10',
    href: '/ai/agents/rca',
  },
  {
    id: 'incident-scribe',
    name: 'Incident scribe',
    description: 'Keeps an open incident updated with impact, timeline and findings, and drafts the postmortem.',
    icon: NotebookPen,
    tint: 'text-sky-600 dark:text-sky-400 bg-sky-500/10',
  },
  {
    id: 'release-watch',
    name: 'Release watch',
    description: 'Compares errors and latency before and after each deploy and flags the release that caused a change.',
    icon: GitCompareArrows,
    tint: 'text-emerald-600 dark:text-emerald-400 bg-emerald-500/10',
  },
  {
    id: 'perf-tuner',
    name: 'Performance tuner',
    description: 'Finds the hottest slow functions and queries and proposes targeted optimisations.',
    icon: Gauge,
    tint: 'text-amber-600 dark:text-amber-400 bg-amber-500/10',
  },
];

function AgentCard({ a, enabled }: { a: AgentMeta; enabled?: boolean }) {
  const planned = !a.href;
  const body = (
    <Card className={cn('flex h-full flex-col gap-3 p-5 transition-colors', !planned && 'hover:border-foreground/20')}>
      <div className="flex items-start justify-between gap-3">
        <span className={cn('grid size-9 place-items-center rounded-lg', a.tint)}>
          <a.icon className="size-[18px]" />
        </span>
        {planned ? (
          <Badge tone="neutral">Planned</Badge>
        ) : (
          <Badge tone={enabled ? 'brand' : 'neutral'}>
            {enabled ? <Check className="size-3" /> : <CircleDashed className="size-3" />}
            {enabled ? 'On' : 'Off'}
          </Badge>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold">{a.name}</div>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{a.description}</p>
      </div>
      {!planned && (
        <span className="inline-flex items-center gap-1 text-xs font-medium text-brand">
          Configure <ArrowRight className="size-3.5" />
        </span>
      )}
    </Card>
  );
  return planned ? (
    <div className="opacity-75">{body}</div>
  ) : (
    <Link href={a.href!} className="block">
      {body}
    </Link>
  );
}

export default function AgentsPage() {
  const { config: agent } = useConfigValue('agent');
  const { config: ai } = useConfigValue('ai');
  return (
    <>
      <PageHeader title="Agents" description="AI agents that investigate and act on your telemetry" />
      <div className="flex-1 overflow-y-auto">
        <SettingsPage>
          {!ai.model && (
            <div className="flex items-center justify-between gap-3 rounded-lg border bg-muted/30 px-4 py-3 text-xs">
              <span className="text-muted-foreground">Agents need a model before they can run.</span>
              <Link href="/ai/models" className="font-medium text-brand hover:underline">
                Connect a model
              </Link>
            </div>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            {AGENTS.map((a) => (
              <AgentCard key={a.id} a={a} enabled={a.id === 'rca' ? agent.enabled : undefined} />
            ))}
          </div>
        </SettingsPage>
      </div>
    </>
  );
}
