import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // `server-only` throws outside a React Server environment; tests run plain Node
      'server-only': path.resolve(__dirname, 'test/server-only-stub.ts'),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: {
      RHIZEL_DATA_DIR: path.join(os.tmpdir(), `rhizel-test-${process.pid}`),
      RHIZEL_MAX_TRACES: '5',
      RHIZEL_MAX_ERROR_TRACES: '3',
      RHIZEL_MAX_SUMMARIES: '1000',
      RHIZEL_DB_POOL_MAX: '4',
      // fake value so the internal AI API is switched on in tests
      RHIZEL_AI_SERVICE_TOKEN: 'test-service-token-not-a-secret',
    },
  },
});
