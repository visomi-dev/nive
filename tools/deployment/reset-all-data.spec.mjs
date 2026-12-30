import { deepEqual, equal, throws } from 'node:assert/strict';
import { test } from 'node:test';

import { applyRequested, classifyTables, printPlan, readTargets, wipeTables } from './reset-all-data.mjs';

const fixtures = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://visomi_test:synthetic@127.0.0.1:15432/visomi_auth_test',
  REALTIME_REDIS_URL: 'redis://127.0.0.1:16379/0',
  PRIVATE_S3_ENDPOINT: 'http://127.0.0.1:18333',
  PRIVATE_S3_BUCKET: 'visomi-test-vault-backups',
  PRIVATE_S3_ACCESS_KEY: 'visomi_s3_test',
  PRIVATE_S3_SECRET_KEY: 'synthetic',
};

function table(qualified) {
  const [namespace, name] = qualified.split('.');

  return { namespace, name, kind: 'r' };
}

test('classifies every schema table, keeping only the Drizzle migration journal', () => {
  const wipe = wipeTables.map(table);
  const journal = table('drizzle.__drizzle_migrations');

  equal(wipe.length, new Set(wipeTables).size);
  equal(wipeTables.includes('public.notification_push_subscriptions'), true);
  equal(wipeTables.includes('public.notification_payment_reminders'), true);
  equal(wipeTables.includes('public.assistant_jobs'), true);
  equal(wipeTables.includes('public.assistant_job_steps'), true);
  equal(wipeTables.includes('public.documents'), true);
  equal(wipeTables.includes('public.assistant_job_documents'), true);
  deepEqual(classifyTables([journal, ...wipe]), wipe);
  throws(() => classifyTables([journal, ...wipe, table('future.users')]), /future\.users/);
  throws(() => classifyTables(wipe), /drizzle\.__drizzle_migrations/);
  throws(() => classifyTables([journal, ...wipe.slice(1)]), /Missing tables/);
  throws(() => classifyTables([journal, { ...wipe[0], kind: 'p' }, ...wipe.slice(1)]), /ordinary tables/);
});

test('dry-run is the default and apply requires the target-bound token', () => {
  const { confirmation } = readTargets(fixtures);

  equal(confirmation, 'RESET 127.0.0.1:15432/visomi_auth_test 127.0.0.1:16379/0 visomi-test-vault-backups');
  equal(applyRequested([], confirmation), false);
  equal(applyRequested(['--apply', '--confirm', confirmation], confirmation), true);
  throws(() => applyRequested(['--apply'], confirmation), /exact --confirm token/);
  throws(() => applyRequested(['--confirm', confirmation], confirmation), /exact --confirm token/);
  throws(
    () => applyRequested(['--apply', '--confirm', 'RESET wrong.example.test'], confirmation),
    /exact --confirm token/,
  );
});

test('prints the dry-run inventory and counts without exposing stored values', () => {
  const lines = [];

  printPlan(
    [{ table: 'public.auth_users', count: '2' }],
    3,
    [
      { prefix: 'vault-backups/', count: 4 },
      { prefix: 'documents/', count: 2 },
    ],
    (line) => lines.push(line),
  );

  deepEqual(lines, [
    '"public.auth_users": 2 rows',
    'Keep drizzle.__drizzle_migrations and the database schema.',
    'Redis DB 0: 3 keys',
    'Bucket prefix vault-backups/: 4 objects',
    'Bucket prefix documents/: 2 objects',
  ]);
});

test('rejects mixed environments and redirected connection settings before connecting', () => {
  throws(() => readTargets({ ...fixtures, NODE_ENV: 'production' }), /expected private Nive/);
  throws(
    () => readTargets({ ...fixtures, REALTIME_REDIS_URL: 'redis://remote.example.test:6379' }),
    /isolated Compose/,
  );
  throws(() => readTargets({ ...fixtures, REALTIME_REDIS_URL: 'redis://127.0.0.1:16379/1' }), /Invalid storage/);
  throws(
    () => readTargets({ ...fixtures, DATABASE_URL: `${fixtures.DATABASE_URL}?host=wrong.example.test` }),
    /Invalid storage/,
  );
  throws(
    () => readTargets({ ...fixtures, PRIVATE_S3_ENDPOINT: `${fixtures.PRIVATE_S3_ENDPOINT}/wrong` }),
    /Invalid storage/,
  );
});

test('accepts the Railway bucket managed by the deployment configuration', () => {
  const hosted = {
    ...fixtures,
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://postgres:synthetic@postgres.railway.internal:5432/nive',
    REALTIME_REDIS_URL: 'redis://:synthetic@redis.railway.internal:6379',
    PRIVATE_S3_ENDPOINT: 'https://t3.storageapi.dev',
    PRIVATE_S3_BUCKET: 'private-files-synthetic',
  };

  equal(
    readTargets(hosted).confirmation,
    'RESET postgres.railway.internal:5432/nive redis.railway.internal:6379/0 private-files-synthetic',
  );
  throws(() => readTargets({ ...hosted, PRIVATE_S3_BUCKET: 'another-bucket' }), /expected private Nive/);
});
