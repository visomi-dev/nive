import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  resolve: { tsconfigPaths: true },
  test: {
    name: 'backend-assistant-documents-reader',
    watch: false,
    environment: 'node',
    include: ['src/**/*.spec.ts'],
  },
});
