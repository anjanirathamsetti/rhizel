import { getDb } from '../../../../db/client';
import { jsonBody, withServiceToken } from '../../../../auth/service-token';
import { AGENT_RUNS_CHANNEL, AGENTS } from '../../../../repositories/agent-run-repository';
import { claimJob } from '../../../../repositories/ai-worker-repository';

const MAX_WAIT_SECONDS = 25;

/**
 * Claims the next run for this worker. With `waitSeconds`, holds the request open (long poll) until
 * a run is queued or the wait ends: 200 `{ job }` or 204 when there is nothing to do.
 */
export const POST = withServiceToken(async (req, { workerId }) => {
  const body = await jsonBody(req);
  if (!body) return Response.json({ error: 'expected a JSON object' }, { status: 400 });
  const agents = body.agents;
  if (!Array.isArray(agents) || !agents.length || !agents.every((a) => AGENTS.includes(a)))
    return Response.json({ error: `agents must list some of: ${AGENTS.join(', ')}` }, { status: 400 });
  const wait = body.waitSeconds ?? 0;
  if (typeof wait !== 'number' || wait < 0 || wait > MAX_WAIT_SECONDS)
    return Response.json({ error: `waitSeconds must be 0–${MAX_WAIT_SECONDS}` }, { status: 400 });

  const deadline = Date.now() + wait * 1000;
  const db = await getDb();
  let wake: () => void = () => {};
  const unsubscribe = wait > 0 ? await db.listen(AGENT_RUNS_CHANNEL, () => wake()) : () => {};
  try {
    for (;;) {
      const job = await claimJob(workerId, { agents: agents as string[] });
      if (job) return Response.json({ job });
      const left = deadline - Date.now();
      if (left <= 0 || req.signal.aborted) return new Response(null, { status: 204 });
      // wake on any run change (new runs notify), or re-check every few seconds for expired leases
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 3000));
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
        req.signal.addEventListener('abort', wake, { once: true });
      });
    }
  } finally {
    unsubscribe();
  }
});
