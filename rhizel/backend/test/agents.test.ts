import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEmbedded, setDbForTesting, type Db } from '../src/db/client';
import { MIGRATIONS, migrate } from '../src/db/migrations';
import {
  AGENT_RUNS_CHANNEL,
  addRunStep,
  createRun,
  getRun,
  listRuns,
  updateRun,
  validateRun,
} from '../src/repositories/agent-run-repository';
import {
  deleteApplicationSources,
  getApplicationSources,
  listApplicationSources,
  projectsForRepo,
  saveApplicationSources,
  validateApplicationSources,
} from '../src/repositories/source-repository';
import { createUser } from '../src/repositories/account-repository';
import { seedAiSampleData } from '../src/services/ai-sample-data';

let db: Db;

beforeAll(async () => {
  db = await createEmbedded();
  await migrate(db);
  setDbForTesting(db);
});
afterAll(async () => {
  setDbForTesting(undefined);
  await db.close();
});
beforeEach(async () => {
  setDbForTesting(db);
  await db.exec('truncate agent_runs, source_projects, users cascade');
});

const rca = (over: Partial<Parameters<typeof createRun>[0]> = {}) =>
  createRun({
    agent: 'rca',
    trigger: 'new-error-group',
    application: 'orders-api',
    subjectType: 'error-group',
    subjectId: 'eg-1',
    subjectLabel: 'TypeError in PriceMapper.toDto',
    ...over,
  });

describe('agent runs', () => {
  it('records automatic runs without a person and manual runs with one', async () => {
    const auto = await rca();
    expect(auto.trigger).toBe('new-error-group');
    expect(auto.triggeredBy).toBeUndefined();
    expect(auto.status).toBe('queued');

    const manual = await rca({ trigger: 'manual', triggeredBy: { name: 'Dana Ops' } });
    expect(manual.triggeredBy).toEqual({ name: 'Dana Ops' });
  });

  it('rejects a manual run without the person who started it', async () => {
    expect(validateRun({ agent: 'rca', trigger: 'manual', subjectType: 'trace', subjectId: 't', subjectLabel: 'x' })).toMatch(/person/);
    // and the database refuses it too
    await expect(rca({ trigger: 'manual' })).rejects.toThrow();
  });

  it('keeps the name of a deleted user', async () => {
    const user = await createUser({ email: 'dana@example.test', name: 'Dana Ops', role: 'member', passwordHash: 'not-a-real-hash' });
    const run = await rca({ trigger: 'manual', triggeredBy: { id: user.id, name: user.name } });
    await db.query('delete from users where id = $1', [user.id]);
    expect((await getRun(run.id))?.triggeredBy).toEqual({ name: 'Dana Ops' });
  });

  it('filters by trigger, status, application, person and text', async () => {
    await rca();
    await rca({ trigger: 'regression', application: 'cart-api', subjectLabel: 'Timeout in CartService.load' });
    await rca({ trigger: 'manual', triggeredBy: { name: 'Dana Ops' }, application: 'cart-api' });
    const failed = await rca({ trigger: 'manual', triggeredBy: { name: 'Lee' } });
    await updateRun(failed.id, { status: 'failed', error: 'model timeout' });

    expect((await listRuns({ trigger: 'auto' })).total).toBe(2);
    expect((await listRuns({ trigger: 'manual' })).total).toBe(2);
    expect((await listRuns({ trigger: 'regression' })).total).toBe(1);
    expect((await listRuns({ status: 'failed' })).runs.map((r) => r.id)).toEqual([failed.id]);
    expect((await listRuns({ application: 'cart-api' })).total).toBe(2);
    expect((await listRuns({ triggeredBy: 'Dana Ops' })).total).toBe(1);
    expect((await listRuns({ q: 'cartservice' })).total).toBe(1);
    expect((await listRuns({ q: '100%_' })).total).toBe(0); // LIKE wildcards are literal

    const page = await listRuns();
    expect(page.facets.applications).toEqual(['cart-api', 'orders-api']);
    expect(page.facets.triggeredBy).toEqual(['Dana Ops', 'Lee']);
  });

  it('sorts and pages', async () => {
    for (let i = 0; i < 30; i++) {
      const r = await rca({ subjectId: `eg-${i}` });
      await updateRun(r.id, { toolCalls: i, startedAt: 1_000, finishedAt: 1_000 + i * 100, status: 'succeeded' });
    }
    const first = await listRuns({ pageSize: 25 });
    expect(first.runs).toHaveLength(25);
    expect(first.total).toBe(30);
    const second = await listRuns({ pageSize: 25, page: 2 });
    expect(second.runs).toHaveLength(5);
    expect(new Set([...first.runs, ...second.runs].map((r) => r.id)).size).toBe(30);

    expect((await listRuns({ sort: 'toolCalls', dir: 'desc' })).runs[0].toolCalls).toBe(29);
    const byDuration = await listRuns({ sort: 'duration', dir: 'asc' });
    expect(byDuration.runs[0].durationMs).toBe(0);
    expect(byDuration.runs[1].durationMs).toBe(100);
    // unknown sorts and page sizes fall back to safe defaults
    expect((await listRuns({ sort: 'drop table', pageSize: 7 })).pageSize).toBe(25);
  });

  it('announces new runs, status changes and steps for the live table', async () => {
    const events: Record<string, unknown>[] = [];
    const unsub = await db.listen(AGENT_RUNS_CHANNEL, (p) => events.push(JSON.parse(p)));
    try {
      const run = await rca();
      await updateRun(run.id, { status: 'running' });
      await addRunStep(run.id, { tool: 'get_trace', input: {} });
      await new Promise((r) => setTimeout(r, 50));
      expect(events).toEqual([
        { id: run.id, status: 'queued' },
        { id: run.id, status: 'running' },
        { id: run.id, step: 'get_trace' },
      ]);
    } finally {
      unsub();
    }
  });

  it('stores steps in order and counts tool calls', async () => {
    const run = await rca();
    await addRunStep(run.id, { tool: 'search_traces', input: { route: 'GET /products' }, output: '38 failing' });
    await addRunStep(run.id, { tool: 'read_file', input: { path: 'price.mapper.ts' }, durationMs: 12 });
    const full = await getRun(run.id);
    expect(full?.steps.map((s) => [s.seq, s.tool])).toEqual([
      [1, 'search_traces'],
      [2, 'read_file'],
    ]);
    expect(full?.toolCalls).toBe(2);
  });
});

describe('application sources', () => {
  const entry = {
    application: 'orders-api',
    projects: [
      {
        id: 'x',
        name: 'orders-service',
        type: 'backend' as const,
        sources: [
          {
            id: 's1',
            kind: 'repository' as const,
            repo: 'acme/storefront',
            branch: 'main',
            paths: ['services/orders'],
            allowPullRequests: true,
          },
          { id: 's2', kind: 'api' as const, name: 'Stripe', baseUrl: 'https://api.stripe.com', docsUrl: '' },
        ],
      },
      {
        id: 'y',
        name: 'orders-web',
        type: 'frontend' as const,
        sources: [{ id: 's3', kind: 'runbook' as const, title: 'On-call', url: 'https://wiki/x' }],
      },
    ],
  };

  it('saves, reads back in order, and replaces on the next save', async () => {
    await saveApplicationSources(entry);
    const got = await getApplicationSources('orders-api');
    expect(got?.projects.map((p) => [p.name, p.type, p.sources.map((s) => s.kind)])).toEqual([
      ['orders-service', 'backend', ['repository', 'api']],
      ['orders-web', 'frontend', ['runbook']],
    ]);
    expect(got?.projects[0].sources[0]).toMatchObject({ repo: 'acme/storefront', paths: ['services/orders'], allowPullRequests: true });

    await saveApplicationSources({ application: 'orders-api', projects: [{ ...entry.projects[1] }] });
    expect((await getApplicationSources('orders-api'))?.projects.map((p) => p.name)).toEqual(['orders-web']);
  });

  it('finds projects by repository, ignoring case', async () => {
    await saveApplicationSources(entry);
    expect(await projectsForRepo('ACME/Storefront')).toEqual([{ application: 'orders-api', project: 'orders-service' }]);
  });

  it('deletes one application without touching others', async () => {
    await saveApplicationSources(entry);
    await saveApplicationSources({ ...entry, application: 'cart-api' });
    expect(await deleteApplicationSources('orders-api')).toBe(true);
    expect((await listApplicationSources()).map((a) => a.application)).toEqual(['cart-api']);
    expect(await deleteApplicationSources('orders-api')).toBe(false);
  });

  it('validates names, types, repos and links', () => {
    expect(validateApplicationSources(entry)).toBeUndefined();
    expect(validateApplicationSources({ ...entry, application: ' ' })).toMatch(/application/);
    const bad = (sources: unknown[], type = 'backend') =>
      validateApplicationSources({ application: 'a', projects: [{ name: 'p', type, sources }] });
    expect(bad([], 'mainframe')).toMatch(/type/);
    expect(bad([{ kind: 'repository', repo: 'not a repo' }])).toMatch(/owner\/name/);
    expect(
      bad([
        { kind: 'repository', repo: 'a/b' },
        { kind: 'repository', repo: 'A/B' },
      ]),
    ).toMatch(/twice/);
    expect(bad([{ kind: 'api', name: 'X', baseUrl: 'ftp://x' }])).toMatch(/http/);
    expect(bad([{ kind: 'runbook', url: 'javascript:alert(1)' }])).toMatch(/http/);
    expect(bad([{ kind: 'email' }])).toMatch(/unknown source/);
  });
});

describe('migration 7', () => {
  it('moves sources saved as a settings document into the tables, in both old shapes', async () => {
    const fresh = await createEmbedded();
    try {
      // apply everything before 7, store the old documents, then run the rest
      await fresh.exec(
        `create table rhizel_migrations (id integer primary key, name text not null, applied_at timestamptz not null default now())`,
      );
      for (const m of MIGRATIONS.filter((m) => m.id < 7)) {
        await fresh.exec(m.sql);
        await fresh.query('insert into rhizel_migrations (id, name) values ($1, $2)', [m.id, m.name]);
      }
      const doc = {
        applications: [
          // before projects existed: sources directly on the application
          {
            application: 'orders-api',
            sources: [{ id: 'r1', kind: 'repository', repo: 'acme/storefront', branch: 'main', paths: [], allowPullRequests: false }],
          },
          // with projects
          {
            application: 'cart-api',
            projects: [
              {
                id: 'p1',
                name: 'cart-web',
                type: 'frontend',
                sources: [{ id: 'k1', kind: 'runbook', title: 'Runbook', url: 'https://wiki/c' }],
              },
            ],
          },
          // nothing to move
          { application: 'empty', sources: [] },
        ],
      };
      await fresh.query(`insert into app_config (key, value) values ('sources', $1::jsonb), ('repos', '{}'::jsonb)`, [JSON.stringify(doc)]);
      await migrate(fresh);

      setDbForTesting(fresh);
      const apps = await listApplicationSources();
      expect(apps.map((a) => [a.application, a.projects.map((p) => [p.name, p.type, p.sources.map((s) => s.kind)])])).toEqual([
        ['cart-api', [['cart-web', 'frontend', ['runbook']]]],
        ['orders-api', [['orders-api', 'backend', ['repository']]]],
      ]);
      expect(apps[1].projects[0].sources[0]).toMatchObject({ repo: 'acme/storefront', branch: 'main' });
      expect(await fresh.query(`select key from app_config where key in ('sources', 'repos')`)).toEqual([]);
    } finally {
      setDbForTesting(db);
      await fresh.close();
    }
  });
});

describe('AI sample data seeding', () => {
  it('populates sources, runs and steps idempotently without overwriting configured apps', async () => {
    await saveApplicationSources({
      application: 'orders-api',
      projects: [
        {
          id: 'custom-p',
          name: 'custom-orders',
          type: 'backend',
          sources: [
            { id: 'custom-s', kind: 'repository', repo: 'my-org/custom-orders', branch: 'develop', paths: [], allowPullRequests: false },
          ],
        },
      ],
    });

    const first = await seedAiSampleData(db);
    expect(first.applicationsAdded).toBeGreaterThanOrEqual(4);
    expect(first.runsAdded).toBe(8);

    const custom = await getApplicationSources('orders-api');
    expect(custom?.projects[0]?.name).toBe('custom-orders');

    const detail = await getRun('demo-rca-run-1');
    expect(detail?.status).toBe('succeeded');
    expect(detail?.steps.length).toBeGreaterThanOrEqual(5);

    const second = await seedAiSampleData(db);
    expect(second).toEqual({ applicationsAdded: 0, runsAdded: 0 });
    expect((await listRuns({ pageSize: 50 })).total).toBe(8);
  });
});
