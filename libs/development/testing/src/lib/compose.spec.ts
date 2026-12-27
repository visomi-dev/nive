import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { access, cp, lstat, readdir, readFile, readlink } from 'node:fs/promises';

import { workspaceRoot } from '@nx/devkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestCompose, prepareTestAppBuild, prepareTestImages, runTestCompose, testImageTag } from './compose';
import type { TestCompose } from './compose';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('node:fs/promises', () => ({
  access: vi.fn(),
  cp: vi.fn(),
  lstat: vi.fn(),
  readdir: vi.fn(),
  readFile: vi.fn(),
  readlink: vi.fn(),
}));

const owner: TestCompose = {
  provider: 'docker',
  directory: '/synthetic/nive-test-owned',
  project: 'nive-test-owned',
  telemetryDirectory: '/synthetic/telemetry',
  app: 'web-api',
};

function stats(kind: 'file' | 'link' | 'directory' | 'other'): Stats {
  return {
    mode: 0o644,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'directory',
    isSymbolicLink: () => kind === 'link',
  } as Stats;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('TEST_COMPOSE_CLI', undefined);
  vi.stubEnv('DEV_PORT_BASE', '31000');
  vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
    (args.at(-1) as (error: null, output: object) => void)(null, { stdout: '', stderr: '' });
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('test app build context', () => {
  it.each([
    { app: 'web-api', directory: 'api', artifacts: ['api'] },
    {
      app: 'web-gateway',
      directory: 'gateway',
      artifacts: ['gateway', 'api', 'app', 'auth', 'vault', 'site', 'realtime'],
    },
  ] as const)('stages the host artifacts and preload for $app', async ({ app, directory, artifacts }) => {
    const context = await prepareTestAppBuild({ ...owner, app });
    const copyOptions = { recursive: true, preserveTimestamps: true };
    const copiedArtifacts = vi
      .mocked(cp)
      .mock.calls.filter(([, target]) => String(target).startsWith(`${context}/prebuilt/`));

    expect(context).toBe(`${owner.directory}/app-build`);
    expect(copiedArtifacts).toEqual(
      artifacts.map((artifact) => [
        `${workspaceRoot}/dist/apps/web/${artifact}`,
        `${context}/prebuilt/${artifact}`,
        copyOptions,
      ]),
    );
    expect(cp).toHaveBeenCalledWith(`${workspaceRoot}/.dockerignore`, `${context}/.dockerignore`, copyOptions);
    expect(cp).toHaveBeenCalledWith(
      `${workspaceRoot}/apps/web/${directory}/e2e/support/telemetry-preload.cjs`,
      `${context}/apps/web/${directory}/e2e/support/telemetry-preload.cjs`,
      copyOptions,
    );
  });

  it('reports how to build the app when its host entrypoint is missing', async () => {
    const failure = new Error('missing entrypoint');
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    vi.mocked(access).mockRejectedValueOnce(failure);

    await expect(prepareTestAppBuild(owner)).rejects.toBe(failure);

    expect(access).toHaveBeenCalledExactlyOnceWith(`${workspaceRoot}/dist/apps/web/api/main.js`);
    expect(write).toHaveBeenCalledExactlyOnceWith('Cannot read E2E build artifacts. Run pnpm nx build web-api.\n');
    expect(cp).not.toHaveBeenCalled();
  });
});

describe('test Compose command ownership', () => {
  it('shares tags across runs and isolates the app and checkout', () => {
    const api = testImageTag('/synthetic/checkout', 'web-api');

    expect(testImageTag('/synthetic/checkout', 'web-api')).toBe(api);
    expect(testImageTag('/synthetic/other-checkout', 'web-api')).not.toBe(api);
    expect(testImageTag('/synthetic/checkout', 'web-gateway')).not.toBe(api);
  });

  it('reuses both images when their build inputs match', async () => {
    vi.mocked(lstat).mockResolvedValue(stats('directory'));
    vi.mocked(readdir).mockResolvedValue([]);

    const digest = createHash('sha256').digest('hex');

    vi.mocked(execFile).mockImplementation(((command: unknown, ...args: unknown[]) => {
      const stdout = command === 'docker' ? `${digest}\n${digest}\n` : '';

      (args.at(-1) as (error: null, output: object) => void)(null, { stdout, stderr: '' });
    }) as never);

    await expect(prepareTestImages(owner)).resolves.toBe(false);

    expect(vi.mocked(execFile).mock.calls.map(([, args]) => args?.[0])).toEqual(['image']);
  });

  it('builds missing images with a digest of the prebuilt app and initializer inputs', async () => {
    vi.mocked(lstat)
      .mockResolvedValue(stats('file'))
      .mockResolvedValueOnce(stats('directory'))
      .mockResolvedValueOnce(stats('link'))
      .mockResolvedValueOnce(stats('other'));
    vi.mocked(readdir).mockResolvedValueOnce(['main.js', 'current.js', 'ignored'] as never);
    vi.mocked(readlink).mockResolvedValue('main.js');
    vi.mocked(readFile).mockResolvedValue(Buffer.from('synthetic-source'));
    vi.mocked(execFile).mockImplementationOnce(((
      _command: string,
      _args: string[],
      _options: object,
      callback: (error: Error) => void,
    ) => callback(new Error('synthetic_missing_image'))) as never);
    const { signal } = new AbortController();

    await expect(prepareTestImages(owner, signal)).resolves.toBe(true);

    expect(readFile).toHaveBeenCalledWith(`${owner.directory}/app-build/main.js`, { signal });
    expect(readFile).toHaveBeenCalledWith(`${workspaceRoot}/libs/backend/db/tools/migrate.mjs`, { signal });
    expect(readlink).toHaveBeenCalledWith(`${owner.directory}/app-build/current.js`);
    expect(readFile).not.toHaveBeenCalledWith(`${owner.directory}/app-build/ignored`, { signal });
    expect(execFile).toHaveBeenLastCalledWith(
      'docker',
      expect.arrayContaining(['build', 'database-init', 'app']),
      expect.objectContaining({
        env: expect.objectContaining({ TEST_IMAGE_SOURCE: expect.stringMatching(/^[0-9a-f]{64}$/) }),
        signal,
      }),
      expect.any(Function),
    );
  });

  it('surfaces unexpected build input errors before inspecting or building images', async () => {
    const failure = Object.assign(new Error('unreadable'), { code: 'EACCES' });

    vi.mocked(lstat).mockRejectedValueOnce(failure);

    await expect(prepareTestImages(owner)).rejects.toBe(failure);

    expect(execFile).not.toHaveBeenCalled();
  });

  it.each(['docker', 'podman', 'podman-compose'] as const)('honors the explicit %s provider', async (provider) => {
    vi.stubEnv('TEST_COMPOSE_CLI', provider);
    const resource = await createTestCompose(owner.directory, owner.telemetryDirectory, 'web-gateway');

    expect(resource).toEqual({
      ...owner,
      provider,
      app: 'web-gateway',
    });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('defaults to Podman Compose without consulting a daemon or starting services', async () => {
    const resource = await createTestCompose(owner.directory, owner.telemetryDirectory, 'web-api');

    expect(resource.provider).toBe('podman');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('rejects an unsupported provider instead of interpreting a shell command', async () => {
    vi.stubEnv('TEST_COMPOSE_CLI', 'synthetic; unsafe');

    await expect(createTestCompose(owner.directory, owner.telemetryDirectory, 'web-api')).rejects.toThrow(
      'test_compose_provider_invalid',
    );

    expect(execFile).not.toHaveBeenCalled();
  });

  it('allows a cold application build the full HTTP readiness window', async () => {
    await runTestCompose(owner, ['build', 'database-init', 'app']);

    expect(execFile).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['build', 'database-init', 'app']),
      expect.objectContaining({ timeout: 600000 }),
      expect.any(Function),
    );
  });

  it.each(['web-api', 'web-gateway'] as const)('isolates %s from ambient development settings', async (app) => {
    vi.stubEnv('APP_DATABASE_URL', 'postgresql://synthetic-development/never-use');
    vi.stubEnv('POSTGRES_DB', 'synthetic-development');
    vi.stubEnv('TEST_S3_HOST_PORT', '9555');

    await runTestCompose({ ...owner, app }, ['up', '-d', '--build', 'app']);

    const [command, args, options] = vi.mocked(execFile).mock.calls[0] as unknown as [
      string,
      string[],
      { env: Record<string, string>; timeout: number },
    ];

    expect(command).toBe('docker');
    expect(options.timeout).toBe(300000);
    expect(args).toEqual(
      expect.arrayContaining([
        'compose',
        '--env-file',
        `${owner.directory}/compose.env`,
        '-p',
        owner.project,
        'up',
        '-d',
        '--build',
        'app',
      ]),
    );
    expect(options.env).toMatchObject({
      APP_NAME: app,
      APP_ORIGIN: app === 'web-gateway' ? 'http://app.nive.localhost:31015' : '',
      TEST_APP_BUILD_CONTEXT: `${owner.directory}/app-build`,
      TEST_IMAGE_TAG: expect.stringMatching(new RegExp(`^${app}-[0-9a-f]{20}$`)),
      TEST_APP_ROOT: app === 'web-api' ? 'apps/web/api' : 'apps/web/gateway',
      APP_PORT: app === 'web-api' ? '31014' : '31015',
      AUTH_ORIGIN: app === 'web-api' ? 'http://127.0.0.1:31014' : 'http://auth.nive.localhost:31015',
      VAULT_ORIGIN: app === 'web-api' ? 'http://127.0.0.1:31014' : 'http://vault.nive.localhost:31015',
      SITE_ORIGIN: `http://www.nive.localhost:${app === 'web-api' ? '31014' : '31015'}`,
      POSTGRES_DB: 'visomi_auth_test',
      POSTGRES_PORT: '',
      TEST_S3_HOST_PORT: '',
      APP_DATABASE_URL: 'postgresql://visomi_test:synthetic-test-password@postgres:5432/visomi_auth_test',
      TEST_TELEMETRY_DIR: owner.telemetryDirectory,
    });
  });

  it('selects the requested provider through Podman Compose with the owned project', async () => {
    await runTestCompose({ ...owner, provider: 'podman-compose' }, ['down', '--volumes']);

    expect(execFile).toHaveBeenCalledWith(
      'podman',
      expect.arrayContaining(['compose', '-p', owner.project, 'down', '--volumes']),
      expect.objectContaining({
        env: expect.objectContaining({ PODMAN_COMPOSE_PROVIDER: 'podman-compose' }),
        timeout: 15_000,
        killSignal: 'SIGKILL',
      }),
      expect.any(Function),
    );
  });

  it.each([
    { directory: '/synthetic/developer-data' },
    { project: 'visomi-local' },
    { provider: 'synthetic-command' },
    { app: 'synthetic-app' },
    { app: 'api' },
    { app: 'gateway' },
  ])('refuses an unowned or unsupported descriptor: %j', (change) => {
    expect(() => runTestCompose({ ...owner, ...change } as TestCompose, ['down', '--volumes'])).toThrow(
      'isolated_compose_owner_invalid',
    );
    expect(execFile).not.toHaveBeenCalled();
  });
});
