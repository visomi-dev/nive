import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { createDatabase, notificationSchema } from '@visomi-stack/backend-db';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { generateVAPIDKeys } from 'web-push';

const entry = fileURLToPath(new URL('../../../../dist/apps/jobs/worker/main.js', import.meta.url));
let fixture: Awaited<ReturnType<typeof testPostgres>>;
let database: ReturnType<typeof createDatabase>;
const { paymentReminders } = notificationSchema;

beforeAll(async () => {
  const postgres = await testPostgres();

  fixture = postgres;
  database = createDatabase(fixture.url);
});

afterAll(async () => {
  await database?.close();

  await fixture?.stop();
});

it('claims due reminders in a production worker with no Redis or web app configuration and drains on SIGTERM', async () => {
  const userId = randomUUID();
  const reference = randomUUID();
  const due = new Date(Date.now() - 60_000);

  await database.pool.query('INSERT INTO auth_users (id) VALUES ($1)', [userId]);

  await database.db.insert(paymentReminders).values({
    userId,
    reference,
    localDate: due.toISOString().slice(0, 10),
    localTime: due.toISOString().slice(11, 16),
    timeZone: 'UTC',
    originalDay: due.getUTCDate(),
    repeat: 'none',
    nextSendAt: due,
  });

  const { publicKey, privateKey } = generateVAPIDKeys();
  const worker = spawn(process.execPath, [entry], {
    env: {
      NODE_ENV: 'production',
      PAYMENT_REMINDERS: 'on',
      DATABASE_URL: fixture.url,
      WEB_PUSH_PUBLIC_KEY: publicKey,
      WEB_PUSH_PRIVATE_KEY: privateKey,
      QUEUE_REDIS_URL: 'invalid',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(worker, 'exit');
  const output: string[] = [];

  worker.stdout.setEncoding('utf8').on('data', (value: string) => output.push(value));
  worker.stderr.setEncoding('utf8').on('data', (value: string) => output.push(value));

  try {
    await expect
      .poll(
        async () => {
          const [row] = await database.db
            .select()
            .from(paymentReminders)
            .where(eq(paymentReminders.reference, reference));

          return row.claimedAt;
        },
        { timeout: 10_000 },
      )
      .toBeInstanceOf(Date);

    expect(worker.exitCode).toBeNull();
    worker.kill('SIGTERM');

    await expect(exited).resolves.toEqual([0, null]);

    expect(output.join('')).toContain('runtime.stopped');
    expect(output.join('')).not.toContain(reference);
    expect(output.join('')).not.toContain(userId);
    expect(output.join('')).not.toContain(privateKey);
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) {
      worker.kill('SIGKILL');
    }

    await exited;
  }
});

it('exits cleanly with both switches off and reports invalid enabled configuration without secrets', async () => {
  for (const enabled of [false, true]) {
    const worker = spawn(process.execPath, [entry], {
      env: { NODE_ENV: 'production', ...(enabled && { PAYMENT_REMINDERS: 'on', DATABASE_URL: fixture.url }) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output: string[] = [];

    worker.stdout.setEncoding('utf8').on('data', (value: string) => output.push(value));
    worker.stderr.setEncoding('utf8').on('data', (value: string) => output.push(value));

    await expect(once(worker, 'exit')).resolves.toEqual([enabled ? 1 : 0, null]);

    if (enabled) {
      expect(output.join('')).toContain('startup_failed');
      expect(output.join('')).not.toContain(fixture.url);
    } else {
      expect(output).toEqual([]);
    }
  }
});
