/**
 * Value-based secret scrubbing. Key-based redaction (`redactKeys`) only sees object keys; this
 * catches secrets that arrive as plain strings anywhere in a trace: a token passed as a positional
 * argument, an `Authorization` value forwarded to a helper, a JWT inside a log line or an error
 * message. Applied to every captured string, so it must stay cheap: a single pre-check regex
 * decides whether the (more expensive) replacements run at all.
 */

const HINT = /bearer|basic|token|digest|eyJ|secret|pass|key|sk[-_]|_live_|gh[pousr]_|github_pat_|xox[abprs]-|AKIA|AIza|rzl_|slk_/i;

const RULES: [RegExp, string][] = [
  // HTTP auth schemes: keep the scheme, drop the credential
  [/\b(Bearer|Basic|Digest|Token)\s+[A-Za-z0-9\-._~+/]+=*/gi, '$1 [REDACTED]'],
  // JSON Web Tokens
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[REDACTED]'],
  // well-known key formats (OpenAI/Anthropic-style, Stripe, GitHub, Slack, AWS, Google, Rhizel)
  [
    /\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|(?:rzl|slk)_[A-Za-z0-9_-]{16,})\b/g,
    '[REDACTED]',
  ],
  // key=value / key: value pairs inside text (query strings, log lines, connection strings)
  [
    /\b((?:access[_-]?|refresh[_-]?|id[_-]?|auth[_-]?)?token|password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|authorization)(["']?\s*[:=]\s*["']?)(?!\[REDACTED\])[^\s"'&,;}]+/gi,
    '$1$2[REDACTED]',
  ],
];

/** Mask secret-shaped substrings. Returns the input unchanged (same reference) when nothing matches. */
export function scrubSecrets(s: string): string {
  if (s.length < 8 || !HINT.test(s)) return s;
  let out = s;
  for (const [re, by] of RULES) out = out.replace(re, by);
  return out;
}

export const noScrub = (s: string): string => s;
