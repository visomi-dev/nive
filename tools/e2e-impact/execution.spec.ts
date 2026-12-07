import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';

import { expect, test } from 'vitest';

import { type CiSelection, e2eNxArgs } from './execution';

const cwd = resolve(import.meta.dirname, '../..');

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
    shard: '1/2',
    specs: ['apps/web/app-e2e/auth/access.auth.spec.ts'],
  },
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
          env: { ...process.env, E2E_TELEMETRY_DIR: directory, PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath },
          timeout: 30_000,
        },
      );

      const report: { config: { rootDir: string }; suites: { file: string }[] } = JSON.parse(
        readFileSync(reportPath, 'utf8'),
      );
      const files = report.suites.map(({ file }) =>
        relative(cwd, resolve(report.config.rootDir, file)).split(sep).join('/'),
      );

      expect(files.sort()).toEqual([...selection.specs].sort());
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  35_000,
);
