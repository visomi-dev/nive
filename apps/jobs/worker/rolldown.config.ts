import { defineConfig } from 'rolldown';

import metadata from './package.json' with { type: 'json' };

// Bundle the child schemas so the process only needs read access to the build directory.
const dependencies = Object.keys(metadata.dependencies).filter((name) => name !== 'zod');

export default defineConfig({
  input: { main: 'src/main.ts', 'assistant-child': 'src/assistant-child.ts' },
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
  ],
  output: { dir: '../../../dist/apps/jobs/worker', cleanDir: true, format: 'es', sourcemap: true },
});
