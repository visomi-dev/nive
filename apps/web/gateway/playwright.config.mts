// Nx loads Playwright configuration through Node's native TypeScript loader.
import '../../../libs/development/testing/src/loopback-origins.cjs';

import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import { defineConfig } from '@playwright/test';

import { playwrightPortCheck, resolvePorts } from '../../../libs/development/testing/src/lib/ports.cjs';
import { e2ePreset } from '../../../tools/e2e-impact/playwright-preset.mjs';

const { ports } = resolvePorts();
const origin = `http://www.nive.localhost:${ports.e2eGateway}`;

const temporaryRoot = join(workspaceRoot, 'tmp/api-e2e');

mkdirSync(temporaryRoot, { recursive: true });
const directory = process.env.E2E_TELEMETRY_DIR ?? mkdtempSync(join(temporaryRoot, 'gateway-run-'));

process.env.E2E_TELEMETRY_DIR = directory;

export default defineConfig({
  ...e2ePreset(import.meta.dirname, { testDir: './e2e' }),
  testMatch: '**/*.e2e.spec.ts',
  globalTeardown: './e2e/support/teardown.ts',
  workers: 1,
  use: { baseURL: origin, trace: 'off' },
  webServer: [
    playwrightPortCheck('e2eGateway'),
    {
      // Readiness includes a cold container build, database initialization and process startup.
      timeout: 600000,
      command: 'exec node --import tsx apps/web/gateway/e2e/support/serve.ts',
      url: `${origin}/healthz`,
      reuseExistingServer: false,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 30_000 },
      cwd: workspaceRoot,
      env: {
        TSX_TSCONFIG_PATH: join(workspaceRoot, 'apps/web/gateway/tsconfig.spec.json'),
        HOST: '127.0.0.1',
        PORT: String(ports.e2eGateway),
        NODE_ENV: 'test',
        AUTH_TRUST_PROXY: '',
        E2E_TELEMETRY_DIR: directory,
        NODE_OPTIONS: `--require ${join(workspaceRoot, 'apps/web/gateway/e2e/support/telemetry-preload.cjs')}`,
      },
    },
  ],
  projects: [{ name: 'gateway' }],
});
