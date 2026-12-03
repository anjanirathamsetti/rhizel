import { withServiceToken } from '../../../../../auth/service-token';
import { getRun } from '../../../../../repositories/agent-run-repository';
import { holdsLease } from '../../../../../repositories/ai-worker-repository';
import { searchTracesForRun, type TraceSearch } from '../../../../../services/evidence-service';

type Ctx = { params: Promise<{ id: string }> };

/** Recent requests of the run's application: `?route&method&status=ok|error&from&to&limit` (at most 20). */
export const GET = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { id } = await params;
  const sp = new URL(req.url).searchParams;
  const status = sp.get('status') ?? undefined;
  if (status !== undefined && status !== 'ok' && status !== 'error')
    return Response.json({ error: 'status must be ok or error' }, { status: 400 });
  const num = (k: string) => (sp.get(k) === null ? undefined : Number(sp.get(k)));
  const q: TraceSearch = {
    route: sp.get('route') ?? undefined,
    method: sp.get('method')?.toUpperCase() ?? undefined,
    status,
    from: num('from'),
    to: num('to'),
    limit: num('limit'),
  };
  for (const k of ['from', 'to', 'limit'] as const)
    if (q[k] !== undefined && !(Number.isFinite(q[k]) && q[k]! >= 0)) return Response.json({ error: `invalid ${k}` }, { status: 400 });
  if (!(await holdsLease(id, workerId))) return Response.json({ error: 'this worker no longer holds the run' }, { status: 409 });
  const run = await getRun(id);
  if (!run) return Response.json({ error: 'run not found' }, { status: 404 });
  return Response.json({ traces: await searchTracesForRun(run, q) });
});
