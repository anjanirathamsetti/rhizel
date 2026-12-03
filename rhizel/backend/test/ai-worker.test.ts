import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setDbForTesting, type Db } from '../src/db/client';
import { DRIVERS } from './drivers';
import { migrate } from '../src/db/migrations';
import { env } from '../src/env';
import { AGENT_RUNS_CHANNEL, createRun, getRun, type NewRun } from '../src/repositories/agent-run-repository';
import {
  addWorkerStep,
  awaitApproval,
  claimJob,
  completeRun,
  failAbandonedRuns,
  failRun,
  getCheckpoint,
  heartbeat,
  listCheckpoints,
  pruneAiData,
  putCheckpoint,
  putCheckpointWrites,
  recordUsage,
  resumeRun,
  usageForRun,
  validateCheckpoint,
  validateRunResult,
  validateStep,
  validateUsage,
  validateWrites,
} from '../src/repositories/ai-worker-repository';
import { insertSeedRuns } from '../src/repositories/ai-seed-repository';
import { createUser } from '../src/repositories/account-repository';
import { POST as claimRoute } from '../src/http/internal/ai/jobs/claim';
import { POST as completeRoute } from '../src/http/internal/ai/runs/_id/complete';
import { POST as stepsRoute } from '../src/http/internal/ai/runs/_id/steps';
import { GET as checkpointGet, PUT as checkpointPut } from '../src/http/internal/ai/checkpoints/_thread';

describe.each(DRIVERS)('$name', ({ make }) => {
  let db: Db;
  let teardown: () => Promise<void>;

  beforeAll(async () => {
    ({ db, teardown } = await make('ai_worker'));
    await migrate(db);
    setDbForTesting(db);
  });
  afterAll(async () => {
    setDbForTesting(undefined);
    await teardown();
  });
  beforeEach(async () => {
    setDbForTesting(db);
    await db.exec('truncate agent_runs, users cascade');
  });

  const run = (over: Partial<NewRun> = {}) =>
    createRun({
      agent: 'rca',
      trigger: 'new-error-group',
      application: 'orders-api',
      subjectType: 'error-group',
      subjectId: 'eg-1',
      subjectLabel: 'TypeError in PriceMapper.toDto',
      ...over,
    });

  const claim = (worker = 'w1', opts: Partial<Parameters<typeof claimJob>[1]> = {}) => claimJob(worker, { agents: ['rca'], ...opts });

  /** Pretend the lease ran out. */
  const expireLease = (id: string) => db.query(`update agent_runs set lease_until = now() - interval '1 second' where id = $1`, [id]);

  describe('AI worker queue', () => {
    it('claims the highest-priority, oldest run first and locks it to the worker', async () => {
      const old = await run({ subjectId: 'a' });
      const urgent = await run({ subjectId: 'b' });
      await db.query('update agent_runs set priority = 5 where id = $1', [urgent.id]);

      const first = await claim('w1');
      expect(first?.run.id).toBe(urgent.id);
      expect(first?.run.status).toBe('running');
      expect(first?.attempt).toBe(1);
      expect(first?.leaseUntil).toBeGreaterThan(Date.now());
      expect((await claim('w2'))?.run.id).toBe(old.id);
      expect(await claim('w3')).toBeUndefined();
    });

    it('never claims demo runs, other agents, or runs that used all their attempts', async () => {
      await insertSeedRuns(db, [
        {
          id: 'demo-1',
          agent: 'rca',
          trigger: 'new-error-group',
          application: 'orders-api',
          traceId: 't1',
          subjectType: 'trace',
          subjectId: 't1',
          subjectLabel: 'demo',
          status: 'queued',
          steps: [],
          createdAt: Date.now(),
        } as never,
      ]);
      expect(await claim()).toBeUndefined();

      const r = await run();
      await db.query('update agent_runs set attempts = 3 where id = $1', [r.id]);
      expect(await claim('w1', { maxAttempts: 3 })).toBeUndefined();
      await db.query('update agent_runs set attempts = 0 where id = $1', [r.id]);
      expect(await claim('w1', { agents: ['slowdown'] })).toBeUndefined();
      expect((await claim('w1'))?.run.id).toBe(r.id);
    });

    it('hands a run to another worker when the lease expires, and fences off the old worker', async () => {
      const r = await run();
      await claim('w1');
      expect(await heartbeat(r.id, 'w1')).toBeGreaterThan(Date.now());
      expect(await claim('w2')).toBeUndefined();

      await expireLease(r.id);
      const taken = await claim('w2');
      expect(taken?.run.id).toBe(r.id);
      expect(taken?.attempt).toBe(2);

      // the first worker comes back: every write is refused
      expect(await heartbeat(r.id, 'w1')).toBeUndefined();
      expect(await addWorkerStep(r.id, 'w1', { tool: 'triage' })).toBe(false);
      expect(await completeRun(r.id, 'w1', { outcome: 'no-cause' })).toBe(false);
      expect(
        await completeRun(r.id, 'w2', { outcome: 'root-cause', summary: 'null price', confidence: 0.8, graphVersion: 'rca-0.1.0' }),
      ).toBe(true);
      const done = await getRun(r.id);
      expect(done).toMatchObject({ status: 'succeeded', outcome: 'root-cause', summary: 'null price', confidence: expect.closeTo(0.8) });
    });

    it('retries retryable failures until the attempts run out', async () => {
      const r = await run();
      await claim('w1', { maxAttempts: 2 });
      expect(await failRun(r.id, 'w1', { error: 'gateway timeout', retryable: true }, 2)).toBe('queued');
      expect((await getRun(r.id))?.error).toBe('gateway timeout');
      await claim('w1', { maxAttempts: 2 });
      expect(await failRun(r.id, 'w1', { error: 'gateway timeout', retryable: true }, 2)).toBe('failed');
      const failed = await getRun(r.id);
      expect(failed?.status).toBe('failed');
      expect(failed?.finishedAt).toBeDefined();

      const r2 = await run({ subjectId: 'x' });
      await claim('w1');
      expect(await failRun(r2.id, 'w1', { error: 'bad input' })).toBe('failed');
    });

    it('fails runs whose worker vanished on the last attempt', async () => {
      const r = await run();
      await claim('w1');
      await db.query(`update agent_runs set attempts = 3 where id = $1`, [r.id]);
      await expireLease(r.id);
      expect(await failAbandonedRuns(3)).toBe(1);
      expect((await getRun(r.id))?.status).toBe('failed');
    });

    it('pauses for approval and resumes with the decision', async () => {
      const r = await run();
      await claim('w1');
      expect(await awaitApproval(r.id, 'w1', 'Proposed fix ready')).toBe(true);
      expect((await getRun(r.id))?.status).toBe('awaiting_approval');
      expect(await claim('w2')).toBeUndefined();

      expect(await resumeRun(r.id, { approved: true, by: 'Dana Ops' })).toBe(true);
      const resumed = await claim('w2');
      expect(resumed?.run.id).toBe(r.id);
      expect(resumed?.resume).toEqual({ approved: true, by: 'Dana Ops' });
      expect(await resumeRun(r.id, {})).toBe(false); // only paused runs can be resumed
    });

    it('records steps and token usage only for the lease holder', async () => {
      const r = await run();
      await claim('w1');
      expect(await addWorkerStep(r.id, 'w1', { tool: 'triage', input: { node: 'triage' }, output: 'code defect', durationMs: 12 })).toBe(
        true,
      );
      expect(
        await recordUsage(r.id, 'w1', [
          { node: 'triage', provider: 'bifrost', model: 'm', inputTokens: 100, outputTokens: 10, cacheReadTokens: 80 },
        ]),
      ).toBe(true);
      expect(await recordUsage(r.id, 'w2', [{ node: 'x', provider: 'p', model: 'm', inputTokens: 1, outputTokens: 1 }])).toBe(false);
      expect((await getRun(r.id))?.steps.map((s) => s.tool)).toEqual(['triage']);
      expect(await usageForRun(r.id)).toMatchObject({ calls: 1, inputTokens: 100, outputTokens: 10, cacheReadTokens: 80 });
    });

    it('announces claims and results on the live channel', async () => {
      const events: Record<string, unknown>[] = [];
      const unsub = await db.listen(AGENT_RUNS_CHANNEL, (p) => events.push(JSON.parse(p)));
      try {
        const r = await run();
        await claim('w1');
        await completeRun(r.id, 'w1', { outcome: 'no-cause' });
        await new Promise((res) => setTimeout(res, 50));
        expect(events.filter((e) => e.id === r.id).map((e) => e.status)).toEqual(['queued', 'running', 'succeeded']);
      } finally {
        unsub();
      }
    });
  });

  describe('checkpoints', () => {
    const bytes = (s: string) => Buffer.from(s).toString('base64');

    it('stores binary checkpoints and pending writes, and returns the latest', async () => {
      const r = await run();
      await putCheckpoint(r.id, {
        checkpointNs: '',
        checkpointId: '0001',
        type: 'msgpack',
        checkpoint: bytes('first'),
        metadata: { step: 0 },
      });
      await putCheckpoint(r.id, {
        checkpointNs: '',
        checkpointId: '0002',
        parentCheckpointId: '0001',
        type: 'msgpack',
        checkpoint: Buffer.from([0, 255, 1, 2]).toString('base64'),
        metadata: { step: 1 },
      });
      await putCheckpointWrites(r.id, '', '0002', [
        { taskId: 't1', taskPath: '', idx: 0, channel: 'findings', type: 'msgpack', value: bytes('w') },
      ]);

      const latest = await getCheckpoint(r.id, '');
      expect(latest?.checkpointId).toBe('0002');
      expect(Buffer.from(latest!.checkpoint, 'base64')).toEqual(Buffer.from([0, 255, 1, 2]));
      expect(latest?.parentCheckpointId).toBe('0001');
      expect(latest?.pendingWrites).toEqual([
        { taskId: 't1', taskPath: '', idx: 0, channel: 'findings', type: 'msgpack', value: bytes('w') },
      ]);
      expect((await getCheckpoint(r.id, '', '0001'))?.metadata).toEqual({ step: 0 });

      // regular writes keep the first value; special (negative idx) writes are replaced
      await putCheckpointWrites(r.id, '', '0002', [
        { taskId: 't1', taskPath: '', idx: 0, channel: 'findings', type: 'msgpack', value: bytes('again') },
        { taskId: 't0', taskPath: '', idx: -3, channel: '__interrupt__', type: 'msgpack', value: bytes('i1') },
      ]);
      await putCheckpointWrites(r.id, '', '0002', [
        { taskId: 't0', taskPath: '', idx: -3, channel: '__interrupt__', type: 'msgpack', value: bytes('i2') },
      ]);
      const writes = (await getCheckpoint(r.id, ''))!.pendingWrites!;
      expect(writes.map((w) => [w.taskId, w.idx, Buffer.from(w.value, 'base64').toString()])).toEqual([
        ['t0', -3, 'i2'],
        ['t1', 0, 'w'],
      ]);
      expect((await listCheckpoints(r.id, { before: '0002' })).map((c) => c.checkpointId)).toEqual(['0001']);
    });

    it('removes checkpoints with the run, and prunes them after finished runs age out', async () => {
      const r = await run();
      await putCheckpoint(r.id, { checkpointNs: '', checkpointId: '1', type: 'msgpack', checkpoint: bytes('x'), metadata: {} });
      await db.query(`update agent_runs set status = 'succeeded', finished_at = now() - interval '30 days' where id = $1`, [r.id]);
      await pruneAiData(7);
      expect(await getCheckpoint(r.id, '')).toBeUndefined();

      const r2 = await run({ subjectId: 'y' });
      await putCheckpoint(r2.id, { checkpointNs: '', checkpointId: '1', type: 'msgpack', checkpoint: bytes('x'), metadata: {} });
      await db.query('delete from agent_runs where id = $1', [r2.id]);
      expect((await db.query('select 1 from ai_checkpoints where thread_id = $1', [r2.id])).length).toBe(0);
    });
  });

  /* --------------------------------------- HTTP --------------------------------------- */

  const TOKEN = 'test-service-token-not-a-secret';
  const call = (
    handler: (req: Request, ctx: never) => Promise<Response>,
    opts: { method?: string; body?: unknown; params?: Record<string, string>; token?: string | null; worker?: string; url?: string } = {},
  ) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-rhizel-worker': opts.worker ?? 'w1' };
    if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? TOKEN}`;
    const req = new Request(opts.url ?? 'http://localhost/api/internal/ai/x', {
      method: opts.method ?? 'POST',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    return handler(req, { params: Promise.resolve(opts.params ?? {}) } as never);
  };

  describe('internal AI API', () => {
    it('is off without a service token and rejects wrong tokens or worker ids', async () => {
      const saved = env.ai.serviceToken;
      (env.ai as { serviceToken?: string }).serviceToken = undefined;
      try {
        expect((await call(claimRoute, { body: { agents: ['rca'] } })).status).toBe(404);
      } finally {
        (env.ai as { serviceToken?: string }).serviceToken = saved;
      }
      expect((await call(claimRoute, { body: { agents: ['rca'] }, token: null })).status).toBe(401);
      expect((await call(claimRoute, { body: { agents: ['rca'] }, token: 'wrong' })).status).toBe(401);
      expect((await call(claimRoute, { body: { agents: ['rca'] }, worker: 'bad worker!' })).status).toBe(400);
      expect((await call(claimRoute, { body: { agents: ['nope'] } })).status).toBe(400);
    });

    it('claims, records a step and completes over HTTP', async () => {
      expect((await call(claimRoute, { body: { agents: ['rca'] } })).status).toBe(204);
      const r = await run();
      const res = await call(claimRoute, { body: { agents: ['rca'] } });
      expect(res.status).toBe(200);
      const { job } = await res.json();
      expect(job.run.id).toBe(r.id);

      expect((await call(stepsRoute, { params: { id: r.id }, body: { tool: 'triage', output: 'ok' } })).status).toBe(200);
      expect((await call(stepsRoute, { params: { id: r.id }, body: { tool: '' } })).status).toBe(400);
      expect((await call(stepsRoute, { params: { id: r.id }, body: { tool: 'triage' }, worker: 'w2' })).status).toBe(409);
      expect((await call(completeRoute, { params: { id: r.id }, body: { outcome: 'made-up' } })).status).toBe(400);
      expect((await call(completeRoute, { params: { id: r.id }, body: { outcome: 'no-cause' } })).status).toBe(200);
      expect((await getRun(r.id))?.status).toBe('succeeded');
    });

    it('wakes a waiting claim when a run is queued', async () => {
      const started = Date.now();
      const pending = call(claimRoute, { body: { agents: ['rca'], waitSeconds: 10 } });
      await new Promise((res) => setTimeout(res, 200));
      const r = await run();
      const res = await pending;
      expect(res.status).toBe(200);
      expect((await res.json()).job.run.id).toBe(r.id);
      expect(Date.now() - started).toBeLessThan(3000);
    });

    it('saves and reads checkpoints only for the worker holding the run', async () => {
      const r = await run();
      await claim('w1');
      const cp = { checkpointNs: '', checkpointId: 'c1', type: 'msgpack', checkpoint: 'AAE=', metadata: {} };
      expect((await call(checkpointPut, { method: 'PUT', params: { thread: r.id }, body: cp, worker: 'w2' })).status).toBe(409);
      expect(
        (await call(checkpointPut, { method: 'PUT', params: { thread: r.id }, body: { ...cp, checkpoint: 'not base64!' } })).status,
      ).toBe(400);
      expect((await call(checkpointPut, { method: 'PUT', params: { thread: r.id }, body: cp })).status).toBe(200);
      const got = await call(checkpointGet, { method: 'GET', params: { thread: r.id }, url: 'http://localhost/x?ns=' });
      expect((await got.json()).checkpoint.checkpointId).toBe('c1');
    });
  });

  /* ------------------------------ contract examples (shared with Python) ------------------------------ */

  const EXAMPLES = path.resolve(__dirname, '../../ai/contract/examples');
  const example = (name: string) => JSON.parse(readFileSync(path.join(EXAMPLES, name), 'utf8'));

  describe('worker contract examples', () => {
    it('has an example for every endpoint shape', () => {
      expect(readdirSync(EXAMPLES).sort()).toEqual([
        'agent-config-response.json',
        'checkpoint-get-response.json',
        'checkpoint-put-request.json',
        'checkpoint-writes-request.json',
        'claim-request.json',
        'claim-response.json',
        'complete-request.json',
        'evidence-response.json',
        'fail-request.json',
        'finding-get-response.json',
        'finding-put-request.json',
        'step-request.json',
        'trace-response.json',
        'traces-response.json',
        'usage-request.json',
      ]);
    });

    it('every request example passes the backend validators', () => {
      expect(validateStep(example('step-request.json'))).toBeUndefined();
      expect(validateUsage(example('usage-request.json').entries)).toBeUndefined();
      expect(validateRunResult(example('complete-request.json'))).toBeUndefined();
      expect(validateCheckpoint(example('checkpoint-put-request.json'))).toBeUndefined();
      expect(validateWrites(example('checkpoint-writes-request.json').writes)).toBeUndefined();
      const fail = example('fail-request.json');
      expect(typeof fail.error).toBe('string');
      expect(typeof fail.retryable).toBe('boolean');
    });

    /** Fields the backend may send must all be known to the worker's models (examples list them). */
    const keysDeep = (v: unknown, prefix = ''): string[] =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.entries(v).flatMap(([k, x]) => [`${prefix}${k}`, ...keysDeep(x, `${prefix}${k}.`)])
        : Array.isArray(v) && v.length
          ? keysDeep(v[0], prefix.replace(/\.$/, '') + '[].')
          : [];

    it('real claim and checkpoint responses only use fields from the examples', async () => {
      const user = await createUser({ email: 'alex@example.test', name: 'Alex Rivera', role: 'member', passwordHash: 'not-a-real-hash' });
      const r = await run({ trigger: 'manual', triggeredBy: { id: user.id, name: user.name }, traceId: 'abc', subjectType: 'trace' });
      const res = await call(claimRoute, { body: { agents: ['rca'] } });
      const known = new Set(keysDeep(example('claim-response.json')));
      // the worker model also knows the optional fields a finished run can carry
      for (const k of ['outcome', 'summary', 'confidence', 'prUrl', 'error', 'finishedAt', 'durationMs', 'graphVersion', 'resume'])
        known.add(k.startsWith('graph') || k === 'resume' ? `job.${k}` : `job.run.${k}`);
      for (const key of keysDeep(await res.json())) expect(known, `unknown field ${key}`).toContain(key);

      await putCheckpoint(r.id, example('checkpoint-put-request.json'));
      await putCheckpointWrites(
        r.id,
        '',
        example('checkpoint-writes-request.json').checkpointId,
        example('checkpoint-writes-request.json').writes,
      );
      const got = await call(checkpointGet, { method: 'GET', params: { thread: r.id }, url: 'http://localhost/x?ns=' });
      const knownCp = new Set(keysDeep(example('checkpoint-get-response.json')));
      for (const key of keysDeep(await got.json())) expect(knownCp, `unknown field ${key}`).toContain(key);
    });
  });
});
