import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { defineConfig } from 'rolldown';

export default defineConfig({
  input: {
    'gonive-mcp': 'src/gonive-mcp.ts',
    main: 'src/main.ts',
    cli: 'src/cli.ts',
    agent: 'src/agent.ts',
    'telemetry-sender': 'src/telemetry-sender.ts',
  },
  platform: 'node',
  tsconfig: 'tsconfig.app.json',
  plugins: [
    {
      name: 'bundled-license-notices',
      generateBundle(_options, bundle) {
        const packages = new Set<string>();

        for (const file of Object.values(bundle)) {
          if (file.type !== 'chunk') {
            continue;
          }

          for (const id of file.moduleIds) {
            const packagePath = id.match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];

            if (!packagePath) {
              continue;
            }

            packages.add(packagePath);

            // The single-thread XLSX reader vendors a modified copy of saxen.
            if (id.endsWith('/read-excel-file/modules/xml/saxen/parser.js')) {
              const resolve = createRequire(join(packagePath, 'package.json')).resolve;

              packages.add(dirname(resolve('saxen/package.json')));
            }
          }
        }

        const notices = [...packages].map((directory) => {
          const { name, version } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
          const files = readdirSync(directory).filter((file) => /^(licen[cs]e|notice|copying)([.-]|$)/i.test(file));

          if (!files.length) {
            throw new Error(`Missing license text for bundled dependency ${name}@${version}`);
          }

          return [`${name}@${version}`, ...files.map((file) => readFileSync(join(directory, file), 'utf8'))].join(
            '\n\n',
          );
        });

        this.emitFile({
          type: 'asset',
          fileName: 'THIRD_PARTY_NOTICES.txt',
          source: notices.sort().join('\n\n---\n\n'),
        });
      },
    },
  ],
  output: {
    dir: '../../../dist/apps/cli/runtime',
    cleanDir: true,
    format: 'esm',
    sourcemap: false,
    entryFileNames: '[name].mjs',
    chunkFileNames: '[name]-[hash].mjs',
  },
});
