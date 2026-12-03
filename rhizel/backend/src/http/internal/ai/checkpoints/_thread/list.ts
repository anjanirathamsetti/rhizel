import { withServiceToken } from '../../../../../auth/service-token';
import { holdsLease, listCheckpoints } from '../../../../../repositories/ai-worker-repository';

type Ctx = { params: Promise<{ thread: string }> };

/** Checkpoints of the thread, newest first (`?ns=&before=&limit=`). */
export const GET = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { thread } = await params;
  if (!(await holdsLease(thread, workerId))) return Response.json({ error: 'this worker does not hold the run' }, { status: 409 });
  const q = new URL(req.url).searchParams;
  const limit = Number(q.get('limit') ?? 50);
  const checkpoints = await listCheckpoints(thread, {
    ns: q.get('ns') ?? undefined,
    before: q.get('before') ?? undefined,
    limit: Number.isFinite(limit) ? limit : 50,
  });
  return Response.json({ checkpoints });
});
