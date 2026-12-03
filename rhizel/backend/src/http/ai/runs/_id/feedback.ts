import { withAuth } from '../../../../auth/guard';
import { getRun } from '../../../../repositories/agent-run-repository';
import { feedbackForRun, saveFeedback, validateFeedback } from '../../../../repositories/ai-evidence-repository';
import { jsonBody } from '../../../../auth/service-token';

type Ctx = { params: Promise<{ id: string }> };

/** Was this run's result helpful? One vote per person; voting again replaces it. Optional corrected cause. */
export const POST = withAuth<Ctx>('member', async (req, { params, user }) => {
  const { id } = await params;
  const body = await jsonBody(req);
  const problem = validateFeedback(body);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  const run = await getRun(id);
  if (!run) return Response.json({ error: 'run not found' }, { status: 404 });
  if (run.status !== 'succeeded') return Response.json({ error: 'only finished runs can be rated' }, { status: 409 });
  await saveFeedback(id, user, { helpful: body!.helpful as boolean, correctedCause: body!.correctedCause as string | undefined });
  return Response.json({ feedback: await feedbackForRun(id, user.id) });
});
