import { withAuth } from '../../auth/guard';
import { hasRole } from '../../auth/session';
import { env } from '../../env';
import { listApplicationSources } from '../../repositories/source-repository';

/** Every application's projects and sources, plus whether GitHub credentials are configured on the server. */
export const GET = withAuth('viewer', async (_req, { user }) => {
  return Response.json({
    applications: await listApplicationSources(),
    canEdit: hasRole(user, 'admin'),
    githubConnected: !!(env.github.token || (env.github.appId && env.github.appPrivateKey)),
  });
});
