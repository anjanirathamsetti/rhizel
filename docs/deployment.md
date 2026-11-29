# Deploying the Rhizel server

The server is one process: collector API + UI on a single port (default `4300`).

## From source

Rhizel isn't published to npm yet. Once it is, `npx rhizel` will run this same CLI.

```bash
npm install && npm run build
npm start                                    # http://localhost:4300
node rhizel/frontend/bin/rhizel.mjs --port 8080 --data-dir ./data
```

## Upgrading from StackLens

Rhizel was called StackLens before. Existing setups keep working without changes:

| Before | Now | Old name still accepted? |
|---|---|---|
| `STACKLENS_*` environment variables | `RHIZEL_*` | Yes, used when the `RHIZEL_*` variable isn't set (server and both SDKs) |
| `~/.stacklens/data` | `~/.rhizel/data` | Yes, used when `~/.rhizel/data` doesn't exist |
| `stacklens_session` cookie | `rhizel_session` | Yes, replaced at the next sign-in or sign-out |
| `slk_…` API keys | `rzl_…` for new keys | Yes |
| `x-stacklens-key`, `x-stacklens-trace-id`, `tracestate: stacklens=` | `x-rhizel-…`, `tracestate: rhizel=` | Yes, read from older SDKs |
| `@stacklens/node-tracer`, `stacklens-python-tracer` (`import stacklens`) | `@rhizel/node-tracer`, `rhizel-python-tracer` (`import rhizel`) | No (rename the dependency and imports) |

Internal database table names (`stacklens_meta`, `stacklens_migrations`) and the `stacklens_traces` notify channel keep their names, so existing databases need no migration.

## Docker

```bash
docker build -f deploy/docker/Dockerfile -t rhizel .
docker run -p 4300:4300 -e DATABASE_URL=postgres://user:pass@db:5432/rhizel rhizel   # production
docker run -p 4300:4300 -v rhizel-data:/data rhizel                                   # embedded PostgreSQL
```

`npm run docker:up` (`docker compose -f deploy/docker-compose.yml up --build`) starts Rhizel together with PostgreSQL 17.

## Database

Rhizel stores everything in PostgreSQL: traces, error events, incidents and user settings.

- **External server (recommended for production):** set `DATABASE_URL`. Rhizel creates its tables on first start; migrations are applied automatically under an advisory lock. Any PostgreSQL 14+ works (RDS, Cloud SQL, Azure, Neon, Supabase…). Use `RHIZEL_DB_SSL=require` for managed databases.
- **Embedded:** without `DATABASE_URL`, an embedded PostgreSQL (PGlite) keeps data in `RHIZEL_DATA_DIR/pg`. It's fine for a single developer, but use a real server for teams and production.
- **Sizing:** a call tree is a few KB of `jsonb`. With the defaults (3k healthy + 2k error call trees, 100k summaries, 30 days), expect well under 1 GB.

The image runs as a non-root user, keeps data in the `/data` volume, and has a `HEALTHCHECK` on `GET /api/health`.

## Configuration

| Variable | Default | |
|---|---|---|
| `PORT` / `HOSTNAME` | `4300` / `0.0.0.0` | Listen address |
| `DATABASE_URL` | – (embedded) | PostgreSQL connection string |
| `RHIZEL_DB_POOL_MAX` | `10` | Connection pool size |
| `RHIZEL_DB_SSL` | – | `require` / `true` / `no-verify` |
| `RHIZEL_RETENTION_DAYS` | `30` | Delete summaries older than this |
| `RHIZEL_DATA_DIR` | `~/.rhizel/data` (`/data` in Docker) | Embedded database folder |
| `RHIZEL_MAX_TRACES` | `3000` | Healthy call trees in memory |
| `RHIZEL_MAX_ERROR_TRACES` | `2000` | Extra budget for traces with errors |
| `RHIZEL_MAX_SUMMARIES` | `100000` | Request summaries for metrics |
| `RHIZEL_PUBLIC_URL` | request origin | Base URL used in incident links; `https://` also marks session cookies `Secure` |
| `RHIZEL_ADMIN_EMAIL` / `RHIZEL_ADMIN_PASSWORD` | – | Creates the first admin at startup when no account exists |
| `RHIZEL_TRUST_PROXY` | off | Set to `1` behind a reverse proxy that overwrites `X-Forwarded-For`, so sign-in rate limits and the audit log use the real client address |
| `RHIZEL_AI_API_KEY` | – | Key for the AI provider chosen in Admin → AI assistant |
| `SERVICENOW_INSTANCE`, `SERVICENOW_USERNAME`/`SERVICENOW_PASSWORD` or `SERVICENOW_TOKEN` | – | Enables real ServiceNow incidents |
| `SERVICENOW_ASSIGNMENT_GROUP`, `SERVICENOW_CALLER_ID`, `SERVICENOW_CATEGORY`, `SERVICENOW_CLOSE_CODE` | – | Incident defaults |

See [`rhizel/frontend/.env.example`](../rhizel/frontend/.env.example).

## Pointing apps at it

Set `RHIZEL_ENDPOINT=http://<server>:4300/api/ingest` in each instrumented app, or pass `endpoint` to `rhizel.init()`.

If an admin has turned on **Require an API key** (Admin → API keys), also set `RHIZEL_API_KEY` (or pass `apiKey`). The tracer sends it as `Authorization: Bearer slk_…`.

## Accounts and roles

- **First run:** the first visitor creates the admin account at `/welcome`. On a server others can reach, set `RHIZEL_ADMIN_EMAIL` and `RHIZEL_ADMIN_PASSWORD` instead, so nobody else can claim it first.
- **Adding people:** admins add users in Admin → Users and hand over the one-time password shown there. Rhizel doesn't send email. New users choose their own password at first sign-in.
- **Roles:**
  - **Viewer** can read everything.
  - **Member** can also create saved views, SLOs and incidents.
  - **Admin** can also manage users, API keys and team settings (AI, MCP, security, data, digest delivery).
- **Security:**
  - Passwords are hashed with scrypt.
  - Sessions are random tokens stored only as SHA-256 hashes, in an `HttpOnly`, `SameSite=Lax` cookie.
  - Sign-in is rate limited.
  - Cross-site writes are rejected.
  - Admin actions and sign-ins are recorded in Admin → Audit log.

## Notes

- **Replicas:** with an external PostgreSQL you can run several replicas behind a load balancer. Live updates fan out through LISTEN/NOTIFY and retention runs on one replica at a time. The embedded database supports a single instance only. Sign-in rate limits are kept per replica.
- **TLS:** serve Rhizel over HTTPS in production (behind your ingress or a reverse proxy that sets `X-Forwarded-Proto`), so session cookies are only sent over TLS.
