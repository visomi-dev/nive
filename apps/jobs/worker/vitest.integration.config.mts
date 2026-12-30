import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  resolve: { tsconfigPaths: true },
  test: {
    include: ['tests/**/*.integration.spec.ts'],
    environment: 'node',
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
