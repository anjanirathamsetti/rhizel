import type { AgentRunDecision } from '@rhizel/shared/api-types';
import { withAuth } from '../../../../auth/guard';
import { clientMeta } from '../../../../auth/session';
import { jsonBody } from '../../../../auth/service-token';
import { audit } from '../../../../repositories/account-repository';
import { getRun } from '../../../../repositories/agent-run-repository';
import { feedbackForRun } from '../../../../repositories/ai-evidence-repository';
import { resumeRun, usageForRun, validateDecision } from '../../../../repositories/ai-worker-repository';

type Ctx = { params: Promise<{ id: string }> };

/** Approves or declines a run waiting at an approval gate, queuing it to resume from its checkpoint. */
export const POST = withAuth<Ctx>('member', async (req, { params, user }) => {
  const { id } = await params;
  const body = await jsonBody(req);
  const problem = validateDecision(body);
  if (problem) return Response.json({ error: problem }, { status: 400 });

  const run = await getRun(id);
  if (!run) return Response.json({ error: 'run not found' }, { status: 404 });
  if (run.status !== 'awaiting_approval') {
    return Response.json({ error: 'run is not awaiting approval' }, { status: 409 });
  }

  const approve = body!.approve as boolean;
  const trimmedReason = typeof body!.reason === 'string' ? body!.reason.trim() : '';
  const payload: AgentRunDecision = {
    approve,
    ...(trimmedReason ? { reason: trimmedReason } : {}),
    by: { id: user.id, name: user.name },
  };

  const resumed = await resumeRun(id, payload);
  if (!resumed) return Response.json({ error: 'run is not awaiting approval' }, { status: 409 });

  const { ip } = await clientMeta();
  await audit(
    user,
    approve ? 'agent.run.approved' : 'agent.run.declined',
    id,
    {
      agent: run.agent,
      ...(run.application ? { application: run.application } : {}),
      ...(trimmedReason ? { reason: trimmedReason } : {}),
    },
    ip,
  );

  const [updated, usage, feedback] = await Promise.all([getRun(id), usageForRun(id), feedbackForRun(id, user.id)]);
  return Response.json({ run: { ...updated!, usage, feedback } });
});
