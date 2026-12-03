import { withServiceToken } from '../../../auth/service-token';
import { findFinding, validateFindingKey, type FindingKey } from '../../../repositories/ai-evidence-repository';

/**
 * Looks up a live finding for exactly this error, commit and agent version
 * (`?agent&application&fingerprint&commitSha&graphVersion&promptVersion`). 404 when there is none.
 */
export const GET = withServiceToken(async (req) => {
  const sp = new URL(req.url).searchParams;
  const key = {
    agent: sp.get('agent') ?? undefined,
    application: sp.get('application') ?? undefined,
    fingerprint: sp.get('fingerprint') ?? undefined,
    commitSha: sp.get('commitSha') ?? '',
    graphVersion: sp.get('graphVersion') ?? undefined,
    promptVersion: sp.get('promptVersion') ?? undefined,
  };
  const problem = validateFindingKey(key);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  const finding = await findFinding(key as FindingKey);
  return finding ? Response.json({ finding }) : Response.json({ error: 'no finding' }, { status: 404 });
});
