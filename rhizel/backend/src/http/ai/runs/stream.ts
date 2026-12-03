import { withAuth } from '../../../auth/guard';
import { AGENT_RUNS_CHANNEL } from '../../../repositories/agent-run-repository';
import { notifyStream } from '../../stream';

/** Server-sent events whenever an agent run is created, changes status or records a step. */
export const GET = withAuth('viewer', (req: Request) => notifyStream(req, AGENT_RUNS_CHANNEL));
