import { jsonBody, withServiceToken } from '../../../../auth/service-token';
import {
  deleteThread,
  getCheckpoint,
  holdsLease,
  putCheckpoint,
  validateCheckpoint,
  type StoredCheckpoint,
} from '../../../../repositories/ai-worker-repository';

type Ctx = { params: Promise<{ thread: string }> };

const lost = () => Response.json({ error: 'this worker does not hold the run' }, { status: 409 });

/** Latest checkpoint of the thread (`?ns=`), or a specific one (`?id=`), with its pending writes. 404 when none. */
export const GET = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { thread } = await params;
  if (!(await holdsLease(thread, workerId))) return lost();
  const q = new URL(req.url).searchParams;
  const checkpoint = await getCheckpoint(thread, q.get('ns') ?? '', q.get('id') ?? undefined);
  return checkpoint ? Response.json({ checkpoint }) : Response.json({ error: 'no checkpoint' }, { status: 404 });
});

/** Saves a checkpoint. */
export const PUT = withServiceToken<Ctx>(async (req, { params, workerId }) => {
  const { thread } = await params;
  const body = await jsonBody(req);
  if (!body) return Response.json({ error: 'expected a JSON object' }, { status: 400 });
  const problem = validateCheckpoint(body as Partial<StoredCheckpoint>);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  if (!(await holdsLease(thread, workerId))) return lost();
  await putCheckpoint(thread, body as unknown as StoredCheckpoint);
  return Response.json({ ok: true });
});

/** Drops every checkpoint of the thread. */
export const DELETE = withServiceToken<Ctx>(async (_req, { params, workerId }) => {
  const { thread } = await params;
  if (!(await holdsLease(thread, workerId))) return lost();
  await deleteThread(thread);
  return Response.json({ ok: true });
});
