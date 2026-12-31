import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

import { defineConfig } from 'rolldown';

import metadata from './package.json' with { type: 'json' };

// Bundle the child schemas so the process only needs read access to the build directory.
const dependencies = Object.keys(metadata.dependencies).filter((name) => name !== 'zod');
const outputDir = '../../../dist/apps/jobs/worker';

export default defineConfig({
  input: {
    main: 'src/main.ts',
    'assistant-child': 'src/assistant-child.ts',
    'pdf-reader': 'src/pdf-reader.ts',
    'pdf-child': '../../../libs/backend/assistant-documents-reader/src/child.ts',
  },
  platform: 'node',
  tsconfig: 'tsconfig.app.json',
  external: (id) => dependencies.some((dependency) => id === dependency || id.startsWith(`${dependency}/`)),
  plugins: [
    {
      name: 'worker-package-metadata',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'package.json',
          source: `${JSON.stringify({ ...metadata, main: './main.js' }, null, 2)}\n`,
        });
      },
    },
    {
      name: 'pdf-process-isolation',
      writeBundle() {
        execFileSync('cc', [
          '-O2',
          '-Wall',
          '-Wextra',
          '-Werror',
          'tools/pdf-isolate.c',
          '-o',
          resolve(outputDir, 'pdf-isolate'),
        ]);
      },
    },
  ],
  output: { dir: outputDir, cleanDir: true, format: 'es', sourcemap: true },
});
