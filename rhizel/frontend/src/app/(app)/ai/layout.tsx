import { redirect } from 'next/navigation';
import { getCurrentUser, hasRole } from '@/server/session';

export const dynamic = 'force-dynamic';

/** AI agents, models and code access (admins only). The API routes behind it check the role again. */
export default async function AiLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();
  if (!user || !hasRole(user, 'admin')) redirect('/overview');
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}</div>;
}
