'use client';
import { Suspense, useState } from 'react';
import { Construction, KeyRound, Loader2, PlugZap } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { SaveBar } from '@/components/layout/save-bar';
import { Section, SettingsPage } from '@/components/layout/settings-ui';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { useConfigDraft } from '@/lib/use-config';
import { sendJson } from '@/lib/use-resource';
import { AI_FEATURES } from '@rhizel/shared/config-defaults';
import { cn } from '@/lib/utils';
import type { AiProvider, ModelTestRequest, ModelTestResult } from '@rhizel/shared/api-types';
import { ProviderLogo } from '@/features/ai/components/provider-logo';
import { ConnectionTestPanel } from '@/features/ai/components/connection-test';

interface ProviderMeta {
  id: AiProvider;
  label: string;
  tagline: string;
  model: string;
  /** where credentials come from, shown under the connection fields */
  credentials: React.ReactNode;
}

const PROVIDERS: ProviderMeta[] = [
  {
    id: 'bedrock',
    label: 'Amazon Bedrock',
    tagline: 'Claude and other models in your AWS account',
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

function ProviderOption({ p, selected, onSelect }: { p: ProviderMeta; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        'flex cursor-pointer items-center gap-3 rounded-lg border bg-card p-3 text-left transition-colors hover:border-foreground/20',
        selected && 'border-brand/60 bg-brand/[0.04] ring-1 ring-brand/30',
      )}
    >
      <ProviderLogo provider={p.id} className="size-9" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold">{p.label}</span>
        <span className="block text-[11.5px] leading-snug text-muted-foreground">{p.tagline}</span>
      </span>
      <span
        className={cn(
          'grid size-4 shrink-0 place-items-center rounded-full border',
          selected ? 'border-brand bg-brand' : 'border-muted-foreground/40',
        )}
      >
        {selected && <span className="size-1.5 rounded-full bg-white" />}
      </span>
    </button>
  );
}

function AiInner() {
  const { draft: cfg, update, dirty, save, saving, discard, extras } = useConfigDraft('ai');
  const creds = (extras.credentials ?? {}) as Partial<Record<AiProvider, boolean>>;
  const provider = PROVIDERS.find((p) => p.id === cfg.provider) ?? PROVIDERS[0];
  const credentialsFound = creds[provider.id] === true;
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ModelTestResult | null>(null);

  // tests what's on screen, saved or not
  const test = () => {
    setTesting(true);
    const config: ModelTestRequest['config'] = {
      provider: cfg.provider,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      region: cfg.region,
      projectId: cfg.projectId,
    };
    sendJson<ModelTestResult>('/api/ai/models/test', 'POST', { config })
      .then((r) => setResult(r))
      .catch((e: Error) => {
        setResult(null);
        toast(e.message, 'error');
      })
      .finally(() => setTesting(false));
  };

  const choose = (id: AiProvider) => {
    if (id !== cfg.provider) setResult(null);
    update((c) =>
      id === c.provider
        ? {}
        : { provider: id, model: '', baseUrl: '', projectId: '', region: id === 'bedrock' ? 'us-east-1' : id === 'vertex' ? 'global' : '' },
    );
  };

  return (
    <>
      <PageHeader title="Models" description="The model behind Rhizel's AI features and agents">
        <Badge tone="neutral">
          <Construction className="size-3" /> Preview
        </Badge>
        <label className="flex items-center gap-2 text-sm font-medium">
          <Switch checked={cfg.enabled} onCheckedChange={(enabled) => update({ enabled })} aria-label="Turn on AI features" />
          AI {cfg.enabled ? 'on' : 'off'}
        </label>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <SettingsPage>
          <Section
            title="Provider"
            description="Rhizel sends redacted call trees to this provider. Credentials stay on the server and are never stored by Rhizel."
            footer={
              <>
                <span className="mr-auto flex items-center gap-1.5 text-xs">
                  <KeyRound className={cn('size-3.5', credentialsFound ? 'text-success' : 'text-muted-foreground')} />
                  <span className={credentialsFound ? 'text-success' : 'text-muted-foreground'}>
                    {credentialsFound ? 'Credentials found on the server' : 'No credentials on the server yet'}
                  </span>
                </span>
                <Button variant="outline" size="sm" onClick={test} disabled={testing || !cfg.model}>
                  {testing ? <Loader2 className="animate-spin" /> : <PlugZap />}
                  {testing ? 'Testing…' : 'Test connection'}
                </Button>
              </>
            }
          >
            <div className="grid gap-2 md:grid-cols-3" role="radiogroup" aria-label="Provider">
              {PROVIDERS.map((p) => (
                <ProviderOption key={p.id} p={p} selected={cfg.provider === p.id} onSelect={() => choose(p.id)} />
              ))}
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
            {!credentialsFound && <p className="text-xs leading-relaxed text-muted-foreground">{provider.credentials}</p>}
            {result && result.provider === cfg.provider && <ConnectionTestPanel result={result} onDismiss={() => setResult(null)} />}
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
