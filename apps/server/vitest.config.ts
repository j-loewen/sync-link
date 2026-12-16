import { defineConfig } from 'vitest/config';

/**
 * A database server (TEST_DB postgres, mysql, ...) answers DDL more slowly than SQLite, more so under
 * parallel tests; Oracle (Free: 2 CPU threads, a user per test) most.
 */
const testDb = (process.env.TEST_DB ?? 'sqlite').trim().toLowerCase();
const timeout = testDb === 'sqlite' ? undefined : testDb === 'oracle' ? 60_000 : 30_000;

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    ...(timeout && { testTimeout: timeout, hookTimeout: timeout }),
  },
});
