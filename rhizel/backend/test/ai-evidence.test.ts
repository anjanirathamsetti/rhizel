import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TraceRecord } from '@rhizel/types';
import { setDbForTesting, type Db } from '../src/db/client';
import { DRIVERS } from './drivers';
import { makeTrace } from './fixtures';
import { migrate } from '../src/db/migrations';
import { buildEvidencePack, failingSpan, parseStack, trimValue } from '../src/domain/evidence';
import { redactor, REDACTED } from '../src/domain/redact';
import { errorIdOf } from '../src/domain/trace-summary';
import { createRun, type NewRun } from '../src/repositories/agent-run-repository';
import { claimJob } from '../src/repositories/ai-worker-repository';
import { createUser } from '../src/repositories/account-repository';
import {
  feedbackForRun,
  findFinding,
  saveFeedback,
  saveFinding,
  validateFeedback,
  validateFinding,
} from '../src/repositories/ai-evidence-repository';
import { getErrorGroup, ingestTraces, latestHealthyTrace } from '../src/repositories/trace-repository';
import { saveApplicationSources } from '../src/repositories/source-repository';
import { setCoordinationForTesting } from '../src/services/cache';
import { evidenceForRun } from '../src/services/evidence-service';
import { GET as evidenceRoute } from '../src/http/internal/ai/runs/_id/evidence';
import { PUT as findingPut } from '../src/http/internal/ai/runs/_id/finding';
import { GET as findingGet } from '../src/http/internal/ai/findings';
import { GET as tracesRoute } from '../src/http/internal/ai/runs/_id/traces';
import { GET as traceRoute } from '../src/http/internal/ai/runs/_id/traces/_traceId';
import { GET as agentConfigRoute } from '../src/http/internal/ai/agent-config';

const NODE_STACK = `TypeError: Cannot read properties of null (reading 'percent')
    at UserService.getProfile (/app/src/users/user.service.ts:42:17)
    at async UserController.get (/app/src/users/user.controller.ts:12:5)
    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)
    at node:internal/process/task_queues:95:5`;

const PY_STACK = `Traceback (most recent call last):
  File "/usr/lib/python3.12/site-packages/flask/app.py", line 880, in full_dispatch_request
  File "/srv/catalog/views.py", line 31, in get_item
    return service.load(item_id)
  File "/srv/catalog/service.py", line 12, in load
    return row["price"] * 2
TypeError: 'NoneType' object is not subscriptable`;

/** A failing request: the service throws (with stack and logs); the controller re-throws. */
function failingTrace(over: Partial<TraceRecord> = {}): TraceRecord {
  const t = makeTrace({ status: 500, error: { name: 'TypeError', message: "Cannot read properties of null (reading 'percent')" } });
  const svc = t.spans.find((s) => s.id === 'svc')!;
  svc.error!.stack = NODE_STACK;
  svc.args = [{ id: 1, password: 'hunter2', note: 'x'.repeat(2000) }];
  svc.logs = [
    { t: 2, level: 'debug', message: 'loading profile' },
    { t: 3, level: 'error', message: 'discount missing, auth Bearer abcdefghijklmnop123' },
  ];
  t.spans.push({
    id: 'out',
    parentId: 'svc',
    name: 'GET pricing',
    method: 'GET',
    kind: 'http',
    start: 2.5,
    duration: 3,
    status: 'error',
    async: true,
    params: [],
    outbound: { method: 'GET', url: 'https://pricing.internal/discounts/1?token=abc', host: 'pricing.internal', statusCode: 404 },
  });
  return { ...t, ...over };
}

const EXAMPLES = path.resolve(__dirname, '../../ai/contract/examples');
const example = (name: string) => JSON.parse(readFileSync(path.join(EXAMPLES, name), 'utf8'));
/** Every key path in a value; arrays contribute the keys of all their items. */
const keysDeep = (v: unknown, prefix = ''): string[] =>
  Array.isArray(v)
    ? v.flatMap((x) => keysDeep(x, prefix.replace(/\.$/, '') + '[].'))
    : v && typeof v === 'object'
      ? Object.entries(v).flatMap(([k, x]) => [`${prefix}${k}`, ...keysDeep(x, `${prefix}${k}.`)])
      : [];
/** Data inside captured values (args, results, log data, finding causes) is free-form. */
const FREE = /\.(args|result|data|cause)(\.|\[|$)/;
const expectKnownKeys = (real: unknown, exampleName: string) => {
  const known = new Set(keysDeep(example(exampleName)));
  for (const key of keysDeep(real)) if (!FREE.test(key)) expect(known, `${exampleName}: unknown field ${key}`).toContain(key);
};

describe('evidence building (pure)', () => {
  it('redacts secret keys and secret-looking values, including admin-added keys', () => {
    const r = redactor('customerRef');
    expect(r.value({ password: 'x', csrf_token: 'y', tokens: 5, customer_ref: 'c', nested: [{ apiKey: 'k' }] })).toEqual({
      password: REDACTED,
      csrf_token: REDACTED,
      tokens: 5,
      customer_ref: REDACTED,
      nested: [{ apiKey: REDACTED }],
    });
    expect(r.text('call with Bearer abcdefghijklmnop and sk-ant-0123456789abcdefghij')).toBe(`call with ${REDACTED} and ${REDACTED}`);
    expect(r.text('postgres://app:s3cret@db:5432/x')).toBe(`${REDACTED}db:5432/x`);
  });

  it('trims long strings, arrays, deep objects and wide objects', () => {
    expect(trimValue('a'.repeat(400))).toMatch(/^a{300}…\(\+100 chars\)$/);
    expect(trimValue([1, 2, 3, 4, 5, 6, 7])).toEqual([1, 2, 3, 4, 5, '…(+2 more)']);
    expect(trimValue({ a: { b: { c: { d: { e: 1 } } } } })).toEqual({ a: { b: { c: { d: '{…}' } } } });
    const wide = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(trimValue(wide) as object)).toHaveLength(21);
  });

  it('keeps application frames from Node and Python stacks, innermost first', () => {
    expect(parseStack(NODE_STACK)).toEqual([
      { fn: 'UserService.getProfile', file: '/app/src/users/user.service.ts', line: 42, column: 17 },
      { fn: 'UserController.get', file: '/app/src/users/user.controller.ts', line: 12, column: 5 },
    ]);
    expect(parseStack(PY_STACK)).toEqual([
      { file: '/srv/catalog/service.py', line: 12, fn: 'load' },
      { file: '/srv/catalog/views.py', line: 31, fn: 'get_item' },
    ]);
  });

  it('finds the span where the error started, not the ones that re-threw it', () => {
    const t = failingTrace();
    t.spans.find((s) => s.id === 'out')!.status = 'ok';
    expect(failingSpan(t)?.id).toBe('svc');
  });

  it('builds a redacted pack with the failing path, stack, outbound calls and a healthy comparison', () => {
    const trace = failingTrace();
    const healthy = makeTrace();
    const pack = buildEvidencePack({
      subject: { type: 'trace', id: trace.id, label: 'TypeError' },
      trace,
      healthy,
      projects: [
        {
          id: 'p1',
          name: 'storefront',
          type: 'backend',
          sources: [
            { id: 's1', kind: 'repository', repo: 'acme/orders', branch: 'main', paths: ['services/orders'], allowPullRequests: false },
          ],
        },
      ],
      now: 1,
    });
    expect(pack.application).toBe('orders-api');
    // the outbound 404 is the earliest errored span with no errored children
    expect(pack.trace!.failingSpanId).toBe('out');
    expect(pack.trace!.path.map((s) => s.name)).toEqual(['GET /users/:id', 'UserController.get', 'UserService.getProfile', 'GET pricing']);
    expect(pack.trace!.outbound[0].outbound).toEqual({ method: 'GET', host: 'pricing.internal', path: '/discounts/1', statusCode: 404 });
    const svc = pack.trace!.path.find((s) => s.name === 'UserService.getProfile')!;
    expect((svc.args as { password: string }[])[0].password).toBe(REDACTED);
    expect(svc.logs![0]).toEqual({ level: 'error', message: `discount missing, auth ${REDACTED}` });
    expect(pack.comparison?.traceId).toBe(healthy.id);
    expect(pack.sources).toEqual([
      {
        project: 'storefront',
        type: 'backend',
        repo: 'acme/orders',
        branch: 'main',
        paths: ['services/orders'],
        allowPullRequests: false,
      },
    ]);
    // the outbound span carries no error object, so the fingerprint comes from the service error above it
    expect(pack.fingerprint).toBe(
      errorIdOf('orders-api', {
        spanName: 'UserService.getProfile',
        name: 'TypeError',
        message: "Cannot read properties of null (reading 'percent')",
      }),
    );
    expect(JSON.stringify(pack)).not.toContain('hunter2');
    expect(JSON.stringify(pack)).not.toContain('token=abc');
  });

  it('prefers the error group span, drops values when AI settings say so, and fits the token budget', () => {
    const trace = failingTrace();
    const pack = buildEvidencePack({
      subject: { type: 'trace', id: trace.id, label: 'x' },
      trace,
      errorGroup: {
        key: 'g',
        id: 'g1',
        severity: 'error',
        name: 'TypeError',
        message: 'Cannot read',
        spanName: 'UserService.getProfile',
        kind: 'service',
        count: 3,
        traces: 3,
        users: 1,
        firstSeen: 1,
        lastSeen: 2,
        routes: ['GET /users/:id', ''],
        applications: ['orders-api'],
        sampleTraceId: trace.id,
        series: [],
      },
      privacy: { redact: true, includeValues: false, extraRedactKeys: '' },
    });
    expect(pack.fingerprint).toBe('g1');
    expect(pack.trace!.failingSpanId).toBe('svc');
    expect(pack.stack[0].fn).toBe('UserService.getProfile');
    expect(pack.errorGroup!.routes).toEqual(['GET /users/:id']);
    expect(JSON.stringify(pack.trace)).not.toContain('"args"');
    expect(pack.notes.join(' ')).toMatch(/not shared with AI/);

    const big = failingTrace();
    for (let i = 0; i < 60; i++)
      big.spans.push({
        ...big.spans[2],
        id: `sib${i}`,
        parentId: 'svc',
        start: 2,
        status: 'ok',
        error: undefined,
        args: ['y'.repeat(300)],
      });
    const small = buildEvidencePack({
      subject: { type: 'trace', id: big.id, label: 'x' },
      trace: big,
      healthy: makeTrace(),
      maxTokens: 1200,
    });
    expect(small.tokens).toBeLessThanOrEqual(1800);
    expect(small.notes.join(' ')).toMatch(/evidence budget/);
  });

  it('only produces fields the worker contract example lists', () => {
    const trace = failingTrace({ truncated: true, sdk: { name: '@rhizel/node-tracer', language: 'node' } });
    trace.spans[3].collapsed = { count: 2, totalDuration: 1, minDuration: 0.5, maxDuration: 0.5, errors: 0 };
    trace.spans[3].result = { id: 1 };
    const pack = buildEvidencePack({
      subject: { type: 'trace', id: trace.id, label: 'x' },
      trace,
      healthy: makeTrace(),
      errorGroup: {
        ...example('evidence-response.json').pack.errorGroup,
        key: 'g',
        severity: 'error',
        kind: 'service',
        applications: ['orders-api'],
        sampleTraceId: trace.id,
        series: [],
      },
      projects: [
        {
          id: 'p',
          name: 'storefront',
          type: 'backend',
          sources: [
            { id: 'a', kind: 'repository', repo: 'acme/orders', branch: 'main', paths: [], allowPullRequests: false },
            { id: 'b', kind: 'api', name: 'Pricing', baseUrl: 'https://p', docsUrl: 'https://p/docs' },
            { id: 'c', kind: 'runbook', title: 'Runbook', url: 'https://w' },
          ],
        },
      ],
    });
    expectKnownKeys({ pack }, 'evidence-response.json');
    expect(validateFinding(example('finding-put-request.json'))).toBeUndefined();
  });

  it('says what is missing when there is no trace', () => {
    const pack = buildEvidencePack({ subject: { type: 'slo', id: 'slo-1', label: 'p95' }, application: 'orders-api' });
    expect(pack.fingerprint).toBe('slo:slo-1');
    expect(pack.notes).toContain('No trace for this subject.');
  });
});

describe.each(DRIVERS)('$name', ({ make }) => {
  let db: Db;
  let teardown: () => Promise<void>;

  beforeAll(async () => {
    ({ db, teardown } = await make('ai_evidence'));
    await migrate(db);
    setDbForTesting(db);
  });
  afterAll(async () => {
    setDbForTesting(undefined);
    setCoordinationForTesting(undefined);
    await teardown();
  });
  beforeEach(async () => {
    setDbForTesting(db);
    setCoordinationForTesting(undefined); // fresh in-memory cache per test
    await db.exec('truncate agent_runs, users, traces, error_events, ai_evidence_cache, ai_findings cascade');
  });

  const run = (over: Partial<NewRun> = {}) =>
    createRun({
      agent: 'rca',
      trigger: 'new-error-group',
      application: 'orders-api',
      subjectType: 'error-group',
      subjectId: 'eg-1',
      subjectLabel: 'TypeError in UserService.getProfile',
      ...over,
    });

  describe('evidence from stored traces', () => {
    it('resolves an error group to its sample trace, a healthy comparison and the sources, and caches the pack', async () => {
      const bad = failingTrace();
      bad.spans = bad.spans.filter((s) => s.id !== 'out');
      const good = makeTrace({ startTime: Date.now() - 1000 });
      await ingestTraces([good, bad]);
      await saveApplicationSources({
        application: 'orders-api',
        projects: [
          {
            id: 'p1',
            name: 'storefront',
            type: 'backend',
            sources: [{ id: 's1', kind: 'repository', repo: 'acme/orders', branch: 'main', paths: [], allowPullRequests: false }],
          },
        ],
      });
      const errorId = errorIdOf('orders-api', {
        spanName: 'UserService.getProfile',
        name: 'TypeError',
        message: bad.spans[2].error!.message,
      });
      const group = await getErrorGroup(errorId);
      expect(group).toMatchObject({ id: errorId, count: 1, sampleTraceId: bad.id });
      expect((await latestHealthyTrace({ application: 'orders-api', method: 'GET', route: '/users/:id', exclude: bad.id }))?.id).toBe(
        good.id,
      );

      const r = await run({ subjectId: errorId });
      const pack = await evidenceForRun(r);
      expect(pack.fingerprint).toBe(errorId);
      expect(pack.trace?.id).toBe(bad.id);
      expect(pack.comparison?.traceId).toBe(good.id);
      expect(pack.sources[0].repo).toBe('acme/orders');
      expect((await db.query('select * from ai_evidence_cache')).length).toBe(1);

      // a second replica (empty memory cache) reads the stored pack instead of rebuilding it
      setCoordinationForTesting(undefined);
      await db.exec('truncate traces, error_events');
      expect((await evidenceForRun(r)).trace?.id).toBe(bad.id);
    });

    it('serves the pack only to the worker that holds the run', async () => {
      const r = await run();
      const call = (worker: string, query = '') =>
        evidenceRoute(
          new Request(`http://localhost/api/internal/ai/runs/${r.id}/evidence${query}`, {
            headers: { authorization: 'Bearer test-service-token-not-a-secret', 'x-rhizel-worker': worker },
          }),
          { params: Promise.resolve({ id: r.id }) },
        );
      expect((await call('w1')).status).toBe(409);
      await claimJob('w1', { agents: ['rca'] });
      expect((await call('w2')).status).toBe(409);
      expect((await call('w1', '?maxTokens=5')).status).toBe(400);
      const res = await call('w1');
      expect(res.status).toBe(200);
      const { pack } = await res.json();
      expect(pack.notes.join(' ')).toMatch(/error group was not found/);
    });
  });

  describe('trace reads for agents', () => {
    const headers = { authorization: 'Bearer test-service-token-not-a-secret', 'x-rhizel-worker': 'w1' };

    it("searches and reads only the run's own application, through the lease", async () => {
      const bad = failingTrace();
      const good = makeTrace({ startTime: Date.now() - 1000 });
      const other = makeTrace({ app: 'billing-api' });
      await ingestTraces([good, bad, other]);
      const r = await run();
      const params = (extra: { traceId?: string } = {}) => ({ params: Promise.resolve({ id: r.id, traceId: '', ...extra }) });
      expect((await tracesRoute(new Request('http://localhost/x', { headers }), params())).status).toBe(409);
      await claimJob('w1', { agents: ['rca'] });

      expect((await tracesRoute(new Request('http://localhost/x?status=weird', { headers }), params())).status).toBe(400);
      const res = await tracesRoute(new Request('http://localhost/x?route=/users/:id&status=error', { headers }), params());
      const body = await res.json();
      expect(body.traces.map((t: { id: string }) => t.id)).toEqual([bad.id]);
      expect(body.traces[0].errors.join(' ')).toMatch(/ in GET pricing/); // where the error originated
      expectKnownKeys(body, 'traces-response.json');
      const all = await (await tracesRoute(new Request('http://localhost/x', { headers }), params())).json();
      expect(all.traces.map((t: { id: string }) => t.id).sort()).toEqual([bad.id, good.id].sort());

      const one = await traceRoute(new Request('http://localhost/x', { headers }), params({ traceId: bad.id }));
      const digest = await one.json();
      expect(digest.trace.id).toBe(bad.id);
      expect(JSON.stringify(digest)).not.toContain('hunter2');
      expectKnownKeys(digest, 'trace-response.json');
      expect((await traceRoute(new Request('http://localhost/x', { headers }), params({ traceId: other.id }))).status).toBe(404);
    });

    it('gives the worker the admin agent settings', async () => {
      const res = await agentConfigRoute(new Request('http://localhost/x', { headers }), {});
      const body = await res.json();
      expect(body.agent.tools.read_file).toBe(true);
      expect(body.agent.tools.open_pull_request).toBe(false);
      expectKnownKeys(body, 'agent-config-response.json');
    });
  });

  describe('findings', () => {
    const key = {
      agent: 'rca',
      application: 'orders-api',
      fingerprint: 'abc123',
      commitSha: '',
      graphVersion: 'rca-1',
      promptVersion: 'p1',
    };

    it('validates, saves, replaces and looks up by exact key; expired findings are not returned', async () => {
      expect(validateFinding({ ...key, cause: [] })).toBe('cause must be an object');
      expect(validateFinding({ ...key, commitSha: 'not a sha', cause: {} })).toBe('commitSha must be a git SHA');
      expect(validateFinding({ ...key, cause: {}, confidence: 2 })).toMatch(/confidence/);
      const r = await run();
      await saveFinding(r.id, { ...key, cause: { summary: 'first' } });
      const saved = await saveFinding(r.id, { ...key, cause: { summary: 'second' }, confidence: 0.8 });
      expect((await findFinding(key))?.cause).toEqual({ summary: 'second' });
      expect(saved.confidence).toBeCloseTo(0.8);
      expect(await findFinding({ ...key, commitSha: 'abcdef1' })).toBeUndefined();
      expect(await findFinding({ ...key, promptVersion: 'p2' })).toBeUndefined();
      await db.query(`update ai_findings set expires_at = now() - interval '1 second'`);
      expect(await findFinding(key)).toBeUndefined();
    });

    it('saves through the lease-checked route and reads through the lookup route', async () => {
      const r = await run();
      await claimJob('w1', { agents: ['rca'] });
      const headers = {
        authorization: 'Bearer test-service-token-not-a-secret',
        'x-rhizel-worker': 'w1',
        'content-type': 'application/json',
      };
      const put = (worker: string, body: unknown) =>
        findingPut(
          new Request('http://localhost/x', {
            method: 'PUT',
            headers: { ...headers, 'x-rhizel-worker': worker },
            body: JSON.stringify(body),
          }),
          { params: Promise.resolve({ id: r.id }) },
        );
      expect((await put('w1', { ...key, cause: 'x' })).status).toBe(400);
      expect((await put('w2', { ...key, cause: { s: 1 } })).status).toBe(409);
      expect((await put('w1', { ...key, cause: { s: 1 } })).status).toBe(200);
      const qs = new URLSearchParams(key).toString();
      const got = await findingGet(new Request(`http://localhost/x?${qs}`, { headers }), {});
      const body = await got.json();
      expect(body).toMatchObject({ finding: { cause: { s: 1 }, runId: r.id } });
      expectKnownKeys(body, 'finding-get-response.json');
      const missing = await findingGet(new Request(`http://localhost/x?${qs.replace('p1', 'p9')}`, { headers }), {});
      expect(missing.status).toBe(404);
    });
  });

  describe('feedback', () => {
    it('keeps one vote per person and summarises votes and corrections', async () => {
      expect(validateFeedback({ helpful: 'yes' })).toMatch(/helpful/);
      expect(validateFeedback({ helpful: false, correctedCause: 5 })).toMatch(/correctedCause/);
      const r = await run();
      const ann = await createUser({ email: 'ann@example.test', name: 'Ann', role: 'member', passwordHash: 'not-a-real-hash' });
      const bob = await createUser({ email: 'bob@example.test', name: 'Bob', role: 'member', passwordHash: 'not-a-real-hash' });
      await saveFeedback(r.id, ann, { helpful: true });
      await saveFeedback(r.id, ann, { helpful: false, correctedCause: 'The pricing service returned 404' });
      await saveFeedback(r.id, bob, { helpful: true, correctedCause: '  ' });
      const f = await feedbackForRun(r.id, ann.id);
      expect(f).toMatchObject({ helpful: 1, notHelpful: 1, mine: { helpful: false, correctedCause: 'The pricing service returned 404' } });
      expect(f.corrections).toEqual([{ by: 'Ann', cause: 'The pricing service returned 404', at: expect.any(Number) }]);
      expect((await feedbackForRun(r.id)).mine).toBeUndefined();
    });
  });
});
