import 'server-only';
import { getDb } from '../db/client';

/**
 * Postgres implementations of the Counter, Slots and Cooldown seams (`services/cache`). They keep
 * limits correct across replicas without extra infrastructure; a Redis implementation can replace
 * them later behind the same interfaces. Expired rows are ignored on read and pruned by maintenance.
 */

/** Adds `by` to the counter and returns the new value. The window starts on the first increment. */
export async function counterIncr(key: string, by: number, ttlSeconds: number): Promise<number> {
  const db = await getDb();
  const [row] = await db.query<{ value: string | number }>(
    `insert into coord_counters (key, value, expires_at) values ($1, $2, now() + make_interval(secs => $3))
     on conflict (key) do update set
       value      = case when coord_counters.expires_at <= now() then excluded.value else coord_counters.value + excluded.value end,
       expires_at = case when coord_counters.expires_at <= now() then excluded.expires_at else coord_counters.expires_at end
     returning value`,
    [key, by, ttlSeconds],
  );
  return Number(row.value);
}

export async function counterGet(key: string): Promise<number> {
  const db = await getDb();
  const [row] = await db.query<{ value: string | number }>('select value from coord_counters where key = $1 and expires_at > now()', [key]);
  return row ? Number(row.value) : 0;
}

/**
 * Takes one of `limit` slots for `holder` (or refreshes the one it holds). Serialised per key with a
 * transaction-scoped advisory lock, so two replicas can't both take the last slot.
 */
export async function slotAcquire(key: string, holder: string, limit: number, leaseSeconds: number): Promise<boolean> {
  const db = await getDb();
  return db.transaction(async (tx) => {
    await tx.query('select pg_advisory_xact_lock(hashtext($1))', [`coord_slots:${key}`]);
    await tx.query('delete from coord_slots where key = $1 and lease_until <= now()', [key]);
    const held = await tx.query('select 1 from coord_slots where key = $1 and holder = $2', [key, holder]);
    if (!held.length) {
      const [{ n }] = await tx.query<{ n: string | number }>('select count(*) as n from coord_slots where key = $1', [key]);
      if (Number(n) >= limit) return false;
    }
    await tx.query(
      `insert into coord_slots (key, holder, lease_until) values ($1, $2, now() + make_interval(secs => $3))
       on conflict (key, holder) do update set lease_until = excluded.lease_until`,
      [key, holder, leaseSeconds],
    );
    return true;
  });
}

export async function slotRelease(key: string, holder: string): Promise<void> {
  const db = await getDb();
  await db.query('delete from coord_slots where key = $1 and holder = $2', [key, holder]);
}

/** True for the first caller in each window; later callers get false until the cooldown expires. */
export async function cooldownTryAcquire(key: string, ttlSeconds: number): Promise<boolean> {
  const db = await getDb();
  const rows = await db.query(
    `insert into coord_cooldowns (key, expires_at) values ($1, now() + make_interval(secs => $2))
     on conflict (key) do update set expires_at = excluded.expires_at where coord_cooldowns.expires_at <= now()
     returning key`,
    [key, ttlSeconds],
  );
  return rows.length > 0;
}

export async function pruneCoordination(): Promise<void> {
  const db = await getDb();
  await db.query('delete from coord_counters where expires_at <= now()');
  await db.query('delete from coord_slots where lease_until <= now()');
  await db.query('delete from coord_cooldowns where expires_at <= now()');
}
