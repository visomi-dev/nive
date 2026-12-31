import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { matchesGlob } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createProjectGraphAsync } from '@nx/devkit';
import { createRailwayContext, project } from 'railway/iac';

import railwayConfig from '../../.railway/railway';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const defineProduction = railwayConfig.default ?? railwayConfig;
const production = await defineProduction(
  createRailwayContext({ projectName: 'nive', environment: 'production' }),
  project,
);
const services = new Map(
  production.resources.filter(({ type }) => type === 'service').map((node) => [node.name, node]),
);

test('declares a private reminder worker sharing the gateway source and Web Push keys', () => {
  const gateway = services.get('web-gateway');
  const worker = services.get('payment-reminders-worker');

  assert.ok(gateway);
  assert.ok(worker);
  assert.deepEqual(worker.source, gateway.source);
  assert.equal(worker.build.builder, 'DOCKERFILE');
  assert.equal(worker.build.dockerfilePath, gateway.build.dockerfilePath);
  assert.equal(worker.networking, undefined);
  assert.deepEqual(worker.tracing, { enabled: false });
  assert.deepEqual(worker.deploy, {
    multiRegionConfig: { 'us-east4-eqdc4a': { numReplicas: 1 } },
    limitOverride: { containers: { memoryBytes: 268435456 } },
    restartPolicyType: 'ON_FAILURE',
    restartPolicyMaxRetries: 3,
    drainingSeconds: 17,
    sleepApplication: false,
  });
  assert.deepEqual(gateway.deploy.preDeployCommand, ['node libs/backend/db/tools/migrate.mjs']);
  assert.deepEqual(gateway.variables.PAYMENT_REMINDERS, { type: 'literal', value: 'on' });
  assert.deepEqual(gateway.variables.WEB_PUSH_PUBLIC_KEY, { type: 'preserve' });
  assert.deepEqual(gateway.variables.WEB_PUSH_PRIVATE_KEY, { type: 'preserve' });
  assert.deepEqual(worker.variables, {
    APP_NAME: { type: 'literal', value: 'jobs-worker' },
    PAYMENT_REMINDERS: { type: 'literal', value: 'on' },
    DATABASE_URL: { type: 'reference', resource: 'service.Postgres', output: 'DATABASE_URL' },
    WEB_PUSH_PUBLIC_KEY: { type: 'reference', resource: 'service.web-gateway', output: 'WEB_PUSH_PUBLIC_KEY' },
    WEB_PUSH_PRIVATE_KEY: { type: 'reference', resource: 'service.web-gateway', output: 'WEB_PUSH_PRIVATE_KEY' },
    OTEL_EXPORTER_OTLP_ENDPOINT: gateway.variables.OTEL_EXPORTER_OTLP_ENDPOINT,
    OTEL_EXPORTER_OTLP_PROTOCOL: gateway.variables.OTEL_EXPORTER_OTLP_PROTOCOL,
    OTEL_EXPORTER_OTLP_HEADERS: gateway.variables.OTEL_EXPORTER_OTLP_HEADERS,
  });
});

test('Railway watches the full project roots of both application builds and their dependencies', async () => {
  const { nodes, dependencies } = await createProjectGraphAsync();
  const missing = [];

  for (const [service, application] of [
    ['web-gateway', 'web-gateway'],
    ['payment-reminders-worker', 'jobs-worker'],
  ]) {
    const { watchPatterns } = services.get(service).build;
    const projects = new Set([application]);

    for (const name of projects) {
      const { root } = nodes[name].data;
      const isWatched = watchPatterns.some((pattern) => pattern.endsWith('/**') && matchesGlob(`/${root}/`, pattern));

      if (!isWatched) {
        missing.push(`${service} must watch /${root}/**`);
      }

      // Nx includes test imports in its graph. This library only supplies fixtures and test runners.
      const workspaceDependencies = dependencies[name].filter(
        ({ target }) => nodes[target] && target !== 'dev-testing',
      );

      for (const { target } of workspaceDependencies) {
        projects.add(target);
      }
    }
  }

  assert.deepEqual(missing, []);
});

const cases = [
  ['styles.base.css', 'e2e', ['web-app-e2e', 'web-gateway', 'web-site']],
  ['libs/web/frontend/ui/src/lib/forms.ts', 'e2e', ['web-app-e2e', 'web-gateway', 'web-site']],
  [
    'libs/web/frontend/ui/src/lib/forms.ts',
    'lint',
    [
      'web-app',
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
  ['apps/jobs/worker/src/main.ts', 'deployment-check', ['web-gateway']],
  ['libs/backend/assistant/src/lib/runner.ts', 'deployment-check', ['web-gateway']],
  ['libs/backend/notifications/src/lib/payment-sender.ts', 'deployment-check', ['web-gateway']],
  ['.railway/jaeger.yaml', 'container-check', ['web-gateway']],
  ['.railway/jaeger.yaml', 'jaeger-check', ['web-gateway']],
  ['tools/deployment/smoke.mjs', 'deployment-check', ['web-gateway']],
  ['tools/deployment/smoke.mjs', 'container-check', ['web-gateway']],
  ['libs/backend/db/src/lib/database.ts', 'container-check', ['web-gateway']],
  ['Dockerfile', 'container-check', ['web-gateway']],
  ['assets/brand/email/v4/nive.png', 'container-check', ['web-gateway']],
  ['assets/brand/bimi/v3/nive.svg', 'container-check', ['web-gateway']],
  ['assets/brand/public.json', 'container-check', ['web-gateway']],
  ['tools/branding/check.mjs', 'container-check', ['web-gateway']],
  ['apps/web/app/src/app/app.ts', 'container-check', ['web-gateway']],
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
