import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
import { env } from '../env';
import { route } from '../http/request-context';
import { isWorkerId } from '../repositories/ai-worker-repository';

/**
 * Guard for the internal API used by the Python AI worker (`/api/internal/ai/*`).
 *
 * - Switched off (404) unless `RHIZEL_AI_SERVICE_TOKEN` is set, so a default install exposes nothing.
 * - `Authorization: Bearer <token>`, compared in constant time.
 * - `X-Rhizel-Worker: <id>` names the worker; queue writes check that this worker holds the run.
 * - Browser sessions never work here, and browsers can't send these headers cross-site without CORS.
 */
export function withServiceToken<C extends object = object>(
  handler: (req: Request, ctx: C & { workerId: string }) => Promise<Response> | Response,
): (req: Request, ctx: C) => Promise<Response> {
  return route<C>(async (req, ctx) => {
    const expected = env.ai.serviceToken;
    if (!expected) return Response.json({ error: 'not found' }, { status: 404 });
    const header = req.headers.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token || !tokenMatches(token, expected)) return Response.json({ error: 'invalid service token' }, { status: 401 });
    const workerId = req.headers.get('x-rhizel-worker') ?? '';
    if (!isWorkerId(workerId))
      return Response.json({ error: 'X-Rhizel-Worker must name the worker (letters, digits, . _ : -)' }, { status: 400 });
    return handler(req, { ...(ctx ?? ({} as C)), workerId });
  });
}

const digest = (v: string) => createHash('sha256').update(v).digest();

export function tokenMatches(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected));
}

/** Parses a JSON object body; undefined when it isn't one. */
export async function jsonBody(req: Request): Promise<Record<string, unknown> | undefined> {
  try {
    const body = await req.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
