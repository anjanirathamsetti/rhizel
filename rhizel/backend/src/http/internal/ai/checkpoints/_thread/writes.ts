import { jsonBody, withServiceToken } from '../../../../../auth/service-token';
import { holdsLease, putCheckpointWrites, validateWrites, type CheckpointWrite } from '../../../../../repositories/ai-worker-repository';

type Ctx = { params: Promise<{ thread: string }> };

/** Saves intermediate writes recorded against a checkpoint (so a resumed graph doesn't redo finished tasks). */
export const POST = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { thread } = await params;
  const body = await jsonBody(req);
  if (!body) return Response.json({ error: 'expected a JSON object' }, { status: 400 });
  const ns = body.checkpointNs ?? '';
  if (typeof ns !== 'string' || ns.length > 200) return Response.json({ error: 'invalid checkpointNs' }, { status: 400 });
  if (typeof body.checkpointId !== 'string' || !body.checkpointId || body.checkpointId.length > 200)
    return Response.json({ error: 'checkpointId is required' }, { status: 400 });
  const problem = validateWrites(body.writes);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  if (!(await holdsLease(thread, workerId))) return Response.json({ error: 'this worker does not hold the run' }, { status: 409 });
  await putCheckpointWrites(thread, ns, body.checkpointId, body.writes as CheckpointWrite[]);
  return Response.json({ ok: true });
});
