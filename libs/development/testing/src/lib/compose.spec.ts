import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, readFile, readlink } from 'node:fs/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestCompose, prepareTestImages, runTestCompose, testImageTag } from './compose';
import type { TestCompose } from './compose';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('node:fs/promises', () => ({ lstat: vi.fn(), readFile: vi.fn(), readlink: vi.fn() }));

const owner: TestCompose = {
  provider: 'docker',
  directory: '/synthetic/nive-test-owned',
  project: 'nive-test-owned',
  telemetryDirectory: '/synthetic/telemetry',
  app: 'web-api',
};

function stats(kind: 'file' | 'link' | 'directory'): Stats {
  return { mode: 0o644, isFile: () => kind === 'file', isSymbolicLink: () => kind === 'link' } as Stats;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('TEST_COMPOSE_CLI', undefined);
  vi.stubEnv('DEV_PORT_BASE', '31000');
  vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
    (args.at(-1) as (error: null, output: object) => void)(null, { stdout: '', stderr: '' });
  }) as never);
});

afterEach(() => vi.unstubAllEnvs());

describe('test Compose command ownership', () => {
  it('shares tags across runs and isolates the app and checkout', () => {
    const api = testImageTag('/synthetic/checkout', 'web-api');

    expect(testImageTag('/synthetic/checkout', 'web-api')).toBe(api);
    expect(testImageTag('/synthetic/other-checkout', 'web-api')).not.toBe(api);
    expect(testImageTag('/synthetic/checkout', 'web-gateway')).not.toBe(api);
  });

  it('reuses both images when their build source matches', async () => {
    const digest = createHash('sha256').digest('hex');

    vi.mocked(execFile).mockImplementation(((command: unknown, ...args: unknown[]) => {
      const stdout = command === 'docker' ? `${digest}\n${digest}\n` : '';

      (args.at(-1) as (error: null, output: object) => void)(null, { stdout, stderr: '' });
    }) as never);

    await expect(prepareTestImages(owner)).resolves.toBe(false);

    expect(vi.mocked(execFile).mock.calls.map(([, args]) => args?.[0])).toEqual(['ls-files', 'image']);
  });

  it('builds missing images with a digest of current files and links', async () => {
    const entries = ['old.ts', 'current.ts', 'alias.ts', 'current.ts', 'directory', ''];
    const deleted = Object.assign(new Error('deleted'), { code: 'ENOENT' });

    vi.mocked(lstat)
      .mockResolvedValueOnce(stats('link'))
      .mockResolvedValueOnce(stats('file'))
      .mockResolvedValueOnce(stats('directory'))
      .mockRejectedValueOnce(deleted);
    vi.mocked(readlink).mockResolvedValue('current.ts');
    vi.mocked(readFile).mockResolvedValue(Buffer.from('synthetic-source'));
    vi.mocked(execFile).mockImplementation(((
      _command: string,
      args: string[],
      _options: object,
      callback: (error: Error | null, output?: object) => void,
    ) => {
      if (args[0] === 'image') {
        callback(new Error('synthetic_missing_image'));

        return;
      }

      callback(null, { stdout: args[0] === 'ls-files' ? entries.join('\0') : '', stderr: '' });
    }) as never);
    const { signal } = new AbortController();

    await expect(prepareTestImages(owner, signal)).resolves.toBe(true);

    expect(lstat).toHaveBeenCalledTimes(4);
    expect(readFile).toHaveBeenCalledWith(expect.stringMatching(/\/current\.ts$/));
    expect(readlink).toHaveBeenCalledWith(expect.stringMatching(/\/alias\.ts$/));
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
    vi.mocked(execFile).mockImplementation(((
      _command: string,
      _args: string[],
      _options: object,
      callback: (error: null, output: object) => void,
    ) => callback(null, { stdout: 'unreadable.ts\0', stderr: '' })) as never);

    await expect(prepareTestImages(owner)).rejects.toBe(failure);

    expect(execFile).toHaveBeenCalledOnce();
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
      TEST_IMAGE_TAG: expect.stringMatching(new RegExp(`^${app}-[0-9a-f]{20}$`)),
      TEST_APP_ROOT: app === 'web-api' ? 'apps/web/api' : 'apps/web/gateway',
      APP_PORT: app === 'web-api' ? '31014' : '31015',
      AUTH_ORIGIN: app === 'web-api' ? 'http://127.0.0.1:31014' : 'http://127.0.0.1:31015',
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
      expect.objectContaining({ env: expect.objectContaining({ PODMAN_COMPOSE_PROVIDER: 'podman-compose' }) }),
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
