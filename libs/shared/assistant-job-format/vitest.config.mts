import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: '../../../node_modules/.vite/libs/shared/assistant-job-format',
  resolve: { tsconfigPaths: true },
  test: {
    name: 'shared-assistant-job-format',
    environment: 'node',
    watch: false,
    include: ['tests/**/*.spec.ts'],
  },
});
