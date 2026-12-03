# Phase 5: Redis and UI performance

## Status

Planned, last phase. Back to [README](README.md).

## Goal

Make the trace pages fast under load and add Redis behind the Phase 0 seams, with before and after numbers. Redis is never the source of truth, the queue, the checkpoint store or the live fan-out.

## Scope

- Load-test the trace pages against a local test database.
- Cheap fixes first: indexes, keyset pagination, estimated counts, filter information in NOTIFY payloads, an optional read replica.
- Redis implementations of `Cache`, `Counter`, `Slots` and `Cooldown`, enabled by `REDIS_URL` (ElastiCache Redis or Valkey). They must pass the same contract suites in `test/coordination.test.ts`.
- Caching for trace lists and facets (2 to 5 seconds, single-flight), trace detail (invalidation by version key) and stats (10 to 30 seconds).
- A written before and after comparison.

## Builds on

| Phase 0 piece | Path |
|---|---|
| Interfaces and the factory to extend | `rhizel/backend/src/services/cache/index.ts` (`getCoordination()`) |
| In-process cache to keep as a first layer | `rhizel/backend/src/services/cache/memory-cache.ts` |
| Postgres implementations to match | `rhizel/backend/src/repositories/coordination-repository.ts` |
| Contract suites per seam | `rhizel/backend/test/coordination.test.ts`, `test/drivers.ts` |
| Key format, per-app versions, `cached()` single-flight and stats | `rhizel/backend/src/services/cache/index.ts` (`cacheKey`, `appVersion`, `bumpAppVersion`, `cached`, `cacheStats`) |
| Settings | `cache.namespace`, `cache.maxEntries` in `rhizel/backend/src/env.ts` |
| Live updates stay on NOTIFY | `rhizel/backend/src/http/stream.ts` |

## Done when

- Load-test numbers (p50 and p95 latency, throughput, database load) exist before and after for the trace list, trace detail and stats pages.
- The Redis implementations pass the existing contract suites unchanged.
- With `REDIS_URL` unset, behaviour is the Phase 0 default; with Redis down, the app still works (cache misses only).
- Cache keys include the permission scope for anything shown to users.

## Open questions

- What traffic level and data volume should the load test target?
- ElastiCache Redis or Valkey, and is a read replica available in production?
- Which cached endpoints may be a few seconds stale without upsetting users?
- Are Redis counters acceptable as limits if Redis restarts (counts reset)?
