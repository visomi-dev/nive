import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';

import { expect, test } from 'vitest';

import { type CiSelection, e2eNxArgs } from './execution';

const cwd = resolve(import.meta.dirname, '../..');
const stressSelection = {
  project: 'web-app-e2e',
  browser: 'auth-firefox',
  repeatEach: 3,
  specs: ['apps/web/app-e2e/auth/configured-vault-reload.auth.spec.ts'],
} satisfies CiSelection;

test('passes the auth stress options and quoted spec filter through Nx args', () => {
  expect(e2eNxArgs(stressSelection)).toEqual([
    'nx',
    'run',
    'web-app-e2e:e2e',
    '--configuration=auth',
    String.raw`--args="--fail-on-flaky-tests --project=auth-firefox --repeat-each=3 --retries=0 '/\x61pps\/web\/app\x2de2e\/auth\/configured\x2dvault\x2dreload\.auth\.spec\.ts$'"`,
  ]);
});

test.each<CiSelection & { specs: string[] }>([
  { project: 'web-app-e2e', browser: '', specs: ['apps/web/app-e2e/src/auth-links.spec.ts'] },
  {
    project: 'web-gateway',
    browser: '',
    specs: ['apps/web/gateway/e2e/authentication.e2e.spec.ts', 'apps/web/gateway/e2e/telemetry.e2e.spec.ts'],
  },
  { project: 'web-api', browser: '', specs: ['apps/web/api/e2e/http-security.e2e.spec.ts'] },
  { project: 'web-site', browser: '', specs: ['apps/web/site/e2e/website.spec.ts'] },
  {
    project: 'web-site',
    browser: '',
    specs: ['apps/web/site/e2e/website.spec.ts', 'apps/web/site/e2e/telemetry.spec.ts'],
  },
  {
    project: 'web-app-e2e',
    browser: 'auth-chromium',
    group: '1/3',
    specs: [
      'apps/web/app-e2e/auth/vault-recovery-device-lost.auth.spec.ts',
      'apps/web/app-e2e/auth/vault-recovery-device-retired.auth.spec.ts',
    ],
  },
  stressSelection,
])(
  '$project lists only $specs through Nx',
  (selection) => {
    const directory = mkdtempSync(join(tmpdir(), 'e2e-impact-'));
    const reportPath = join(directory, 'report.json');

    try {
      execFileSync(
        'pnpm',
        [
          ...e2eNxArgs(selection),
          '--command=playwright test --list --reporter=json',
          '--excludeTaskDependencies',
          '--skipNxCache',
          '--output-style=static',
        ],
        {
          cwd,
          env: { ...process.env, CI: 'true', E2E_TELEMETRY_DIR: directory, PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath },
          timeout: 30_000,
        },
      );

      const report: {
        config: {
          rootDir: string;
          failOnFlakyTests: boolean;
          projects: { name: string; repeatEach: number; retries: number }[];
        };
        suites: { file: string }[];
      } = JSON.parse(readFileSync(reportPath, 'utf8'));
      const files = report.suites.map(({ file }) =>
        relative(cwd, resolve(report.config.rootDir, file)).split(sep).join('/'),
      );

      expect(files.sort()).toEqual([...selection.specs].sort());

      if (selection.repeatEach) {
        expect(report.config.failOnFlakyTests).toBe(true);
        expect(report.config.projects).toContainEqual(
          expect.objectContaining({ name: selection.browser, repeatEach: selection.repeatEach, retries: 0 }),
        );
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  35_000,
);
