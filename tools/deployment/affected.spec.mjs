import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const cases = [
  ['styles.base.css', 'e2e', ['web-app-e2e', 'web-gateway', 'web-site']],
  ['libs/web/frontend/ui/src/lib/forms.ts', 'e2e', ['web-app-e2e', 'web-gateway', 'web-site']],
  [
    'libs/web/frontend/ui/src/lib/forms.ts',
    'lint',
    [
      'web-account',
      'web-app-e2e',
      'web-auth',
      'web-frontend-angular',
      'web-frontend-ui',
      'web-gateway',
      'web-site',
      'web-vault',
    ],
  ],
  ['libs/web/frontend/ui/src/lib/forms.ts', 'container-check', ['web-gateway']],
  ['libs/web/frontend/angular/src/ui/theme/theme.ts', 'e2e', ['web-app-e2e', 'web-gateway', 'web-site']],
  ['apps/web/site/src/components/theme-select.astro', 'e2e', ['web-app-e2e', 'web-gateway', 'web-site']],
  ['apps/web/gateway/src/app.ts', 'e2e', ['web-app-e2e', 'web-gateway', 'web-site']],
  ['apps/web/api/src/app.ts', 'e2e', ['web-api', 'web-app-e2e', 'web-gateway', 'web-site']],
  ['.railway/railway.ts', 'deployment-check', ['web-gateway']],
  ['.railway/jaeger.yaml', 'container-check', ['web-gateway']],
  ['.railway/jaeger.yaml', 'jaeger-check', ['web-gateway']],
  ['tools/deployment/smoke.mjs', 'deployment-check', ['web-gateway']],
  ['tools/deployment/smoke.mjs', 'container-check', ['web-gateway']],
  ['libs/backend/db/src/lib/database.ts', 'container-check', ['web-gateway']],
  ['Dockerfile', 'container-check', ['web-gateway']],
  ['assets/brand/email/v1/nive.png', 'container-check', ['web-gateway']],
  ['assets/brand/bimi/v1/nive.svg', 'container-check', ['web-gateway']],
  ['assets/brand/public.json', 'container-check', ['web-gateway']],
  ['tools/branding/check.mjs', 'container-check', ['web-gateway']],
  ['apps/web/app/account/src/app/app.ts', 'container-check', ['web-gateway']],
  ['README.md', 'e2e', []],
  ['README.md', 'test', []],
  ['.github/workflows/ci.yml', 'e2e', []],
  ['.github/workflows/ci.yml', 'test', []],
];

for (const [file, target, expected] of cases) {
  test(`${file} selects the required ${target} projects`, () => {
    const result = execFileSync(
      'pnpm',
      ['nx', 'show', 'projects', '--affected', '-t', target, '--files', file, '--json'],
      {
        cwd,
        env: { ...process.env, NX_DAEMON: 'false' },
        encoding: 'utf8',
        timeout: 30000,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    assert.deepEqual(JSON.parse(result).sort(), expected);
  });
}
