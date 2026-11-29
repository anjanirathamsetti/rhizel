import type { IngestRequest, IngestResponse, TraceRecord } from '@rhizel/types';
import { getConfig } from '../repositories/config-repository';
import { verifyApiKey } from '../repositories/account-repository';
import { ingestTraces } from '../repositories/trace-repository';
import { route } from './request-context';

/** `Authorization: Bearer rzl_…` or `x-rhizel-key: rzl_…` (`x-stacklens-key` from pre-rename SDKs still works). */
function keyFrom(req: Request): string | undefined {
  const auth = req.headers.get('authorization');
  if (auth?.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return (req.headers.get('x-rhizel-key') ?? req.headers.get('x-stacklens-key'))?.trim() || undefined;
}

/**
 * Receives trace batches from the SDKs (`@rhizel/node-tracer`, `rhizel-python-tracer`) (body: `{ traces: TraceRecord[] }` or a single trace).
 * Instrumented apps authenticate with an API key, not a login. Keys are required once an admin
 * turns on "Require an API key" (Admin → API keys); a key that is sent is always checked.
 */
async function handlePOST(req: Request) {
  const key = keyFrom(req);
  const { requireIngestKey } = await getConfig('security');
  if (key ? !(await verifyApiKey(key)) : requireIngestKey) {
    return Response.json({ error: key ? 'invalid or revoked API key' : 'API key required' }, { status: 401 });
  }
  let body: IngestRequest | TraceRecord;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: 'invalid json' }, { status: 400 });
  }
  const traces = 'traces' in body && Array.isArray(body.traces) ? body.traces : [body as TraceRecord];
  const accepted = await ingestTraces(traces);
  return Response.json({ accepted } satisfies IngestResponse);
}

export const POST = route(handlePOST);
