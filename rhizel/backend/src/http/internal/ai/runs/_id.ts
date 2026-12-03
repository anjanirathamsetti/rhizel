import { withServiceToken } from '../../../../auth/service-token';
import { getRun } from '../../../../repositories/agent-run-repository';

type Ctx = { params: Promise<{ id: string }> };

/** The run with its steps so far (the worker reads it to resume or to report on it). */
export const GET = withServiceToken<Ctx>(async (_req, { params }) => {
  const { id } = await params;
  const run = await getRun(id);
  return run ? Response.json({ run }) : Response.json({ error: 'run not found' }, { status: 404 });
});
