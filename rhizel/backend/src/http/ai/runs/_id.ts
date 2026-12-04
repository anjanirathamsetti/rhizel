import { withAuth } from '../../../auth/guard';
import { getRun } from '../../../repositories/agent-run-repository';
import { feedbackForRun } from '../../../repositories/ai-evidence-repository';
import { modelCallsForRun, usageForRun } from '../../../repositories/ai-worker-repository';

type Ctx = { params: Promise<{ id: string }> };

/** One run with every step and tool call it made, each model call, its usage and cost, and people's feedback. */
export const GET = withAuth<Ctx>('viewer', async (_req, { params, user }) => {
  const { id } = await params;
  const run = await getRun(id);
  if (!run) return Response.json({ error: 'run not found' }, { status: 404 });
  const [usage, modelCalls, feedback] = await Promise.all([usageForRun(id), modelCallsForRun(id), feedbackForRun(id, user.id)]);
  return Response.json({ run: { ...run, usage, modelCalls, feedback } });
});
