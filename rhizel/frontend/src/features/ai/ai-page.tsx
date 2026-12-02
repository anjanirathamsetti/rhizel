'use client';
import { Suspense } from 'react';
import { Check, CircleDashed, Construction, KeyRound, PlugZap } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { SaveBar } from '@/components/layout/save-bar';
import { Section, SettingsPage } from '@/components/layout/settings-ui';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { useConfigDraft } from '@/lib/use-config';
import { AI_FEATURES } from '@rhizel/shared/config-defaults';
import { cn } from '@/lib/utils';
import type { AiProvider } from '@rhizel/shared/api-types';
import { AiMark } from '@/features/ai/components/ai-primitives';
import { ProviderLogo } from '@/features/ai/components/provider-logo';

interface ProviderMeta {
  id: AiProvider;
  label: string;
  tagline: string;
  points: string[];
  model: string;
  /** where credentials come from, shown under the connection fields */
  credentials: React.ReactNode;
}

const PROVIDERS: ProviderMeta[] = [
  {
    id: 'bedrock',
    label: 'Amazon Bedrock',
    tagline: 'Claude and other models in your AWS account',
    points: ['Data stays in your AWS account and region', 'IAM roles, no API keys to rotate'],
    model: 'anthropic.claude-opus-5-5',
    credentials: (
      <>
        Uses the standard AWS credential chain: an IAM role on the server, <code className="font-mono">AWS_PROFILE</code>, or{' '}
        <code className="font-mono">AWS_ACCESS_KEY_ID</code> / <code className="font-mono">AWS_SECRET_ACCESS_KEY</code>.
      </>
    ),
  },
  {
    id: 'vertex',
    label: 'Google Vertex AI',
    tagline: 'Claude and Gemini models in your Google Cloud project',
    points: ['Data stays in your Google Cloud project', 'Service accounts and Workload Identity'],
    model: 'claude-opus-5-5',
    credentials: (
      <>
        Uses Application Default Credentials: the service account attached to the server, or{' '}
        <code className="font-mono">GOOGLE_APPLICATION_CREDENTIALS</code> pointing at a key file.
      </>
    ),
  },
  {
    id: 'bifrost',
    label: 'Bifrost',
    tagline: 'Your LLM gateway: routing, fallbacks and budgets',
    points: ['One endpoint for every provider you run', 'Keys, quotas and failover stay in the gateway'],
    model: 'anthropic/claude-opus-5-5',
    credentials: (
      <>
        Rhizel calls your gateway URL. If the gateway needs a virtual key, set <code className="font-mono">RHIZEL_AI_API_KEY</code> on the
        Rhizel server.
      </>
    ),
  },
];

const AWS_REGIONS = ['us-east-1', 'us-east-2', 'us-west-2', 'eu-central-1', 'eu-west-1', 'eu-west-3', 'ap-northeast-1', 'ap-southeast-2'];
const VERTEX_LOCATIONS = ['global', 'us-east5', 'us-central1', 'europe-west1', 'europe-west4', 'asia-southeast1'];

const WHERE: Record<string, string> = {
  'explain-failure': 'Trace page, on failed requests',
  'explain-slowdown': 'Trace page, on slow requests',
  'error-summary': 'Errors page → Summarize',
  'incident-draft': 'Create incident dialog',
  'nl-search': 'Traces page → Ask AI',
  'generate-tests': 'Call inspector → test tube icon',
};

function Row({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0">
        <div className="text-sm font-medium">{title}</div>
        {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function LabeledInput({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs font-medium">{label}</span>
      {children}
      {hint && <span className="block text-[11px] text-muted-foreground">{hint}</span>}
    </label>
  );
}

function Step({ done, label, detail }: { done: boolean; label: string; detail: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2.5">
      {done ? (
        <span className="mt-0.5 grid size-4.5 shrink-0 place-items-center rounded-full bg-success text-white">
          <Check className="size-3" />
        </span>
      ) : (
        <CircleDashed className="mt-0.5 size-4.5 shrink-0 text-muted-foreground" />
      )}
      <div className="min-w-0">
        <div className={cn('text-sm font-medium', done && 'text-muted-foreground line-through decoration-muted-foreground/40')}>
          {label}
        </div>
        <div className="text-xs text-muted-foreground">{detail}</div>
      </div>
    </div>
  );
}

function ProviderCard({ p, selected, onSelect }: { p: ProviderMeta; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        'group relative flex flex-col gap-3 rounded-xl border bg-card p-4 text-left transition-all cursor-pointer hover:border-foreground/20 hover:shadow-sm',
        selected && 'border-brand/60 bg-brand/[0.04] ring-1 ring-brand/30',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <ProviderLogo provider={p.id} />
        <span
          className={cn(
            'grid size-5 place-items-center rounded-full border transition-colors',
            selected ? 'border-brand bg-brand text-background' : 'border-border text-transparent group-hover:border-foreground/30',
          )}
        >
          <Check className="size-3" />
        </span>
      </div>
      <div>
        <div className="text-sm font-semibold">{p.label}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">{p.tagline}</div>
      </div>
      <ul className="space-y-1 text-[11.5px] text-muted-foreground">
        {p.points.map((pt) => (
          <li key={pt} className="flex items-start gap-1.5">
            <Check className="mt-0.5 size-3 shrink-0 text-success" />
            {pt}
          </li>
        ))}
      </ul>
    </button>
  );
}

function AiInner() {
  const { draft: cfg, update, dirty, save, saving, discard, extras } = useConfigDraft('ai');
  const creds = (extras.credentials ?? {}) as Partial<Record<AiProvider, boolean>>;
  const provider = PROVIDERS.find((p) => p.id === cfg.provider) ?? PROVIDERS[0];
  const credentialsFound = creds[provider.id] === true;
  const enabledFeatures = AI_FEATURES.filter((f) => cfg.features[f.id]).length;
  const connectionDone =
    !!cfg.model && (provider.id === 'bedrock' ? !!cfg.region : provider.id === 'vertex' ? !!cfg.projectId : !!cfg.baseUrl);

  const choose = (id: AiProvider) =>
    update((c) =>
      id === c.provider
        ? {}
        : { provider: id, model: '', baseUrl: '', projectId: '', region: id === 'bedrock' ? 'us-east-1' : id === 'vertex' ? 'global' : '' },
    );

  return (
    <>
      <PageHeader title="Models" description="The model behind Rhizel's AI features and agents">
        <Badge tone={cfg.enabled ? 'brand' : 'neutral'}>
          <span className={cn('size-1.5 rounded-full', cfg.enabled ? 'bg-viz' : 'bg-muted-foreground/50')} />
          {cfg.enabled ? 'Turned on' : 'Off'}
        </Badge>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <SettingsPage>
          {/* Overview */}
          <Card className="overflow-hidden">
            <div className="grid gap-6 bg-gradient-to-br from-violet-500/[0.06] via-transparent to-viz/[0.05] p-6 md:grid-cols-[minmax(0,1fr)_300px]">
              <div>
                <AiMark className="mb-3 size-10 rounded-xl" />
                <h2 className="text-lg font-semibold tracking-tight">Bring your own model, keep data in your cloud</h2>
                <p className="mt-1.5 max-w-xl text-sm text-muted-foreground">
                  Rhizel sends redacted call trees to the model you choose here: Amazon Bedrock or Google Vertex AI in your own account, or
                  your Bifrost gateway. Every AI feature and agent uses this connection.
                </p>
                <div className="mt-4 flex items-center gap-3">
                  <Switch checked={cfg.enabled} onCheckedChange={(enabled) => update({ enabled })} aria-label="Turn on AI features" />
                  <span className="text-sm font-medium">Turn on AI features</span>
                </div>
              </div>
              <div className="space-y-3 rounded-lg border bg-card/70 p-4">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Setup</div>
                <Step
                  done={connectionDone}
                  label="Connect a provider"
                  detail={connectionDone ? `${provider.label} · ${cfg.model}` : 'Choose one below and fill in its details'}
                />
                <Step
                  done={credentialsFound}
                  label="Credentials on the server"
                  detail={credentialsFound ? 'Found in the server environment' : 'See the connection notes below'}
                />
                <Step
                  done={cfg.enabled && enabledFeatures > 0}
                  label="Turn on features"
                  detail={`${enabledFeatures} of ${AI_FEATURES.length} selected`}
                />
              </div>
            </div>
            <div className="flex items-start gap-2 border-t bg-amber-500/[0.06] px-5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
              <Construction className="mt-px size-3.5 shrink-0" />
              <span>
                <b>Preview.</b> The AI backend isn’t built yet. These settings are saved, and every AI button in the app shows where its
                answer will appear.
              </span>
            </div>
          </Card>

          <Section
            title="Provider"
            description="Where model requests go. Credentials never leave the server and are never stored by Rhizel."
          >
            <div className="grid gap-3 md:grid-cols-3">
              {PROVIDERS.map((p) => (
                <ProviderCard key={p.id} p={p} selected={cfg.provider === p.id} onSelect={() => choose(p.id)} />
              ))}
            </div>
          </Section>

          <Section
            title="Connection"
            description={`How Rhizel reaches ${provider.label}.`}
            footer={
              <Button variant="outline" size="sm" onClick={() => toast('Connection tests arrive with the AI backend')}>
                <PlugZap /> Test connection
              </Button>
            }
          >
            <div className="flex items-center gap-3">
              <ProviderLogo provider={provider.id} className="size-8 p-1.5" />
              <div className="min-w-0">
                <div className="text-sm font-semibold">{provider.label}</div>
                <div className="text-xs text-muted-foreground">{provider.tagline}</div>
              </div>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              {provider.id === 'bedrock' && (
                <LabeledInput label="AWS region">
                  <Select value={cfg.region || 'us-east-1'} onChange={(e) => update({ region: e.target.value })} className="w-full">
                    {AWS_REGIONS.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </Select>
                </LabeledInput>
              )}
              {provider.id === 'vertex' && (
                <>
                  <LabeledInput label="Google Cloud project">
                    <Input
                      value={cfg.projectId}
                      placeholder="my-project-id"
                      onChange={(e) => update({ projectId: e.target.value.trim() })}
                      className="font-mono text-xs"
                    />
                  </LabeledInput>
                  <LabeledInput label="Location" hint="global routes to the nearest region with capacity">
                    <Select value={cfg.region || 'global'} onChange={(e) => update({ region: e.target.value })} className="w-full">
                      {VERTEX_LOCATIONS.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </Select>
                  </LabeledInput>
                </>
              )}
              {provider.id === 'bifrost' && (
                <LabeledInput label="Gateway URL" hint="The base URL of your Bifrost deployment">
                  <Input
                    value={cfg.baseUrl}
                    placeholder="https://bifrost.internal:8080"
                    onChange={(e) => update({ baseUrl: e.target.value.trim() })}
                    className="font-mono text-xs"
                  />
                </LabeledInput>
              )}
              <LabeledInput
                label="Model"
                hint={provider.id === 'bifrost' ? 'provider/model, as configured in Bifrost' : 'Model ID in this provider'}
              >
                <Input
                  value={cfg.model}
                  placeholder={provider.model}
                  onChange={(e) => update({ model: e.target.value.trim() })}
                  className="font-mono text-xs"
                />
              </LabeledInput>
            </div>
            <div className="flex items-start gap-3 rounded-md border bg-muted/30 px-3 py-2.5">
              <KeyRound className={cn('mt-0.5 size-4 shrink-0', credentialsFound ? 'text-success' : 'text-muted-foreground')} />
              <div className="text-xs leading-relaxed">
                <span className={cn('font-medium', credentialsFound && 'text-success')}>
                  {credentialsFound ? 'Credentials found on the server.' : 'No credentials found on the server yet.'}
                </span>{' '}
                <span className="text-muted-foreground">{provider.credentials}</span>
              </div>
            </div>
          </Section>

          <Section title="Features" description="Which AI actions appear in the app. Each one uses the connection above.">
            <div className="divide-y">
              {AI_FEATURES.map((f) => (
                <div key={f.id} className="flex items-center gap-4 py-3 first:pt-0 last:pb-0">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{f.label}</div>
                    <div className="text-xs text-muted-foreground">{f.description}</div>
                    <div className="mt-1 text-[11px] text-muted-foreground/80">Appears in: {WHERE[f.id]}</div>
                  </div>
                  <Switch
                    checked={cfg.features[f.id]}
                    onCheckedChange={(v) => update((c) => ({ features: { ...c.features, [f.id]: v } }))}
                    aria-label={f.label}
                  />
                </div>
              ))}
            </div>
          </Section>

          <Section title="Privacy" description="What leaves your server when an AI feature or the agent runs.">
            <div className="divide-y">
              <Row title="Redact secrets again" hint="Re-apply redaction (tokens, passwords, cookies…) before sending">
                <Switch
                  checked={cfg.privacy.redact}
                  onCheckedChange={(redact) => update((c) => ({ privacy: { ...c.privacy, redact } }))}
                  aria-label="Redact"
                />
              </Row>
              <Row title="Include argument and return values" hint="Off: only names, types, timings and errors are sent">
                <Switch
                  checked={cfg.privacy.includeValues}
                  onCheckedChange={(includeValues) => update((c) => ({ privacy: { ...c.privacy, includeValues } }))}
                  aria-label="Include values"
                />
              </Row>
              <div className="space-y-1.5 py-3">
                <div className="text-sm font-medium">Extra keys to mask</div>
                <Input
                  value={cfg.privacy.extraRedactKeys}
                  placeholder="ssn, iban, dateOfBirth"
                  onChange={(e) => update((c) => ({ privacy: { ...c.privacy, extraRedactKeys: e.target.value } }))}
                  className="font-mono text-xs"
                />
              </div>
              <Row title="Max calls per request" hint="Larger trees are trimmed to the error path and slowest calls">
                <Input
                  type="number"
                  min={20}
                  max={5000}
                  value={cfg.privacy.maxSpans}
                  onChange={(e) => update((c) => ({ privacy: { ...c.privacy, maxSpans: Number(e.target.value) } }))}
                  className="w-24 text-right font-mono text-xs"
                />
              </Row>
            </div>
          </Section>

          <SaveBar
            dirty={dirty}
            saving={saving}
            onDiscard={discard}
            onSave={() =>
              save()
                .then(() => toast('AI settings saved'))
                .catch((e: Error) => toast(e.message, 'error'))
            }
          />
        </SettingsPage>
      </div>
    </>
  );
}

export default function AiPage() {
  return (
    <Suspense>
      <AiInner />
    </Suspense>
  );
}
