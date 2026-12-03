import 'server-only';
import { createHash } from 'node:crypto';
import { env } from '../../env';
import { cooldownTryAcquire, counterGet, counterIncr, slotAcquire, slotRelease } from '../../repositories/coordination-repository';
import { MemoryCache } from './memory-cache';

/**
 * Caching and coordination seams. Everything that will eventually use Redis goes through these
 * interfaces, so adding Redis later is one new implementation plus a switch in `getCoordination()`;
 * callers don't change. Today: an in-process cache, and Postgres for counters, slots and cooldowns
 * (these must agree across replicas, so they can't live in process memory).
 */

export interface Cache {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
}

/** Windowed counters, e.g. tokens used by an app today. */
export interface Counter {
  incr(key: string, by: number, ttlSeconds: number): Promise<number>;
  get(key: string): Promise<number>;
}

/** At most `limit` concurrent holders per key, each with a lease, e.g. runs per app. */
export interface Slots {
  acquire(key: string, holder: string, limit: number, leaseSeconds: number): Promise<boolean>;
  release(key: string, holder: string): Promise<void>;
}

/** One winner per window, e.g. one investigation per error fingerprint during an error storm. */
export interface Cooldown {
  tryAcquire(key: string, ttlSeconds: number): Promise<boolean>;
}

export interface Coordination {
  readonly kind: string;
  cache: Cache;
  counter: Counter;
  slots: Slots;
  cooldown: Cooldown;
}

export const postgresCounter: Counter = { incr: counterIncr, get: counterGet };
export const postgresSlots: Slots = { acquire: slotAcquire, release: slotRelease };
export const postgresCooldown: Cooldown = { tryAcquire: cooldownTryAcquire };

const g = globalThis as unknown as { __rhizelCoordination?: Coordination };

/**
 * The process-wide implementations. A Redis-backed set (enabled by a `REDIS_URL` setting) is
 * planned for the last phase and slots in here; nothing else changes when it does.
 */
export function getCoordination(): Coordination {
  g.__rhizelCoordination ??= {
    kind: 'memory+postgres',
    cache: new MemoryCache(env.cache.maxEntries),
    counter: postgresCounter,
    slots: postgresSlots,
    cooldown: postgresCooldown,
  };
  return g.__rhizelCoordination;
}

/** Test hook. */
export function setCoordinationForTesting(c: Coordination | undefined): void {
  g.__rhizelCoordination = c;
}

/* ---------------------------------------- keys ---------------------------------------- */

export type CacheKind =
  'finding' | 'evidence' | 'schema' | 'traces' | 'facets' | 'trace' | 'stats' | 'version' | 'budget' | 'slots' | 'cooldown';

/**
 * `rhizel:{namespace}:{app}:{kind}:{hash}`. The namespace separates environments sharing one Redis;
 * `scope` is the caller's permission scope and must be set for anything shown to users, so results
 * are never shared between people who may see different data.
 */
export function cacheKey(kind: CacheKind, parts: unknown, opts: { app?: string; scope?: string } = {}): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([opts.scope ?? '', parts]))
    .digest('base64url')
    .slice(0, 22);
  return `rhizel:${env.cache.namespace}:${opts.app ?? '-'}:${kind}:${hash}`;
}

/** Per-app version number: part of cache keys, bumped to invalidate everything cached for that app. */
export async function appVersion(cache: Cache, app: string): Promise<number> {
  return (await cache.get<number>(`rhizel:${env.cache.namespace}:${app}:version`)) ?? 0;
}

export async function bumpAppVersion(cache: Cache, app: string): Promise<number> {
  const next = (await appVersion(cache, app)) + 1;
  await cache.set(`rhizel:${env.cache.namespace}:${app}:version`, next, 7 * 24 * 3600);
  return next;
}

/* ------------------------------------ read-through ------------------------------------ */

export interface CacheStats {
  hits: number;
  misses: number;
  loads: number;
  loadErrors: number;
  loadMs: number;
}

const stats: CacheStats = { hits: 0, misses: 0, loads: 0, loadErrors: 0, loadMs: 0 };
const inflight = new Map<string, Promise<unknown>>();

export const cacheStats = (): CacheStats => ({ ...stats });
export const resetCacheStats = () => Object.assign(stats, { hits: 0, misses: 0, loads: 0, loadErrors: 0, loadMs: 0 });

/**
 * Returns the cached value or loads it, storing the result for `ttlSeconds`. Concurrent misses for
 * the same key in this process share one load. `undefined` results are not cached.
 */
export async function cached<T>(key: string, ttlSeconds: number, loader: () => Promise<T>, cache = getCoordination().cache): Promise<T> {
  const hit = await cache.get<T>(key);
  if (hit !== undefined) {
    stats.hits++;
    return hit;
  }
  stats.misses++;
  const pending = inflight.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const started = performance.now();
  const p = (async () => {
    try {
      stats.loads++;
      const value = await loader();
      if (value !== undefined) await cache.set(key, value, ttlSeconds);
      return value;
    } catch (e) {
      stats.loadErrors++;
      throw e;
    } finally {
      stats.loadMs += performance.now() - started;
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}
