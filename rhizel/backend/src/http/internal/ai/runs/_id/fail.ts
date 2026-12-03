import { jsonBody, withServiceToken } from '../../../../../auth/service-token';
import { failRun } from '../../../../../repositories/ai-worker-repository';

type Ctx = { params: Promise<{ id: string }> };

/** Records a failure; retryable ones are queued again until the run runs out of attempts. */
export const POST = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { id } = await params;
  const body = await jsonBody(req);
  if (!body || typeof body.error !== 'string' || !body.error.trim()) return Response.json({ error: 'error is required' }, { status: 400 });
  if (body.retryable !== undefined && typeof body.retryable !== 'boolean')
    return Response.json({ error: 'retryable must be true or false' }, { status: 400 });
  const status = await failRun(id, workerId, { error: body.error, retryable: body.retryable as boolean | undefined });
  return status ? Response.json({ status }) : Response.json({ error: 'this worker no longer holds the run' }, { status: 409 });
});
