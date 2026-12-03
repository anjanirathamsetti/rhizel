import { jsonBody, withServiceToken } from '../../../../../auth/service-token';
import { recordUsage, validateUsage, type UsageEntry } from '../../../../../repositories/ai-worker-repository';

type Ctx = { params: Promise<{ id: string }> };

/** Records token usage for model calls made by the run. */
export const POST = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { id } = await params;
  const body = await jsonBody(req);
  const problem = validateUsage(body?.entries);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  const ok = await recordUsage(id, workerId, body!.entries as UsageEntry[]);
  return ok ? Response.json({ ok: true }) : Response.json({ error: 'this worker no longer holds the run' }, { status: 409 });
});
