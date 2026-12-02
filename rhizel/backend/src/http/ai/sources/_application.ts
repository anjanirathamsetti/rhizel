import type { ApplicationSources } from '@rhizel/shared/api-types';
import { withAuth } from '../../../auth/guard';
import { audit } from '../../../repositories/account-repository';
import { deleteApplicationSources, saveApplicationSources, validateApplicationSources } from '../../../repositories/source-repository';

type Ctx = { params: Promise<{ application: string }> };

/** Replaces one application's projects and sources. */
export const PUT = withAuth<Ctx>('admin', async (req, { params, user }) => {
  const application = decodeURIComponent((await params).application);
  const body = (await req.json().catch(() => null)) as { projects?: unknown } | null;
  if (!body) return Response.json({ error: 'invalid JSON body' }, { status: 400 });
  if (JSON.stringify(body).length > 262_144) return Response.json({ error: 'too large' }, { status: 413 });
  const entry = { application, projects: body.projects };
  const err = validateApplicationSources(entry);
  if (err) return Response.json({ error: err }, { status: 400 });
  const saved = await saveApplicationSources(entry as ApplicationSources);
  await audit(user, 'sources.updated', application);
  return Response.json(saved);
});

/** Removes everything stored for one application. */
export const DELETE = withAuth<Ctx>('admin', async (_req, { params, user }) => {
  const application = decodeURIComponent((await params).application);
  const removed = await deleteApplicationSources(application);
  if (removed) await audit(user, 'sources.removed', application);
  return removed ? new Response(null, { status: 204 }) : Response.json({ error: 'not found' }, { status: 404 });
});
