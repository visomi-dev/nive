import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import { defineConfig } from '@playwright/test';

import { playwrightPortCheck, resolvePorts } from '../../../libs/development/testing/src/lib/ports.cjs';
import { e2ePreset } from '../../../tools/e2e-impact/playwright-preset.mjs';

const { ports } = resolvePorts();
const origin = `http://127.0.0.1:${ports.e2eApi}`;

const temporaryRoot = join(workspaceRoot, 'tmp/api-e2e');

mkdirSync(temporaryRoot, { recursive: true });
const telemetryDirectory = process.env.E2E_TELEMETRY_DIR ?? mkdtempSync(join(temporaryRoot, 'run-'));

process.env.E2E_TELEMETRY_DIR = telemetryDirectory;

export default defineConfig({
  ...e2ePreset(import.meta.dirname, { testDir: './e2e' }),
  testMatch: '**/*.e2e.spec.ts',
  globalTeardown: './e2e/support/teardown.ts',
  workers: 1,
  use: { baseURL: origin, trace: 'off' },
  webServer: [
    playwrightPortCheck('e2eApi'),
    {
      // Readiness includes a cold container build, database initialization and process startup.
      timeout: 600000,
      command: 'exec node --import tsx apps/web/api/e2e/support/serve.ts',
      url: origin,
      reuseExistingServer: false,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 30_000 },
      cwd: workspaceRoot,
      env: {
        TSX_TSCONFIG_PATH: join(workspaceRoot, 'apps/web/api/tsconfig.spec.json'),
        HOST: '127.0.0.1',
        PORT: String(ports.e2eApi),
        NODE_ENV: 'test',
        AUTH_TRUST_PROXY: '',
        E2E_TELEMETRY_DIR: telemetryDirectory,
        NODE_OPTIONS: `--require ${join(workspaceRoot, 'apps/web/api/e2e/support/telemetry-preload.cjs')}`,
      },
    },
  ],
  projects: [{ name: 'api' }],
});
