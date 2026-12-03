import { jsonBody, withServiceToken } from '../../../../../auth/service-token';
import { holdsLease } from '../../../../../repositories/ai-worker-repository';
import { saveFinding, validateFinding, type NewFinding } from '../../../../../repositories/ai-evidence-repository';

type Ctx = { params: Promise<{ id: string }> };

/** Saves the conclusion this run reached, so the same error at the same commit can reuse it. */
export const PUT = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { id } = await params;
  const body = await jsonBody(req);
  const problem = validateFinding(body ?? {});
  if (problem) return Response.json({ error: problem }, { status: 400 });
  if (!(await holdsLease(id, workerId))) return Response.json({ error: 'this worker no longer holds the run' }, { status: 409 });
  const finding = await saveFinding(id, body as unknown as NewFinding);
  return Response.json({ finding });
});
