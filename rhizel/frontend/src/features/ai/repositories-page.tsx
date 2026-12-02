'use client';
import { Suspense, useMemo, useState } from 'react';
import { Check, ExternalLink, FolderGit2, GitBranch, GitPullRequest, KeyRound, Plus, PlugZap, ShieldCheck, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { SaveBar } from '@/components/layout/save-bar';
import { Field, Section, SettingsPage } from '@/components/layout/settings-ui';
import { useFacets } from '@/components/layout/filter-bar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { useConfigDraft } from '@/lib/use-config';
import { cn } from '@/lib/utils';
import type { RepoMapping } from '@rhizel/shared/api-types';

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const PERMISSIONS: { scope: string; access: string; why: string }[] = [
  { scope: 'Metadata', access: 'Read', why: 'List repositories and branches' },
  { scope: 'Contents', access: 'Read', why: 'Open the files and lines a failing call points at' },
  { scope: 'Pull requests', access: 'Read & write', why: 'Only for repositories where agents may open fixes' },
];

const emptyRow = (application = ''): Omit<RepoMapping, 'id'> => ({
  application,
  repo: '',
  branch: 'main',
  paths: [],
  allowPullRequests: false,
});

function RepositoriesInner() {
  const { draft: cfg, update, dirty, save, saving, discard, extras } = useConfigDraft('repos');
  const facets = useFacets();
  const gh = (extras.github ?? {}) as { token?: boolean; app?: boolean };
  const credentialsFound = cfg.github.auth === 'app' ? !!gh.app : !!gh.token;
  const [row, setRow] = useState(emptyRow());
  const [pathsText, setPathsText] = useState('');

  const apps = facets?.applications ?? [];
  const mappedApps = useMemo(() => new Set(cfg.mappings.map((m) => m.application)), [cfg.mappings]);
  const unmapped = apps.filter((a) => !mappedApps.has(a));
  const host = cfg.github.host || 'github.com';

  const rowProblem = !row.application.trim()
    ? 'Choose an application'
    : !REPO.test(row.repo)
      ? 'Repository must be owner/name'
      : cfg.mappings.some((m) => m.application === row.application && m.repo === row.repo)
        ? 'Already mapped'
        : '';

  const add = () => {
    if (rowProblem) return toast(rowProblem, 'error');
    const paths = pathsText
      .split(',')
      .map((p) => p.trim().replace(/^\/+|\/+$/g, ''))
      .filter(Boolean);
    update((c) => ({ mappings: [...c.mappings, { ...row, id: crypto.randomUUID(), branch: row.branch.trim() || 'main', paths }] }));
    setRow(emptyRow());
    setPathsText('');
  };
  const patch = (id: string, p: Partial<RepoMapping>) =>
    update((c) => ({ mappings: c.mappings.map((m) => (m.id === id ? { ...m, ...p } : m)) }));
  const remove = (id: string) => update((c) => ({ mappings: c.mappings.filter((m) => m.id !== id) }));

  return (
    <>
      <PageHeader title="Repositories" description="Which code AI agents may read, and where they may propose fixes">
        <Badge tone={cfg.mappings.length ? 'brand' : 'neutral'}>
          <FolderGit2 className="size-3" /> {cfg.mappings.length} mapped
        </Badge>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <SettingsPage>
          <Section
            title="GitHub connection"
            description="Rhizel reads code through a GitHub App (recommended) or a fine-grained token. Credentials stay in the server environment."
            footer={
              <Button variant="outline" size="sm" onClick={() => toast('Connection tests arrive with the AI backend')}>
                <PlugZap /> Test connection
              </Button>
            }
          >
            <Field label="Host" hint="github.com, or your GitHub Enterprise Server">
              <Input
                value={cfg.github.host}
                placeholder="github.com"
                onChange={(e) => update((c) => ({ github: { ...c.github, host: e.target.value.trim() } }))}
                className="font-mono text-xs"
              />
            </Field>
            <Field label="Organisation" hint="Suggest repositories from this owner">
              <Input
                value={cfg.github.org}
                placeholder="acme"
                onChange={(e) => update((c) => ({ github: { ...c.github, org: e.target.value.trim() } }))}
                className="font-mono text-xs"
              />
            </Field>
            <Field label="Sign in with">
              <div className="inline-flex rounded-lg border bg-muted/40 p-0.5 text-xs">
                {(
                  [
                    ['app', 'GitHub App'],
                    ['token', 'Access token'],
                  ] as const
                ).map(([v, l]) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => update((c) => ({ github: { ...c.github, auth: v } }))}
                    className={cn(
                      'rounded-md px-3 py-1.5 font-medium transition-colors cursor-pointer',
                      cfg.github.auth === v ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {l}
                    {v === 'app' && <span className="ml-1.5 text-[10px] text-muted-foreground">recommended</span>}
                  </button>
                ))}
              </div>
            </Field>
            <div className="flex items-start gap-3 rounded-md border bg-muted/30 px-3 py-2.5">
              <KeyRound className={cn('mt-0.5 size-4 shrink-0', credentialsFound ? 'text-success' : 'text-muted-foreground')} />
              <div className="text-xs leading-relaxed">
                <span className={cn('font-medium', credentialsFound && 'text-success')}>
                  {credentialsFound ? 'Credentials found on the server.' : 'No GitHub credentials on the server yet.'}
                </span>{' '}
                <span className="text-muted-foreground">
                  {cfg.github.auth === 'app' ? (
                    <>
                      Set <code className="font-mono">RHIZEL_GITHUB_APP_ID</code> and{' '}
                      <code className="font-mono">RHIZEL_GITHUB_APP_PRIVATE_KEY</code>, then install the app on the repositories below.
                    </>
                  ) : (
                    <>
                      Set <code className="font-mono">RHIZEL_GITHUB_TOKEN</code> to a fine-grained token limited to the repositories below.
                    </>
                  )}
                </span>
              </div>
            </div>
            <div className="overflow-hidden rounded-md border">
              <div className="flex items-center gap-2 border-b bg-muted/40 px-3 py-2 text-xs font-medium">
                <ShieldCheck className="size-3.5 text-muted-foreground" /> Permissions to grant
              </div>
              <div className="divide-y text-xs">
                {PERMISSIONS.map((p) => (
                  <div key={p.scope} className="grid grid-cols-[9rem_7rem_minmax(0,1fr)] gap-3 px-3 py-2">
                    <span className="font-medium">{p.scope}</span>
                    <span className="font-mono text-muted-foreground">{p.access}</span>
                    <span className="text-muted-foreground">{p.why}</span>
                  </div>
                ))}
              </div>
            </div>
          </Section>

          <Section
            title="Applications and repositories"
            description="Map each application (as the SDK reports it) to the repository and folders that hold its code. Agents only read what is listed here."
          >
            {unmapped.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-dashed px-3 py-2.5 text-xs">
                <span className="text-muted-foreground">
                  {unmapped.length} {unmapped.length === 1 ? 'application has' : 'applications have'} no repository yet:
                </span>
                {unmapped.slice(0, 8).map((a) => (
                  <button
                    key={a}
                    type="button"
                    onClick={() => setRow(emptyRow(a))}
                    className="rounded-md border bg-background px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer hover:border-foreground/30"
                  >
                    + {a}
                  </button>
                ))}
              </div>
            )}

            <div className="divide-y rounded-md border">
              {cfg.mappings.length === 0 && (
                <p className="px-3 py-8 text-center text-xs text-muted-foreground">
                  No repositories yet. Add one below, or pick an application above.
                </p>
              )}
              {cfg.mappings.map((m) => (
                <div key={m.id} className="flex items-start gap-3 px-3 py-3">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
                      <span className="font-mono font-medium">{m.application}</span>
                      <span className="text-muted-foreground">→</span>
                      <a
                        href={`https://${host}/${m.repo}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex min-w-0 items-center gap-1.5 font-mono hover:underline"
                      >
                        <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">{m.repo}</span>
                        <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
                      </a>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
                        <GitBranch className="size-3" />
                        {m.branch}
                      </span>
                      <span className="text-muted-foreground/50">·</span>
                      {m.paths.length ? (
                        m.paths.map((p) => (
                          <code key={p} className="rounded bg-muted px-1.5 py-0.5 text-[11px]">
                            {p}/
                          </code>
                        ))
                      ) : (
                        <span className="text-xs text-muted-foreground">Whole repository</span>
                      )}
                    </div>
                  </div>
                  <label className="flex shrink-0 items-center gap-2 pt-0.5 text-xs text-muted-foreground">
                    <GitPullRequest className="size-3.5" />
                    <span className="hidden sm:inline">Pull requests</span>
                    <Switch
                      checked={m.allowPullRequests}
                      onCheckedChange={(allowPullRequests) => patch(m.id, { allowPullRequests })}
                      aria-label={`Allow pull requests on ${m.repo}`}
                    />
                  </label>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="-my-1 shrink-0"
                    onClick={() => remove(m.id)}
                    aria-label={`Remove ${m.repo}`}
                  >
                    <Trash2 className="text-muted-foreground" />
                  </Button>
                </div>
              ))}
            </div>

            <div className="rounded-md border bg-muted/20 p-3">
              <div className="mb-2 text-xs font-medium">Add a repository</div>
              <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_7rem_minmax(0,1fr)_auto] md:items-center">
                <Select value={row.application} onChange={(e) => setRow({ ...row, application: e.target.value })} aria-label="Application">
                  <option value="">Application…</option>
                  {[...new Set([...apps, row.application].filter(Boolean))].map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </Select>
                <Input
                  value={row.repo}
                  placeholder={`${cfg.github.org || 'owner'}/repository`}
                  onChange={(e) => setRow({ ...row, repo: e.target.value.trim() })}
                  className="font-mono text-xs"
                  aria-label="Repository"
                />
                <Input
                  value={row.branch}
                  placeholder="main"
                  onChange={(e) => setRow({ ...row, branch: e.target.value })}
                  className="font-mono text-xs"
                  aria-label="Branch"
                />
                <Input
                  value={pathsText}
                  placeholder="Folders, e.g. services/orders"
                  onChange={(e) => setPathsText(e.target.value)}
                  className="font-mono text-xs"
                  aria-label="Folders"
                />
                <Button size="sm" onClick={add} className="h-9">
                  <Plus /> Add
                </Button>
              </div>
              <label className="mt-2.5 flex items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  checked={row.allowPullRequests}
                  onCheckedChange={(allowPullRequests) => setRow({ ...row, allowPullRequests })}
                  aria-label="Allow pull requests"
                />
                <GitPullRequest className="size-3.5" /> Let agents open pull requests in this repository
              </label>
            </div>

            <div className="flex items-start gap-2 text-xs text-muted-foreground">
              <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
              Stack frames and function names in traces are matched to files under these folders, so agents can jump to the exact line.
            </div>
          </Section>

          <SaveBar
            dirty={dirty}
            saving={saving}
            onDiscard={discard}
            onSave={() =>
              save()
                .then(() => toast('Repositories saved'))
                .catch((e: Error) => toast(e.message, 'error'))
            }
          />
        </SettingsPage>
      </div>
    </>
  );
}

export default function RepositoriesPage() {
  return (
    <Suspense>
      <RepositoriesInner />
    </Suspense>
  );
}
