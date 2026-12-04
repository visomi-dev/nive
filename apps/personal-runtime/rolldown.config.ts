import { defineConfig } from 'rolldown';

export default defineConfig({
  input: { main: 'src/main.ts', cli: 'src/cli.ts' },
  platform: 'node',
  tsconfig: 'tsconfig.app.json',
  external: /^(?:@modelcontextprotocol\/sdk\/|zod$|socket\.io-client$)/,
  output: {
    dir: '../../dist/apps/personal-runtime',
    cleanDir: true,
    format: 'esm',
    entryFileNames: '[name].mjs',
  },
});
