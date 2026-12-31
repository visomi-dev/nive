import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFile, readdir, readlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import type { DatabaseResource } from '@visomi-stack/backend-db';
import { expect } from 'vitest';

import { inventedBudgetEnvironment } from './assistant-budget';

export function spawnBuiltWorker(environment: NodeJS.ProcessEnv) {
  const entry = fileURLToPath(new URL('../../../../../dist/apps/jobs/worker/main.js', import.meta.url));

  return spawn(process.execPath, [entry], {
    env: { NODE_ENV: 'test', ASSISTANT_JOBS: 'on', ...inventedBudgetEnvironment, ...environment },
    stdio: ['ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'pipe'],
  });
}

export async function checkpointGate(database: DatabaseResource) {
  await database.pool.query(`
    CREATE FUNCTION hold_assistant_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock_shared(673);
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER hold_assistant_checkpoint BEFORE INSERT ON assistant_job_steps
      FOR EACH ROW EXECUTE FUNCTION hold_assistant_checkpoint();
  `);

  const connection = await database.pool.connect();

  return {
    hold: () => connection.query('SELECT pg_advisory_lock(673)'),
    release: () => connection.query('SELECT pg_advisory_unlock(673)'),
    async close() {
      try {
        await connection.query('SELECT pg_advisory_unlock_all()');

        await connection.query('DROP TRIGGER hold_assistant_checkpoint ON assistant_job_steps');

        await connection.query('DROP FUNCTION hold_assistant_checkpoint()');
      } finally {
        connection.release();
      }
    },
  };
}

async function runningChildren(parent: number) {
  const children = await readFile(`/proc/${parent}/task/${parent}/children`, 'utf8');

  return children.trim().split(/\s+/).filter(Boolean).map(Number);
}

async function rssMiB(pid: number) {
  const status = await readFile(`/proc/${pid}/status`, 'utf8');
  const kibibytes = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)?.[1];

  if (!kibibytes) {
    throw new Error('assistant_fixture_rss_unavailable');
  }

  return Math.round((Number(kibibytes) / 1024) * 10) / 10;
}

async function checkpointChildren(database: DatabaseResource, parent: number, jobs: number) {
  // A child is parked once its checkpoint INSERT reaches the advisory lock.
  await expect
    .poll(
      async () => {
        const { rowCount } = await database.pool.query(
          "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = 673 AND NOT granted",
        );

        return rowCount;
      },
      { timeout: 5_000 },
    )
    .toBe(jobs);

  const pids = await runningChildren(parent);

  expect(pids).toHaveLength(jobs);

  return pids;
}

export async function measureBuiltWorker(database: DatabaseResource, parent: number, jobs: number) {
  const pids = await checkpointChildren(database, parent, jobs);
  const parentDescriptor = await readlink(`/proc/${parent}/fd/8`);

  for (const pid of pids) {
    const environment = await readFile(`/proc/${pid}/environ`);
    const cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    const command = cmdline.split('\0');

    const childFds = `/proc/${pid}/fd`;
    const descriptors = await readdir(childFds);
    const references = await Promise.allSettled(descriptors.map((fd) => readlink(`${childFds}/${fd}`)));

    expect(
      references.some((reference) => reference.status === 'fulfilled' && reference.value === parentDescriptor),
    ).toBe(false);

    // Report only the size or predicate, so a failed check never prints a planted secret.
    const entry = command.at(-3) ?? '';
    const flags = [
      '--disable-sigusr1',
      '--permission',
      `--allow-fs-read=${dirname(entry)}/`,
      '--max-old-space-size=32',
      '--max-semi-space-size=4',
    ];

    expect(environment.length).toBe(0);
    expect(entry.endsWith('/assistant-child.js')).toBe(true);
    expect(command.slice(1, -3).join('\0') === flags.join('\0')).toBe(true);
    expect(command.at(-2) === String(parent)).toBe(true);
  }

  const parentRss = await rssMiB(parent);
  const childRss = await Promise.all(pids.map(rssMiB));

  process.stdout.write(
    `Built worker RSS (MiB), ${jobs} concurrent: parent ${parentRss}, children ${childRss.join(', ')}\n`,
  );

  return pids;
}

export function assertReaped(pids: readonly number[]) {
  for (const pid of pids) {
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  }
}

export async function assertReady(ids: readonly string[], readJob: (id: string) => Promise<{ state: string }>) {
  await expect
    .poll(async () => {
      const rows = await Promise.all(ids.map(readJob));

      return rows.map(({ state }) => state);
    })
    .toEqual(ids.map(() => 'ready'));
}

export async function checkWorkerShutdown(
  database: DatabaseResource,
  start: () => ChildProcess,
  createJob: () => Promise<string>,
  readJob: (id: string) => Promise<{ state: string; attempt: number }>,
  mode: 'short' | 'stuck',
) {
  const gate = await checkpointGate(database);

  try {
    await gate.hold();

    const active = await createJob();
    const queued = await createJob();
    const worker = start();
    const parent = worker.pid!;
    const pids = await checkpointChildren(database, parent, 1);
    const began = performance.now();
    const exit = once(worker, 'exit');

    expect(worker.kill('SIGTERM')).toBe(true);

    if (mode === 'stuck') {
      // The checkpoint stays blocked until the child is reaped. The DB transaction still holds the worker open.
      await expect.poll(() => runningChildren(parent), { timeout: 14_500 }).toEqual([]);

      expect(worker.exitCode).toBeNull();
      assertReaped(pids);
    } else {
      // Keep the job active while the worker handles SIGTERM.
      await delay(250);
    }

    await gate.release();

    await expect(exit).resolves.toEqual([0, null]);

    expect(performance.now() - began).toBeLessThan(16_000);
    assertReaped(pids);

    await expect(readJob(active)).resolves.toMatchObject({
      state: mode === 'short' ? 'ready' : 'running',
      attempt: 1,
    });

    await expect(readJob(queued)).resolves.toMatchObject({ state: 'queued', attempt: 0 });
  } finally {
    await gate.close();
  }
}
