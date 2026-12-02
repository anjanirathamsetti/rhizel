import type {
  AgentConfig,
  AgentToolId,
  AgentTrigger,
  AiConfig,
  AiFeatureId,
  AiProvider,
  AppProject,
  AppSource,
  ApplicationSources,
  DigestConfig,
  McpConfig,
  McpToolId,
  SourcesConfig,
  SecurityConfig,
} from './api-types';

/** Defaults for the team-wide config documents in `app_config`. Shared by the server and the UI. */

export const DEFAULT_DIGEST: DigestConfig = {
  enabled: false,
  hour: 9,
  timezone: 'UTC',
  webhookUrl: '',
  format: 'slack',
  project: '',
};

export const AI_FEATURES: { id: AiFeatureId; label: string; description: string }[] = [
  {
    id: 'explain-failure',
    label: 'Explain this failure',
    description: 'Root cause and a suggested fix for a failed trace, from its call tree and values.',
  },
  {
    id: 'explain-slowdown',
    label: 'Explain a slowdown',
    description: 'Compares a slow trace with a typical one for the same route and describes the difference.',
  },
  {
    id: 'error-summary',
    label: 'Error group summaries',
    description: 'A plain-language summary of each error group: impact, likely cause, affected routes.',
  },
  {
    id: 'incident-draft',
    label: 'Incident drafts',
    description: 'Writes the ServiceNow ticket: summary, impact, suspected cause and affected endpoints.',
  },
  {
    id: 'nl-search',
    label: 'Natural-language search',
    description: 'Type a question like "slow checkouts for user 42 today" and get the matching filters.',
  },
  {
    id: 'generate-tests',
    label: 'Tests from real traffic',
    description: 'Turns a recorded call (inputs and outputs) into a unit test for that function.',
  },
];

export const DEFAULT_AI: AiConfig = {
  enabled: false,
  provider: 'bedrock',
  model: '',
  baseUrl: '',
  region: 'us-east-1',
  projectId: '',
  features: Object.fromEntries(AI_FEATURES.map((f) => [f.id, true])) as Record<AiFeatureId, boolean>,
  privacy: { redact: true, includeValues: true, extraRedactKeys: '', maxSpans: 400 },
  monthlyBudgetUsd: 0,
};

export const MCP_TOOLS: { id: McpToolId; description: string; params: string; access: 'read' }[] = [
  {
    id: 'search_traces',
    description: 'Find requests by route, status, user, application or time range.',
    params: 'query?, route?, status?, user?, from?, to?, limit?',
    access: 'read',
  },
  {
    id: 'get_trace',
    description: 'The full call tree of one request with inputs, outputs, errors and logs.',
    params: 'traceId',
    access: 'read',
  },
  {
    id: 'get_span',
    description: 'One function call from a trace: arguments, return value, inferred types.',
    params: 'traceId, spanId',
    access: 'read',
  },
  {
    id: 'list_error_groups',
    description: 'Exceptions grouped by where they were thrown, with counts and trends.',
    params: 'application?, from?, to?, limit?',
    access: 'read',
  },
  {
    id: 'get_error_group',
    description: 'One error group with sample traces, affected routes and users.',
    params: 'errorId',
    access: 'read',
  },
  {
    id: 'get_hotspots',
    description: 'Functions ranked by self time, calls, p95 or errors.',
    params: 'kind?, sort?, limit?',
    access: 'read',
  },
  {
    id: 'get_metrics',
    description: 'Request rate, error rate and latency percentiles for a time range.',
    params: 'application?, route?, from?, to?',
    access: 'read',
  },
  { id: 'list_slos', description: 'Service level objectives with their attainment and error budget.', params: '—', access: 'read' },
  { id: 'list_incidents', description: 'ServiceNow incidents linked to error groups.', params: 'state?', access: 'read' },
];

export const DEFAULT_MCP: McpConfig = {
  enabled: false,
  tools: Object.fromEntries(MCP_TOOLS.map((t) => [t.id, true])) as Record<McpToolId, boolean>,
  projects: [],
  redactPayloads: false,
  maxResults: 50,
};

export const DEFAULT_SECURITY: SecurityConfig = {
  requireIngestKey: false,
  sessionDays: 14,
  minPasswordLength: 10,
};

export const AI_PROVIDER_IDS: AiProvider[] = ['bedrock', 'vertex', 'bifrost'];

export const DEFAULT_SOURCES: SourcesConfig = { applications: [] };

export const AGENT_TRIGGERS: { id: AgentTrigger; label: string; description: string }[] = [
  { id: 'new-error-group', label: 'A new kind of error appears', description: 'First occurrence of an error group in production.' },
  { id: 'regression', label: 'A resolved error comes back', description: 'An error group that was quiet or resolved starts again.' },
  { id: 'slo-breach', label: 'An SLO is breached', description: 'Latency or availability falls below its objective.' },
  { id: 'incident', label: 'An incident is created', description: 'Investigate as soon as a ServiceNow incident is opened.' },
  { id: 'manual', label: 'Someone asks', description: 'An "Investigate" button on errors, traces and incidents.' },
];

export const AGENT_TOOLS: {
  id: AgentToolId;
  label: string;
  description: string;
  group: 'Rhizel' | 'Code' | 'Actions';
  writes?: boolean;
}[] = [
  { id: 'search_traces', label: 'Search traces', description: 'Find failing and healthy requests for the same route.', group: 'Rhizel' },
  { id: 'get_trace', label: 'Read call trees', description: 'Arguments, return values and errors of every call.', group: 'Rhizel' },
  {
    id: 'get_error_group',
    label: 'Read error groups',
    description: 'Counts, first/last seen, affected users and routes.',
    group: 'Rhizel',
  },
  { id: 'read_file', label: 'Read files', description: 'Open the source file and lines a failing call points at.', group: 'Code' },
  { id: 'search_code', label: 'Search code', description: 'Find callers, definitions and similar code paths.', group: 'Code' },
  { id: 'list_commits', label: 'Recent commits', description: 'Changes to the affected files since the error started.', group: 'Code' },
  { id: 'blame', label: 'Blame', description: 'Who last changed a line, and in which pull request.', group: 'Code' },
  {
    id: 'run_tests',
    label: 'Run tests',
    description: 'Run the repository tests in a sandbox to verify a fix.',
    group: 'Actions',
    writes: true,
  },
  {
    id: 'open_pull_request',
    label: 'Open pull requests',
    description: 'Push a branch with the fix and open a pull request.',
    group: 'Actions',
    writes: true,
  },
  {
    id: 'comment_incident',
    label: 'Comment on incidents',
    description: 'Add the findings to the linked incident.',
    group: 'Actions',
    writes: true,
  },
];

export const DEFAULT_AGENT: AgentConfig = {
  enabled: false,
  triggers: { 'new-error-group': true, regression: true, 'slo-breach': false, incident: true, manual: true },
  tools: Object.fromEntries(AGENT_TOOLS.map((t) => [t.id, !t.writes || t.id === 'comment_incident'])) as Record<AgentToolId, boolean>,
  autonomy: 'suggest-fix',
  requireApproval: true,
  pullRequests: { branchPrefix: 'rhizel/fix-', reviewers: '', labels: 'rhizel, ai-fix', draft: true },
  limits: { maxToolCalls: 40, maxMinutes: 10, maxRunsPerDay: 20 },
  environments: ['production'],
};

export const CONFIG_DEFAULTS = {
  digest: DEFAULT_DIGEST,
  ai: DEFAULT_AI,
  mcp: DEFAULT_MCP,
  security: DEFAULT_SECURITY,
  sources: DEFAULT_SOURCES,
  agent: DEFAULT_AGENT,
} as const;
export type ConfigKey = keyof typeof CONFIG_DEFAULTS;
export type ConfigOf<K extends ConfigKey> = (typeof CONFIG_DEFAULTS)[K];

/** Stored values over defaults, one level deep for nested objects (features, tools, privacy). */
export function mergeConfig<K extends ConfigKey>(key: K, raw: unknown): ConfigOf<K> {
  const base = CONFIG_DEFAULTS[key] as unknown as Record<string, unknown>;
  const stored = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(stored)) {
    if (!(k in base) && !['lastSentAt', 'lastError', 'lastSentDay'].includes(k)) continue;
    const b = base[k];
    out[k] = b && typeof b === 'object' && !Array.isArray(b) && v && typeof v === 'object' ? { ...b, ...(v as object) } : v;
  }
  // providers removed from the list fall back to the default instead of an unknown id
  if (key === 'ai' && !AI_PROVIDER_IDS.includes(out.provider as AiProvider)) out.provider = DEFAULT_AI.provider;
  if (key === 'sources') out.applications = normalizeApplications(out.applications);
  return out as unknown as ConfigOf<K>;
}

/**
 * Brings stored application entries to the current shape. Early versions kept `sources` directly on
 * the application; those move into one backend project named after the application.
 */
function normalizeApplications(raw: unknown): ApplicationSources[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (a): a is Record<string, unknown> => !!a && typeof a === 'object' && typeof (a as { application?: unknown }).application === 'string',
    )
    .map((a) => {
      const application = String(a.application);
      if (Array.isArray(a.projects)) return { application, projects: a.projects as AppProject[] };
      const sources = Array.isArray(a.sources) ? (a.sources as AppSource[]) : [];
      return {
        application,
        projects: sources.length ? [{ id: `${application}-main`, name: application, type: 'backend' as const, sources }] : [],
      };
    });
}
