import 'server-only';
import type { Db } from './client';

/**
 * Versioned, forward-only schema migrations. Append new entries; never edit applied ones.
 * Applied under an advisory lock so several server replicas can start at once.
 */
export const MIGRATIONS: { id: number; name: string; sql: string }[] = [
  {
    id: 1,
    name: 'initial schema',
    sql: /* sql */ `
      create table traces (
        id            text primary key,
        start_time    timestamptz not null,
        duration_ms   double precision not null,
        status        text not null,
        kind          text not null,
        name          text not null,
        application   text not null,
        project       text not null,
        environment   text,
        user_id       text,
        method        text,
        url           text,
        route         text,
        status_code   integer,
        span_count    integer not null,
        error_count   integer not null,
        max_depth     integer not null,
        truncated     boolean not null default false,
        kind_time     jsonb not null default '{}'::jsonb,   -- self time per layer (ms)
        errors        jsonb not null default '[]'::jsonb,   -- where errors originated
        payload       jsonb,                                 -- full call tree; null once pruned
        has_error     boolean generated always as (error_count > 0 or status = 'error' or coalesce(status_code, 0) >= 400) stored,
        received_at   timestamptz not null default now()
      );
      create index traces_start_idx         on traces (start_time desc);
      create index traces_app_start_idx     on traces (application, start_time desc);
      create index traces_project_start_idx on traces (project, start_time desc);
      create index traces_user_start_idx    on traces (user_id, start_time desc) where user_id is not null;
      create index traces_route_idx         on traces (route);
      create index traces_payload_idx       on traces (has_error, start_time desc) where payload is not null;

      -- one row per error origin, denormalized so error groups don't scan call trees
      create table error_events (
        trace_id    text not null references traces (id) on delete cascade,
        error_id    text not null,
        start_time  timestamptz not null,
        application text not null,
        span_name   text not null,
        span_kind   text not null,
        name        text not null,
        message     text not null,
        status      integer,
        user_id     text,
        method      text,
        route       text
      );
      create index error_events_group_idx on error_events (error_id, start_time desc);
      create index error_events_start_idx on error_events (start_time desc);
      create index error_events_trace_idx on error_events (trace_id);

      -- incidents created in demo mode (real ServiceNow incidents live in ServiceNow)
      create sequence incident_number_seq start 10001;
      create table incidents (
        sys_id            text primary key,
        number            text not null unique,
        short_description text not null,
        description       text,
        state             text not null,
        state_code        integer not null,
        priority          text not null,
        priority_code     integer not null,
        urgency           integer not null,
        impact            integer not null,
        assigned_to       text,
        assignment_group  text,
        opened_at         timestamptz not null,
        updated_at        timestamptz not null,
        resolved_at       timestamptz,
        correlation_id    text,
        error_id          text,
        work_notes        jsonb not null default '[]'::jsonb
      );
      create index incidents_error_idx on incidents (error_id);

      -- per-browser preferences (profile, thresholds, UI state)
      create table user_settings (
        user_key   text primary key,
        settings   jsonb not null,
        updated_at timestamptz not null default now()
      );

      -- one-shot jobs such as the legacy JSON import
      create table stacklens_meta (
        key   text primary key,
        value jsonb not null
      );
    `,
  },
  {
    id: 2,
    name: 'saved views, slos, app config',
    sql: /* sql */ `
      -- named filter presets shared by the whole team
      create table saved_views (
        id          text primary key,
        name        text not null,
        path        text not null,                  -- page, e.g. /traces
        query       text not null default '',       -- URL query string without the leading ?
        description text,
        pinned      boolean not null default false, -- shown in the sidebar
        created_by  text,
        created_at  timestamptz not null default now(),
        updated_at  timestamptz not null default now()
      );
      create index saved_views_pinned_idx on saved_views (pinned, name);

      -- per-route service level objectives
      create table slos (
        id                  text primary key,
        name                text not null,
        application         text not null,
        method              text,                    -- null = any method
        route               text not null,
        latency_ms          double precision not null,
        latency_target      double precision not null, -- fraction of requests faster than latency_ms
        availability_target double precision not null, -- fraction of requests without a server error
        window_days         integer not null,
        created_at          timestamptz not null default now(),
        updated_at          timestamptz not null default now()
      );

      -- team-wide configuration documents (digest, ai, mcp)
      create table app_config (
        key        text primary key,
        value      jsonb not null,
        updated_at timestamptz not null default now()
      );
    `,
  },
  {
    id: 3,
    name: 'users, sessions, api keys, audit log',
    sql: /* sql */ `
      create table users (
        id             text primary key,
        email          text not null,
        name           text not null,
        role           text not null check (role in ('admin', 'member', 'viewer')),
        password_hash  text not null,
        disabled       boolean not null default false,
        must_change_password boolean not null default false,
        created_at     timestamptz not null default now(),
        updated_at     timestamptz not null default now(),
        last_login_at  timestamptz
      );
      create unique index users_email_idx on users (lower(email));

      -- only a SHA-256 of the session token is stored; the token itself lives in the cookie
      create table sessions (
        token_hash   text primary key,
        user_id      text not null references users (id) on delete cascade,
        created_at   timestamptz not null default now(),
        expires_at   timestamptz not null,
        last_seen_at timestamptz not null default now(),
        user_agent   text,
        ip           text
      );
      create index sessions_user_idx on sessions (user_id);
      create index sessions_expires_idx on sessions (expires_at);

      -- keys used by instrumented apps to send traces
      create table api_keys (
        id           text primary key,
        name         text not null,
        prefix       text not null,       -- first characters, shown in the UI to recognise a key
        key_hash     text not null unique,
        scope        text not null default 'ingest',
        created_by   text references users (id) on delete set null,
        created_at   timestamptz not null default now(),
        last_used_at timestamptz,
        revoked_at   timestamptz
      );

      create table audit_log (
        id          bigserial primary key,
        at          timestamptz not null default now(),
        actor_id    text,
        actor_email text,
        action      text not null,
        target      text,
        details     jsonb not null default '{}'::jsonb,
        ip          text
      );
      create index audit_log_at_idx on audit_log (at desc);
    `,
  },
  {
    id: 4,
    name: 'cross-service trace links',
    sql: /* sql */ `
      -- set when another instrumented service made the request (W3C traceparent); joined at read time,
      -- so parent and child may arrive in any order or live on different servers
      alter table traces add column if not exists parent_trace_id text;
      alter table traces add column if not exists parent_span_id  text;
      alter table traces add column if not exists parent_service  text;
      create index if not exists traces_parent_idx on traces (parent_trace_id, start_time) where parent_trace_id is not null;
    `,
  },
  {
    id: 5,
    name: 'outgoing call summary',
    sql: /* sql */ `
      -- outgoing HTTP calls made by the request (counting calls folded into collapsed spans) and their hosts
      alter table traces add column if not exists outbound_count integer not null default 0;
      alter table traces add column if not exists outbound_hosts jsonb not null default '[]'::jsonb;
      create index if not exists traces_outbound_idx on traces (start_time desc) where outbound_count > 0;
    `,
  },
  {
    id: 6,
    name: 'rename stacklens_meta to rhizel_meta',
    sql: `alter table if exists stacklens_meta rename to rhizel_meta;`,
  },
  {
    id: 7,
    name: 'agent runs and application sources',
    sql: /* sql */ `
      -- one row per agent investigation; manual runs keep who started them, even after the user is deleted
      create table agent_runs (
        id                text primary key,
        agent             text not null,
        trigger           text not null,
        triggered_by_id   text references users (id) on delete set null,
        triggered_by_name text,
        application       text,
        subject_type      text not null,
        subject_id        text not null,
        subject_label     text not null,
        status            text not null default 'queued'
                          check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
        outcome           text,
        summary           text,
        confidence        real,
        pr_url            text,
        tool_calls        integer not null default 0,
        error             text,
        created_at        timestamptz not null default now(),
        started_at        timestamptz,
        finished_at       timestamptz,
        check (trigger <> 'manual' or triggered_by_name is not null)
      );
      create index agent_runs_created_idx on agent_runs (created_at desc, id desc);
      create index agent_runs_status_idx  on agent_runs (status, created_at desc);
      create index agent_runs_app_idx     on agent_runs (application, created_at desc);
      create index agent_runs_subject_idx on agent_runs (subject_type, subject_id);

      create table agent_run_steps (
        run_id       text not null references agent_runs (id) on delete cascade,
        seq          integer not null,
        tool         text not null,
        input        jsonb not null default '{}'::jsonb,
        output       text,
        duration_ms  double precision,
        at           timestamptz not null default now(),
        primary key (run_id, seq)
      );

      -- the parts of an application (backend, frontend, worker…) and what agents may read for each
      create table source_projects (
        id          text primary key,
        application text not null,
        name        text not null,
        type        text not null check (type in ('backend', 'frontend', 'worker', 'library', 'other')),
        position    integer not null default 0,
        updated_at  timestamptz not null default now(),
        unique (application, name)
      );
      create index source_projects_app_idx on source_projects (application, position);

      create table project_sources (
        id          text primary key,
        project_id  text not null references source_projects (id) on delete cascade,
        kind        text not null check (kind in ('repository', 'api', 'runbook')),
        position    integer not null default 0,
        repo        text,                       -- owner/name for repositories, so agents can look projects up by repo
        details     jsonb not null default '{}'::jsonb
      );
      create index project_sources_project_idx on project_sources (project_id, position);
      create index project_sources_repo_idx    on project_sources (lower(repo)) where repo is not null;

      -- move sources saved as a settings document (with or without the project layer) into the tables
      with apps as (
        select a.value as app, a.ordinality as app_pos
        from app_config c, jsonb_array_elements(coalesce(c.value -> 'applications', '[]'::jsonb)) with ordinality a
        where c.key = 'sources' and jsonb_typeof(a.value -> 'application') = 'string'
      ),
      projects as (
        select a.app ->> 'application' as application, p.value as project, p.ordinality - 1 as pos
        from apps a,
             jsonb_array_elements(
               case
                 when jsonb_typeof(a.app -> 'projects') = 'array' then a.app -> 'projects'
                 when jsonb_array_length(coalesce(a.app -> 'sources', '[]'::jsonb)) > 0 then jsonb_build_array(
                   jsonb_build_object('id', (a.app ->> 'application') || '-main', 'name', a.app ->> 'application',
                                      'type', 'backend', 'sources', a.app -> 'sources'))
                 else '[]'::jsonb
               end
             ) with ordinality p
      ),
      inserted as (
        insert into source_projects (id, application, name, type, position)
        select coalesce(project ->> 'id', md5(application || (project ->> 'name'))), application, project ->> 'name',
               case when project ->> 'type' in ('backend', 'frontend', 'worker', 'library', 'other') then project ->> 'type' else 'backend' end,
               pos
        from projects
        where coalesce(project ->> 'name', '') <> ''
        on conflict do nothing
        returning id
      )
      insert into project_sources (id, project_id, kind, position, repo, details)
      select coalesce(s.value ->> 'id', md5(p.application || (p.project ->> 'name') || s.ordinality::text)),
             coalesce(p.project ->> 'id', md5(p.application || (p.project ->> 'name'))),
             s.value ->> 'kind', s.ordinality - 1,
             case when s.value ->> 'kind' = 'repository' then s.value ->> 'repo' end,
             s.value - 'id' - 'kind'
      from projects p, jsonb_array_elements(coalesce(p.project -> 'sources', '[]'::jsonb)) with ordinality s
      where s.value ->> 'kind' in ('repository', 'api', 'runbook')
        and coalesce(p.project ->> 'id', md5(p.application || (p.project ->> 'name'))) in (select id from inserted)
      on conflict do nothing;

      delete from app_config where key in ('sources', 'repos');
    `,
  },
  {
    id: 8,
    name: 'trace id on agent runs',
    sql: /* sql */ `
      alter table agent_runs add column if not exists trace_id text;
      create index if not exists agent_runs_trace_idx on agent_runs (trace_id) where trace_id is not null;
    `,
  },
  {
    id: 9,
    name: 'AI worker queue, checkpoints, usage, findings and coordination',
    sql: /* sql */ `
      -- agent_runs doubles as the job queue the Python worker claims from (FOR UPDATE SKIP LOCKED)
      alter table agent_runs add column if not exists priority        integer not null default 0;
      alter table agent_runs add column if not exists attempts        integer not null default 0;
      alter table agent_runs add column if not exists locked_by       text;
      alter table agent_runs add column if not exists lease_until     timestamptz;
      alter table agent_runs add column if not exists idempotency_key text;
      alter table agent_runs add column if not exists graph_version   text;
      alter table agent_runs add column if not exists resume_payload  jsonb;
      alter table agent_runs drop constraint if exists agent_runs_status_check;
      alter table agent_runs add constraint agent_runs_status_check
        check (status in ('queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled'));
      create unique index if not exists agent_runs_idempotency_idx on agent_runs (idempotency_key) where idempotency_key is not null;
      create index if not exists agent_runs_claim_idx on agent_runs (priority desc, created_at) where status = 'queued';
      create index if not exists agent_runs_lease_idx on agent_runs (lease_until) where status = 'running';

      -- LangGraph checkpoints, one thread per run; written by the worker through the internal API
      create table if not exists ai_checkpoints (
        thread_id            text not null references agent_runs (id) on delete cascade,
        checkpoint_ns        text not null default '',
        checkpoint_id        text not null,
        parent_checkpoint_id text,
        type                 text not null,
        checkpoint           bytea not null,
        metadata             jsonb not null default '{}'::jsonb,
        created_at           timestamptz not null default now(),
        primary key (thread_id, checkpoint_ns, checkpoint_id)
      );
      create table if not exists ai_checkpoint_writes (
        thread_id     text not null references agent_runs (id) on delete cascade,
        checkpoint_ns text not null default '',
        checkpoint_id text not null,
        task_id       text not null,
        idx           integer not null,
        channel       text not null,
        type          text not null,
        value         bytea not null,
        task_path     text not null default '',
        primary key (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
      );

      -- tokens and latency per model call, so cost and cache-hit rate can be shown per run and per app
      create table if not exists ai_usage (
        id                 bigserial primary key,
        run_id             text not null references agent_runs (id) on delete cascade,
        node               text not null,
        provider           text not null,
        model              text not null,
        input_tokens       integer not null default 0,
        output_tokens      integer not null default 0,
        cache_read_tokens  integer not null default 0,
        cache_write_tokens integer not null default 0,
        latency_ms         double precision,
        cost_usd           double precision,
        at                 timestamptz not null default now()
      );
      create index if not exists ai_usage_run_idx on ai_usage (run_id);
      create index if not exists ai_usage_at_idx  on ai_usage (at);

      -- reusable conclusions: the same error at the same commit is answered without a model call
      create table if not exists ai_findings (
        id             text primary key,
        agent          text not null,
        application    text not null,
        fingerprint    text not null,
        commit_sha     text not null default '',
        cause          jsonb not null,
        confidence     real,
        graph_version  text not null,
        prompt_version text not null,
        run_id         text references agent_runs (id) on delete set null,
        created_at     timestamptz not null default now(),
        expires_at     timestamptz not null
      );
      create unique index if not exists ai_findings_key_idx
        on ai_findings (agent, application, fingerprint, commit_sha, graph_version, prompt_version);
      create index if not exists ai_findings_expiry_idx on ai_findings (expires_at);

      -- evidence packs built from traces, deploys and code; rebuilt when they expire
      create table if not exists ai_evidence_cache (
        key         text primary key,
        application text not null,
        pack        jsonb not null,
        tokens      integer not null default 0,
        created_at  timestamptz not null default now(),
        expires_at  timestamptz not null
      );
      create index if not exists ai_evidence_expiry_idx on ai_evidence_cache (expires_at);

      -- thumbs up/down and corrections from people; they feed the eval set
      create table if not exists ai_feedback (
        id              text primary key,
        run_id          text not null references agent_runs (id) on delete cascade,
        user_id         text references users (id) on delete set null,
        user_name       text not null,
        helpful         boolean not null,
        corrected_cause text,
        at              timestamptz not null default now()
      );
      create index if not exists ai_feedback_run_idx on ai_feedback (run_id);

      -- Postgres implementations of the Counter / Slots / Cooldown seams (Redis can replace them later)
      create table if not exists coord_counters (
        key        text primary key,
        value      bigint not null default 0,
        expires_at timestamptz not null
      );
      create table if not exists coord_slots (
        key         text not null,
        holder      text not null,
        lease_until timestamptz not null,
        primary key (key, holder)
      );
      create table if not exists coord_cooldowns (
        key        text primary key,
        expires_at timestamptz not null
      );
    `,
  },
  {
    id: 10,
    name: 'One AI feedback vote per person per run',
    sql: /* sql */ `
      delete from ai_feedback a using ai_feedback b
       where a.run_id = b.run_id and a.user_id = b.user_id and a.at < b.at;
      create unique index if not exists ai_feedback_run_user_idx on ai_feedback (run_id, user_id);
    `,
  },
];

const LOCK_ID = 7_041_912; // arbitrary, stable

export async function migrate(db: Db): Promise<void> {
  await db.query('select pg_advisory_lock($1)', [LOCK_ID]);
  try {
    // databases created before the rename keep their migration history under the old table name
    await db.exec(`do $$ begin
      if to_regclass('stacklens_migrations') is not null and to_regclass('rhizel_migrations') is null then
        alter table stacklens_migrations rename to rhizel_migrations;
      end if;
    end $$`);
    await db.exec(
      `create table if not exists rhizel_migrations (id integer primary key, name text not null, applied_at timestamptz not null default now())`,
    );
    const applied = new Set((await db.query<{ id: number }>('select id from rhizel_migrations')).map((r) => r.id));
    for (const m of MIGRATIONS) {
      if (applied.has(m.id)) continue;
      await db.transaction(async (tx) => {
        await tx.exec(m.sql);
        await tx.query('insert into rhizel_migrations (id, name) values ($1, $2)', [m.id, m.name]);
      });
      console.log(`[rhizel] applied migration ${m.id}: ${m.name}`);
    }
  } finally {
    await db.query('select pg_advisory_unlock($1)', [LOCK_ID]);
  }
}
