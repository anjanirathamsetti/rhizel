import { withAuth } from '../../auth/guard';
import { audit } from '../../repositories/account-repository';
import { createRun, listRuns, validateRun, type NewRun } from '../../repositories/agent-run-repository';

/** Agent runs, newest first by default. Filters, sort and paging come from the query string. */
export const GET = withAuth('viewer', async (req) => {
  const sp = new URL(req.url).searchParams;
  const page = await listRuns({
    agent: sp.get('agent') ?? undefined,
    status: sp.get('status') ?? undefined,
    trigger: sp.get('trigger') ?? undefined,
    application: sp.get('app') ?? undefined,
    triggeredBy: sp.get('by') ?? undefined,
    q: sp.get('q') ?? undefined,
    sort: sp.get('sort') ?? undefined,
    dir: sp.get('dir') ?? undefined,
    page: Number(sp.get('page')) || 1,
    pageSize: Number(sp.get('size')) || 25,
  });
  return Response.json(page);
});

/** Starts a manual run for the signed-in person. Automatic runs are created by the server, not this endpoint. */
export const POST = withAuth('member', async (req, { user }) => {
  const body = (await req.json().catch(() => null)) as Partial<NewRun> | null;
  if (!body) return Response.json({ error: 'invalid JSON body' }, { status: 400 });
  const input: Partial<NewRun> = { ...body, agent: body.agent ?? 'rca', trigger: 'manual', triggeredBy: { id: user.id, name: user.name } };
  const err = validateRun(input);
  if (err) return Response.json({ error: err }, { status: 400 });
  const run = await createRun(input as NewRun);
  await audit(user, 'agent.run.started', `${run.agent}:${run.subjectType}:${run.subjectId}`);
  return Response.json({ run }, { status: 201 });
});
