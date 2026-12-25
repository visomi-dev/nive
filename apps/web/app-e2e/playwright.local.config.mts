import { join } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';

process.env['E2E_AUTH'] = 'true';

// The browser suite reads E2E_AUTH while it loads.
const { href } = new URL('./playwright.config.mts', import.meta.url);
const suite: { default: PlaywrightTestConfig } = await import(href);

/** Reuses the browser suite's disposable services, prepares one account and stays open. */
export default defineConfig({
  ...suite.default,
  testDir: './local',
  testMatch: 'try.ts',
  outputDir: join(workspaceRoot, 'dist/.playwright/apps/web/app-e2e/local-output'),
  workers: 1,
  timeout: 0,
  reporter: 'dot',
  // The test stays open, so a missing control must fail on its own.
  use: { ...suite.default.use, actionTimeout: 60_000, navigationTimeout: 60_000 },
  projects: [{ name: 'local', use: { ...devices['Desktop Chrome'] } }],
});
