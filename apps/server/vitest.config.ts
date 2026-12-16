import { defineConfig } from 'vitest/config';

/** A database server (TEST_DB postgres, mysql) answers DDL more slowly than SQLite, more so under parallel tests. */
const serverDb = (process.env.TEST_DB ?? 'sqlite').trim().toLowerCase() !== 'sqlite';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    ...(serverDb && { testTimeout: 30_000, hookTimeout: 30_000 }),
  },
});
