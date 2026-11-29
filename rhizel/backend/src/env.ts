import 'server-only';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * All server configuration, read once from the environment. Every other module imports `env`
 * instead of touching `process.env`, so the full set of knobs is documented in one place.
 */

/**
 * `RHIZEL_*` variables, falling back to the pre-rename `STACKLENS_*` spelling so existing deployments
 * keep their configuration.
 */
function raw(name: string): string | undefined {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  return name.startsWith('RHIZEL_') ? process.env[`STACKLENS_${name.slice('RHIZEL_'.length)}`] : undefined;
}

/** `~/.rhizel/data`, or the pre-rename `~/.stacklens/data` when only that one exists. */
function defaultDataDir(): string {
  const current = path.join(os.homedir(), '.rhizel', 'data');
  const legacy = path.join(os.homedir(), '.stacklens', 'data');
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}

function int(name: string, fallback: number, min = 1): number {
  const value = raw(name);
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) {
    console.warn(`[rhizel] ignoring invalid ${name}=${value}; using ${fallback}`);
    return fallback;
  }
  return n;
}

function str(name: string): string | undefined {
  const v = raw(name)?.trim();
  return v ? v : undefined;
}

export const env = {
  /** Embedded database location (when DATABASE_URL is unset) and legacy JSON import source. Outside the project so dev reloads aren't triggered. */
  dataDir: str('RHIZEL_DATA_DIR') ?? defaultDataDir(),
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
    /** API key for the AI provider chosen in the UI. Kept server-side only; the UI only learns whether it is set. */
    apiKey: str('RHIZEL_AI_API_KEY'),
  },
} as const;
