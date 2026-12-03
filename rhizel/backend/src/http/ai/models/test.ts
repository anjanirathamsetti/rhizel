import type { AiProvider, ModelTestRequest } from '@rhizel/shared/api-types';
import { rateLimit, withAuth } from '../../../auth/guard';
import { getConfig } from '../../../repositories/config-repository';
import { testModelConnection, validateModelTarget, type ModelTarget } from '../../../services/model-connection';

const FIELDS = ['provider', 'model', 'baseUrl', 'region', 'projectId'] as const;

/**
 * Tests the model connection: resolves the provider's credentials on the server and asks the model
 * for one token. Unsaved fields from the Models page may be sent in `config`; anything missing comes
 * from the saved settings. Responds 200 with `ok: false` when the test ran but the connection failed.
 */
export const POST = withAuth('admin', async (req, { user }) => {
  const wait = rateLimit(`model-test:${user.id}`, 10, 60_000);
  if (wait)
    return Response.json({ error: `Too many tests; try again in ${wait}s` }, { status: 429, headers: { 'retry-after': String(wait) } });

  const body = (await req.json().catch(() => ({}))) as ModelTestRequest | null;
  const draft = body?.config;
  if (draft !== undefined && (typeof draft !== 'object' || draft === null || Array.isArray(draft)))
    return Response.json({ error: 'config must be an object' }, { status: 400 });

  const saved = await getConfig('ai');
  const target = Object.fromEntries(FIELDS.map((k) => [k, saved[k]])) as ModelTarget;
  // a different provider starts from blank provider fields, like the Models page does
  if (draft?.provider && draft.provider !== saved.provider) Object.assign(target, { model: '', baseUrl: '', region: '', projectId: '' });
  for (const k of FIELDS) {
    const v = draft?.[k];
    if (v === undefined) continue;
    if (typeof v !== 'string') return Response.json({ error: `${k} must be a string` }, { status: 400 });
    (target as unknown as Record<string, string>)[k] = v.trim();
  }
  target.provider = target.provider as AiProvider;

  const problem = validateModelTarget(target);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  return Response.json(await testModelConnection(target));
});
