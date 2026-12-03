import { withAuth } from '../../auth/guard';
import { getDb } from '../../db/client';
import { audit } from '../../repositories/account-repository';
import { seedAiSampleData } from '../../services/ai-sample-data';

/** Populates sample application sources and RCA agent runs for testing and local exploration. */
export const POST = withAuth('admin', async (_req, { user }) => {
  const db = await getDb();
  const result = await seedAiSampleData(db, { upsertDemo: true });
  await audit(user, 'ai.sample_data.seeded', 'ai', { ...result });
  return Response.json(result);
});
