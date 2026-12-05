import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, readlink } from 'node:fs/promises';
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

async function buildSource(signal?: AbortSignal) {
  const { stdout } = await execute('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: workspaceRoot,
    maxBuffer: 10 * 1024 * 1024,
    signal,
  });
  const files = [...new Set(stdout.split('\0').filter(Boolean))].sort();
  const hash = createHash('sha256');

  for (const file of files) {
    signal?.throwIfAborted();
    const path = join(workspaceRoot, file);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }

      // Deleted tracked files are still present in the index listing.
      return undefined;
    });

    if (info?.isFile() || info?.isSymbolicLink()) {
      const read = info.isSymbolicLink() ? readlink(path) : readFile(path);
      const contents = await read;

      hash.update(JSON.stringify([file, info.mode]));
      hash.update(createHash('sha256').update(contents).digest());
    }
  }

  return hash.digest('hex');
}

export async function prepareTestImages(owner: TestCompose, signal?: AbortSignal) {
  validateTestCompose(owner);
  const source = await buildSource(signal);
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

export function runTestCompose(
  owner: TestCompose,
  args: string[],
  signal?: AbortSignal,
  imageSource = '',
): Promise<{ stdout: string; stderr: string }> {
  validateTestCompose(owner);
  const { ports } = resolvePorts();
  const port = owner.app === 'web-api' ? ports.e2eApi : ports.e2eGateway;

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
      // Match the HTTP readiness window for cold builds; keep routine Compose commands bounded.
      timeout: args[0] === 'build' ? 600000 : 300000,
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        ...(owner.provider === 'podman-compose' ? { PODMAN_COMPOSE_PROVIDER: 'podman-compose' } : {}),
        // Override ambient development settings; Compose must only reach this owned test database.
        COMPOSE_PROJECT_NAME: owner.project,
        APP_NAME: owner.app,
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
        AUTH_ORIGIN: `http://127.0.0.1:${port}`,
        AUTH_RP_ID: '127.0.0.1',
        SESSION_SECRET: 'synthetic-e2e-only-session-secret-32-bytes',
        TEST_TELEMETRY_DIR: owner.telemetryDirectory,
        HEALTHCHECK_INTERVAL: '1s',
        HEALTHCHECK_START_PERIOD: '1s',
      },
    },
  );
}
