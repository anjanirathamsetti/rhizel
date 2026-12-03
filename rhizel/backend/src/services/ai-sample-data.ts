import 'server-only';
import type { ApplicationSources } from '@rhizel/shared/api-types';
import type { Db } from '../db/client';
import {
  hasMetaFlag,
  hasNonDemoRuns,
  insertSeedRuns,
  insertSeedSources,
  readSeedContext,
  setMetaFlag,
  type SeedContext,
  type SeedRunInput,
} from '../repositories/ai-seed-repository';

const DEMO_META_KEY = 'ai_demo_seeded_v3';

export interface AiSeedResult {
  applicationsAdded: number;
  runsAdded: number;
}

const FALLBACK_TRACE_IDS = [
  'fa7ca41c7c26715bf87fe6c0542aa65e',
  '8b2904e1c4a047d9931f5c6e0a12b84d',
  '3d9e710ab5424f8c9a1208e77f3c61b0',
  'c41802f96e3b41d58c70e2194ab65f32',
  '71a0e58dc9234b6fb0471e93c28d54a9',
  'e052b94af18c43e7a6d3091bc84f27e1',
  '59c3d8120e744a9285b61f04d39ea7c8',
  '1f64a90ce83547219d2b7043e518cf64',
];

function buildSampleSources(ctx: SeedContext): ApplicationSources[] {
  const base: ApplicationSources[] = [
    {
      application: 'orders-api',
      projects: [
        {
          id: 'demo-proj-orders-svc',
          name: 'storefront',
          type: 'backend',
          sources: [
            {
              id: 'demo-src-orders-repo',
              kind: 'repository',
              repo: 'acme-corp/storefront',
              branch: 'main',
              paths: ['services/orders-api', 'packages/domain-pricing'],
              allowPullRequests: true,
            },
            {
              id: 'demo-src-orders-runbook',
              kind: 'runbook',
              title: 'Orders DB connection pool & checkout runbook',
              url: 'https://docs.internal.acme.example/runbooks/orders-db-pool',
            },
          ],
        },
      ],
    },
    {
      application: 'payments-api',
      projects: [
        {
          id: 'demo-proj-payments-svc',
          name: 'payments',
          type: 'backend',
          sources: [
            {
              id: 'demo-src-payments-repo',
              kind: 'repository',
              repo: 'acme-corp/payments-platform',
              branch: 'main',
              paths: ['apps/payments-api'],
              allowPullRequests: true,
            },
            {
              id: 'demo-src-stripe-api',
              kind: 'api',
              name: 'Stripe Payments API',
              baseUrl: 'https://api.stripe.com/v1',
              docsUrl: 'https://docs.stripe.com/api/payment_intents',
            },
            {
              id: 'demo-src-payments-runbook',
              kind: 'runbook',
              title: 'Payment gateway failover & idempotency guide',
              url: 'https://docs.internal.acme.example/runbooks/payments-failover',
            },
          ],
        },
        {
          id: 'demo-proj-payments-worker',
          name: 'settlement-worker',
          type: 'worker',
          sources: [
            {
              id: 'demo-src-settlement-repo',
              kind: 'repository',
              repo: 'acme-corp/payments-platform',
              branch: 'main',
              paths: ['apps/settlement-worker'],
              allowPullRequests: false,
            },
          ],
        },
      ],
    },
    {
      application: 'catalog-api',
      projects: [
        {
          id: 'demo-proj-catalog-svc',
          name: 'storefront',
          type: 'backend',
          sources: [
            {
              id: 'demo-src-catalog-repo',
              kind: 'repository',
              repo: 'acme-corp/storefront',
              branch: 'main',
              paths: ['services/catalog-api'],
              allowPullRequests: true,
            },
          ],
        },
      ],
    },
    {
      application: 'web-gateway',
      projects: [
        {
          id: 'demo-proj-gateway',
          name: 'storefront-web',
          type: 'frontend',
          sources: [
            {
              id: 'demo-src-gateway-repo',
              kind: 'repository',
              repo: 'acme-corp/storefront',
              branch: 'main',
              paths: ['apps/web-gateway'],
              allowPullRequests: false,
            },
          ],
        },
      ],
    },
    {
      application: 'shipping-api',
      projects: [
        {
          id: 'demo-proj-shipping-svc',
          name: 'logistics',
          type: 'backend',
          sources: [
            {
              id: 'demo-src-shipping-repo',
              kind: 'repository',
              repo: 'acme-corp/logistics',
              branch: 'main',
              paths: ['services/shipping-api'],
              allowPullRequests: true,
            },
            {
              id: 'demo-src-ups-api',
              kind: 'api',
              name: 'UPS Rating & Tracking API',
              baseUrl: 'https://onlinetools.ups.com/api',
              docsUrl: 'https://developer.ups.com/api/reference',
            },
          ],
        },
      ],
    },
  ];

  const known = new Set(base.map((b) => b.application));
  for (const { application, project } of ctx.apps.slice(0, 6)) {
    if (known.has(application) || ctx.configuredApps.has(application)) continue;
    known.add(application);
    const slug = application.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
    base.push({
      application,
      projects: [
        {
          id: `demo-proj-${slug}`,
          name: project || application,
          type: slug.includes('worker') ? 'worker' : slug.includes('web') ? 'frontend' : 'backend',
          sources: [
            {
              id: `demo-src-${slug}`,
              kind: 'repository',
              repo: `acme-corp/${slug}`,
              branch: 'main',
              paths: [],
              allowPullRequests: true,
            },
          ],
        },
      ],
    });
  }

  return base;
}

function buildSampleRuns(ctx: SeedContext, now = Date.now()): SeedRunInput[] {
  const operator = ctx.userSample ?? { name: 'Dana Ops' };
  const traceAt = (idx: number) => ctx.traces[idx]?.id ?? FALLBACK_TRACE_IDS[idx]!;
  const min = (m: number) => now - m * 60_000;

  const tr1 = traceAt(0);
  const tr2 = traceAt(1);
  const tr3 = traceAt(2);
  const tr4 = traceAt(3);
  const tr5 = traceAt(4);
  const tr6 = traceAt(5);
  const tr7 = traceAt(6);
  const tr8 = traceAt(7);

  return [
    {
      id: 'demo-rca-run-1',
      agent: 'rca',
      trigger: 'manual',
      triggeredBy: operator,
      application: 'orders-api',
      traceId: tr1,
      subjectType: 'error-group',
      subjectId: 'eg-orders-discount-null',
      subjectLabel: "TypeError: Cannot read properties of null (reading 'cents') in PriceMapper.toDto",
      status: 'succeeded',
      outcome: 'pr-opened',
      confidence: 0.94,
      prUrl: 'https://github.com/acme-corp/storefront/pull/418',
      summary: [
        '### Root cause',
        '`PriceMapper.toDto` (`services/orders-api/src/pricing/price-mapper.ts:28`) dereferences `quote.discount.cents` without guarding for `null` when a guest checkout submits a cart without a promo code.',
        '',
        '### How it got there',
        '1. `OrdersController.quote` accepted `{ cartId: "crt_9012", promoCode: null }` and called `PricingService.calculate`.',
        '2. Commit `a91f3c2` changed `PricingService` to return `discount: null` instead of a zero-valued `Money` object for unauthenticated quotes.',
        '3. `PriceMapper.toDto` read `quote.discount.cents` directly and threw `TypeError` across 184 requests in the last 4 hours.',
        '',
        '### Suggested fix',
        '```diff',
        '// services/orders-api/src/pricing/price-mapper.ts',
        ' export function toDto(quote: Quote): QuoteDto {',
        '+  const discountCents = quote.discount?.cents ?? 0;',
        '   return {',
        '     subtotalCents: quote.subtotalCents,',
        '-    discountCents: quote.discount.cents,',
        '-    totalCents: quote.subtotalCents - quote.discount.cents,',
        '+    discountCents,',
        '+    totalCents: quote.subtotalCents - discountCents,',
        '   };',
        ' }',
        '```',
        '',
        '### Verification',
        'Ran `price-mapper.test.ts` (6 passing tests, including a new guest-quote regression case) and opened draft PR #418.',
      ].join('\n'),
      createdAt: min(14),
      startedAt: min(14) + 1_200,
      finishedAt: min(14) + 19_600,
      steps: [
        {
          tool: 'get_error_group',
          input: { id: 'eg-orders-discount-null', window: '24h' },
          output: JSON.stringify({
            occurrences: 184,
            affectedUsers: 67,
            route: 'POST /orders/quote',
            originSpan: 'PriceMapper.toDto',
            sampleTraceId: tr1,
          }),
          durationMs: 62,
          at: min(14) + 1_900,
        },
        {
          tool: 'get_trace',
          input: { traceId: tr1 },
          output: JSON.stringify({
            route: 'POST /orders/quote',
            statusCode: 500,
            failingSpan: {
              name: 'PriceMapper.toDto',
              args: [{ subtotalCents: 4800, discount: null, currency: 'USD' }],
              error: { name: 'TypeError', message: "Cannot read properties of null (reading 'cents')" },
            },
          }),
          durationMs: 118,
          at: min(14) + 3_400,
        },
        {
          tool: 'read_file',
          input: { repo: 'acme-corp/storefront', path: 'services/orders-api/src/pricing/price-mapper.ts', startLine: 20, endLine: 36 },
          output:
            '24 | export function toDto(quote: Quote): QuoteDto {\n25 |   return {\n26 |     subtotalCents: quote.subtotalCents,\n27 |     discountCents: quote.discount.cents,\n28 |     totalCents: quote.subtotalCents - quote.discount.cents,\n29 |   };\n30 | }',
          durationMs: 245,
          at: min(14) + 6_100,
        },
        {
          tool: 'blame',
          input: { repo: 'acme-corp/storefront', path: 'services/orders-api/src/pricing/price-mapper.ts', line: 27 },
          output: JSON.stringify({
            commit: 'a91f3c2d',
            author: 'M. Silva',
            pr: 412,
            title: 'Allow nullable discount on unauthenticated quotes',
          }),
          durationMs: 310,
          at: min(14) + 8_900,
        },
        {
          tool: 'run_tests',
          input: { repo: 'acme-corp/storefront', command: 'npm test -w services/orders-api -- price-mapper.test.ts' },
          output: 'PASS services/orders-api/test/price-mapper.test.ts (6 tests, 0 failed) in 1.42s',
          durationMs: 4_820,
          at: min(14) + 15_200,
        },
        {
          tool: 'open_pull_request',
          input: {
            repo: 'acme-corp/storefront',
            branch: 'rhizel/fix-null-quote-discount',
            title: 'fix(orders-api): handle null discount in PriceMapper.toDto',
            draft: true,
          },
          output: JSON.stringify({ number: 418, url: 'https://github.com/acme-corp/storefront/pull/418', draft: true }),
          durationMs: 940,
          at: min(14) + 19_100,
        },
      ],
    },
    {
      id: 'demo-rca-run-2',
      agent: 'rca',
      trigger: 'manual',
      triggeredBy: { name: 'Leo Kim' },
      application: 'orders-api',
      traceId: tr2,
      subjectType: 'trace',
      subjectId: tr2,
      subjectLabel: 'PoolExhaustedError: Timeout acquiring client from pg pool after 5000ms in OrderRepository.save',
      status: 'running',
      createdAt: min(2),
      startedAt: min(2) + 800,
      steps: [
        {
          tool: 'get_trace',
          input: { traceId: tr2 },
          output: JSON.stringify({ route: 'POST /api/checkout', statusCode: 503, durationMs: 5_142, failingSpan: 'OrderRepository.save' }),
          durationMs: 95,
          at: min(2) + 2_100,
        },
        {
          tool: 'read_file',
          input: { repo: 'acme-corp/storefront', path: 'services/orders-api/src/db/transaction-retry.ts', startLine: 1, endLine: 52 },
          output:
            '14 | export async function withRetry<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {\n15 |   const client = await pool.connect();\n16 |   await client.query("BEGIN");\n17 |   return fn(client); // client.release() skipped when fn rejects before catch',
          durationMs: 220,
          at: min(2) + 5_400,
        },
      ],
    },
    {
      id: 'demo-rca-run-3',
      agent: 'rca',
      trigger: 'slo-breach',
      application: ctx.sloSample?.application ?? 'catalog-api',
      traceId: tr3,
      subjectType: 'slo',
      subjectId: ctx.sloSample?.id ?? 'slo-catalog-search-p95',
      subjectLabel: ctx.sloSample?.label ?? 'Product search latency (p95 < 250ms on GET /api/search)',
      status: 'queued',
      createdAt: min(1),
      steps: [],
    },
    {
      id: 'demo-rca-run-4',
      agent: 'rca',
      trigger: 'new-error-group',
      application: 'payments-api',
      traceId: tr4,
      subjectType: 'error-group',
      subjectId: 'eg-stripe-idempotency-mismatch',
      subjectLabel:
        'StripeIdempotencyError: Keys for idempotent requests can only be used with the same parameters in ChargeService.capture',
      status: 'succeeded',
      outcome: 'fix-suggested',
      confidence: 0.88,
      summary: [
        '### Root cause',
        '`ChargeService.capture` builds the Stripe idempotency key solely from `orderId` (`charge:${orderId}`). When a shopper switches shipping tiers and retries checkout, `amountCents` changes while the idempotency key remains identical, causing Stripe to reject the request with HTTP 400.',
        '',
        '### Suggested fix',
        '```diff',
        '// apps/payments-api/src/stripe/idempotency.ts',
        '-export function buildIdempotencyKey(orderId: string): string {',
        '-  return `charge:${orderId}`;',
        '+export function buildIdempotencyKey(orderId: string, amountCents: number, currency: string): string {',
        '+  return `charge:${orderId}:${amountCents}:${currency.toLowerCase()}`;',
        ' }',
        '```',
      ].join('\n'),
      createdAt: min(55),
      startedAt: min(55) + 900,
      finishedAt: min(55) + 15_400,
      steps: [
        {
          tool: 'get_error_group',
          input: { id: 'eg-stripe-idempotency-mismatch', window: '6h' },
          output: JSON.stringify({
            occurrences: 31,
            affectedUsers: 28,
            status: 400,
            originSpan: 'ChargeService.capture',
            sampleTraceId: tr4,
          }),
          durationMs: 54,
          at: min(55) + 1_800,
        },
        {
          tool: 'get_trace',
          input: { traceId: tr4 },
          output: JSON.stringify({
            firstAttempt: { orderId: 'ord_991a', amountCents: 6200, idempotencyKey: 'charge:ord_991a' },
            retryAttempt: { orderId: 'ord_991a', amountCents: 7499, idempotencyKey: 'charge:ord_991a' },
          }),
          durationMs: 142,
          at: min(55) + 4_300,
        },
        {
          tool: 'read_file',
          input: { repo: 'acme-corp/payments-platform', path: 'apps/payments-api/src/stripe/idempotency.ts', startLine: 10, endLine: 30 },
          output: '17 | export function buildIdempotencyKey(orderId: string): string {\n18 |   return `charge:${orderId}`;\n19 | }',
          durationMs: 198,
          at: min(55) + 7_900,
        },
        {
          tool: 'search_code',
          input: { repo: 'acme-corp/payments-platform', query: 'buildIdempotencyKey' },
          output: JSON.stringify({
            matches: ['apps/payments-api/src/stripe/idempotency.ts:17', 'apps/payments-api/src/services/charge-service.ts:64'],
          }),
          durationMs: 285,
          at: min(55) + 11_400,
        },
      ],
    },
    {
      id: 'demo-rca-run-5',
      agent: 'rca',
      trigger: 'incident',
      application: 'orders-api',
      traceId: tr5,
      subjectType: 'incident',
      subjectId: ctx.incidentSample?.sysId ?? 'inc-demo-10002',
      subjectLabel: ctx.incidentSample?.label ?? 'INC0010002 · Elevated 502s on POST /api/checkout during flash sale',
      status: 'succeeded',
      outcome: 'root-cause',
      confidence: 0.91,
      summary: [
        '### Root cause',
        '`InventoryClient.reserveStock` waits up to `15s` without a circuit breaker. During the `job stock-sync` batch lock on `stock_reservations`, `orders-api` HTTP workers saturated and tripped the gateway `10s` deadline.',
        '',
        '### Evidence',
        '- 74 failing checkout traces spent `>9.8s` inside `POST inventory.ops.internal/reservations`.',
        '- Commit `44d09b1` in `acme-corp/logistics` consolidated `stock-sync` into a single transaction holding a table-wide lock.',
        '- Added work notes to the incident and flagged `stock-sync` for chunked batching.',
      ].join('\n'),
      createdAt: min(195),
      startedAt: min(195) + 1_100,
      finishedAt: min(195) + 16_800,
      steps: [
        {
          tool: 'search_traces',
          input: { route: 'POST /api/checkout', minDurationMs: 9000, limit: 8 },
          output: JSON.stringify({
            count: 74,
            sampleTraceId: tr5,
            bottleneckSpan: 'POST inventory.ops.internal/reservations',
            p95Ms: 10_012,
          }),
          durationMs: 109,
          at: min(195) + 2_600,
        },
        {
          tool: 'list_commits',
          input: { repo: 'acme-corp/logistics', path: 'services/inventory-api', sinceHours: 24 },
          output: JSON.stringify([{ sha: '44d09b1', author: 'R. Cohen', message: 'Batch stock-sync updates into single table lock' }]),
          durationMs: 264,
          at: min(195) + 7_200,
        },
        {
          tool: 'comment_incident',
          input: {
            sysId: ctx.incidentSample?.sysId ?? 'inc-demo-10002',
            note: 'RCA agent: checkout 502s traced to table lock in inventory-api stock-sync job (commit 44d09b1).',
          },
          output: JSON.stringify({ recorded: true }),
          durationMs: 175,
          at: min(195) + 15_900,
        },
      ],
    },
    {
      id: 'demo-rca-run-6',
      agent: 'rca',
      trigger: 'regression',
      application: 'catalog-api',
      traceId: tr6,
      subjectType: 'trace',
      subjectId: tr6,
      subjectLabel: 'N+1 SQL regression on GET /api/search in ProductSearchService.enrichStock',
      status: 'succeeded',
      outcome: 'pr-opened',
      confidence: 0.86,
      prUrl: 'https://github.com/acme-corp/storefront/pull/415',
      summary: [
        '### Root cause',
        '`ProductSearchService.enrichStock` executes `SELECT available FROM stock WHERE sku = $1` inside a per-hit loop (50 queries per search request, adding `194.8ms` of database self-time).',
        '',
        '### Suggested fix',
        '```diff',
        '// services/catalog-api/src/search/product-search.ts',
        '-for (const item of hits) {',
        '-  item.stock = await this.stockRepo.findBySku(item.sku);',
        '-}',
        '+const stockBySku = await this.stockRepo.findManyBySkus(hits.map((h) => h.sku));',
        '+for (const item of hits) item.stock = stockBySku.get(item.sku) ?? 0;',
        '```',
        '',
        '### Verification',
        'Verified all 11 tests in `product-search.test.ts` pass and opened draft PR #415.',
      ].join('\n'),
      createdAt: min(420),
      startedAt: min(420) + 700,
      finishedAt: min(420) + 22_300,
      steps: [
        {
          tool: 'get_trace',
          input: { traceId: tr6 },
          output: JSON.stringify({
            durationMs: 312.4,
            collapsedLoop: { span: 'SQL.query', count: 50, totalDurationMs: 194.8 },
          }),
          durationMs: 88,
          at: min(420) + 2_200,
        },
        {
          tool: 'read_file',
          input: { repo: 'acme-corp/storefront', path: 'services/catalog-api/src/search/product-search.ts', startLine: 44, endLine: 68 },
          output: '51 | for (const item of hits) {\n52 |   item.stock = await this.stockRepo.findBySku(item.sku);\n53 | }',
          durationMs: 210,
          at: min(420) + 6_500,
        },
        {
          tool: 'run_tests',
          input: { repo: 'acme-corp/storefront', command: 'npm test -w services/catalog-api' },
          output: 'PASS services/catalog-api/test/product-search.test.ts (11 tests) in 1.18s',
          durationMs: 4_110,
          at: min(420) + 17_400,
        },
        {
          tool: 'open_pull_request',
          input: {
            repo: 'acme-corp/storefront',
            branch: 'rhizel/batch-search-stock-query',
            title: 'perf(catalog-api): batch SKU stock lookup in search enrichment',
            draft: true,
          },
          output: JSON.stringify({ number: 415, url: 'https://github.com/acme-corp/storefront/pull/415', draft: true }),
          durationMs: 870,
          at: min(420) + 21_900,
        },
      ],
    },
    {
      id: 'demo-rca-run-7',
      agent: 'rca',
      trigger: 'new-error-group',
      application: 'shipping-api',
      traceId: tr7,
      subjectType: 'error-group',
      subjectId: 'eg-ups-rate-xml',
      subjectLabel: 'SyntaxError: Unexpected token < in JSON at position 0 in UpsClient.fetchRates',
      status: 'failed',
      error: 'GitHub secondary rate limit reached while reading acme-corp/logistics (HTTP 403)',
      createdAt: min(910),
      startedAt: min(910) + 600,
      finishedAt: min(910) + 9_400,
      steps: [
        {
          tool: 'get_error_group',
          input: { id: 'eg-ups-rate-xml', window: '24h' },
          output: JSON.stringify({ occurrences: 12, originSpan: 'UpsClient.fetchRates', sampleTraceId: tr7 }),
          durationMs: 61,
          at: min(910) + 1_700,
        },
        {
          tool: 'read_file',
          input: { repo: 'acme-corp/logistics', path: 'services/shipping-api/src/carriers/ups-client.ts' },
          output: 'Error: HTTP 403 API rate limit exceeded',
          durationMs: 402,
          at: min(910) + 9_100,
        },
      ],
    },
    {
      id: 'demo-rca-run-8',
      agent: 'rca',
      trigger: 'manual',
      triggeredBy: { name: 'Priya Patel' },
      application: 'web-gateway',
      traceId: tr8,
      subjectType: 'trace',
      subjectId: tr8,
      subjectLabel: 'Transient 502 Bad Gateway on GET /api/home',
      status: 'succeeded',
      outcome: 'no-cause',
      confidence: 0.41,
      summary: [
        '### Summary',
        'Inspected 40 traces around the `03:12 UTC` spike and the last 48 hours of commits on `apps/web-gateway`. No application code or configuration change preceded the 90-second blip.',
        '',
        '### Evidence',
        '- All 9 failures returned `ECONNRESET` from a single upstream pod IP during Kubernetes node drain.',
        '- Error rate returned to `0.0%` once readiness probes removed the pod.',
      ].join('\n'),
      createdAt: min(1_680),
      startedAt: min(1_680) + 500,
      finishedAt: min(1_680) + 11_200,
      steps: [
        {
          tool: 'search_traces',
          input: { application: 'web-gateway', route: 'GET /api/home', status: 'error', limit: 20 },
          output: JSON.stringify({ matched: 9, sampleTraceId: tr8, windowSec: 84, errorCode: 'ECONNRESET' }),
          durationMs: 93,
          at: min(1_680) + 2_400,
        },
        {
          tool: 'list_commits',
          input: { repo: 'acme-corp/storefront', path: 'apps/web-gateway', sinceHours: 48 },
          output: JSON.stringify([]),
          durationMs: 228,
          at: min(1_680) + 6_800,
        },
      ],
    },
  ];
}

/** Inserts sample AI sources and agent runs idempotently (or refreshes demo runs when `upsertDemo` is set). */
export async function seedAiSampleData(db: Db, opts: { upsertDemo?: boolean } = {}): Promise<AiSeedResult> {
  const ctx = await readSeedContext(db);
  const applicationsAdded = await insertSeedSources(db, buildSampleSources(ctx));
  const runsAdded = await insertSeedRuns(db, buildSampleRuns(ctx), opts);
  await setMetaFlag(db, DEMO_META_KEY, { at: new Date().toISOString(), applicationsAdded, runsAdded });
  return { applicationsAdded, runsAdded };
}

let devSeedPromise: Promise<void> | undefined;

/**
 * In `next dev`, populate (or upgrade v1 → v2) demo AI sources and runs once when no user-created
 * runs exist yet, so the AI pages have realistic trace-linked mock data out of the box.
 */
export function seedAiDemoOnce(db: Db): Promise<void> {
  devSeedPromise ??= (async () => {
    if (await hasMetaFlag(db, DEMO_META_KEY)) return;
    if (await hasNonDemoRuns(db)) {
      await setMetaFlag(db, DEMO_META_KEY, { at: new Date().toISOString(), skipped: 'non-demo-runs' });
      return;
    }
    const res = await seedAiSampleData(db, { upsertDemo: true });
    console.log(`[rhizel] seeded AI sample data v3 (${res.applicationsAdded} apps, ${res.runsAdded} new runs)`);
  })().catch((e) => {
    devSeedPromise = undefined;
    console.warn('[rhizel] could not seed AI sample data:', (e as Error).message);
  });
  return devSeedPromise;
}
