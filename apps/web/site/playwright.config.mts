// Nx loads Playwright configuration through Node's native TypeScript loader.
import '../../../libs/development/testing/src/loopback-origins.cjs';

import { workspaceRoot } from '@nx/devkit';
import { nxE2EPreset } from '@nx/playwright/preset';
import { defineConfig, devices } from '@playwright/test';

import { playwrightPortCheck, resolvePorts } from '../../../libs/development/testing/src/lib/ports.cjs';

const { ports } = resolvePorts();
const origin = `http://www.nive.localhost:${ports.e2eSite}`;

export default defineConfig({
  ...nxE2EPreset(import.meta.dirname, { testDir: './e2e' }),
  use: { baseURL: origin, trace: 'off' },
  webServer: [
    playwrightPortCheck('e2eSite'),
    {
      command: 'node dist/apps/web/gateway/main.js',
      url: `${origin}/en/`,
      cwd: workspaceRoot,
      env: {
        HOST: '127.0.0.1',
        PORT: String(ports.e2eSite),
        NODE_ENV: 'test',
        DATABASE_URL: '',
        API_APP_PATH: '',
        SITE_APP_PATH: '',
        APPLICATION_APP_PATH: '',
        AUTH_APP_PATH: '',
        SITE_ORIGIN: origin,
      },
      reuseExistingServer: false,
    },
  ],
  projects: [
    {
      name: 'astro-telemetry-chromium',
      testMatch: '**/telemetry.spec.ts',
      metadata: { application: 'astro' },
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'astro-express-chromium',
      testIgnore: '**/telemetry.spec.ts',
      // These checks need an unused intake budget before the remaining pages generate background reports.
      dependencies: ['astro-telemetry-chromium'],
      metadata: { application: 'astro' },
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
