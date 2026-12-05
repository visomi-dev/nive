import type * as FileSystem from 'node:fs/promises';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanupTestProject, sweepTestFixtures } from './cleanup';
import { createTestCompose, runTestCompose } from './compose';
import type * as Compose from './compose';
import type { TestCompose } from './compose';
import { testPostgres, stopTestPostgres } from './postgres';

const boundary = vi.hoisted(() => ({
  clients: [] as { query: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> }[],
  failures: 0,
}));

vi.mock('./cleanup', () => ({ cleanupTestProject: vi.fn(), sweepTestFixtures: vi.fn() }));
vi.mock('./compose', async (original) => {
  const actual = await original<typeof Compose>();

  return { ...actual, createTestCompose: vi.fn(), runTestCompose: vi.fn() };
});
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();

  return { ...actual, readFile: vi.fn(actual.readFile) };
});
vi.mock('drizzle-orm/node-postgres', () => ({ drizzle: (options: unknown) => options }));
vi.mock('drizzle-orm/node-postgres/migrator', () => ({ migrate: vi.fn() }));
vi.mock('pg', () => {
  function createPool() {
    const client = {
      query: vi.fn().mockImplementation(async () => {
        if (boundary.failures-- > 0) {
          throw new Error('SYNTHETIC_PRIVATE_DATABASE_ERROR');
        }

        return { rows: [] };
      }),
      end: vi.fn().mockResolvedValue(undefined),
    };

    boundary.clients.push(client);

    return client;
  }

  return { Pool: vi.fn(createPool) };
});

let directory: string;

function descriptor(cluster: string): TestCompose {
  return {
    provider: 'podman-compose',
    project: basename(cluster).toLowerCase(),
    directory: cluster,
    telemetryDirectory: directory,
    app: 'web-api',
  };
}

beforeEach(async () => {
  vi.resetAllMocks();
  boundary.clients.length = 0;
  boundary.failures = 0;
  vi.mocked(migrate).mockResolvedValue(undefined);
  vi.mocked(runTestCompose).mockResolvedValue({ stdout: '127.0.0.1:54321\n', stderr: '' });
  vi.mocked(createTestCompose).mockImplementation(async (cluster, telemetryDirectory, app) => ({
    ...descriptor(cluster),
    telemetryDirectory,
    app,
  }));
  const actual = await vi.importActual<typeof FileSystem>('node:fs/promises');

  vi.mocked(readFile).mockImplementation(actual.readFile);
  const temporary = await mkdtemp(join(tmpdir(), 'visomi-postgres-unit-'));

  directory = temporary;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();

  await rm(directory, { recursive: true, force: true });
});

async function owned() {
  const cluster = await mkdtemp(join(directory, 'nive-test-'));

  await writeFile(join(cluster, 'test-owner'), 'nive-isolated-postgres');

  return cluster;
}

describe('Compose PostgreSQL resource', () => {
  it('migrates an owned container database without consulting developer DATABASE_URL and closes its pool', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic-developer-database/never-use');
    const resource = await testPostgres();

    expect(resource.url).toBe('postgresql://visomi_test:synthetic-test-password@127.0.0.1:54321/visomi_auth_test');
    expect(runTestCompose).toHaveBeenCalledWith(resource.compose, ['up', '-d', 'postgres']);
    expect(sweepTestFixtures).toHaveBeenCalledBefore(vi.mocked(runTestCompose));
    expect(boundary.clients[0].query).toHaveBeenCalledExactlyOnceWith('SELECT 1');
    expect(boundary.clients[0].end).toHaveBeenCalledOnce();
    expect(vi.mocked(migrate).mock.calls[0][1].migrationsFolder).toMatch(/libs\/backend\/db\/src\/lib\/migrations$/);
    const first = resource.stop();

    expect(resource.stop()).toBe(first);

    await first;

    expect(cleanupTestProject).toHaveBeenCalledWith(resource.compose);

    await expect(stat(resource.directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('records ownership before startup and selects the gateway build without reading a developer env file', async () => {
    const manifest = join(directory, 'postgres.json');
    const resource = await testPostgres(manifest, 'web-gateway');

    const text = await readFile(manifest, 'utf8');
    const envFile = await readFile(join(resource.directory, 'compose.env'), 'utf8');

    expect(JSON.parse(text)).toEqual({
      directory: resource.directory,
      compose: resource.compose,
    });
    expect(envFile).toBe('');
    expect(resource.compose.app).toBe('web-gateway');

    await resource.stop();
  });

  it.each(['0.0.0.0:54321', '127.0.0.1:0', '127.0.0.1:65536', 'synthetic-invalid-port'])(
    'cleans up an invalid host port: %s',
    async (stdout) => {
      vi.mocked(runTestCompose).mockResolvedValue({ stdout, stderr: '' });
      const manifest = join(directory, 'postgres.json');

      await expect(testPostgres(manifest)).rejects.toThrow('isolated_postgres_setup_failed');

      const text = await readFile(manifest, 'utf8');
      const owner = JSON.parse(text);

      expect(runTestCompose).toHaveBeenLastCalledWith(owner.compose, ['down', '--volumes', '--remove-orphans']);

      await expect(stat(owner.directory)).rejects.toMatchObject({ code: 'ENOENT' });

      expect(boundary.clients).toHaveLength(0);
    },
  );

  it('removes the owned directory when provider discovery fails before a container can start', async () => {
    vi.mocked(createTestCompose).mockRejectedValue(new Error('SYNTHETIC_PRIVATE_PROVIDER_ERROR'));

    await expect(testPostgres(join(directory, 'postgres.json'))).rejects.toThrow('isolated_postgres_setup_failed');

    const entries = await readdir(directory);

    expect(entries).toEqual([]);
    expect(runTestCompose).not.toHaveBeenCalled();
  });

  it('cleans even partially created Compose resources when container startup fails', async () => {
    vi.mocked(runTestCompose).mockRejectedValueOnce(new Error('SYNTHETIC_PRIVATE_START_ERROR'));

    await expect(testPostgres(join(directory, 'postgres.json'))).rejects.toThrow('isolated_postgres_setup_failed');

    expect(vi.mocked(runTestCompose).mock.calls.at(-1)?.[1]).toEqual(['down', '--volumes', '--remove-orphans']);
  });

  it('waits for PostgreSQL readiness before migrating', async () => {
    boundary.failures = 1;
    const resource = await testPostgres();

    expect(delay).toHaveBeenCalledExactlyOnceWith(100, undefined, { signal: expect.any(AbortSignal) });
    expect(boundary.clients[0].query).toHaveBeenCalledTimes(2);
    expect(migrate).toHaveBeenCalledOnce();

    await resource.stop();
  });

  it('accepts PostgreSQL when quick connection failures precede a slow startup', async () => {
    let elapsed = 0;

    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    vi.mocked(delay).mockImplementation(async () => {
      elapsed += 100;
    });
    boundary.failures = 410;

    const resource = await testPostgres();

    expect(elapsed).toBe(41_000);
    expect(boundary.clients[0].query).toHaveBeenCalledTimes(411);
    expect(migrate).toHaveBeenCalledOnce();

    await resource.stop();
  });

  it('bounds readiness retries and cleans the container and pool after a timeout', async () => {
    let elapsed = 0;

    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    vi.mocked(delay).mockImplementation(async () => {
      elapsed += 100;
    });
    boundary.failures = 601;

    await expect(testPostgres()).rejects.toThrow('isolated_postgres_setup_failed');

    expect(boundary.clients[0].query).toHaveBeenCalledTimes(601);
    expect(delay).toHaveBeenCalledTimes(600);
    expect(boundary.clients[0].end).toHaveBeenCalledOnce();
    expect(migrate).not.toHaveBeenCalled();
  });

  it('sanitizes migration failure and closes the pool before container cleanup', async () => {
    vi.mocked(migrate).mockRejectedValue(new Error('SYNTHETIC_PRIVATE_MIGRATION_ERROR'));

    await expect(testPostgres()).rejects.toThrow('isolated_postgres_setup_failed');

    expect(boundary.clients[0].end).toHaveBeenCalledOnce();
    expect(vi.mocked(runTestCompose).mock.calls.at(-1)?.[1]).toEqual(['down', '--volumes', '--remove-orphans']);
  });

  it('lets the caller abort startup and cleans the project after Compose finishes creating it', async () => {
    const controller = new AbortController();

    vi.mocked(runTestCompose).mockImplementationOnce(async () => {
      controller.abort();

      return { stdout: '', stderr: '' };
    });

    await expect(testPostgres(undefined, 'web-api', controller.signal)).rejects.toThrow(
      'isolated_postgres_setup_failed',
    );

    expect(runTestCompose).toHaveBeenCalledTimes(2);
    expect(cleanupTestProject).toHaveBeenCalledOnce();
  });

  it('skips project creation when startup is already aborted', async () => {
    await expect(testPostgres(undefined, 'web-api', AbortSignal.abort())).rejects.toThrow(
      'isolated_postgres_setup_failed',
    );

    expect(createTestCompose).not.toHaveBeenCalled();
    expect(cleanupTestProject).not.toHaveBeenCalled();
  });

  it.each(['SIGINT', 'SIGTERM', 'disconnect'] as const)('awaits cleanup before exiting on %s', async (event) => {
    const before = process.rawListeners(event);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const first = await testPostgres();
    const second = await testPostgres();
    const listener = process.rawListeners(event).find((candidate) => !before.includes(candidate)) as (
      signal?: NodeJS.Signals,
    ) => void;
    const signal = event === 'disconnect' ? undefined : event;

    listener(signal);
    listener(signal);

    await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(process.pid, signal ?? 'SIGTERM'));

    expect(cleanupTestProject).toHaveBeenCalledTimes(2);
    expect(cleanupTestProject).toHaveBeenCalledBefore(kill);

    await first.stop();

    await second.stop();

    expect(process.rawListeners(event)).toEqual(before);
    kill.mockRestore();
  });

  it('lets an aborted application wrapper perform its own shutdown', async () => {
    const before = process.listeners('SIGTERM');
    const controller = new AbortController();
    const resource = await testPostgres(undefined, 'web-api', controller.signal);
    const listener = process.listeners('SIGTERM').find((candidate) => !before.includes(candidate))!;

    controller.abort();
    listener('SIGTERM');
    expect(cleanupTestProject).not.toHaveBeenCalled();

    await resource.stop();

    expect(process.listeners('SIGTERM')).toEqual(before);
  });

  it('reports shutdown failure without exposing the engine error', async () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const before = process.listeners('SIGTERM');

    await testPostgres();

    const listener = process.listeners('SIGTERM').find((candidate) => !before.includes(candidate))!;

    vi.mocked(cleanupTestProject).mockRejectedValueOnce(new Error('SYNTHETIC_PRIVATE_ENGINE_ERROR'));
    listener('SIGTERM');

    await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM'));

    expect(stderr).toHaveBeenCalledExactlyOnceWith('isolated_postgres_shutdown_incomplete\n');
    kill.mockRestore();
    stderr.mockRestore();
  });

  it.each([false, true])('waits for an interrupted startup to clean its project, failure=%s', async (fails) => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const before = process.listeners('SIGINT');

    if (fails) {
      vi.mocked(cleanupTestProject).mockRejectedValueOnce(new Error('SYNTHETIC_PRIVATE_ENGINE_ERROR'));
    }

    vi.mocked(runTestCompose).mockImplementationOnce(async () => {
      const listener = process.listeners('SIGINT').find((candidate) => !before.includes(candidate))!;

      listener('SIGINT');

      return { stdout: '', stderr: '' };
    });

    await expect(testPostgres()).rejects.toThrow(
      fails ? 'isolated_postgres_cleanup_failed' : 'isolated_postgres_setup_failed',
    );

    await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT'));

    expect(cleanupTestProject).toHaveBeenCalledBefore(kill);
    expect(stderr).toHaveBeenCalledTimes(fails ? 1 : 0);
    kill.mockRestore();
    stderr.mockRestore();
  });
});

describe('Compose cleanup ownership', () => {
  it('rejects a directory outside the owned prefix before touching it', async () => {
    await expect(stopTestPostgres(directory, descriptor(directory))).rejects.toThrow('isolated_postgres_owner_invalid');

    expect(readFile).not.toHaveBeenCalled();
    expect(runTestCompose).not.toHaveBeenCalled();
  });

  it('rejects a descriptor for a different directory', async () => {
    const cluster = await owned();

    await expect(stopTestPostgres(cluster, descriptor(directory))).rejects.toThrow('isolated_postgres_owner_invalid');

    expect(runTestCompose).not.toHaveBeenCalled();
  });

  it('rejects an incorrect ownership marker without stopping or deleting anything', async () => {
    const cluster = await owned();

    await writeFile(join(cluster, 'test-owner'), 'different-owner');

    await expect(stopTestPostgres(cluster, descriptor(cluster))).rejects.toThrow('isolated_postgres_owner_invalid');

    expect(runTestCompose).not.toHaveBeenCalled();
    const retained = await stat(cluster);

    expect(retained.isDirectory()).toBe(true);
  });

  it('tolerates resources that are already gone', async () => {
    const cluster = join(directory, 'nive-test-gone');

    await stopTestPostgres(cluster, descriptor(cluster));

    expect(runTestCompose).not.toHaveBeenCalled();
  });

  it('propagates ownership marker read errors instead of deleting the directory', async () => {
    const cluster = await owned();
    const failure = Object.assign(new Error('synthetic_permission'), { code: 'EACCES' });

    vi.mocked(readFile).mockRejectedValueOnce(failure);

    await expect(stopTestPostgres(cluster, descriptor(cluster))).rejects.toBe(failure);

    expect(runTestCompose).not.toHaveBeenCalled();
  });

  it('preserves ownership after a failed cleanup so a later teardown can retry', async () => {
    const cluster = await owned();

    vi.mocked(cleanupTestProject).mockRejectedValueOnce(new Error('SYNTHETIC_PRIVATE_STOP_ERROR'));

    await expect(stopTestPostgres(cluster, descriptor(cluster))).rejects.toThrow('isolated_postgres_cleanup_failed');

    expect(cleanupTestProject).toHaveBeenCalledOnce();

    const marker = await readFile(join(cluster, 'test-owner'), 'utf8');

    expect(marker).toBe('nive-isolated-postgres');

    await stopTestPostgres(cluster, descriptor(cluster));

    await expect(stat(cluster)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('recovers from a failed Compose down when the scoped engine cleanup succeeds', async () => {
    const cluster = await owned();
    const compose = descriptor(cluster);

    vi.mocked(runTestCompose).mockRejectedValueOnce(new Error('synthetic_compose_down_failed'));

    await stopTestPostgres(cluster, compose);

    expect(cleanupTestProject).toHaveBeenCalledExactlyOnceWith(compose);

    await expect(stat(cluster)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
