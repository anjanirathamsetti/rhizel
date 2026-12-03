import { withServiceToken } from '../../../../../auth/service-token';
import { heartbeat } from '../../../../../repositories/ai-worker-repository';

type Ctx = { params: Promise<{ id: string }> };

/** Extends this worker's lease on the run. 409 means the lease was lost and the worker must stop. */
export const POST = withServiceToken<Ctx>(async (_req, { params, workerId }) => {
  const { id } = await params;
  const leaseUntil = await heartbeat(id, workerId);
  return leaseUntil ? Response.json({ leaseUntil }) : Response.json({ error: 'this worker no longer holds the run' }, { status: 409 });
});
