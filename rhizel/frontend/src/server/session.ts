import 'server-only';
import { cache } from 'react';
import { cookies } from 'next/headers';
import { LEGACY_SESSION_COOKIE, SESSION_COOKIE, userForToken } from '@rhizel/backend/auth/session';

/** The signed-in user for server components (memoized per render). */
export const getCurrentUser = cache(async () => {
  const jar = await cookies();
  return userForToken(jar.get(SESSION_COOKIE)?.value ?? jar.get(LEGACY_SESSION_COOKIE)?.value);
});

export { hasRole } from '@rhizel/backend/auth/session';
