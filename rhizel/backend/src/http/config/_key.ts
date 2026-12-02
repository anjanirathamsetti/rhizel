import type { AuthUser } from '@rhizel/shared/api-types';
import { withAuth } from '../../auth/guard';
import { hasRole } from '../../auth/session';
import { env } from '../../env';
import { audit } from '../../repositories/account-repository';
import { getConfig, isConfigKey, saveConfig } from '../../repositories/config-repository';

type Ctx = { params: Promise<{ key: string }> };

/** Facts the UI needs alongside a config document (never secrets). */
function extras(key: string, user: AuthUser) {
  const canEdit = hasRole(user, 'admin');
  if (key === 'ai')
    return {
      canEdit,
      apiKeySet: !!env.ai.apiKey,
      credentials: { bedrock: env.ai.awsCredentials, vertex: env.ai.gcpCredentials, bifrost: !!env.ai.apiKey },
      backendAvailable: false,
    };
  if (key === 'sources') return { canEdit, githubConnected: !!(env.github.token || (env.github.appId && env.github.appPrivateKey)) };
  if (key === 'agent') return { canEdit, agentAvailable: false };
  if (key === 'mcp') return { canEdit, serverAvailable: false };
  if (key === 'digest') return { canEdit, publicUrl: env.publicUrl ?? null };
  return { canEdit };
}

/** Webhook URLs carry a secret; only admins see them. */
function forUser(key: string, config: Record<string, unknown>, user: AuthUser) {
  if (key === 'digest' && !hasRole(user, 'admin')) return { ...config, webhookUrl: config.webhookUrl ? '••••••••' : '' };
  return config;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const URL_RE = /^https?:\/\/\S+$/;
const PROJECT_TYPES = ['backend', 'frontend', 'worker', 'library', 'other'];

/** Field checks beyond the shape mergeConfig enforces. Returns a message for the first problem. */
function validate(key: string, c: Record<string, unknown>): string | undefined {
  if (key === 'ai') {
    if (c.provider !== undefined && !['bedrock', 'vertex', 'bifrost'].includes(String(c.provider))) return 'Unknown AI provider';
    if (c.baseUrl && !/^https?:\/\/\S+$/.test(String(c.baseUrl))) return 'Gateway URL must start with http:// or https://';
  }
  if (key === 'sources') {
    const apps = Array.isArray(c.applications) ? (c.applications as Record<string, unknown>[]) : [];
    if (apps.length > 500) return 'At most 500 applications';
    const names = new Set<string>();
    for (const a of apps) {
      const name = String(a.application ?? '').trim();
      if (!name) return 'Every entry needs an application';
      if (names.has(name)) return `${name} is listed twice`;
      names.add(name);
      const projects = Array.isArray(a.projects) ? (a.projects as Record<string, unknown>[]) : [];
      if (projects.length > 50) return `${name}: at most 50 projects`;
      const projectNames = new Set<string>();
      for (const p of projects) {
        const pname = String(p.name ?? '').trim();
        if (!pname) return `${name}: every project needs a name`;
        if (projectNames.has(pname)) return `${name}: project ${pname} is listed twice`;
        projectNames.add(pname);
        if (!PROJECT_TYPES.includes(String(p.type))) return `${name}/${pname}: unknown project type`;
        const sources = Array.isArray(p.sources) ? (p.sources as Record<string, unknown>[]) : [];
        if (sources.length > 50) return `${name}/${pname}: at most 50 sources`;
        const where = `${name}/${pname}`;
        const repos = new Set<string>();
        for (const s of sources) {
          if (s.kind === 'repository') {
            if (!REPO.test(String(s.repo ?? ''))) return `${where}: "${String(s.repo ?? '')}" is not owner/name`;
            if (repos.has(String(s.repo))) return `${where}: ${s.repo} is listed twice`;
            repos.add(String(s.repo));
          } else if (s.kind === 'api') {
            if (!String(s.name ?? '').trim()) return `${where}: every external API needs a name`;
            if (!URL_RE.test(String(s.baseUrl ?? ''))) return `${where}: ${String(s.name)} needs an http(s) base URL`;
            if (s.docsUrl && !URL_RE.test(String(s.docsUrl))) return `${where}: docs link must be an http(s) URL`;
          } else if (s.kind === 'runbook') {
            if (!URL_RE.test(String(s.url ?? ''))) return `${where}: runbook link must be an http(s) URL`;
          } else return `${where}: unknown source type`;
        }
      }
    }
  }
  if (key === 'agent') {
    const l = (c.limits ?? {}) as Record<string, unknown>;
    if (l.maxToolCalls !== undefined && !(Number(l.maxToolCalls) >= 5 && Number(l.maxToolCalls) <= 200))
      return 'Tool calls per run must be 5–200';
    if (l.maxMinutes !== undefined && !(Number(l.maxMinutes) >= 1 && Number(l.maxMinutes) <= 60)) return 'Run time must be 1–60 minutes';
    if (l.maxRunsPerDay !== undefined && !(Number(l.maxRunsPerDay) >= 1 && Number(l.maxRunsPerDay) <= 500))
      return 'Runs per day must be 1–500';
  }
  return undefined;
}

/** Team-wide settings: everyone signed in can read them, only admins can change them. */
export const GET = withAuth<Ctx>('viewer', async (_req, { params, user }) => {
  const { key } = await params;
  if (!isConfigKey(key)) return Response.json({ error: 'unknown config' }, { status: 404 });
  const config = (await getConfig(key)) as unknown as Record<string, unknown>;
  return Response.json({ config: forUser(key, config, user), ...extras(key, user) });
});

export const PUT = withAuth<Ctx>('admin', async (req, { params, user }) => {
  const { key } = await params;
  if (!isConfigKey(key)) return Response.json({ error: 'unknown config' }, { status: 404 });
  const body = (await req.json().catch(() => null)) as { config?: unknown } | null;
  if (!body || typeof body.config !== 'object' || body.config === null || Array.isArray(body.config))
    return Response.json({ error: 'body must be { config: object }' }, { status: 400 });
  if (JSON.stringify(body.config).length > (key === 'sources' ? 262_144 : 16_384))
    return Response.json({ error: 'config too large' }, { status: 413 });
  if (key === 'security') {
    const s = body.config as Record<string, unknown>;
    if (s.sessionDays !== undefined && !(Number(s.sessionDays) >= 1 && Number(s.sessionDays) <= 90))
      return Response.json({ error: 'Session length must be 1–90 days' }, { status: 400 });
    if (s.minPasswordLength !== undefined && !(Number(s.minPasswordLength) >= 8 && Number(s.minPasswordLength) <= 64))
      return Response.json({ error: 'Minimum password length must be 8–64' }, { status: 400 });
  }
  const problem = validate(key, body.config as Record<string, unknown>);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  const saved = (await saveConfig(key, body.config)) as unknown as Record<string, unknown>;
  await audit(user, `settings.${key}.updated`, key);
  return Response.json({ config: forUser(key, saved, user), ...extras(key, user) });
});
