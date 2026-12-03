import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setDbForTesting, type Db } from '../src/db/client';
import { DRIVERS } from './drivers';
import { migrate } from '../src/db/migrations';
import { pruneCoordination } from '../src/repositories/coordination-repository';
import {
  appVersion,
  bumpAppVersion,
  cached,
  cacheKey,
  cacheStats,
  postgresCooldown,
  postgresCounter,
  postgresSlots,
  resetCacheStats,
  type Cache,
  type Cooldown,
  type Counter,
  type Slots,
} from '../src/services/cache';
import { MemoryCache } from '../src/services/cache/memory-cache';

/**
 * Contract suites for the caching / coordination seams. Every implementation (today memory and
 * Postgres, later Redis) must pass the same suite, so swapping one in can't change behaviour.
 */

describe.each(DRIVERS)('$name', ({ make }) => {
  let db: Db;
  let teardown: () => Promise<void>;

  beforeAll(async () => {
    ({ db, teardown } = await make('coordination'));
    await migrate(db);
    setDbForTesting(db);
  });
  afterAll(async () => {
    setDbForTesting(undefined);
    await teardown();
  });
  beforeEach(async () => {
    setDbForTesting(db);
    await db.exec('truncate coord_counters, coord_slots, coord_cooldowns');
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function cacheContract(name: string, make: () => Cache) {
    describe(`Cache contract: ${name}`, () => {
      it('stores, returns copies, and deletes', async () => {
        const c = make();
        const value = { a: 1, list: [1, 2] };
        await c.set('k', value, 60);
        const got = await c.get<typeof value>('k');
        expect(got).toEqual(value);
        got!.list.push(3);
        expect((await c.get<typeof value>('k'))!.list).toEqual([1, 2]);
        await c.del('k');
        expect(await c.get('k')).toBeUndefined();
      });

      it('expires entries', async () => {
        const c = make();
        await c.set('k', 1, 0.05);
        expect(await c.get('k')).toBe(1);
        await sleep(80);
        expect(await c.get('k')).toBeUndefined();
      });
    });
  }

  function counterContract(name: string, make: () => Counter) {
    describe(`Counter contract: ${name}`, () => {
      it('adds within a window and starts again after it', async () => {
        const c = make();
        expect(await c.get('tokens')).toBe(0);
        expect(await c.incr('tokens', 100, 1)).toBe(100);
        expect(await c.incr('tokens', 50, 1)).toBe(150);
        expect(await c.get('tokens')).toBe(150);
        await sleep(1100);
        expect(await c.get('tokens')).toBe(0);
        expect(await c.incr('tokens', 7, 60)).toBe(7);
      });
    });
  }

  function slotsContract(name: string, make: () => Slots) {
    describe(`Slots contract: ${name}`, () => {
      it('allows up to the limit, lets holders refresh, and frees released or expired slots', async () => {
        const s = make();
        expect(await s.acquire('app', 'run-1', 2, 60)).toBe(true);
        expect(await s.acquire('app', 'run-2', 2, 1)).toBe(true);
        expect(await s.acquire('app', 'run-3', 2, 60)).toBe(false);
        expect(await s.acquire('app', 'run-1', 2, 60)).toBe(true); // refresh, not a new slot
        await s.release('app', 'run-1');
        expect(await s.acquire('app', 'run-3', 2, 60)).toBe(true);
        expect(await s.acquire('app', 'run-4', 2, 60)).toBe(false);
        await sleep(1100); // run-2's lease ends
        expect(await s.acquire('app', 'run-4', 2, 60)).toBe(true);
      });

      it('never hands out more slots than the limit under concurrent requests', async () => {
        const s = make();
        const results = await Promise.all(Array.from({ length: 10 }, (_, i) => s.acquire('busy', `r${i}`, 3, 60)));
        expect(results.filter(Boolean)).toHaveLength(3);
      });
    });
  }

  function cooldownContract(name: string, make: () => Cooldown) {
    describe(`Cooldown contract: ${name}`, () => {
      it('has one winner per window', async () => {
        const c = make();
        const results = await Promise.all(Array.from({ length: 5 }, () => c.tryAcquire('fp-1', 1)));
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await c.tryAcquire('fp-2', 1)).toBe(true);
        await sleep(1100);
        expect(await c.tryAcquire('fp-1', 1)).toBe(true);
      });
    });
  }

  cacheContract('memory', () => new MemoryCache());
  counterContract('postgres', () => postgresCounter);
  slotsContract('postgres', () => postgresSlots);
  cooldownContract('postgres', () => postgresCooldown);

  describe('memory cache', () => {
    it('evicts the least recently used entries past its size', async () => {
      const c = new MemoryCache(2);
      await c.set('a', 1, 60);
      await c.set('b', 2, 60);
      await c.get('a'); // a is now the most recent
      await c.set('c', 3, 60);
      expect(await c.get('b')).toBeUndefined();
      expect(await c.get('a')).toBe(1);
      expect(c.size).toBe(2);
    });
  });

  describe('read-through cache', () => {
    it('loads once for concurrent misses, then serves hits, and counts both', async () => {
      resetCacheStats();
      const c = new MemoryCache();
      let loads = 0;
      const loader = async () => {
        loads++;
        await sleep(20);
        return { finding: 'null price' };
      };
      const results = await Promise.all([1, 2, 3].map(() => cached('k', 60, loader, c)));
      expect(results.every((r) => r.finding === 'null price')).toBe(true);
      expect(loads).toBe(1);
      await cached('k', 60, loader, c);
      expect(loads).toBe(1);
      expect(cacheStats()).toMatchObject({ hits: 1, misses: 3, loads: 1 });
    });

    it("doesn't cache failures or undefined", async () => {
      const c = new MemoryCache();
      await expect(cached('k', 60, async () => Promise.reject(new Error('boom')), c)).rejects.toThrow('boom');
      expect(await cached('k', 60, async () => undefined, c)).toBeUndefined();
      expect(await cached('k', 60, async () => 2, c)).toBe(2);
    });
  });

  describe('cache keys', () => {
    it('separate apps, kinds and permission scopes', () => {
      const k = cacheKey('traces', { page: 1 }, { app: 'orders-api', scope: 'viewer' });
      expect(k).toMatch(/^rhizel:default:orders-api:traces:[\w-]{22}$/);
      expect(cacheKey('traces', { page: 1 }, { app: 'orders-api', scope: 'admin' })).not.toBe(k);
      expect(cacheKey('traces', { page: 2 }, { app: 'orders-api', scope: 'viewer' })).not.toBe(k);
      expect(cacheKey('facets', { page: 1 }, { app: 'orders-api', scope: 'viewer' })).not.toBe(k);
      expect(cacheKey('traces', { page: 1 }, { app: 'orders-api', scope: 'viewer' })).toBe(k);
    });

    it('bumps per-app versions to invalidate', async () => {
      const c = new MemoryCache();
      expect(await appVersion(c, 'orders-api')).toBe(0);
      expect(await bumpAppVersion(c, 'orders-api')).toBe(1);
      expect(await appVersion(c, 'orders-api')).toBe(1);
      expect(await appVersion(c, 'cart-api')).toBe(0);
    });
  });

  it('prunes expired coordination rows', async () => {
    await postgresCounter.incr('old', 1, 0.01);
    await postgresCooldown.tryAcquire('old', 0.01);
    await sleep(30);
    await pruneCoordination();
    expect((await db.query('select * from coord_counters')).length).toBe(0);
    expect((await db.query('select * from coord_cooldowns')).length).toBe(0);
  });
});
