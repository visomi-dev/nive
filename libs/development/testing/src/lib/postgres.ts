import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

import { cleanupTestProject, sweepTestFixtures } from './cleanup';
import { createTestCompose, runTestCompose, testProjectPrefix } from './compose';
import type { TestCompose } from './compose';

async function waitForPostgres(pool: Pool, signal?: AbortSignal): Promise<void> {
  const deadline = performance.now() + 60_000;

  for (;;) {
    signal?.throwIfAborted();

    try {
      await pool.query('SELECT 1');

      return;
    } catch {
      // Forwarded ports can refuse connections immediately while initdb is still running.
      if (performance.now() >= deadline) {
        throw new Error('test_postgres_startup_timeout');
      }

      await delay(100, undefined, { signal });
    }
  }
}

const fixtures = new Set<{ signal?: AbortSignal; stop: () => Promise<void> }>();
const setupFailed = 'isolated_postgres_setup_failed';
let shuttingDown = false;

function detachShutdown() {
  process.off('SIGINT', shutdownFixtures);
  process.off('SIGTERM', shutdownFixtures);
  process.off('disconnect', shutdownFixtures);
}

function shutdownFixtures(signal: NodeJS.Signals = 'SIGTERM') {
  // An application wrapper that already aborted its signal will finish its own teardown.
  const pending = [...fixtures].filter((fixture) => !fixture.signal?.aborted);

  if (shuttingDown || !pending.length) {
    return;
  }

  shuttingDown = true;

  void Promise.allSettled(pending.map((fixture) => fixture.stop())).then((results) => {
    if (results.some((result) => result.status === 'rejected')) {
      process.stderr.write('isolated_postgres_shutdown_incomplete\n');
    }

    shuttingDown = false;
    detachShutdown();
    // Re-deliver the signal after cleanup, including in runners that wrap process.exit().
    process.kill(process.pid, signal);
  });
}

// Every resource has its own Compose project/volume; developer DATABASE_URL is never consulted.
export function testPostgres(
  manifest?: string,
  app: TestCompose['app'] = 'web-api',
  signal?: AbortSignal,
  { applyMigrations = true } = {},
) {
  const controller = new AbortController();
  const startupSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const startup = startTestPostgres(manifest, app, startupSignal, applyMigrations);
  const fixture = {
    signal,
    stop: async () => {
      controller.abort();
      const resource = await ready.catch((error: unknown) => {
        // A setup failure is reported only after its partial fixture has been removed.
        if ((error as Error).message !== setupFailed) {
          throw error;
        }
      });

      await resource?.stop();
    },
  };
  const release = () => {
    fixtures.delete(fixture);

    if (!fixtures.size && !shuttingDown) {
      detachShutdown();
    }
  };
  const ready = startup.then(
    (resource) => {
      let stopping: Promise<void> | undefined;

      return { ...resource, stop: () => (stopping ??= resource.stop().finally(release)) };
    },
    (error: unknown) => {
      release();

      throw error;
    },
  );

  fixtures.add(fixture);

  if (fixtures.size === 1) {
    process.on('SIGINT', shutdownFixtures);
    process.on('SIGTERM', shutdownFixtures);
    // Vitest forks lose IPC when their runner exits before it can signal the workers.
    process.on('disconnect', shutdownFixtures);
  }

  return ready;
}

async function startTestPostgres(
  manifest: string | undefined,
  app: TestCompose['app'],
  signal: AbortSignal,
  applyMigrations: boolean,
) {
  const temporaryRoot = manifest ? dirname(manifest) : tmpdir();
  let directory: string | undefined;
  let compose: TestCompose | undefined;

  try {
    await sweepTestFixtures();

    signal.throwIfAborted();
    const ownedDirectory = await mkdtemp(join(temporaryRoot, testProjectPrefix));

    directory = ownedDirectory;

    await writeFile(join(directory, 'test-owner'), 'nive-isolated-postgres');

    await writeFile(join(directory, 'compose.env'), '');

    const created = await createTestCompose(directory, temporaryRoot, app);

    compose = created;

    if (manifest) {
      await writeFile(manifest, JSON.stringify({ directory, compose }));
    }

    signal.throwIfAborted();

    // Let Compose finish creating resources before teardown can race its startup.
    await runTestCompose(compose, ['up', '-d', 'postgres']);

    signal.throwIfAborted();

    const { stdout } = await runTestCompose(compose, ['port', 'postgres', '5432'], signal);
    // Docker reports the binding; podman-compose reports only the published port.
    const match = /^(?:127\.0\.0\.1:)?(\d+)$/.exec(stdout.trim());

    if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) {
      throw new Error('test_postgres_port_unavailable');
    }

    const url = `postgresql://visomi_test:synthetic-test-password@127.0.0.1:${match[1]}/visomi_auth_test`;
    const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 1000 });

    try {
      await waitForPostgres(pool, signal);

      if (applyMigrations) {
        await migrate(drizzle({ client: pool, logger: false }), {
          migrationsFolder: resolve(__dirname, '../../../../../libs/backend/db/src/lib/migrations'),
        });
      }
    } finally {
      await pool.end();
    }

    let stopping: Promise<void> | undefined;
    const owner = compose;
    const stop = () => (stopping ??= stopTestPostgres(ownedDirectory, owner));

    return { url, directory, compose, stop };
  } catch {
    if (directory) {
      if (compose) {
        await stopTestPostgres(directory, compose);
      } else {
        await rm(directory, { recursive: true, force: true });
      }
    }

    throw new Error(setupFailed);
  }
}

export async function stopTestPostgres(directory: string, compose: TestCompose) {
  if (!basename(directory).startsWith(testProjectPrefix) || compose.directory !== directory) {
    throw new Error('isolated_postgres_owner_invalid');
  }

  try {
    const marker = await readFile(join(directory, 'test-owner'), 'utf8');

    if (marker !== 'nive-isolated-postgres') {
      throw new Error('isolated_postgres_owner_invalid');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }

    throw error;
  }

  try {
    // Engine cleanup verifies and removes the owned resources even if the Compose provider's down fails.
    await runTestCompose(compose, ['down', '--volumes', '--remove-orphans']).catch(() => undefined);

    await cleanupTestProject(compose);
  } catch {
    // Keep the manifest/marker when cleanup fails so teardown can retry safely.
    throw new Error('isolated_postgres_cleanup_failed');
  }

  await rm(directory, { recursive: true, force: true });
}
