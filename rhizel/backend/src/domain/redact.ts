/**
 * Redaction for anything sent to a model. The SDKs already redact secret-looking keys at capture
 * time; this is a second pass on the server, so older SDKs, custom attributes and log lines can't
 * leak credentials into prompts. Key names are matched case-insensitively, ignoring `-` and `_`.
 */

export const REDACTED = '[redacted]';

const SECRET_KEYS = [
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'authorization',
  'auth',
  'cookie',
  'setcookie',
  'session',
  'sessionid',
  'privatekey',
  'clientsecret',
  'creditcard',
  'cardnumber',
  'cvv',
  'ssn',
  'xapikey',
];

const SECRET_VALUES: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\bBasic\s+[A-Za-z0-9+/]{8,}=*/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS access key id
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g, // provider API keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, // Slack tokens
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@/]+@/gi, // credentials in URLs
];

const norm = (k: string) => k.toLowerCase().replace(/[-_\s]/g, '');

export interface Redactor {
  text(s: string): string;
  value<T>(v: T): T;
  isSecretKey(k: string): boolean;
}

/** `extraKeys` is the admin's comma-separated list from AI settings. */
export function redactor(extraKeys = ''): Redactor {
  const keys = new Set([...SECRET_KEYS, ...extraKeys.split(',').map(norm).filter(Boolean)]);
  const isSecretKey = (k: string) => {
    const n = norm(k);
    return keys.has(n) || [...keys].some((s) => s.length >= 5 && n.endsWith(s));
  };
  const text = (s: string) => SECRET_VALUES.reduce((acc, re) => acc.replace(re, REDACTED), s);
  const value = <T>(v: T): T => walk(v, 0) as T;
  function walk(v: unknown, depth: number): unknown {
    if (typeof v === 'string') return text(v);
    if (v === null || typeof v !== 'object' || depth > 40) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = isSecretKey(k) && x !== null && x !== undefined ? REDACTED : walk(x, depth + 1);
    return out;
  }
  return { text, value, isSecretKey };
}
