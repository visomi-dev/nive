import { defineConfig } from 'rolldown';

import metadata from './package.json' with { type: 'json' };

const dependencies = Object.keys(metadata.dependencies);

export default defineConfig({
  input: { main: 'src/main.ts' },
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
