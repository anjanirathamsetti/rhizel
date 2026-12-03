import { notFound } from 'next/navigation';
import { getCurrentUser, hasRole } from '@/server/session';

export const dynamic = 'force-dynamic';

/** AI exports require the admin role, matching the /ai pages and /api/ai endpoints. */
export default async function PrintAiLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();
  if (!user || !hasRole(user, 'admin')) notFound();
  return children;
}
