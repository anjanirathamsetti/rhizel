import 'server-only';
import type { ApplicationSources, ConnectionCheck, GithubTestResult, RepositoryCheck } from '@rhizel/shared/api-types';
import { env } from '../env';
import { signJwt } from './cloud-credentials';
import { errorText, outbound, OutboundError, type OutboundResponse } from './outbound';

/**
 * Connection test for the server's GitHub credentials (a token, or a GitHub App) and for every
 * repository listed in Sources: can we read it, does the branch exist, and can we push where agents
 * may open pull requests.
 */

const API = 'https://api.github.com';
/** repositories checked per test; the rest are reported as skipped */
export const MAX_REPOS = 25;
const CONCURRENCY = 4;

export interface RepoTarget {
  repo: string;
  branch: string;
  pullRequestsAllowed: boolean;
}

/** Unique repository + branch pairs from Sources; pull requests count as allowed if any project allows them. */
export function repoTargets(apps: ApplicationSources[]): RepoTarget[] {
  const byKey = new Map<string, RepoTarget>();
  for (const app of apps)
    for (const project of app.projects)
      for (const s of project.sources) {
        if (s.kind !== 'repository' || !s.repo) continue;
        const branch = s.branch || 'main';
        const key = `${s.repo.toLowerCase()}@${branch}`;
        const cur = byKey.get(key);
        if (cur) cur.pullRequestsAllowed ||= s.allowPullRequests;
        else byKey.set(key, { repo: s.repo, branch, pullRequestsAllowed: s.allowPullRequests });
      }
  return [...byKey.values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.branch.localeCompare(b.branch));
}

const gh = (path: string, token: string, init: RequestInit = {}) =>
  outbound(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'rhizel',
      authorization: `Bearer ${token}`,
      ...(init.headers as Record<string, string> | undefined),
    },
  });

const repoPath = (repo: string) => repo.split('/').map(encodeURIComponent).join('/');

function why(r: OutboundResponse, notFound: string): string {
  if (r.status === 401) return 'Credentials were rejected (HTTP 401)';
  if (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0') return 'GitHub rate limit reached; try again later';
  if (r.status === 404) return notFound;
  return `${errorText(r)} (HTTP ${r.status})`;
}

/** A GitHub App private key pasted into an env var often has literal "\n" sequences. */
const pem = (key: string) => (key.includes('\\n') ? key.replace(/\\n/g, '\n') : key);

interface Auth {
  kind: 'token' | 'app';
  identity: string;
  /** a token that can read `repo`, plus whether it can push there */
  forRepo: (repo: string) => Promise<{ token: string; canWrite?: boolean } | { error: string }>;
}

async function tokenAuth(checks: ConnectionCheck[], token: string): Promise<Auth | undefined> {
  const t0 = Date.now();
  const r = await gh('/user', token);
  let identity: string | undefined;
  if (r.ok) identity = (r.json as { login?: string }).login;
  else if (r.status === 403) {
    // installation and Actions tokens can't read /user but are still valid
    const rl = await gh('/rate_limit', token);
    if (rl.ok) identity = 'token (no user)';
  }
  if (!identity) {
    checks.push({ label: 'GitHub token', ok: false, detail: why(r, 'Token not recognised'), durationMs: Date.now() - t0 });
    return undefined;
  }
  const scopes = r.headers.get('x-oauth-scopes');
  checks.push({
    label: 'GitHub token',
    ok: true,
    detail: `Signed in as ${identity}${scopes ? ` · scopes: ${scopes}` : ''}`,
    durationMs: Date.now() - t0,
  });
  return {
    kind: 'token',
    identity,
    forRepo: async () => ({ token }),
  };
}

async function appAuth(checks: ConnectionCheck[], appId: string, privateKey: string): Promise<Auth | undefined> {
  const t0 = Date.now();
  const now = Math.floor(Date.now() / 1000);
  let jwt: string;
  try {
    jwt = signJwt({ iat: now - 60, exp: now + 540, iss: appId }, pem(privateKey));
  } catch {
    checks.push({ label: 'GitHub App', ok: false, detail: 'RHIZEL_GITHUB_APP_PRIVATE_KEY is not a valid PEM private key' });
    return undefined;
  }
  const r = await gh('/app', jwt);
  if (!r.ok) {
    checks.push({ label: 'GitHub App', ok: false, detail: why(r, `No app with ID ${appId}`), durationMs: Date.now() - t0 });
    return undefined;
  }
  const app = r.json as { name?: string; slug?: string };
  const installs = await gh('/app/installations?per_page=100', jwt);
  const accounts = installs.ok ? (installs.json as { account?: { login?: string } }[]).map((i) => i.account?.login).filter(Boolean) : [];
  const identity = app.name ?? app.slug ?? `App ${appId}`;
  checks.push({
    label: 'GitHub App',
    ok: true,
    detail: `${identity} · ${accounts.length ? `installed on ${accounts.join(', ')}` : 'not installed on any account yet'}`,
    durationMs: Date.now() - t0,
  });

  const byInstallation = new Map<number, Promise<{ token: string; permissions: Record<string, string> } | { error: string }>>();
  return {
    kind: 'app',
    identity,
    forRepo: async (repo) => {
      const inst = await gh(`/repos/${repoPath(repo)}/installation`, jwt);
      if (!inst.ok) return { error: why(inst, `${identity} is not installed on this repository`) };
      const id = (inst.json as { id: number }).id;
      if (!byInstallation.has(id))
        byInstallation.set(
          id,
          gh(`/app/installations/${id}/access_tokens`, jwt, { method: 'POST' }).then((t) =>
            t.ok
              ? {
                  token: (t.json as { token: string }).token,
                  permissions: (t.json as { permissions?: Record<string, string> }).permissions ?? {},
                }
              : { error: why(t, 'Installation not found') },
          ),
        );
      const tok = await byInstallation.get(id)!;
      if ('error' in tok) return tok;
      return { token: tok.token, canWrite: tok.permissions.contents === 'write' && tok.permissions.pull_requests === 'write' };
    },
  };
}

async function checkRepo(auth: Auth, t: RepoTarget): Promise<RepositoryCheck> {
  const base = { repo: t.repo, branch: t.branch, pullRequestsAllowed: t.pullRequestsAllowed };
  if (!/^[\w.-]+\/[\w.-]+$/.test(t.repo)) return { ...base, ok: false, detail: 'Not an owner/name repository' };
  try {
    const access = await auth.forRepo(t.repo);
    if ('error' in access) return { ...base, ok: false, detail: access.error };
    const r = await gh(`/repos/${repoPath(t.repo)}`, access.token);
    if (!r.ok) return { ...base, ok: false, detail: why(r, 'Repository not found, or these credentials can’t see it') };
    const info = r.json as { private?: boolean; permissions?: { push?: boolean } };
    const canWrite = access.canWrite ?? info.permissions?.push;
    const b = await gh(`/repos/${repoPath(t.repo)}/branches/${encodeURIComponent(t.branch)}`, access.token);
    if (!b.ok) return { ...base, canWrite, ok: false, detail: why(b, `Branch ${t.branch} not found`) };
    const needsWrite = t.pullRequestsAllowed && canWrite === false;
    return {
      ...base,
      canWrite,
      ok: !needsWrite,
      detail: needsWrite
        ? 'Readable, but pull requests are allowed here and these credentials can’t push'
        : `${info.private ? 'Private' : 'Public'} · ${canWrite ? 'read and write' : 'read only'}`,
    };
  } catch (err) {
    if (!(err instanceof OutboundError)) console.error('[rhizel] GitHub repository check', err);
    return { ...base, ok: false, detail: err instanceof OutboundError ? err.message : 'Unexpected error' };
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

export async function testGithubConnection(targets: RepoTarget[]): Promise<GithubTestResult> {
  const checks: ConnectionCheck[] = [];
  const done = (ok: boolean, message: string, extra: Partial<GithubTestResult> = {}): GithubTestResult => ({
    ok,
    message,
    checks,
    repositories: [],
    testedAt: Date.now(),
    ...extra,
  });

  const { token, appId, appPrivateKey } = env.github;
  if (!token && !(appId && appPrivateKey))
    return done(
      false,
      'No GitHub credentials on the server. Set RHIZEL_GITHUB_TOKEN, or RHIZEL_GITHUB_APP_ID and RHIZEL_GITHUB_APP_PRIVATE_KEY.',
    );

  let auth: Auth | undefined;
  try {
    auth = token ? await tokenAuth(checks, token) : await appAuth(checks, appId!, appPrivateKey!);
  } catch (err) {
    checks.push({ label: 'GitHub', ok: false, detail: err instanceof OutboundError ? err.message : 'Unexpected error' });
    if (!(err instanceof OutboundError)) console.error('[rhizel] GitHub connection test', err);
  }
  if (!auth) return done(false, checks.at(-1)?.detail ?? 'GitHub credentials could not be verified', { auth: token ? 'token' : 'app' });

  const tested = targets.slice(0, MAX_REPOS);
  const repositories = await mapLimit(tested, CONCURRENCY, (t) => checkRepo(auth, t));
  const failed = repositories.filter((r) => !r.ok).length;
  if (targets.length > tested.length)
    checks.push({ label: 'Repositories', ok: true, detail: `Checked the first ${tested.length} of ${targets.length}` });

  const ok = failed === 0;
  const message = !tested.length
    ? `Connected as ${auth.identity}. No repositories in Sources yet.`
    : ok
      ? `Connected as ${auth.identity}. All ${tested.length} ${tested.length === 1 ? 'repository is' : 'repositories are'} reachable.`
      : `Connected as ${auth.identity}, but ${failed} of ${tested.length} ${tested.length === 1 ? 'repository has' : 'repositories have'} a problem.`;
  return done(ok, message, { auth: auth.kind, identity: auth.identity, repositories });
}
