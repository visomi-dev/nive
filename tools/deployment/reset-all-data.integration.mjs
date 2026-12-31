import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { generateVAPIDKeys } from 'web-push';

import { runTestCompose } from '../../libs/development/testing/src/lib/compose';
import { testPostgres } from '../../libs/development/testing/src/lib/postgres';
import { backupS3Client, testBackupS3 } from '../../libs/development/testing/src/lib/s3';

import { connectBackup } from './data-operation-storage.mjs';
import { readTargets, wipeTables } from './reset-all-data.mjs';

const execute = promisify(execFile);
const name = 'synthetic-private-value';

test(
  'leaves schema and migrations intact after resetting isolated Postgres, Redis and backup objects',
  { timeout: 120_000 },
  async (t) => {
    const fixture = await testPostgres(undefined, 'web-gateway');

    let closeClients = async () => undefined;

    t.after(async () => {
      try {
        await closeClients();
      } finally {
        await fixture.stop();
      }
    });

    await runTestCompose(fixture.compose, ['up', '-d', 'redis']);

    const { stdout } = await runTestCompose(fixture.compose, ['port', 'redis', '6379']);
    const port = /^(?:127\.0\.0\.1:)?([0-9]+)$/.exec(stdout.trim())?.[1];

    if (!port) {
      throw new Error('isolated_redis_port_unavailable');
    }

    const s3 = await testBackupS3(fixture.compose);
    const environment = {
      ...process.env,
      ...s3.environment,
      NODE_ENV: 'test',
      DATABASE_URL: fixture.url,
      REALTIME_REDIS_URL: `redis://127.0.0.1:${port}`,
    };
    const pg = new Pool({ connectionString: fixture.url });
    const redis = new Redis(environment.REALTIME_REDIS_URL, {
      lazyConnect: true,
      connectTimeout: 4_000,
      retryStrategy: () => null,
    });

    redis.on('error', () => undefined);
    const s3Request = backupS3Client(s3.endpoint);
    const run = (...args) =>
      execute(process.execPath, ['--import', 'tsx', 'tools/deployment/reset-all-data.mjs', ...args], {
        env: environment,
      });

    closeClients = async () => {
      redis.disconnect();

      await pg.end();

      return undefined;
    };

    await redis.connect();

    const owner = randomUUID();

    await pg.query("INSERT INTO auth_users (id, email, role) VALUES ($1, $2, 'admin')", [
      owner,
      `${name}@example.test`,
    ]);

    await pg.query(
      `
    INSERT INTO auth_credentials (id, user_id, credential_id, public_key, backup_eligible, backup_state, rp_id, purpose, revoked_at)
    VALUES ($1, $3, 'synthetic_active', $4, false, false, 'vault.nive.localhost', 'combined', NULL),
           ($2, $3, 'synthetic_previous', $4, false, false, 'vault.nive.localhost', 'combined', now())
  `,
      [randomUUID(), randomUUID(), owner, name],
    );

    await pg.query("INSERT INTO auth_sessions (sid, sess, expire) VALUES ($1, $2::jsonb, now() + interval '1 hour')", [
      name,
      JSON.stringify({ passport: { user: { id: owner } } }),
    ]);

    await pg.query(
      `INSERT INTO notification_push_subscriptions (user_id, session_id, endpoint, p256dh, auth, locale)
       VALUES ($1, $2, $3, $4, $5, 'en')`,
      [
        owner,
        name,
        `https://fcm.googleapis.com/push/${name}`,
        generateVAPIDKeys().publicKey,
        randomBytes(16).toString('base64url'),
      ],
    );

    await pg.query(
      `INSERT INTO notification_payment_reminders
         (user_id, reference, local_date, local_time, time_zone, repeat, original_day, next_send_at)
       VALUES ($1, $2, '2099-01-15', '09:00', 'UTC', 'none', 15, '2099-01-15T09:00:00Z')`,
      [owner, randomUUID()],
    );

    await pg.query(
      `WITH added AS (
         INSERT INTO assistant_jobs (user_id, next_step, expires_at)
         VALUES ($1, 2, now() + interval '1 hour') RETURNING id
       )
       INSERT INTO assistant_job_steps (job_id, number) SELECT id, 1 FROM added`,
      [owner],
    );

    const document = randomUUID();
    const ciphertext = randomBytes(32);
    const targets = readTargets(environment);
    const objects = connectBackup(targets, environment);
    const bucketKeys = () => Array.fromAsync(objects.listObjects(), ({ key }) => key);

    await pg.query(
      "INSERT INTO documents (id, user_id, ciphertext_bytes, received_bytes, state) VALUES ($1, $2, $3, $3, 'ready')",
      [document, owner, ciphertext.length],
    );

    await pg.query(
      'INSERT INTO assistant_job_documents (user_id, job_id, document_id) SELECT user_id, id, $2 FROM assistant_jobs WHERE user_id = $1',
      [owner, document],
    );

    await objects.putObject(`documents/${owner}/${document}/1`, ciphertext);

    await pg.query("INSERT INTO auth_rate_limits VALUES ($1, 1, now() + interval '1 hour')", [name]);

    await pg.query("INSERT INTO site_visit_days VALUES ($1, current_date, 'home', 'en', 1)", [name]);

    await redis.set(name, name);

    await redis.select(1);

    await redis.set(name, name);

    await redis.select(0);

    // Cross the 100-object deletion batch boundary while keeping an out-of-prefix control.
    for (let index = 0; index <= 100; index++) {
      const saved = await s3Request('PUT', `vault-backups/synthetic/${index}`, name);

      await saved.body?.cancel();
    }
    const beforeObjects = await bucketKeys();
    const journal = await pg.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id');
    const schema = await pg.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
    );
    const dry = await run();

    match(dry.stdout, /"public.auth_users": 1 rows/);
    match(dry.stdout, /"public.notification_push_subscriptions": 1 rows/);
    match(dry.stdout, /"public.notification_payment_reminders": 1 rows/);
    match(dry.stdout, /"public.assistant_jobs": 1 rows/);
    match(dry.stdout, /"public.assistant_job_steps": 1 rows/);
    match(dry.stdout, /"public.documents": 1 rows/);
    match(dry.stdout, /"public.assistant_job_documents": 1 rows/);
    match(dry.stdout, /"public.auth_credentials": 2 rows/);
    match(dry.stdout, /"public.vault_sync_publish_proofs": 0 rows/);
    match(dry.stdout, /Redis DB 0: 1 keys/);
    match(dry.stdout, /Bucket prefix vault-backups\/: 101 objects/);
    match(dry.stdout, /Bucket prefix documents\/: 1 objects/);
    equal(dry.stdout.includes(name), false);
    const beforeApply = await redis.get(name);

    equal(beforeApply, name);

    const { confirmation } = targets;

    await rejects(run('--apply'), { code: 1 });

    await pg.query('CREATE TABLE future_account_data (id integer)');

    await rejects(run('--apply', '--confirm', confirmation), { code: 1 });

    const afterRefusal = await redis.get(name);
    const afterRefusalObjects = await bucketKeys();

    equal(afterRefusal, name);
    deepEqual(afterRefusalObjects.toSorted(), beforeObjects.toSorted());

    await pg.query('DROP TABLE future_account_data');

    const result = await run('--apply', '--confirm', confirmation);

    match(result.stdout, /deleted 101 objects/);
    equal(result.stdout.includes(name), false);
    const remainingKeys = await redis.dbsize();

    equal(remainingKeys, 0);

    await redis.select(1);

    const retainedKey = await redis.get(name);

    equal(retainedKey, name);
    for (const table of wipeTables) {
      const { rows } = await pg.query(`SELECT count(*) AS count FROM ${table}`);

      equal(rows[0].count, '0', table);
    }

    const retainedJournal = await pg.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id');
    const retainedSchema = await pg.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
    );

    deepEqual(retainedJournal.rows, journal.rows);
    deepEqual(retainedSchema.rows, schema.rows);

    const remainingObjects = await bucketKeys();

    deepEqual(remainingObjects, ['fixture-readiness']);

    const readiness = await s3Request('GET', 'fixture-readiness');
    const preservedObject = await readiness.text();
    const empty = await run();

    equal(preservedObject, 'ready');
    match(empty.stdout, /Bucket prefix vault-backups\/: 0 objects/);
    match(empty.stdout, /Bucket prefix documents\/: 0 objects/);
  },
);
