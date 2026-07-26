import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // testcontainers pulls + boots a real Postgres per db test file
    hookTimeout: 180_000,
    testTimeout: 30_000,
  },
});
