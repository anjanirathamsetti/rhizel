import { jsonBody, withServiceToken } from '../../../../../auth/service-token';
import {
  completeRun,
  holdsLease,
  validatePrRepositoryForRun,
  validateRunResult,
  type RunResult,
} from '../../../../../repositories/ai-worker-repository';

type Ctx = { params: Promise<{ id: string }> };

/** Finishes the run with its result. */
export const POST = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { id } = await params;
  const body = await jsonBody(req);
  if (!body) return Response.json({ error: 'expected a JSON object' }, { status: 400 });
  const problem = validateRunResult(body as Partial<RunResult>);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  if (!(await holdsLease(id, workerId))) return Response.json({ error: 'this worker no longer holds the run' }, { status: 409 });
  if (body.prUrl !== undefined) {
    const repoProblem = await validatePrRepositoryForRun(id, body.prUrl as string);
    if (repoProblem) return Response.json({ error: repoProblem }, { status: 400 });
  }
  const ok = await completeRun(id, workerId, body as unknown as RunResult);
  return ok ? Response.json({ ok: true }) : Response.json({ error: 'this worker no longer holds the run' }, { status: 409 });
});
