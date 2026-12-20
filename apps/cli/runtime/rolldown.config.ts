import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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

            if (packagePath) {
              packages.add(packagePath);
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
