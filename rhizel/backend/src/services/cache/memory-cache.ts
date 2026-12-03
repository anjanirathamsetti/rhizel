import 'server-only';
import type { Cache } from './index';

/**
 * In-process cache with expiry and least-recently-used eviction. Each replica has its own copy, so
 * it only holds data that may be a few seconds stale or that can be rebuilt (Postgres stays the source).
 * Values are stored as JSON, so callers get copies and the behaviour matches a networked cache.
 */
export class MemoryCache implements Cache {
  private readonly entries = new Map<string, { json: string; expiresAt: number }>();

  constructor(private readonly maxEntries = 5000) {}

  async get<T>(key: string): Promise<T | undefined> {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // refresh recency: Map keeps insertion order, so re-inserting moves the key to the end
    this.entries.delete(key);
    this.entries.set(key, e);
    return JSON.parse(e.json) as T;
  }

  async set<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    this.entries.delete(key);
    this.entries.set(key, { json: JSON.stringify(value), expiresAt: Date.now() + ttlSeconds * 1000 });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
  }

  async del(key: string): Promise<void> {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }
}
