import { rm, writeFile } from 'node:fs/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pruneTestBuildImages } from '../../cleanup';
import { prepareTestAppBuild, prepareTestImages, runTestCompose } from '../../compose';
import { testPostgres } from '../../postgres';

import { serveTestApplication } from './serve';

vi.mock('node:fs/promises', () => ({ rm: vi.fn(), writeFile: vi.fn() }));
vi.mock('../../cleanup', () => ({ pruneTestBuildImages: vi.fn() }));
vi.mock('../../compose', () => ({ prepareTestAppBuild: vi.fn(), prepareTestImages: vi.fn(), runTestCompose: vi.fn() }));
vi.mock('../../postgres', () => ({ testPostgres: vi.fn() }));

const stop = vi.fn();
const compose = {
  provider: 'docker' as const,
  project: 'nive-test-owned',
  directory: '/synthetic/nive-test-owned',
  telemetryDirectory: '/synthetic/telemetry',
  app: 'web-api' as const,
};
let handlers: Map<string | symbol, () => void>;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('E2E_TELEMETRY_DIR', '/synthetic/telemetry');
  handlers = new Map();
  vi.spyOn(process, 'once').mockImplementation((event, listener) => {
    handlers.set(event, listener);

    return process;
  });
  stop.mockResolvedValue(undefined);
  vi.mocked(prepareTestImages).mockResolvedValue(true);
  vi.mocked(prepareTestAppBuild).mockResolvedValue(`${compose.directory}/app-build`);
  vi.mocked(testPostgres).mockResolvedValue({
    directory: compose.directory,
    compose,
    url: 'postgresql://synthetic-test',
    stop,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Compose E2E server lifecycle', () => {
  it('requires an isolated telemetry directory before starting resources', async () => {
    vi.stubEnv('E2E_TELEMETRY_DIR', undefined);

    await expect(serveTestApplication('web-api')).rejects.toThrow('isolated_telemetry_directory_required');

    expect(testPostgres).not.toHaveBeenCalled();
  });

  it.each(['SIGINT', 'SIGTERM'])('builds the selected app and cleans owned resources after %s', async (signal) => {
    const serving = serveTestApplication('web-gateway');

    await vi.waitFor(() => expect(runTestCompose).toHaveBeenCalledTimes(2));

    expect(testPostgres).toHaveBeenCalledExactlyOnceWith(
      '/synthetic/telemetry/postgres.json',
      'web-gateway',
      expect.any(AbortSignal),
    );
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(
      '/synthetic/telemetry/database.json',
      JSON.stringify({ url: 'postgresql://synthetic-test' }),
    );
    expect(prepareTestImages).toHaveBeenCalledExactlyOnceWith(compose, expect.any(AbortSignal));
    expect(prepareTestAppBuild).toHaveBeenCalledExactlyOnceWith(compose);
    expect(prepareTestAppBuild).toHaveBeenCalledBefore(vi.mocked(runTestCompose));
    expect(rm).toHaveBeenCalledExactlyOnceWith(`${compose.directory}/app-build`, { recursive: true, force: true });
    expect(vi.mocked(runTestCompose).mock.calls).toEqual([
      [compose, ['run', '--rm', '--no-deps', 'database-init']],
      [compose, ['up', '-d', '--no-deps', '--no-build', 'app']],
    ]);
    handlers.get(signal)!();
    handlers.get(signal)!();

    await serving;

    expect(stop).toHaveBeenCalledOnce();
    expect(pruneTestBuildImages).toHaveBeenCalledExactlyOnceWith(compose);
    expect(stop).toHaveBeenCalledBefore(vi.mocked(pruneTestBuildImages));
  });

  it('cleans PostgreSQL if the app image fails to build or start', async () => {
    const failure = new Error('synthetic_build_failure');

    vi.mocked(prepareTestImages).mockRejectedValueOnce(failure);

    await expect(serveTestApplication('web-api')).rejects.toBe(failure);

    expect(stop).toHaveBeenCalledOnce();
    expect(pruneTestBuildImages).toHaveBeenCalledExactlyOnceWith(compose);
  });

  it('cleans the project without pruning images when both images were reused', async () => {
    vi.mocked(prepareTestImages).mockResolvedValueOnce(false);

    const serving = serveTestApplication('web-api');

    await vi.waitFor(() => expect(runTestCompose).toHaveBeenCalledTimes(2));

    handlers.get('SIGTERM')!();

    await serving;

    expect(stop).toHaveBeenCalledOnce();
    expect(pruneTestBuildImages).not.toHaveBeenCalled();
  });

  it('does not start the application when the database initializer fails', async () => {
    const failure = new Error('synthetic_migration_failure');

    vi.mocked(runTestCompose).mockRejectedValueOnce(failure);

    await expect(serveTestApplication('web-api')).rejects.toBe(failure);

    expect(runTestCompose).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('waits for the initializer to finish after SIGINT before removing the project', async () => {
    vi.mocked(runTestCompose).mockImplementationOnce(async () => {
      handlers.get('SIGINT')!();
      expect(stop).not.toHaveBeenCalled();

      return { stdout: '', stderr: '' };
    });

    await expect(serveTestApplication('web-api')).rejects.toMatchObject({ name: 'AbortError' });

    expect(runTestCompose).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('releases the wrapper timer and containers only when the runner signals shutdown', async () => {
    vi.useFakeTimers();
    const serving = serveTestApplication('web-api');

    await vi.waitFor(() => expect(runTestCompose).toHaveBeenCalledTimes(2));

    await vi.advanceTimersByTimeAsync(1000);

    expect(stop).not.toHaveBeenCalled();
    handlers.get('SIGTERM')!();

    await serving;

    expect(vi.getTimerCount()).toBe(0);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('cleans a database that finishes starting after the runner already cancelled', async () => {
    const serving = serveTestApplication('web-api');
    const rejected = expect(serving).rejects.toMatchObject({ name: 'AbortError' });

    handlers.get('SIGINT')!();

    await rejected;

    expect(runTestCompose).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
    expect(pruneTestBuildImages).not.toHaveBeenCalled();
  });

  it('aborts a pending build on cancellation and still cleans its database', async () => {
    const failure = new Error('synthetic_build_aborted');

    vi.mocked(prepareTestImages).mockImplementationOnce(
      (_owner, signal) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(failure), { once: true });
        }),
    );
    const serving = serveTestApplication('web-api');
    const rejected = expect(serving).rejects.toBe(failure);

    await vi.waitFor(() => expect(prepareTestImages).toHaveBeenCalledOnce());

    handlers.get('SIGTERM')!();

    await rejected;

    expect(stop).toHaveBeenCalledOnce();
  });

  it('releases runner ownership when database setup fails before a resource is returned', async () => {
    const failure = new Error('synthetic_database_failure');

    vi.mocked(testPostgres).mockRejectedValueOnce(failure);

    await expect(serveTestApplication('web-api')).rejects.toBe(failure);

    expect(runTestCompose).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it('reports cleanup failure instead of silently leaving containers alive', async () => {
    const failure = new Error('synthetic_cleanup_failure');
    const serving = serveTestApplication('web-api');
    const rejected = expect(serving).rejects.toBe(failure);

    await vi.waitFor(() => expect(runTestCompose).toHaveBeenCalledTimes(2));

    stop.mockRejectedValue(failure);
    handlers.get('SIGTERM')!();

    await rejected;
  });
});
