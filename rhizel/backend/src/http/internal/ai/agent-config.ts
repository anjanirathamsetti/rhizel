import { withServiceToken } from '../../../auth/service-token';
import { getConfig } from '../../../repositories/config-repository';

/** The admin's agent settings the worker must obey: which tools are on, limits and autonomy. */
export const GET = withServiceToken(async () => {
  const agent = await getConfig('agent');
  return Response.json({
    agent: {
      enabled: agent.enabled,
      tools: agent.tools,
      autonomy: agent.autonomy,
      requireApproval: agent.requireApproval,
      pullRequests: agent.pullRequests,
      limits: agent.limits,
    },
  });
});
