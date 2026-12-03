import { jsonBody, withServiceToken } from '../../../../../auth/service-token';
import { addWorkerStep, validateStep, type WorkerStep } from '../../../../../repositories/ai-worker-repository';

type Ctx = { params: Promise<{ id: string }> };

/** Appends one step (graph node or tool call) to the run; the Agents page shows it live. */
export const POST = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { id } = await params;
  const body = await jsonBody(req);
  if (!body) return Response.json({ error: 'expected a JSON object' }, { status: 400 });
  const problem = validateStep(body as Partial<WorkerStep>);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  const ok = await addWorkerStep(id, workerId, body as unknown as WorkerStep);
  return ok ? Response.json({ ok: true }) : Response.json({ error: 'this worker no longer holds the run' }, { status: 409 });
});
