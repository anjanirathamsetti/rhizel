import { rateLimit, withAuth } from '../../../auth/guard';
import { listApplicationSources } from '../../../repositories/source-repository';
import { repoTargets, testGithubConnection } from '../../../services/github-connection';

/**
 * Tests the server's GitHub credentials and every repository listed in Sources (read access, branch,
 * and push access where agents may open pull requests). Responds 200 with `ok: false` when the test
 * ran but something failed.
 */
export const POST = withAuth('admin', async (_req, { user }) => {
  const wait = rateLimit(`github-test:${user.id}`, 10, 60_000);
  if (wait)
    return Response.json({ error: `Too many tests; try again in ${wait}s` }, { status: 429, headers: { 'retry-after': String(wait) } });
  return Response.json(await testGithubConnection(repoTargets(await listApplicationSources())));
});
