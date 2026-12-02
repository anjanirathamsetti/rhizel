'use client';
import { useMemo, useState } from 'react';
import { BookOpen, FolderGit2, GitBranch, GitPullRequest, Globe, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { SettingsPage } from '@/components/layout/settings-ui';
import { useFacets } from '@/components/layout/filter-bar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { Tooltip } from '@/components/ui/tooltip';
import { useConfigValue } from '@/lib/use-config';
import { sendJson, setCached } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import type {
  ApiSource,
  AppSource,
  AppSourceKind,
  ApplicationSources,
  RepositorySource,
  RunbookSource,
  SourcesConfig,
} from '@rhizel/shared/api-types';

const URL = '/api/config/sources';
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HTTP = /^https?:\/\/\S+$/;

const KINDS: { kind: AppSourceKind; label: string; plural: string; icon: typeof Globe; hint: string }[] = [
  {
    kind: 'repository',
    label: 'Repository',
    plural: 'Repositories',
    icon: FolderGit2,
    hint: 'Code agents read and may open pull requests in',
  },
  { kind: 'api', label: 'External API', plural: 'External APIs', icon: Globe, hint: 'Services this application calls' },
  { kind: 'runbook', label: 'Runbook', plural: 'Runbooks', icon: BookOpen, hint: 'Docs agents may read and link to' },
];

const blank = (kind: AppSourceKind): AppSource => {
  const id = crypto.randomUUID();
  if (kind === 'repository') return { id, kind, repo: '', branch: 'main', paths: [], allowPullRequests: false };
  if (kind === 'api') return { id, kind, name: '', baseUrl: '', docsUrl: '' };
  return { id, kind, title: '', url: '' };
};

const ofKind = <K extends AppSourceKind>(sources: AppSource[], kind: K) =>
  sources.filter((s): s is Extract<AppSource, { kind: K }> => s.kind === kind);

function problemIn(app: string, sources: AppSource[]): string | undefined {
  if (!app.trim()) return 'Choose an application';
  const seen = new Set<string>();
  for (const s of sources) {
    if (s.kind === 'repository') {
      if (!REPO.test(s.repo)) return `Repository "${s.repo || '…'}" must be owner/name`;
      if (seen.has(s.repo)) return `${s.repo} is listed twice`;
      seen.add(s.repo);
    } else if (s.kind === 'api') {
      if (!s.name.trim()) return 'Every external API needs a name';
      if (!HTTP.test(s.baseUrl)) return `${s.name}: base URL must start with http(s)://`;
      if (s.docsUrl && !HTTP.test(s.docsUrl)) return `${s.name}: docs link must start with http(s)://`;
    } else if (!HTTP.test(s.url)) return `Runbook "${s.title || '…'}" needs an http(s) link`;
  }
  return undefined;
}

/* ------------------------------- table cells ------------------------------- */

function Items({ children, empty = '—' }: { children: React.ReactNode[]; empty?: string }) {
  if (!children.length) return <span className="text-muted-foreground/60">{empty}</span>;
  return <div className="flex flex-wrap gap-1">{children}</div>;
}

function Pill({ children, title }: { children: React.ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className="inline-flex max-w-full items-center gap-1 truncate rounded-md border bg-card px-1.5 py-0.5 text-[11.5px]"
    >
      {children}
    </span>
  );
}

/* --------------------------------- editor --------------------------------- */

function SourceEditor({
  initial,
  knownApps,
  taken,
  onClose,
  onSave,
}: {
  initial: ApplicationSources;
  knownApps: string[];
  taken: Set<string>;
  onClose: () => void;
  onSave: (next: ApplicationSources) => Promise<void>;
}) {
  const isNew = !initial.application;
  const [app, setApp] = useState(initial.application);
  const [sources, setSources] = useState<AppSource[]>(initial.sources);
  const [saving, setSaving] = useState(false);
  const patch = (id: string, p: Partial<AppSource>) =>
    setSources((all) => all.map((s) => (s.id === id ? ({ ...s, ...p } as AppSource) : s)));
  const remove = (id: string) => setSources((all) => all.filter((s) => s.id !== id));
  const problem = isNew && taken.has(app.trim()) ? `${app} already has sources` : problemIn(app, sources);

  const submit = async () => {
    if (problem) return toast(problem, 'error');
    setSaving(true);
    try {
      await onSave({ application: app.trim(), sources });
      onClose();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogContent className="w-[min(760px,calc(100vw-32px))] p-0">
      <div className="border-b px-5 py-4">
        <DialogTitle>{isNew ? 'Add sources' : initial.application}</DialogTitle>
        <DialogDescription className="mt-0.5 text-xs">
          What agents may read for this application. Code access uses the GitHub credentials on the server.
        </DialogDescription>
        {isNew && (
          <div className="mt-3">
            <Input
              list="rhizel-apps"
              autoFocus
              value={app}
              placeholder="Application, as the SDK reports it"
              onChange={(e) => setApp(e.target.value)}
              className="font-mono text-xs"
            />
            <datalist id="rhizel-apps">
              {knownApps
                .filter((a) => !taken.has(a))
                .map((a) => (
                  <option key={a} value={a} />
                ))}
            </datalist>
          </div>
        )}
      </div>

      <div className="max-h-[60vh] space-y-5 overflow-y-auto px-5 py-4">
        {KINDS.map(({ kind, plural, icon: Icon, hint, label }) => {
          const list = ofKind(sources, kind);
          return (
            <section key={kind}>
              <div className="mb-2 flex items-center gap-2">
                <Icon className="size-4 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium">{plural}</div>
                  <div className="text-[11px] text-muted-foreground">{hint}</div>
                </div>
                <Button size="sm" variant="outline" onClick={() => setSources((all) => [...all, blank(kind)])}>
                  <Plus /> {label}
                </Button>
              </div>
              {list.length === 0 ? (
                <div className="rounded-md border border-dashed px-3 py-2.5 text-xs text-muted-foreground">None yet</div>
              ) : (
                <div className="divide-y rounded-md border">
                  {list.map((s) => (
                    <div key={s.id} className="flex items-start gap-2 p-2.5">
                      <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-12">
                        {s.kind === 'repository' && <RepoFields s={s} patch={patch} />}
                        {s.kind === 'api' && <ApiFields s={s} patch={patch} />}
                        {s.kind === 'runbook' && <RunbookFields s={s} patch={patch} />}
                      </div>
                      <Button variant="ghost" size="icon-sm" onClick={() => remove(s.id)} aria-label="Remove">
                        <Trash2 className="text-muted-foreground" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          );
        })}
      </div>

      <div className="flex items-center justify-end gap-2 border-t bg-muted/30 px-5 py-3">
        {problem && sources.length > 0 && <span className="mr-auto truncate text-xs text-muted-foreground">{problem}</span>}
        <Button variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button size="sm" onClick={submit} disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </DialogContent>
  );
}

type Patch = (id: string, p: Partial<AppSource>) => void;
const field = 'h-8 font-mono text-xs';

function RepoFields({ s, patch }: { s: RepositorySource; patch: Patch }) {
  return (
    <>
      <Input
        className={cn(field, 'sm:col-span-4')}
        placeholder="owner/repository"
        value={s.repo}
        onChange={(e) => patch(s.id, { repo: e.target.value.trim() })}
        aria-label="Repository"
      />
      <Input
        className={cn(field, 'sm:col-span-2')}
        placeholder="main"
        value={s.branch}
        onChange={(e) => patch(s.id, { branch: e.target.value.trim() })}
        aria-label="Branch"
      />
      <Input
        className={cn(field, 'sm:col-span-4')}
        placeholder="Folders, comma separated (optional)"
        defaultValue={s.paths.join(', ')}
        onBlur={(e) =>
          patch(s.id, {
            paths: e.target.value
              .split(',')
              .map((p) => p.trim().replace(/^\/+|\/+$/g, ''))
              .filter(Boolean),
          })
        }
        aria-label="Folders"
      />
      <label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2" title="Let agents open pull requests here">
        <Switch
          checked={s.allowPullRequests}
          onCheckedChange={(allowPullRequests) => patch(s.id, { allowPullRequests })}
          aria-label="Allow pull requests"
        />
        PRs
      </label>
    </>
  );
}

function ApiFields({ s, patch }: { s: ApiSource; patch: Patch }) {
  return (
    <>
      <Input
        className={cn(field, 'sm:col-span-3')}
        placeholder="Name"
        value={s.name}
        onChange={(e) => patch(s.id, { name: e.target.value })}
        aria-label="API name"
      />
      <Input
        className={cn(field, 'sm:col-span-5')}
        placeholder="https://api.stripe.com"
        value={s.baseUrl}
        onChange={(e) => patch(s.id, { baseUrl: e.target.value.trim() })}
        aria-label="Base URL"
      />
      <Input
        className={cn(field, 'sm:col-span-4')}
        placeholder="Docs or OpenAPI URL (optional)"
        value={s.docsUrl}
        onChange={(e) => patch(s.id, { docsUrl: e.target.value.trim() })}
        aria-label="Docs URL"
      />
    </>
  );
}

function RunbookFields({ s, patch }: { s: RunbookSource; patch: Patch }) {
  return (
    <>
      <Input
        className={cn(field, 'sm:col-span-4')}
        placeholder="Title"
        value={s.title}
        onChange={(e) => patch(s.id, { title: e.target.value })}
        aria-label="Runbook title"
      />
      <Input
        className={cn(field, 'sm:col-span-8')}
        placeholder="https://wiki.example.com/runbooks/orders"
        value={s.url}
        onChange={(e) => patch(s.id, { url: e.target.value.trim() })}
        aria-label="Runbook URL"
      />
    </>
  );
}

/* ---------------------------------- page ---------------------------------- */

export default function SourcesPage() {
  const { config, extras, loading } = useConfigValue('sources');
  const facets = useFacets();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<ApplicationSources | null>(null);
  const githubConnected = !!extras.githubConnected;

  const byApp = useMemo(() => new Map(config.applications.map((a) => [a.application, a])), [config.applications]);
  const rows = useMemo(() => {
    const names = new Set([...(facets?.applications ?? []), ...byApp.keys()]);
    return [...names]
      .sort((a, b) => Number(byApp.has(b)) - Number(byApp.has(a)) || a.localeCompare(b))
      .filter((n) => n.toLowerCase().includes(query.trim().toLowerCase()))
      .map((n) => byApp.get(n) ?? { application: n, sources: [] });
  }, [facets, byApp, query]);
  const configured = config.applications.filter((a) => a.sources.length).length;

  const persist = async (applications: ApplicationSources[]) => {
    const next: SourcesConfig = { applications: applications.filter((a) => a.sources.length) };
    const r = await sendJson<{ config: SourcesConfig }>(URL, 'PUT', { config: next });
    setCached(URL, { ...extras, ...r });
  };
  const upsert = async (entry: ApplicationSources) => {
    const rest = config.applications.filter((a) => a.application !== entry.application);
    await persist([...rest, entry]);
    toast(`Saved sources for ${entry.application}`);
  };
  const clear = (app: string) =>
    persist(config.applications.filter((a) => a.application !== app))
      .then(() => toast(`Removed sources for ${app}`))
      .catch((e: Error) => toast(e.message, 'error'));

  return (
    <>
      <PageHeader title="Sources" description="Code, external APIs and runbooks that AI agents may use, per application">
        <Tooltip
          content={
            githubConnected
              ? 'GitHub credentials are configured on the server.'
              : 'Set RHIZEL_GITHUB_TOKEN, or RHIZEL_GITHUB_APP_ID and RHIZEL_GITHUB_APP_PRIVATE_KEY, on the server.'
          }
        >
          <span>
            <Badge tone={githubConnected ? 'success' : 'neutral'}>
              <span className={cn('size-1.5 rounded-full', githubConnected ? 'bg-success' : 'bg-muted-foreground/50')} />
              GitHub {githubConnected ? 'connected' : 'not connected'}
            </Badge>
          </span>
        </Tooltip>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <SettingsPage>
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative w-full max-w-xs">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter applications"
                className="h-8 pl-8 text-xs"
              />
            </div>
            <span className="text-xs text-muted-foreground">
              {configured} of {rows.length || configured} applications have sources
            </span>
            <Button size="sm" className="ml-auto" onClick={() => setEditing({ application: '', sources: [] })}>
              <Plus /> Add sources
            </Button>
          </div>

          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-sm">
                <thead>
                  <tr className="border-b bg-muted/40 text-left text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    <th className="h-9 px-4 font-medium">Application</th>
                    <th className="h-9 px-3 font-medium">Repositories</th>
                    <th className="h-9 px-3 font-medium">External APIs</th>
                    <th className="h-9 px-3 font-medium">Runbooks</th>
                    <th className="h-9 px-3 font-medium">Pull requests</th>
                    <th className="h-9 w-20 px-3" />
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-10 text-center text-xs text-muted-foreground">
                        {loading
                          ? 'Loading…'
                          : query
                            ? 'No application matches.'
                            : 'No applications yet. Send a trace, or add sources by name.'}
                      </td>
                    </tr>
                  )}
                  {rows.map((row) => {
                    const repos = ofKind(row.sources, 'repository');
                    const apis = ofKind(row.sources, 'api');
                    const books = ofKind(row.sources, 'runbook');
                    const prs = repos.filter((r) => r.allowPullRequests).length;
                    const empty = row.sources.length === 0;
                    return (
                      <tr key={row.application} className="group border-b align-top last:border-0 hover:bg-accent/30">
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() => setEditing(row)}
                            className="cursor-pointer text-left font-mono text-[13px] font-medium hover:underline"
                          >
                            {row.application}
                          </button>
                        </td>
                        {empty ? (
                          <td colSpan={4} className="px-3 py-3 text-xs text-muted-foreground">
                            No sources. Agents can only use traces for this application.
                          </td>
                        ) : (
                          <>
                            <td className="px-3 py-3">
                              <Items>
                                {repos.map((r) => (
                                  <Pill key={r.id} title={[r.repo, r.branch, ...r.paths].join(' · ')}>
                                    <span className="font-mono">{r.repo}</span>
                                    <span className="inline-flex items-center gap-0.5 text-muted-foreground">
                                      <GitBranch className="size-3" />
                                      {r.branch}
                                    </span>
                                    {r.paths.length > 0 && <span className="text-muted-foreground">+{r.paths.length} folders</span>}
                                  </Pill>
                                ))}
                              </Items>
                            </td>
                            <td className="px-3 py-3">
                              <Items>
                                {apis.map((a) => (
                                  <Pill key={a.id} title={a.baseUrl}>
                                    {a.name}
                                  </Pill>
                                ))}
                              </Items>
                            </td>
                            <td className="px-3 py-3">
                              <Items>
                                {books.map((b) => (
                                  <a key={b.id} href={b.url} target="_blank" rel="noreferrer">
                                    <Pill title={b.url}>{b.title || 'Runbook'}</Pill>
                                  </a>
                                ))}
                              </Items>
                            </td>
                            <td className="px-3 py-3 text-xs">
                              {repos.length === 0 ? (
                                <span className="text-muted-foreground/60">—</span>
                              ) : prs ? (
                                <span className="inline-flex items-center gap-1">
                                  <GitPullRequest className="size-3.5 text-success" />
                                  {prs === repos.length ? 'Allowed' : `${prs} of ${repos.length}`}
                                </span>
                              ) : (
                                <span className="text-muted-foreground">Read-only</span>
                              )}
                            </td>
                          </>
                        )}
                        <td className="px-3 py-2.5">
                          <div className="flex justify-end gap-0.5">
                            {empty ? (
                              <Button size="sm" variant="outline" onClick={() => setEditing(row)}>
                                <Plus /> Add
                              </Button>
                            ) : (
                              <>
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  onClick={() => setEditing(row)}
                                  aria-label={`Edit ${row.application}`}
                                >
                                  <Pencil className="text-muted-foreground" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  onClick={() => clear(row.application)}
                                  aria-label={`Remove sources for ${row.application}`}
                                >
                                  <Trash2 className="text-muted-foreground" />
                                </Button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </SettingsPage>
      </div>

      <Dialog open={!!editing} onOpenChange={(o) => !o && setEditing(null)}>
        {editing && (
          <SourceEditor
            key={editing.application || 'new'}
            initial={editing}
            knownApps={facets?.applications ?? []}
            taken={new Set(config.applications.map((a) => a.application))}
            onClose={() => setEditing(null)}
            onSave={upsert}
          />
        )}
      </Dialog>
    </>
  );
}
