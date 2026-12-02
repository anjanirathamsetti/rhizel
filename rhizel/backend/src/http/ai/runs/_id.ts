import { withAuth } from '../../../auth/guard';
import { getRun } from '../../../repositories/agent-run-repository';

type Ctx = { params: Promise<{ id: string }> };

/** One run with every step and tool call it made. */
export const GET = withAuth<Ctx>('viewer', async (_req, { params }) => {
  const { id } = await params;
  const run = await getRun(id);
  return run ? Response.json({ run }) : Response.json({ error: 'run not found' }, { status: 404 });
});
