#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

/**
 * Ensures all database tables exist (runs migrations) and populates sample AI sources + RCA agent runs.
 *
 *   npm run seed:ai                                                     # uses DATABASE_URL (from env / .env.local) or embedded PGlite
 *   DATABASE_URL=postgres://rhizel:rhizel@localhost:5432/rhizel npm run seed:ai
 *   node scripts/seed-ai.mjs --database-url postgres://...
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: npm run seed:ai [-- --database-url postgres://... --server http://localhost:4300]');
  process.exit(0);
}

const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

// Load rhizel/frontend/.env.local or .env if present (without overriding explicit env vars)
for (const envFile of [path.join(root, 'rhizel/frontend/.env.local'), path.join(root, 'rhizel/frontend/.env')]) {
  if (!fs.existsSync(envFile)) continue;
  for (const raw of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

const dbUrl = opt('database-url') ?? process.env.DATABASE_URL?.trim();
const serverUrl = (opt('server') ?? process.env.RHIZEL_SERVER ?? 'http://localhost:4300').replace(/\/+$/, '');

if (!dbUrl) {
  // Never open an embedded PGlite folder simultaneously from a second process while `next dev` holds it.
  const health = await fetch(`${serverUrl}/api/health`)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (health?.database === 'embedded') {
    console.log(
      `[seed:ai] Running dev server detected at ${serverUrl} (embedded PostgreSQL). ` +
        `Triggered in-process migration + initial sample seed; you can also click "Load sample runs" on ${serverUrl}/ai/agents.`,
    );
    process.exit(0);
  }
}

const jiti = createJiti(import.meta.url, {
  alias: {
    'server-only': path.join(root, 'rhizel/backend/test/server-only-stub.ts'),
    '@rhizel/shared': path.join(root, 'packages/shared/src'),
  },
});

const { createEmbedded, createPostgres } = await jiti.import(path.join(root, 'rhizel/backend/src/db/client.ts'));
const { migrate } = await jiti.import(path.join(root, 'rhizel/backend/src/db/migrations.ts'));
const { seedAiSampleData } = await jiti.import(path.join(root, 'rhizel/backend/src/services/ai-sample-data.ts'));

const dataDir = process.env.RHIZEL_DATA_DIR?.trim() || path.join(os.homedir(), '.rhizel', 'data');
const db = dbUrl ? await createPostgres(dbUrl) : await createEmbedded(path.join(dataDir, 'pg'));

try {
  await migrate(db);
  const res = await seedAiSampleData(db, { upsertDemo: args.includes('--refresh') });
  console.log(`[seed:ai] Ready (${db.kind}: ${db.location}) — ${res.applicationsAdded} source apps added, ${res.runsAdded} runs added.`);
} finally {
  await db.close();
}
