import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import { workspaceRoot } from '@nx/devkit';

import { resolvePorts } from './ports.cjs';

const execute = promisify(execFile);
const imageSourceLabel = 'dev.nive.testing.source';

export const testProjectPrefix = 'nive-test-';

export type TestCompose = {
  provider: 'docker' | 'podman' | 'podman-compose';
  project: string;
  directory: string;
  telemetryDirectory: string;
  app: 'web-api' | 'web-gateway';
};

export function testComposeProvider(): TestCompose['provider'] {
  const configured = process.env['TEST_COMPOSE_CLI'] ?? '';
  const provider = configured.length ? configured : 'podman';

  if (provider !== 'docker' && provider !== 'podman' && provider !== 'podman-compose') {
    throw new Error('test_compose_provider_invalid');
  }

  return provider;
}

export async function createTestCompose(
  directory: string,
  telemetryDirectory: string,
  app: TestCompose['app'],
): Promise<TestCompose> {
  return {
    provider: testComposeProvider(),
    project: basename(directory).toLowerCase(),
    directory,
    telemetryDirectory,
    app,
  };
}

export function testEngine(provider: TestCompose['provider']) {
  return provider === 'docker' ? 'docker' : 'podman';
}

export function testImageTag(root: string, app: TestCompose['app']) {
  const checkout = createHash('sha256').update(root).digest('hex').slice(0, 20);

  return `${app}-${checkout}`;
}

async function buildSource(owner: TestCompose, signal?: AbortSignal) {
  const hash = createHash('sha256');

  async function addInput(root: string, file: string) {
    signal?.throwIfAborted();
    const path = join(root, file);
    const info = await lstat(path);

    if (info.isDirectory()) {
      const children = await readdir(path);

      for (const child of children.sort()) {
        await addInput(root, join(file, child));
      }
    } else if (info.isFile() || info.isSymbolicLink()) {
      const input = info.isSymbolicLink() ? readlink(path) : readFile(path, { signal });
      const contents = await input;

      hash.update(JSON.stringify([file, info.mode]));
      hash.update(createHash('sha256').update(contents).digest());
    }
  }

  await addInput(testAppBuildContext(owner), '.');

  // The initializer still takes its migration files from the workspace context.
  for (const file of [
    'compose.yaml',
    'compose.test.yaml',
    'libs/backend/db/tools/migrate.mjs',
    'libs/backend/db/src/lib/migrations',
  ]) {
    await addInput(workspaceRoot, file);
  }

  return hash.digest('hex');
}

export async function prepareTestImages(owner: TestCompose, signal?: AbortSignal) {
  validateTestCompose(owner);
  const source = await buildSource(owner, signal);
  const tag = testImageTag(workspaceRoot, owner.app);
  const images = [`localhost/nive-test-database-init:${tag}`, `localhost/nive-test-app:${tag}`];
  const cached = await execute(
    testEngine(owner.provider),
    ['image', 'inspect', '--format', `{{index .Config.Labels "${imageSourceLabel}"}}`, ...images],
    { timeout: 30_000, signal },
  ).catch(() => undefined);

  signal?.throwIfAborted();

  if (cached?.stdout.trim() === `${source}\n${source}`) {
    return false;
  }

  await runTestCompose(owner, ['build', 'database-init', 'app'], signal, source);

  return true;
}

export function validateTestCompose(owner: TestCompose) {
  if (
    !basename(owner.directory).startsWith(testProjectPrefix) ||
    owner.project !== basename(owner.directory).toLowerCase() ||
    !['docker', 'podman', 'podman-compose'].includes(owner.provider) ||
    !['web-api', 'web-gateway'].includes(owner.app)
  ) {
    throw new Error('isolated_compose_owner_invalid');
  }
}

function testAppBuildContext(owner: TestCompose) {
  return join(owner.directory, 'app-build');
}

export async function prepareTestAppBuild(owner: TestCompose) {
  validateTestCompose(owner);
  const context = testAppBuildContext(owner);
  const appRoot = owner.app === 'web-api' ? 'apps/web/api' : 'apps/web/gateway';
  const copyOptions = { recursive: true, preserveTimestamps: true };
  const entrypoints =
    owner.app === 'web-api'
      ? ['api/main.js']
      : [
          'gateway/main.js',
          'api/app.js',
          'app/server/server.mjs',
          'vault/server/server.mjs',
          'site/server/entry.mjs',
          'realtime/app.js',
        ];

  for (const entrypoint of entrypoints) {
    try {
      await access(join(workspaceRoot, 'dist/apps/web', entrypoint));
    } catch (error) {
      process.stderr.write(`Cannot read E2E build artifacts. Run pnpm nx build ${owner.app}.\n`);

      throw error;
    }

    const [app] = entrypoint.split('/');

    await cp(join(workspaceRoot, 'dist/apps/web', app), join(context, 'prebuilt', app), copyOptions);
  }

  // Keep just the package inputs and the sources loaded by the test-only telemetry preload.
  for (const file of [
    '.dockerignore',
    'Dockerfile',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'patches',
    'tsconfig.base.json',
    `${appRoot}/tsconfig.json`,
    `${appRoot}/tsconfig.spec.json`,
    `${appRoot}/e2e/support/telemetry-preload.cjs`,
    'libs/backend/shared/src',
    'libs/backend/shared/tests/support/smtp.cjs',
    'libs/development/testing/src/telemetry.ts',
    'libs/development/testing/src/lib/playwright/support/telemetry.ts',
    'libs/development/testing/src/lib/playwright/support/telemetry-exporters.ts',
    'libs/web/backend/shared/src',
    'libs/web/shared/observability/src',
  ]) {
    await cp(join(workspaceRoot, file), join(context, file), copyOptions);
  }

  return context;
}

export function runTestCompose(
  owner: TestCompose,
  args: string[],
  signal?: AbortSignal,
  imageSource = '',
): Promise<{ stdout: string; stderr: string }> {
  validateTestCompose(owner);
  const { ports } = resolvePorts();
  const port = owner.app === 'web-api' ? ports.e2eApi : ports.e2eGateway;
  const down = args[0] === 'down';
  const commandTimeout = args[0] === 'build' ? 600_000 : 300_000;

  return execute(
    testEngine(owner.provider),
    [
      'compose',
      '--env-file',
      join(owner.directory, 'compose.env'),
      '-f',
      join(workspaceRoot, 'compose.yaml'),
      '-f',
      join(workspaceRoot, 'compose.test.yaml'),
      '-p',
      owner.project,
      ...args,
    ],
    {
      cwd: workspaceRoot,
      signal,
      // Leave time for engine fallback within the auth fixture's shutdown window.
      timeout: down ? 15_000 : commandTimeout,
      ...(down ? { killSignal: 'SIGKILL' } : {}),
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        ...(owner.provider === 'podman-compose' ? { PODMAN_COMPOSE_PROVIDER: 'podman-compose' } : {}),
        // Override ambient development settings; Compose must only reach this owned test database.
        COMPOSE_PROJECT_NAME: owner.project,
        APP_NAME: owner.app,
        TEST_APP_BUILD_CONTEXT: testAppBuildContext(owner),
        TEST_IMAGE_TAG: testImageTag(workspaceRoot, owner.app),
        TEST_IMAGE_SOURCE: imageSource,
        TEST_FIXTURE_OWNER: JSON.stringify([hostname(), process.pid, owner.directory]),
        TEST_APP_ROOT: owner.app === 'web-api' ? 'apps/web/api' : 'apps/web/gateway',
        APP_PORT: String(port),
        APP_DATABASE_URL: 'postgresql://visomi_test:synthetic-test-password@postgres:5432/visomi_auth_test',
        POSTGRES_DB: 'visomi_auth_test',
        POSTGRES_USER: 'visomi_test',
        POSTGRES_PASSWORD: 'synthetic-test-password',
        POSTGRES_PORT: '',
        REDIS_PORT: '',
        MINIO_PORT: '',
        MINIO_CONSOLE_PORT: '',
        TEST_S3_HOST_PORT: '',
        SITE_ORIGIN: `http://www.nive.localhost:${port}`,
        APP_ORIGIN: owner.app === 'web-gateway' ? `http://app.nive.localhost:${port}` : '',
        AUTH_ORIGIN: `http://${owner.app === 'web-gateway' ? 'auth.nive.localhost' : '127.0.0.1'}:${port}`,
        VAULT_ORIGIN: owner.app === 'web-gateway' ? `http://vault.nive.localhost:${port}` : '',
        LEGACY_ORIGIN: `http://legacy.old-nive.localhost:${port}`,
        APEX_ORIGIN: `http://nive.localhost:${port}`,
        AUTH_RP_ID: owner.app === 'web-gateway' ? 'nive.localhost' : '127.0.0.1',
        SESSION_SECRET: 'synthetic-e2e-only-session-secret-32-bytes',
        TEST_TELEMETRY_DIR: owner.telemetryDirectory,
        HEALTHCHECK_INTERVAL: '1s',
        HEALTHCHECK_START_PERIOD: '1s',
      },
    },
  );
}
