import { createEmbedded, createPostgres, type Db } from '../src/db/client';

/**
 * Databases a suite runs against: embedded PGlite always, and real PostgreSQL when TEST_DATABASE_URL
 * is set (CI). On real PostgreSQL each suite gets its own schema, so test files running in parallel
 * can't truncate each other's tables; the schema is dropped afterwards.
 */
export interface TestDriver {
  name: string;
  make: (suite: string) => Promise<{ db: Db; teardown: () => Promise<void> }>;
}

export const DRIVERS: TestDriver[] = [
  {
    name: 'embedded (PGlite)',
    make: async () => {
      const db = await createEmbedded();
      return { db, teardown: () => db.close() };
    },
  },
  ...(process.env.TEST_DATABASE_URL
    ? [
        {
          name: 'real PostgreSQL (TEST_DATABASE_URL)',
          make: async (suite: string) => {
            const base = process.env.TEST_DATABASE_URL!;
            const schema = `test_${suite.replace(/\W/g, '_')}_${process.pid}`;
            const admin = await createPostgres(base);
            await admin.exec(`drop schema if exists ${schema} cascade; create schema ${schema}`);
            const url = new URL(base);
            url.searchParams.set('options', `-c search_path=${schema}`);
            const db = await createPostgres(url.toString());
            return {
              db,
              teardown: async () => {
                await db.close();
                await admin.exec(`drop schema if exists ${schema} cascade`);
                await admin.close();
              },
            };
          },
        },
      ]
    : []),
];
