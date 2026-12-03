import 'server-only';
import os from 'node:os';
import path from 'node:path';

/**
 * All server configuration, read once from the environment. Every other module imports `env`
 * instead of touching `process.env`, so the full set of knobs is documented in one place.
 */

function int(name: string, fallback: number, min = 1): number {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) {
    console.warn(`[rhizel] ignoring invalid ${name}=${value}; using ${fallback}`);
    return fallback;
  }
  return n;
}

function str(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

export const env = {
  /** Embedded database location (when DATABASE_URL is unset) and legacy JSON import source. Outside the project so dev reloads aren't triggered. */
  dataDir: str('RHIZEL_DATA_DIR') ?? path.join(os.homedir(), '.rhizel', 'data'),
  /** Healthy call trees kept in memory. */
  maxTraces: int('RHIZEL_MAX_TRACES', 3000),
  /** Extra budget for call trees that contain errors. */
  maxErrorTraces: int('RHIZEL_MAX_ERROR_TRACES', 2000),
  /** Lightweight request summaries kept for charts and long time ranges. */
  maxSummaries: int('RHIZEL_MAX_SUMMARIES', 100_000),
  /** Public base URL, used for links in incident descriptions. Falls back to the request origin. */
  publicUrl: str('RHIZEL_PUBLIC_URL'),
  /** Delete request summaries older than this many days. */
  retentionDays: int('RHIZEL_RETENTION_DAYS', 30),

  database: {
    /** `postgres://…` – use an external PostgreSQL server (production). Unset → embedded PostgreSQL in `dataDir`. */
    url: str('DATABASE_URL'),
    poolMax: int('RHIZEL_DB_POOL_MAX', 10),
    /** `true` / `require` → TLS; `no-verify` → TLS without certificate verification. */
    ssl: str('RHIZEL_DB_SSL'),
  },

  serviceNow: {
    instance: str('SERVICENOW_INSTANCE'),
    username: str('SERVICENOW_USERNAME'),
    password: str('SERVICENOW_PASSWORD'),
    token: str('SERVICENOW_TOKEN'),
    assignmentGroup: str('SERVICENOW_ASSIGNMENT_GROUP'),
    callerId: str('SERVICENOW_CALLER_ID'),
    category: str('SERVICENOW_CATEGORY') ?? 'software',
    closeCode: str('SERVICENOW_CLOSE_CODE') ?? 'Solution provided',
  },

  /**
   * Trust X-Forwarded-For / X-Real-IP for the client address (rate limits, audit log). Only enable
   * behind a reverse proxy that overwrites these headers – otherwise clients can spoof them.
   */
  trustProxy: str('RHIZEL_TRUST_PROXY') === '1' || str('RHIZEL_TRUST_PROXY') === 'true',

  /** Optional first admin, created at startup when no account exists (handy for Docker / CI). */
  bootstrapAdmin: {
    email: str('RHIZEL_ADMIN_EMAIL'),
    password: str('RHIZEL_ADMIN_PASSWORD'),
  },

  ai: {
    /**
     * Shared secret the Python AI worker sends as `Authorization: Bearer …` to `/api/internal/ai/*`.
     * Unset → the internal API is switched off (404). Use a long random value; never expose it to browsers.
     */
    serviceToken: str('RHIZEL_AI_SERVICE_TOKEN'),
    /** How long a claimed run stays locked to a worker without a heartbeat before another worker may take it. */
    leaseSeconds: int('RHIZEL_AI_LEASE_SECONDS', 60, 10),
    /** Claims per run before it is marked failed (worker crashes and retryable errors both count). */
    maxAttempts: int('RHIZEL_AI_MAX_ATTEMPTS', 3),
    /** Days to keep checkpoints of finished runs (the run, its steps and usage stay). */
    checkpointRetentionDays: int('RHIZEL_AI_CHECKPOINT_RETENTION_DAYS', 7),
    /** API key for the AI provider chosen in the UI. Kept server-side only; the UI only learns whether it is set. */
    apiKey: str('RHIZEL_AI_API_KEY'),
    /**
     * Standard AWS credential sources, used server-side to sign Bedrock requests (connection test).
     * Values are never sent to the browser.
     */
    aws: {
      accessKeyId: str('AWS_ACCESS_KEY_ID'),
      secretAccessKey: str('AWS_SECRET_ACCESS_KEY'),
      sessionToken: str('AWS_SESSION_TOKEN'),
      profile: str('AWS_PROFILE') ?? str('AWS_DEFAULT_PROFILE'),
      sharedCredentialsFile: str('AWS_SHARED_CREDENTIALS_FILE') ?? path.join(os.homedir(), '.aws', 'credentials'),
      containerCredentialsRelativeUri: str('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'),
      containerCredentialsFullUri: str('AWS_CONTAINER_CREDENTIALS_FULL_URI'),
      containerAuthorizationToken: str('AWS_CONTAINER_AUTHORIZATION_TOKEN'),
      webIdentityTokenFile: str('AWS_WEB_IDENTITY_TOKEN_FILE'),
      roleArn: str('AWS_ROLE_ARN'),
      roleSessionName: str('AWS_ROLE_SESSION_NAME') ?? 'rhizel',
    },
    /** Google Application Default Credentials, used server-side to call Vertex AI (connection test). */
    gcp: {
      credentialsFile: str('GOOGLE_APPLICATION_CREDENTIALS'),
      /** gcloud's `application-default login` file, the ADC fallback */
      defaultCredentialsFile: path.join(
        str('CLOUDSDK_CONFIG') ?? path.join(os.homedir(), '.config', 'gcloud'),
        'application_default_credentials.json',
      ),
      project: str('GOOGLE_CLOUD_PROJECT') ?? str('GCLOUD_PROJECT'),
    },
    /** Whether the standard cloud credential sources are present (shown in the UI as yes / no only). */
    awsCredentials: !!(
      str('AWS_ACCESS_KEY_ID') ||
      str('AWS_PROFILE') ||
      str('AWS_ROLE_ARN') ||
      str('AWS_WEB_IDENTITY_TOKEN_FILE') ||
      str('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI')
    ),
    gcpCredentials: !!(str('GOOGLE_APPLICATION_CREDENTIALS') || str('GOOGLE_CLOUD_PROJECT')),
  },
  cache: {
    /** Prefix that keeps environments apart when they share one cache server (e.g. `prod`, `staging`). */
    namespace: str('RHIZEL_CACHE_NAMESPACE') ?? 'default',
    /** Entries kept by the in-process cache before the least recently used are dropped. */
    maxEntries: int('RHIZEL_CACHE_MAX_ENTRIES', 5000),
  },
  github: {
    /** Personal access / fine-grained token, or a GitHub App (id + private key). Server-side only. */
    token: str('RHIZEL_GITHUB_TOKEN'),
    appId: str('RHIZEL_GITHUB_APP_ID'),
    appPrivateKey: str('RHIZEL_GITHUB_APP_PRIVATE_KEY'),
  },
} as const;
