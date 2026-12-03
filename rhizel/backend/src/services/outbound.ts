import 'server-only';

/** Outbound HTTP for integrations: always time-boxed, with errors turned into short, secret-free messages. */

export interface OutboundResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
  /** parsed body, or undefined when it isn't JSON */
  json: unknown;
}

export class OutboundError extends Error {}

/** Why a fetch failed, in words an admin can act on (DNS, refused, TLS, timeout). */
function describe(err: unknown, url: string): string {
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  })();
  const e = err as { name?: string; cause?: { code?: string; message?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return `${host} did not answer in time`;
  const code = e?.cause?.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `could not resolve ${host}`;
  if (code === 'ECONNREFUSED') return `${host} refused the connection`;
  if (code === 'ECONNRESET') return `${host} closed the connection`;
  if (code && /CERT|SSL|TLS/i.test(code)) return `TLS error talking to ${host} (${code})`;
  return `could not reach ${host}${code ? ` (${code})` : ''}`;
}

export async function outbound(url: string, init: RequestInit = {}, timeoutMs = 10_000): Promise<OutboundResponse> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: init.redirect ?? 'manual', signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new OutboundError(describe(err, url));
  }
  const text = await res.text().catch(() => '');
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, ok: res.ok, headers: res.headers, text, json };
}

/** The provider's own error message from a JSON or text body, trimmed for display. */
export function errorText(r: OutboundResponse): string {
  const j = r.json as Record<string, unknown> | undefined;
  const pick = (v: unknown): string | undefined => {
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      return pick(o.message) ?? pick(o.Message) ?? pick(o.error_description) ?? pick(o.error);
    }
    return undefined;
  };
  const msg = (j && pick(j)) || r.text.replace(/<[^>]+>/g, ' ').trim() || `HTTP ${r.status}`;
  const oneLine = msg.replace(/\s+/g, ' ').trim();
  return oneLine.length > 300 ? `${oneLine.slice(0, 297)}…` : oneLine;
}
