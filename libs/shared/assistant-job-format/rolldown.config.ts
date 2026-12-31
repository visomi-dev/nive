import { defineConfig } from 'rolldown';

export default defineConfig({
  input: { index: 'src/index.ts' },
  platform: 'neutral',
  tsconfig: 'tsconfig.lib.json',
  output: {
    dir: '../../../dist/libs/shared/assistant-job-format',
    entryFileNames: '[name].mjs',
    cleanDir: true,
    format: 'es',
    sourcemap: true,
  },
});
