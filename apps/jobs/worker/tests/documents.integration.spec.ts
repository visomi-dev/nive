import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { documentPartKey } from '@nive/backend-assistant';
import { createDatabase, documentSchema } from '@visomi-stack/backend-db';
import { createPrivateObjects } from '@visomi-stack/backend-shared';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { testBackupS3 } from '@visomi-stack/dev-testing/s3';
import { eq, sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

const entry = fileURLToPath(new URL('../../../../dist/apps/jobs/worker/main.js', import.meta.url));
const { documents } = documentSchema;

it('sweeps abandoned documents with the assistant consumer off', async ({ onTestFinished }) => {
  const fixture = await testPostgres();
  const database = createDatabase(fixture.url);

  onTestFinished(async () => {
    try {
      await database.close();
    } finally {
      await fixture.stop();
    }
  });

  const s3 = await testBackupS3(fixture.compose);
  const objects = createPrivateObjects({ NODE_ENV: 'test', ...s3.environment })!;
  const bytes = randomBytes(32);
  const document = { id: randomUUID(), userId: randomUUID(), ciphertextBytes: bytes.length };
  const key = documentPartKey(document, 1);

  await database.pool.query('INSERT INTO auth_users (id) VALUES ($1)', [document.userId]);

  await database.db.insert(documents).values({
    ...document,
    receivedBytes: bytes.length,
    cleanupAt: sql`clock_timestamp() - interval '1 second'`,
  });

  await objects.put(key, bytes);

  const worker = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      ...s3.environment,
      NODE_ENV: 'test',
      DATABASE_URL: fixture.url,
      ASSISTANT_JOBS: 'off',
      DOCUMENT_STORAGE: 'on',
      QUEUE_REDIS_URL: '',
    },
    stdio: 'ignore',
  });
  const exited = once(worker, 'exit');

  onTestFinished(async () => {
    if (!(worker.exitCode === null && worker.signalCode === null)) {
      return;
    }

    worker.kill('SIGTERM');

    await exited;
  });

  const stored = () => database.db.select().from(documents).where(eq(documents.id, document.id));

  await vi.waitFor(async () => {
    await expect(stored()).resolves.toMatchObject([{ state: 'deleting' }]);
  }, 10_000);

  // Make the scheduled retry due without waiting a minute in CI.
  await database.db
    .update(documents)
    .set({ cleanupAt: sql`clock_timestamp() - interval '1 second'` })
    .where(eq(documents.id, document.id));

  await vi.waitFor(async () => {
    await expect(stored()).resolves.toEqual([]);
  }, 10_000);

  await expect(objects.get(key, bytes.length)).rejects.toThrow('object_storage_unavailable');
}, 120_000);
