import 'server-only';
import { randomUUID } from 'node:crypto';
import type { AppProject, AppSource, ApplicationSources, ProjectType } from '@rhizel/shared/api-types';
import { getDb } from '../db/client';

/** Per application: its projects (backend, frontend…) and the code, APIs and docs agents may read for each. */

export const PROJECT_TYPES: ProjectType[] = ['backend', 'frontend', 'worker', 'library', 'other'];
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HTTP = /^https?:\/\/\S+$/;
const MAX_PROJECTS = 50;
const MAX_SOURCES = 50;

interface Row {
  application: string;
  project_id: string;
  project_name: string;
  project_type: ProjectType;
  source_id: string | null;
  kind: AppSource['kind'] | null;
  details: Record<string, unknown> | null;
}

/** Returns an error message, or undefined when the entry is valid. */
export function validateApplicationSources(e: { application?: unknown; projects?: unknown }): string | undefined {
  const app = typeof e.application === 'string' ? e.application.trim() : '';
  if (!app || app.length > 200) return 'application is required';
  if (!Array.isArray(e.projects)) return 'projects must be a list';
  if (e.projects.length > MAX_PROJECTS) return `at most ${MAX_PROJECTS} projects`;
  const names = new Set<string>();
  for (const p of e.projects as Record<string, unknown>[]) {
    const name = typeof p?.name === 'string' ? p.name.trim() : '';
    if (!name || name.length > 200) return 'every project needs a name';
    if (names.has(name)) return `project ${name} is listed twice`;
    names.add(name);
    if (!PROJECT_TYPES.includes(p.type as ProjectType)) return `${name}: unknown project type`;
    if (!Array.isArray(p.sources)) return `${name}: sources must be a list`;
    if (p.sources.length > MAX_SOURCES) return `${name}: at most ${MAX_SOURCES} sources`;
    const repos = new Set<string>();
    for (const s of p.sources as Record<string, unknown>[]) {
      if (s?.kind === 'repository') {
        if (!REPO.test(String(s.repo ?? ''))) return `${name}: "${String(s.repo ?? '')}" is not owner/name`;
        const key = String(s.repo).toLowerCase();
        if (repos.has(key)) return `${name}: ${s.repo} is listed twice`;
        repos.add(key);
        if (s.paths !== undefined && (!Array.isArray(s.paths) || s.paths.some((x) => typeof x !== 'string')))
          return `${name}: folders must be text`;
      } else if (s?.kind === 'api') {
        if (!String(s.name ?? '').trim()) return `${name}: every external API needs a name`;
        if (!HTTP.test(String(s.baseUrl ?? ''))) return `${name}: ${String(s.name)} needs an http(s) base URL`;
        if (s.docsUrl && !HTTP.test(String(s.docsUrl))) return `${name}: docs link must be an http(s) URL`;
      } else if (s?.kind === 'runbook') {
        if (!HTTP.test(String(s.url ?? ''))) return `${name}: runbook link must be an http(s) URL`;
      } else return `${name}: unknown source type`;
    }
  }
  return undefined;
}

/** Only the fields each kind owns, so stray keys never reach the database. */
function detailsOf(s: AppSource): Record<string, unknown> {
  if (s.kind === 'repository')
    return {
      repo: s.repo,
      branch: (s.branch || 'main').trim(),
      paths: (s.paths ?? []).map((p) => p.trim()).filter(Boolean),
      allowPullRequests: !!s.allowPullRequests,
    };
  if (s.kind === 'api') return { name: s.name.trim(), baseUrl: s.baseUrl, docsUrl: s.docsUrl ?? '' };
  return { title: (s.title ?? '').trim(), url: s.url };
}

function group(rows: Row[]): ApplicationSources[] {
  const apps = new Map<string, Map<string, AppProject>>();
  for (const r of rows) {
    const projects = apps.get(r.application) ?? new Map<string, AppProject>();
    apps.set(r.application, projects);
    let p = projects.get(r.project_id);
    if (!p) projects.set(r.project_id, (p = { id: r.project_id, name: r.project_name, type: r.project_type, sources: [] }));
    if (r.source_id && r.kind) p.sources.push({ id: r.source_id, kind: r.kind, ...(r.details ?? {}) } as AppSource);
  }
  return [...apps].map(([application, projects]) => ({ application, projects: [...projects.values()] }));
}

const SELECT = `
  select p.application, p.id as project_id, p.name as project_name, p.type as project_type,
         s.id as source_id, s.kind, s.details
  from source_projects p
  left join project_sources s on s.project_id = p.id`;

export async function listApplicationSources(): Promise<ApplicationSources[]> {
  const db = await getDb();
  return group(await db.query<Row>(`${SELECT} order by p.application, p.position, s.position`));
}

export async function getApplicationSources(application: string): Promise<ApplicationSources | undefined> {
  const db = await getDb();
  return group(await db.query<Row>(`${SELECT} where p.application = $1 order by p.position, s.position`, [application]))[0];
}

/** Projects whose sources include this repository (case-insensitive), for agents mapping code back to an application. */
export async function projectsForRepo(repo: string): Promise<{ application: string; project: string }[]> {
  const db = await getDb();
  return db.query<{ application: string; project: string }>(
    `select distinct p.application, p.name as project from project_sources s join source_projects p on p.id = s.project_id
     where lower(s.repo) = lower($1) order by 1, 2`,
    [repo],
  );
}

/** Replaces everything stored for one application. Validate first. */
export async function saveApplicationSources(entry: ApplicationSources): Promise<ApplicationSources> {
  const application = entry.application.trim();
  const db = await getDb();
  await db.transaction(async (tx) => {
    await tx.query('delete from source_projects where application = $1', [application]);
    for (const [pi, p] of entry.projects.entries()) {
      const projectId = randomUUID();
      await tx.query('insert into source_projects (id, application, name, type, position) values ($1, $2, $3, $4, $5)', [
        projectId,
        application,
        p.name.trim(),
        p.type,
        pi,
      ]);
      for (const [si, s] of p.sources.entries()) {
        await tx.query(
          'insert into project_sources (id, project_id, kind, position, repo, details) values ($1, $2, $3, $4, $5, $6::jsonb)',
          [randomUUID(), projectId, s.kind, si, s.kind === 'repository' ? s.repo : null, JSON.stringify(detailsOf(s))],
        );
      }
    }
  });
  return (await getApplicationSources(application)) ?? { application, projects: [] };
}

export async function deleteApplicationSources(application: string): Promise<boolean> {
  const db = await getDb();
  const rows = await db.query('delete from source_projects where application = $1 returning id', [application]);
  return rows.length > 0;
}
