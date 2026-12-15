import { defineConfig } from 'rolldown';

export default defineConfig({
  input: {
    main: 'src/main.ts',
    cli: 'src/cli.ts',
    agent: 'src/agent.ts',
    'telemetry-sender': 'src/telemetry-sender.ts',
  },
  platform: 'node',
  tsconfig: 'tsconfig.app.json',
  external: /^(?:@modelcontextprotocol\/sdk\/|zod$|socket\.io-client$|@serenity-kit\/opaque$|hash-wasm$)/,
  output: {
    dir: '../../dist/apps/personal-runtime',
    cleanDir: true,
    format: 'esm',
    entryFileNames: '[name].mjs',
    chunkFileNames: '[name]-[hash].mjs',
  },
});
