'use client';
import Link from 'next/link';
import { ArrowRight, Check, CircleDashed, Gauge, GitCompareArrows, History, type LucideIcon, NotebookPen, Workflow } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { SettingsPage } from '@/components/layout/settings-ui';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { useConfigValue } from '@/lib/use-config';
import { sendJson, setCached } from '@/lib/use-resource';
import { AGENT_TRIGGERS } from '@rhizel/shared/config-defaults';
import type { AgentConfig } from '@rhizel/shared/api-types';

const PROVIDER_LABEL: Record<string, string> = { bedrock: 'Amazon Bedrock', vertex: 'Vertex AI', bifrost: 'Bifrost' };

const SHORT_TRIGGER: Record<string, string> = {
  'new-error-group': 'new errors',
  regression: 'regressions',
  'slo-breach': 'SLO breaches',
  incident: 'new incidents',
  manual: 'on request',
};

const PLANNED: { name: string; description: string; icon: LucideIcon }[] = [
  { name: 'Incident scribe', description: 'Keeps open incidents updated and drafts the postmortem.', icon: NotebookPen },
  { name: 'Release watch', description: 'Flags the deploy that changed errors or latency.', icon: GitCompareArrows },
  { name: 'Performance tuner', description: 'Proposes fixes for the slowest functions and queries.', icon: Gauge },
];

function Ready({ ok, label, href }: { ok: boolean; label: string; href: string }) {
  return (
    <Link href={href} className="inline-flex items-center gap-1.5 text-xs hover:underline">
      {ok ? <Check className="size-3.5 text-success" /> : <CircleDashed className="size-3.5 text-muted-foreground" />}
      <span className={ok ? 'text-foreground' : 'text-muted-foreground'}>{label}</span>
    </Link>
  );
}

export default function AgentsPage() {
  const { config: agent, extras } = useConfigValue('agent');
  const { config: ai } = useConfigValue('ai');
  const { config: sources } = useConfigValue('sources');
  const appCount = sources.applications.filter((a) => a.sources.length).length;
  const triggers = AGENT_TRIGGERS.filter((t) => agent.triggers[t.id]).map((t) => SHORT_TRIGGER[t.id] ?? t.label);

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
        <SettingsPage>
          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center gap-4 p-4">
              <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-violet-500/10 text-violet-600 dark:text-violet-400">
                <Workflow className="size-5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <Link href="/ai/agents/rca" className="text-sm font-semibold hover:underline">
                    RCA agent
                  </Link>
                  <Badge tone="neutral">Preview</Badge>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Finds the root cause of an error and the exact line, then proposes a fix or a draft pull request.
                </p>
                <p className="mt-1.5 text-[11px] text-muted-foreground">
                  {triggers.length ? `Runs on ${triggers.join(', ')}` : 'No triggers selected'}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <Switch checked={agent.enabled} onCheckedChange={toggle} aria-label="Turn on the RCA agent" />
                <Link href="/ai/agents/rca">
                  <Button size="sm" variant="outline">
                    Configure <ArrowRight />
                  </Button>
                </Link>
              </div>
            </div>
          </Card>

          <section className="space-y-3">
            <h2 className="px-0.5 text-sm font-semibold">Recent runs</h2>
            <Card className="overflow-hidden">
              <div className="grid grid-cols-[1.2fr_2fr_1fr_0.8fr] border-b bg-muted/40 px-4 py-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                <span>Agent</span>
                <span>Investigated</span>
                <span>Result</span>
                <span className="text-right">When</span>
              </div>
              <div className="flex flex-col items-center gap-1.5 px-4 py-10 text-center">
                <History className="size-5 text-muted-foreground" />
                <div className="text-sm font-medium">No runs yet</div>
                <div className="max-w-sm text-xs text-muted-foreground">
                  Each investigation will appear here with its root cause, the exact line and any pull request it opened.
                </div>
              </div>
            </Card>
          </section>

          <section className="space-y-3">
            <h2 className="px-0.5 text-sm font-semibold">Coming next</h2>
            <div className="grid gap-3 sm:grid-cols-3">
              {PLANNED.map((p) => (
                <div key={p.name} className="flex items-start gap-3 rounded-lg border border-dashed p-3">
                  <p.icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="text-sm font-medium">{p.name}</div>
                    <div className="text-xs text-muted-foreground">{p.description}</div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </SettingsPage>
      </div>
    </>
  );
}
