'use client';
import { Fragment, useMemo, useState } from 'react';
import {
  AppWindow,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Cog,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Globe,
  Library,
  Loader2,
  type LucideIcon,
  Package,
  Pencil,
  PlugZap,
  Plus,
  Search,
  Server,
  Trash2,
  X,
} from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { ExportPdfButton } from '@/components/print/export-pdf-button';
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
import { sendJson, useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import { GithubTestPanel, useGithubTest } from '@/features/ai/components/github-test';
import type { AppProject, AppSource, AppSourceKind, ApplicationSources, ProjectType, SourcesResponse } from '@rhizel/shared/api-types';

const URL = '/api/ai/sources';
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HTTP = /^https?:\/\/\S+$/;

const KIND: Record<AppSourceKind, { label: string; plural: string; icon: LucideIcon; hint: string; tint: string }> = {
  repository: {
    label: 'Repository',
    plural: 'repos',
    icon: FolderGit2,
    hint: 'Code agents read, and may open pull requests in',
    tint: 'text-violet-600 bg-violet-500/10 dark:text-violet-300',
  },
  api: {
    label: 'External API',
    plural: 'APIs',
    icon: Globe,
    hint: 'A service this project calls',
    tint: 'text-sky-600 bg-sky-500/10 dark:text-sky-300',
  },
  runbook: {
    label: 'Runbook',
    plural: 'runbooks',
    icon: BookOpen,
    hint: 'A doc agents may read and link to',
    tint: 'text-emerald-600 bg-emerald-500/10 dark:text-emerald-300',
  },
};
const KINDS = Object.keys(KIND) as AppSourceKind[];

const TYPE: Record<ProjectType, { label: string; icon: LucideIcon }> = {
  backend: { label: 'Backend', icon: Server },
  frontend: { label: 'Frontend', icon: AppWindow },
  worker: { label: 'Worker', icon: Cog },
  library: { label: 'Library', icon: Library },
  other: { label: 'Other', icon: Package },
};
const TYPES = Object.keys(TYPE) as ProjectType[];

const uid = () => crypto.randomUUID();
const blankSource = (kind: AppSourceKind): AppSource =>
  kind === 'repository'
    ? { id: uid(), kind, repo: '', branch: 'main', paths: [], allowPullRequests: false }
    : kind === 'api'
      ? { id: uid(), kind, name: '', baseUrl: '', docsUrl: '' }
      : { id: uid(), kind, title: '', url: '' };
const blankProject = (name = '', type: ProjectType = 'backend'): AppProject => ({ id: uid(), name, type, sources: [] });

/** Field-level problems for one source, keyed by field name. */
function sourceErrors(s: AppSource, siblings: AppSource[]): Record<string, string> {
  const e: Record<string, string> = {};
  if (s.kind === 'repository') {
    if (!REPO.test(s.repo)) e.repo = 'Use owner/name';
    else if (siblings.some((o) => o.id !== s.id && o.kind === 'repository' && o.repo === s.repo)) e.repo = 'Already added';
  } else if (s.kind === 'api') {
    if (!s.name.trim()) e.name = 'Required';
    if (!HTTP.test(s.baseUrl)) e.baseUrl = 'Start with http:// or https://';
    if (s.docsUrl && !HTTP.test(s.docsUrl)) e.docsUrl = 'Start with http:// or https://';
  } else if (!HTTP.test(s.url)) e.url = 'Start with http:// or https://';
  return e;
}

function sourceTitle(s: AppSource): string {
  if (s.kind === 'repository') return s.repo || 'New repository';
  if (s.kind === 'api') return s.name || 'New external API';
  return s.title || s.url || 'New runbook';
}

const count = (projects: AppProject[], kind: AppSourceKind) =>
  projects.reduce((n, p) => n + p.sources.filter((s) => s.kind === kind).length, 0);

/* --------------------------------- inputs --------------------------------- */

function TextField({
  label,
  error,
  className,
  ...props
}: React.ComponentProps<typeof Input> & { label: string; error?: string; className?: string }) {
  return (
    <label className={cn('block space-y-1', className)}>
      <span className="text-[11px] font-medium text-muted-foreground">{label}</span>
      <Input
        {...props}
        aria-invalid={!!error}
        className={cn('h-8 font-mono text-xs', error && 'border-destructive/60 focus-visible:ring-destructive/30')}
      />
      {error && <span className="block text-[11px] text-destructive">{error}</span>}
    </label>
  );
}

/** Folders as removable tags: type a path and press Enter or comma. */
function FolderTags({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState('');
  const add = () => {
    const parts = text
      .split(',')
      .map((p) => p.trim().replace(/^\/+|\/+$/g, ''))
      .filter((p) => p && !value.includes(p));
    if (parts.length) onChange([...value, ...parts]);
    setText('');
  };
  return (
    <label className="block space-y-1">
      <span className="text-[11px] font-medium text-muted-foreground">Folders (empty means the whole repository)</span>
      <div className="flex min-h-8 flex-wrap items-center gap-1 rounded-md border bg-background px-1.5 py-1 focus-within:ring-2 focus-within:ring-ring/30">
        {value.map((p) => (
          <span key={p} className="inline-flex items-center gap-1 rounded bg-muted py-0.5 pl-1.5 pr-0.5 font-mono text-[11px]">
            {p}/
            <button
              type="button"
              onClick={() => onChange(value.filter((x) => x !== p))}
              className="grid size-4 cursor-pointer place-items-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
              aria-label={`Remove ${p}`}
            >
              <X className="size-3" />
            </button>
          </span>
        ))}
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              add();
            } else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
          }}
          onBlur={add}
          placeholder={value.length ? '' : 'services/orders'}
          className="h-6 min-w-24 flex-1 bg-transparent px-1 font-mono text-xs outline-none placeholder:text-muted-foreground/60"
        />
      </div>
    </label>
  );
}

/* ------------------------------ source card ------------------------------ */

function SourceCard({
  s,
  siblings,
  open,
  onToggle,
  onChange,
  onRemove,
}: {
  s: AppSource;
  siblings: AppSource[];
  open: boolean;
  onToggle: () => void;
  onChange: (p: Partial<AppSource>) => void;
  onRemove: () => void;
}) {
  const meta = KIND[s.kind];
  const errors = sourceErrors(s, siblings);
  const invalid = Object.keys(errors).length > 0;
  const set = onChange as (p: Record<string, unknown>) => void;
  return (
    <div className={cn('rounded-lg border bg-card transition-shadow', open && 'shadow-sm ring-1 ring-foreground/5')}>
      <div className="flex items-center gap-2.5 px-3 py-2">
        <button type="button" onClick={onToggle} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left">
          <span className={cn('grid size-7 shrink-0 place-items-center rounded-md', meta.tint)}>
            <meta.icon className="size-3.5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-mono text-[13px] font-medium">{sourceTitle(s)}</span>
            <span className="block truncate text-[11px] text-muted-foreground">
              {s.kind === 'repository'
                ? [
                    s.branch,
                    s.paths.length ? `${s.paths.length} ${s.paths.length === 1 ? 'folder' : 'folders'}` : 'whole repo',
                    s.allowPullRequests ? 'PRs allowed' : 'read-only',
                  ].join(' · ')
                : s.kind === 'api'
                  ? s.baseUrl || meta.label
                  : s.url || meta.label}
            </span>
          </span>
          {invalid && !open && <span className="size-1.5 shrink-0 rounded-full bg-destructive" title="Needs attention" />}
          <ChevronDown className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} />
        </button>
        <Button variant="ghost" size="icon-sm" onClick={onRemove} aria-label={`Remove ${sourceTitle(s)}`}>
          <Trash2 className="text-muted-foreground" />
        </Button>
      </div>
      {open && (
        <div className="space-y-3 border-t px-3 py-3">
          {s.kind === 'repository' && (
            <>
              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem]">
                <TextField
                  label="Repository"
                  autoFocus={!s.repo}
                  placeholder="acme/storefront"
                  value={s.repo}
                  error={s.repo ? errors.repo : undefined}
                  onChange={(e) => set({ repo: e.target.value.trim() })}
                />
                <TextField label="Branch" placeholder="main" value={s.branch} onChange={(e) => set({ branch: e.target.value.trim() })} />
              </div>
              <FolderTags value={s.paths} onChange={(paths) => set({ paths })} />
              <label className="flex cursor-pointer items-center justify-between gap-4 rounded-md bg-muted/40 px-3 py-2">
                <span>
                  <span className="flex items-center gap-1.5 text-xs font-medium">
                    <GitPullRequest className="size-3.5" /> Allow pull requests
                  </span>
                  <span className="block text-[11px] text-muted-foreground">Otherwise agents only read this repository.</span>
                </span>
                <Switch checked={s.allowPullRequests} onCheckedChange={(allowPullRequests) => set({ allowPullRequests })} />
              </label>
              {REPO.test(s.repo) && (
                <a
                  href={`https://github.com/${s.repo}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                >
                  github.com/{s.repo} <ExternalLink className="size-3" />
                </a>
              )}
            </>
          )}
          {s.kind === 'api' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <TextField
                label="Name"
                autoFocus={!s.name}
                placeholder="Stripe"
                value={s.name}
                error={s.name || s.baseUrl ? errors.name : undefined}
                onChange={(e) => set({ name: e.target.value })}
                className="font-sans"
              />
              <TextField
                label="Base URL"
                placeholder="https://api.stripe.com"
                value={s.baseUrl}
                error={s.baseUrl ? errors.baseUrl : undefined}
                onChange={(e) => set({ baseUrl: e.target.value.trim() })}
              />
              <TextField
                label="Docs or OpenAPI URL (optional)"
                placeholder="https://docs.stripe.com/api"
                value={s.docsUrl}
                error={errors.docsUrl}
                onChange={(e) => set({ docsUrl: e.target.value.trim() })}
                className="sm:col-span-2"
              />
            </div>
          )}
          {s.kind === 'runbook' && (
            <div className="grid gap-3 sm:grid-cols-[12rem_minmax(0,1fr)]">
              <TextField
                label="Title"
                autoFocus={!s.title}
                placeholder="Orders on-call"
                value={s.title}
                onChange={(e) => set({ title: e.target.value })}
              />
              <TextField
                label="Link"
                placeholder="https://wiki.example.com/runbooks/orders"
                value={s.url}
                error={s.url ? errors.url : undefined}
                onChange={(e) => set({ url: e.target.value.trim() })}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* --------------------------------- editor --------------------------------- */

function Editor({
  initial,
  knownApps,
  projectSuggestions,
  taken,
  onClose,
  onSave,
  onRemove,
}: {
  initial: ApplicationSources;
  knownApps: string[];
  projectSuggestions: (app: string) => string[];
  taken: Set<string>;
  onClose: () => void;
  onSave: (next: ApplicationSources) => Promise<void>;
  onRemove?: () => void;
}) {
  const isNew = !initial.application;
  const [app, setApp] = useState(initial.application);
  const [projects, setProjects] = useState<AppProject[]>(() =>
    initial.projects.length ? initial.projects : [blankProject(projectSuggestions(initial.application)[0] ?? '')],
  );
  const [active, setActive] = useState(projects[0]?.id ?? '');
  const [open, setOpen] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const project = projects.find((p) => p.id === active) ?? projects[0];

  const updateProject = (id: string, fn: (p: AppProject) => AppProject) => setProjects((all) => all.map((p) => (p.id === id ? fn(p) : p)));
  const addProject = () => {
    const used = new Set(projects.map((p) => p.name));
    const p = blankProject(projectSuggestions(app).find((n) => !used.has(n)) ?? '');
    setProjects((all) => [...all, p]);
    setActive(p.id);
  };
  const removeProject = (id: string) => {
    const rest = projects.filter((p) => p.id !== id);
    setProjects(rest);
    if (active === id) setActive(rest[0]?.id ?? '');
  };
  const addSource = (kind: AppSourceKind) => {
    if (!project) return;
    const s = blankSource(kind);
    updateProject(project.id, (p) => ({ ...p, sources: [...p.sources, s] }));
    setOpen(s.id);
  };

  const problems: string[] = [];
  if (!app.trim()) problems.push('Choose an application');
  else if (isNew && taken.has(app.trim())) problems.push(`${app} already has sources`);
  const names = new Set<string>();
  for (const p of projects) {
    if (!p.name.trim()) problems.push('Every project needs a name');
    else if (names.has(p.name.trim())) problems.push(`Project ${p.name} is listed twice`);
    names.add(p.name.trim());
    for (const s of p.sources)
      if (Object.keys(sourceErrors(s, p.sources)).length) problems.push(`${p.name || 'A project'}: check ${sourceTitle(s)}`);
  }

  const submit = async () => {
    if (problems.length) return toast(problems[0], 'error');
    setSaving(true);
    try {
      await onSave({ application: app.trim(), projects: projects.map((p) => ({ ...p, name: p.name.trim() })) });
      onClose();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogContent className="flex h-[min(760px,92vh)] w-[min(1040px,calc(100vw-32px))] max-h-none flex-col overflow-hidden p-0">
      <div className="border-b px-6 py-4 pr-12">
        <DialogTitle className="flex items-center gap-2">
          {isNew ? 'Add application' : <span className="font-mono">{initial.application}</span>}
        </DialogTitle>
        <DialogDescription className="mt-0.5 text-xs">
          Projects that make up this application, and the code, APIs and docs agents may use for each.
        </DialogDescription>
        {isNew && (
          <div className="mt-3 max-w-sm">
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

      <div className="grid min-h-0 flex-1 md:grid-cols-[15rem_minmax(0,1fr)]">
        {/* projects */}
        <aside className="flex min-h-0 flex-col border-b bg-muted/20 md:border-b-0 md:border-r">
          <div className="px-4 pb-2 pt-4 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Projects</div>
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2">
            {projects.map((p) => {
              const T = TYPE[p.type];
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setActive(p.id)}
                  className={cn(
                    'flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors',
                    p.id === project?.id ? 'bg-card shadow-xs ring-1 ring-foreground/10' : 'hover:bg-accent/50',
                  )}
                >
                  <T.icon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className={cn('block truncate text-sm', !p.name && 'italic text-muted-foreground')}>{p.name || 'Unnamed'}</span>
                    <span className="block text-[11px] text-muted-foreground">
                      {T.label} · {p.sources.length} {p.sources.length === 1 ? 'source' : 'sources'}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          <div className="p-2">
            <Button variant="ghost" size="sm" className="w-full justify-start" onClick={addProject}>
              <Plus /> Add project
            </Button>
          </div>
        </aside>

        {/* selected project */}
        <section className="min-h-0 overflow-y-auto">
          {project ? (
            <div className="space-y-6 p-6">
              <div className="flex flex-wrap items-end gap-3">
                <label className="block min-w-48 flex-1 space-y-1">
                  <span className="text-[11px] font-medium text-muted-foreground">Project name</span>
                  <Input
                    list="rhizel-projects"
                    value={project.name}
                    placeholder="orders-service"
                    onChange={(e) => updateProject(project.id, (p) => ({ ...p, name: e.target.value }))}
                    className="h-8 font-mono text-xs"
                  />
                  <datalist id="rhizel-projects">
                    {projectSuggestions(app).map((n) => (
                      <option key={n} value={n} />
                    ))}
                  </datalist>
                </label>
                {projects.length > 1 && (
                  <Button variant="ghost" size="sm" onClick={() => removeProject(project.id)} className="text-muted-foreground">
                    <Trash2 /> Remove project
                  </Button>
                )}
              </div>
              <div className="space-y-1.5">
                <span className="text-[11px] font-medium text-muted-foreground">Type</span>
                <div className="flex flex-wrap gap-1.5">
                  {TYPES.map((t) => {
                    const T = TYPE[t];
                    const on = project.type === t;
                    return (
                      <button
                        key={t}
                        type="button"
                        aria-pressed={on}
                        onClick={() => updateProject(project.id, (p) => ({ ...p, type: t }))}
                        className={cn(
                          'inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs transition-colors',
                          on
                            ? 'border-brand/50 bg-brand/[0.07] font-medium text-foreground'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        <T.icon className="size-3.5" /> {T.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-[11px] font-medium text-muted-foreground">Sources</div>
                {project.sources.map((s) => (
                  <SourceCard
                    key={s.id}
                    s={s}
                    siblings={project.sources}
                    open={open === s.id}
                    onToggle={() => setOpen((o) => (o === s.id ? null : s.id))}
                    onChange={(patch) =>
                      updateProject(project.id, (p) => ({
                        ...p,
                        sources: p.sources.map((x) => (x.id === s.id ? ({ ...x, ...patch } as AppSource) : x)),
                      }))
                    }
                    onRemove={() => updateProject(project.id, (p) => ({ ...p, sources: p.sources.filter((x) => x.id !== s.id) }))}
                  />
                ))}
                <div className="grid gap-2 pt-1 sm:grid-cols-3">
                  {KINDS.map((k) => {
                    const m = KIND[k];
                    return (
                      <button
                        key={k}
                        type="button"
                        onClick={() => addSource(k)}
                        className="group flex cursor-pointer items-start gap-2.5 rounded-lg border border-dashed p-3 text-left transition-colors hover:border-solid hover:border-foreground/20 hover:bg-card"
                      >
                        <span className={cn('grid size-7 shrink-0 place-items-center rounded-md', m.tint)}>
                          <m.icon className="size-3.5" />
                        </span>
                        <span className="min-w-0">
                          <span className="flex items-center gap-1 text-xs font-medium">
                            <Plus className="size-3 text-muted-foreground group-hover:text-foreground" /> {m.label}
                          </span>
                          <span className="block text-[11px] leading-snug text-muted-foreground">{m.hint}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : (
            <div className="grid h-full place-items-center p-10 text-center text-xs text-muted-foreground">Add a project to start.</div>
          )}
        </section>
      </div>

      <div className="flex items-center gap-2 border-t bg-muted/30 px-6 py-3">
        {onRemove && (
          <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={onRemove}>
            <Trash2 /> Remove application
          </Button>
        )}
        <span className="ml-auto truncate text-xs text-muted-foreground">
          {problems.length ? `${problems.length} to fix · ${problems[0]}` : ''}
        </span>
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

/* ---------------------------------- table --------------------------------- */

function KindCount({ kind, n }: { kind: AppSourceKind; n: number }) {
  if (!n) return null;
  const m = KIND[kind];
  return (
    <span className="inline-flex items-center gap-1 text-xs">
      <span className={cn('grid size-5 place-items-center rounded', m.tint)}>
        <m.icon className="size-3" />
      </span>
      <span className="tabular-nums">{n}</span>
      <span className="text-muted-foreground">{n === 1 ? m.plural.replace(/s$/, '') : m.plural}</span>
    </span>
  );
}

function ExpandedRow({ entry }: { entry: ApplicationSources }) {
  return (
    <div className="grid gap-3 p-4 pl-12 lg:grid-cols-2">
      {entry.projects.map((p) => {
        const T = TYPE[p.type];
        return (
          <div key={p.id} className="rounded-lg border bg-card">
            <div className="flex items-center gap-2 border-b px-3 py-2">
              <T.icon className="size-3.5 text-muted-foreground" />
              <span className="font-mono text-[13px] font-medium">{p.name}</span>
              <span className="text-[11px] text-muted-foreground">{T.label}</span>
            </div>
            {p.sources.length === 0 ? (
              <div className="px-3 py-2.5 text-xs text-muted-foreground">No sources</div>
            ) : (
              <ul className="divide-y">
                {p.sources.map((s) => {
                  const m = KIND[s.kind];
                  return (
                    <li key={s.id} className="flex items-center gap-2.5 px-3 py-2">
                      <span className={cn('grid size-5 shrink-0 place-items-center rounded', m.tint)}>
                        <m.icon className="size-3" />
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-xs">{sourceTitle(s)}</span>
                      {s.kind === 'repository' && (
                        <span className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
                          <span className="inline-flex items-center gap-0.5">
                            <GitBranch className="size-3" />
                            {s.branch}
                          </span>
                          {s.paths.length > 0 && (
                            <span title={s.paths.join(', ')}>
                              {s.paths.length} {s.paths.length === 1 ? 'folder' : 'folders'}
                            </span>
                          )}
                          {s.allowPullRequests && <GitPullRequest className="size-3 text-success" aria-label="Pull requests allowed" />}
                        </span>
                      )}
                      {s.kind === 'api' && (
                        <span className="truncate text-[11px] text-muted-foreground">{s.baseUrl.replace(/^https?:\/\//, '')}</span>
                      )}
                      {s.kind === 'runbook' && (
                        <a
                          href={s.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-muted-foreground hover:text-foreground"
                          aria-label="Open runbook"
                        >
                          <ExternalLink className="size-3" />
                        </a>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ---------------------------------- page ---------------------------------- */

export default function SourcesPage() {
  const { data, loading, reload } = useResource<SourcesResponse>(URL);
  const facets = useFacets();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<ApplicationSources | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const githubConnected = !!data?.githubConnected;
  const githubTest = useGithubTest();
  const applications = useMemo(() => data?.applications ?? [], [data]);

  const byApp = useMemo(() => new Map(applications.map((a) => [a.application, a])), [applications]);
  const rows = useMemo(() => {
    const names = new Set([...(facets?.applications ?? []), ...byApp.keys()]);
    return [...names]
      .sort((a, b) => Number(byApp.has(b)) - Number(byApp.has(a)) || a.localeCompare(b))
      .filter((n) => n.toLowerCase().includes(query.trim().toLowerCase()))
      .map((n) => byApp.get(n) ?? { application: n, projects: [] });
  }, [facets, byApp, query]);
  const configured = applications.length;
  const projectSuggestions = (app: string) =>
    Object.entries(facets?.projectApps ?? {})
      .filter(([, apps]) => apps.includes(app))
      .map(([p]) => p);

  const upsert = async (entry: ApplicationSources) => {
    await sendJson(`${URL}/${encodeURIComponent(entry.application)}`, 'PUT', { projects: entry.projects });
    await reload();
    toast(`Saved ${entry.application}`);
  };
  const remove = (app: string) =>
    sendJson(`${URL}/${encodeURIComponent(app)}`, 'DELETE')
      .then(() => reload())
      .then(() => {
        setEditing(null);
        toast(`Removed sources for ${app}`);
      })
      .catch((e: Error) => toast(e.message, 'error'));
  const toggle = (app: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(app)) n.delete(app);
      else n.add(app);
      return n;
    });

  return (
    <>
      <PageHeader title="Sources" description="The projects behind each application, and the code, APIs and docs AI agents may use">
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
        {data?.canEdit && githubConnected && (
          <Button variant="outline" size="sm" onClick={githubTest.run} disabled={githubTest.testing}>
            {githubTest.testing ? <Loader2 className="animate-spin" /> : <PlugZap />}
            {githubTest.testing ? 'Testing…' : 'Test access'}
          </Button>
        )}
        <ExportPdfButton report="ai/sources" params={{ q: query.trim() || undefined }} disabled={applications.length === 0} />
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <SettingsPage className="max-w-[72rem]">
          {githubTest.result && <GithubTestPanel result={githubTest.result} onDismiss={githubTest.clear} />}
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
              {configured} of {Math.max(rows.length, configured)} applications set up
            </span>
            <Button size="sm" className="ml-auto" onClick={() => setEditing({ application: '', projects: [] })}>
              <Plus /> Add application
            </Button>
          </div>

          <Card className="overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/40 text-left text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  <th className="h-9 w-10" />
                  <th className="h-9 px-2 font-medium">Application</th>
                  <th className="h-9 px-3 font-medium">Projects</th>
                  <th className="h-9 px-3 font-medium">Sources</th>
                  <th className="h-9 px-3 font-medium">Pull requests</th>
                  <th className="h-9 w-24 px-3" />
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-xs text-muted-foreground">
                      {loading ? 'Loading…' : query ? 'No application matches.' : 'No applications yet. Send a trace, or add one by name.'}
                    </td>
                  </tr>
                )}
                {rows.map((row) => {
                  const set = row.projects.length > 0;
                  const isOpen = expanded.has(row.application);
                  const repos = row.projects.flatMap((p) => p.sources).filter((s) => s.kind === 'repository');
                  const prs = repos.filter((r) => r.kind === 'repository' && r.allowPullRequests).length;
                  return (
                    <Fragment key={row.application}>
                      <tr className={cn('border-b last:border-0', set ? 'hover:bg-accent/30' : 'text-muted-foreground')}>
                        <td className="pl-3">
                          {set && (
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              onClick={() => toggle(row.application)}
                              aria-expanded={isOpen}
                              aria-label={isOpen ? 'Collapse' : 'Expand'}
                            >
                              {isOpen ? <ChevronDown /> : <ChevronRight />}
                            </Button>
                          )}
                        </td>
                        <td className="px-2 py-3">
                          <span className={cn('font-mono text-[13px]', set && 'font-medium text-foreground')}>{row.application}</span>
                        </td>
                        {set ? (
                          <>
                            <td className="px-3 py-3">
                              <div className="flex flex-wrap gap-1">
                                {row.projects.slice(0, 3).map((p) => {
                                  const T = TYPE[p.type];
                                  return (
                                    <span
                                      key={p.id}
                                      title={`${T.label} · ${p.sources.length} sources`}
                                      className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11.5px]"
                                    >
                                      <T.icon className="size-3 text-muted-foreground" />
                                      {p.name}
                                    </span>
                                  );
                                })}
                                {row.projects.length > 3 && (
                                  <span className="rounded-full px-1.5 py-0.5 text-[11.5px] text-muted-foreground">
                                    +{row.projects.length - 3}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-3">
                              <div className="flex flex-wrap gap-x-3 gap-y-1">
                                {KINDS.map((k) => (
                                  <KindCount key={k} kind={k} n={count(row.projects, k)} />
                                ))}
                                {row.projects.every((p) => !p.sources.length) && (
                                  <span className="text-xs text-muted-foreground">None yet</span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-3 text-xs">
                              {!repos.length ? (
                                <span className="text-muted-foreground/60">—</span>
                              ) : prs ? (
                                <span className="inline-flex items-center gap-1">
                                  <GitPullRequest className="size-3.5 text-success" />
                                  {prs === repos.length ? 'Allowed' : `${prs} of ${repos.length} repos`}
                                </span>
                              ) : (
                                <span className="text-muted-foreground">Read-only</span>
                              )}
                            </td>
                          </>
                        ) : (
                          <td colSpan={3} className="px-3 py-3 text-xs">
                            Not set up. Agents only see traces for this application.
                          </td>
                        )}
                        <td className="px-3 py-2.5 text-right">
                          <Button size="sm" variant={set ? 'ghost' : 'outline'} onClick={() => setEditing(row)}>
                            {set ? (
                              <>
                                <Pencil /> Edit
                              </>
                            ) : (
                              <>
                                <Plus /> Set up
                              </>
                            )}
                          </Button>
                        </td>
                      </tr>
                      {set && isOpen && (
                        <tr className="border-b bg-muted/20 last:border-0">
                          <td colSpan={6}>
                            <ExpandedRow entry={row} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </Card>
        </SettingsPage>
      </div>

      <Dialog open={!!editing} onOpenChange={(o) => !o && setEditing(null)}>
        {editing && (
          <Editor
            key={editing.application || 'new'}
            initial={editing}
            knownApps={facets?.applications ?? []}
            projectSuggestions={projectSuggestions}
            taken={new Set(applications.map((a) => a.application))}
            onClose={() => setEditing(null)}
            onSave={upsert}
            onRemove={byApp.has(editing.application) ? () => remove(editing.application) : undefined}
          />
        )}
      </Dialog>
    </>
  );
}
