import { withServiceToken } from '../../../../../../auth/service-token';
import { getRun } from '../../../../../../repositories/agent-run-repository';
import { holdsLease } from '../../../../../../repositories/ai-worker-repository';
import { traceForRun } from '../../../../../../services/evidence-service';

type Ctx = { params: Promise<{ id: string; traceId: string }> };

/** One call tree of the run's application, redacted and trimmed like the evidence pack. 404 for other applications. */
export const GET = withServiceToken<Ctx>(async (_req, { params, workerId }) => {
  const { id, traceId } = await params;
  if (!(await holdsLease(id, workerId))) return Response.json({ error: 'this worker no longer holds the run' }, { status: 409 });
  const run = await getRun(id);
  if (!run) return Response.json({ error: 'run not found' }, { status: 404 });
  const digest = await traceForRun(run, traceId);
  return digest ? Response.json(digest) : Response.json({ error: 'trace not found' }, { status: 404 });
});
