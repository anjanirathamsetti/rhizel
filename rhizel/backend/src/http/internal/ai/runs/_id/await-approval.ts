import { jsonBody, withServiceToken } from '../../../../../auth/service-token';
import { awaitApproval } from '../../../../../repositories/ai-worker-repository';

type Ctx = { params: Promise<{ id: string }> };

/** Pauses the run until a person approves its next step (the graph hit an interrupt). */
export const POST = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { id } = await params;
  const body = (await jsonBody(req)) ?? {};
  if (body.summary !== undefined && (typeof body.summary !== 'string' || body.summary.length > 20_000))
    return Response.json({ error: 'invalid summary' }, { status: 400 });
  const ok = await awaitApproval(id, workerId, body.summary as string | undefined);
  return ok ? Response.json({ ok: true }) : Response.json({ error: 'this worker no longer holds the run' }, { status: 409 });
});
