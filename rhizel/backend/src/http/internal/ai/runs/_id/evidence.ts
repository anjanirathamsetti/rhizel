import { withServiceToken } from '../../../../../auth/service-token';
import { getRun } from '../../../../../repositories/agent-run-repository';
import { holdsLease } from '../../../../../repositories/ai-worker-repository';
import { evidenceForRun } from '../../../../../services/evidence-service';

type Ctx = { params: Promise<{ id: string }> };

/**
 * The run's evidence pack: error group, failing call path, stack, outbound calls, a healthy request
 * to compare with, and the application's sources. Redacted and trimmed to `maxTokens` (1000–20000).
 */
export const GET = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { id } = await params;
  const raw = new URL(req.url).searchParams.get('maxTokens');
  const maxTokens = raw === null ? undefined : Number(raw);
  if (maxTokens !== undefined && !(Number.isInteger(maxTokens) && maxTokens >= 1000 && maxTokens <= 20_000))
    return Response.json({ error: 'maxTokens must be a whole number between 1000 and 20000' }, { status: 400 });
  if (!(await holdsLease(id, workerId))) return Response.json({ error: 'this worker no longer holds the run' }, { status: 409 });
  const run = await getRun(id);
  if (!run) return Response.json({ error: 'run not found' }, { status: 404 });
  return Response.json({ pack: await evidenceForRun(run, maxTokens) });
});
