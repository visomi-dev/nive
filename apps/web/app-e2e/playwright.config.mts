import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// Nx loads Playwright configuration through Node's native TypeScript loader.
import '../../../libs/development/testing/src/loopback-origins.cjs';

import { workspaceRoot } from '@nx/devkit';
import { defineConfig, devices } from '@playwright/test';

import { playwrightPortCheck, resolvePorts } from '../../../libs/development/testing/src/lib/ports.cjs';
import { e2ePreset } from '../../../tools/e2e-impact/playwright-preset.mjs';

const { ports } = resolvePorts();
const gatewayOrigin = `http://www.nive.localhost:${ports.e2eAppGateway}`;
const authSuiteOrigin = `http://www.nive.localhost:${ports.e2eAuth}`;

const publicPages = defineConfig({
  ...e2ePreset(import.meta.dirname, { testDir: './src' }),
  use: { baseURL: gatewayOrigin, trace: 'off', serviceWorkers: 'allow' },
  webServer: [
    playwrightPortCheck('e2eAppGateway'),
    {
      command: 'node dist/apps/web/gateway/main.js',
      url: `${gatewayOrigin}/healthz`,
      cwd: workspaceRoot,
      env: {
        HOST: '127.0.0.1',
        PORT: String(ports.e2eAppGateway),
        NODE_ENV: 'test',
        DATABASE_URL: '',
        API_APP_PATH: '',
        SITE_APP_PATH: '',
        APPLICATION_APP_PATH: '',
        SITE_ORIGIN: gatewayOrigin,
        AUTH_TRUST_PROXY: '127.0.0.1',
      },
      reuseExistingServer: false,
    },
  ],
  projects: [
    {
      name: 'gateway-angular-chromium',
      metadata: {
        application: 'angular',
        authOrigin: gatewayOrigin,
        appOrigin: gatewayOrigin,
        vaultOrigin: gatewayOrigin,
        siteOrigin: gatewayOrigin,
      },
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'gateway-angular-firefox',
      testMatch: '**/local-data-cutover.spec.ts',
      use: { ...devices['Desktop Firefox'] },
    },
  ],
});

const authMode = process.env['E2E_AUTH'] === 'true';
const householdBlocks = process.env['E2E_HOUSEHOLD_BLOCKS'] ?? 'on';
const composeProvider = process.env['TEST_COMPOSE_CLI'];
const composeEnvironment: Record<string, string> = composeProvider ? { TEST_COMPOSE_CLI: composeProvider } : {};
const windows = process.platform === 'win32';
const chromiumOnlyAuthSpecs = ['**/passkeys.auth.spec.ts', '**/push-notifications.auth.spec.ts'];

if (authMode) {
  if (householdBlocks !== 'on') {
    throw new Error('The auth browser suite requires E2E_HOUSEHOLD_BLOCKS=on.');
  }

  const temporaryRoot = join(workspaceRoot, 'tmp/auth-ui-e2e');

  mkdirSync(temporaryRoot, { recursive: true });
  process.env['E2E_TELEMETRY_DIR'] ??= mkdtempSync(join(temporaryRoot, 'run-'));
}

export default defineConfig(
  authMode
    ? {
        ...e2ePreset(import.meta.dirname, { testDir: './auth' }),
        testMatch: '**/*.auth.spec.ts',
        outputDir: join(workspaceRoot, 'dist/.playwright/apps/web/app-e2e/auth-output'),
        workers: 3,
        retries: 0,
        // Keep each spec in a single CI group while workers run separate files concurrently.
        fullyParallel: false,
        timeout: 60000,
        // Tests using network routes need the browser's direct requests. Worker specs opt in.
        // Traces can include recovery words in the page and encrypted copies in HTTP bodies.
        use: {
          baseURL: authSuiteOrigin,
          trace: 'off',
          serviceWorkers: 'block',
        },
        // Playwright only supports graceful webServer signals on Unix.
        ...(windows ? { globalTeardown: './auth/support/teardown.ts' } : {}),
        webServer: [
          playwrightPortCheck('e2eAuth'),
          {
            // Keep the fixture owner as the process Playwright waits for on shutdown.
            command: `${windows ? '' : 'exec '}node --import tsx apps/web/app-e2e/auth/support/serve.ts`,
            port: ports.e2eAuth,
            cwd: workspaceRoot,
            timeout: 120000,
            reuseExistingServer: false,
            gracefulShutdown: { signal: 'SIGTERM', timeout: 60_000 },
            env: {
              TSX_TSCONFIG_PATH: join(workspaceRoot, 'apps/web/app-e2e/tsconfig.json'),
              E2E_TELEMETRY_DIR: process.env['E2E_TELEMETRY_DIR']!,
              HOUSEHOLD_BLOCKS: householdBlocks,
              HOUSEHOLD_ACCOUNTS: process.env['E2E_HOUSEHOLD_ACCOUNTS'] ?? 'off',
              ...composeEnvironment,
            },
          },
        ],
        projects: [
          {
            name: 'auth-chromium',
            use: {
              ...devices['Desktop Chrome'],
              ...(process.env['VIS745_SCREENSHOTS_DIR'] && { deviceScaleFactor: 2 }),
              ...(process.env['VIS331_SCREENSHOTS_DIR'] && { deviceScaleFactor: 2, isMobile: true, hasTouch: true }),
            },
          },
          {
            name: 'auth-firefox',
            testIgnore: [...chromiumOnlyAuthSpecs, '**/payment-reminders.auth.spec.ts'],
            use: { ...devices['Desktop Firefox'] },
          },
          {
            name: 'auth-webkit',
            testIgnore: chromiumOnlyAuthSpecs,
            use: { ...devices['Desktop Safari'] },
          },
        ],
      }
    : publicPages,
);
