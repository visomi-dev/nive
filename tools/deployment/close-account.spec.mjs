import { deepEqual, equal, notEqual, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';

import { checkMemberships, countAccountRows, planAccount } from './close-account-db.mjs';
import { backupKeys, closeArgs, closeEmail, closeToken, documentKeys } from './close-account.mjs';
import { readTargets } from './data-operation-storage.mjs';

const environment = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://visomi_test:synthetic@127.0.0.1:15432/visomi_auth_test',
  REALTIME_REDIS_URL: 'redis://127.0.0.1:16379/0',
  PRIVATE_S3_ENDPOINT: 'http://127.0.0.1:18333',
  PRIVATE_S3_BUCKET: 'visomi-test-vault-backups',
  PRIVATE_S3_ACCESS_KEY: 'visomi_s3_test',
  PRIVATE_S3_SECRET_KEY: 'synthetic',
};
const id = '4ee9de2f-a521-47cb-b4bf-8647c08e9b30';
const targets = readTargets(environment);

test('stops before enumerating scopes when a tenant is marked for migration', async () => {
  let calls = 0;
  const db = {
    query: async () => {
      calls++;

      return { rows: [{ migration_retained: true }] };
    },
  };

  await rejects(planAccount(db, { id, role: 'user' }), /Account closure is paused/);

  equal(calls, 1);
});

test('requires an exact account and target token with apply', () => {
  const token = closeToken(targets, id);

  equal(closeArgs([], targets), undefined);
  equal(closeArgs(['--apply', '--confirm', token], targets), id);
  notEqual(closeToken(targets, '8ee9de2f-a521-47cb-b4bf-8647c08e9b30'), token);

  for (const args of [
    ['--apply'],
    ['--confirm', token],
    ['--apply', '--confirm', token, '--confirm', token],
    ['--apply', '--confirm', `${token} `],
    ['synthetic@example.test'],
    ['--email', 'synthetic@example.test'],
  ]) {
    throws(() => closeArgs(args, targets), /exact --confirm token/);
  }

  for (const changed of [
    { ...targets, pg: new URL('postgresql://localhost:5432/visomi_auth_test') },
    { ...targets, pg: new URL('postgresql://127.0.0.1:15432/another_db') },
    { ...targets, bucket: 'another-bucket' },
    { ...targets, s3: new URL('http://127.0.0.1:21000') },
  ]) {
    throws(() => closeArgs(['--apply', '--confirm', token], changed), /exact --confirm token/);
  }
});

test('normalizes one address and rejects multiple lines and control characters', () => {
  equal(closeEmail(' Synthetic@Example.Test \r\n'), 'synthetic@example.test');

  for (const input of ['', 'invalid', '\nsynthetic@example.test', 'synthetic@example.test\n\n', 'a@x.test\nb@y.test']) {
    throws(() => closeEmail(input), /address on stdin/);
  }
});

test('rejects a wrong storage environment before connecting', () => {
  for (const change of [
    { NODE_ENV: 'production' },
    { DATABASE_URL: `${environment.DATABASE_URL}?host=remote.example.test` },
    { DATABASE_URL: environment.DATABASE_URL.replace('/visomi_auth_test', '/other') },
    { PRIVATE_S3_BUCKET: 'wrong-bucket' },
    { PRIVATE_S3_ENDPOINT: 'http://127.0.0.1:18333/path' },
  ]) {
    throws(() => readTargets({ ...environment, ...change }), /storage|isolated Compose/);
  }
});

test('refuses administrator, active shared Household roles and owners with former members', () => {
  throws(() => checkMemberships('admin', []), /Administrator accounts/);
  const member = { vault_kind: 'family', revoked_at: null, other_active: true, other_members: true };

  throws(() => checkMemberships('user', [{ ...member, owner: true }]), /Delete the Household in the app/);
  throws(() => checkMemberships('user', [{ ...member, owner: false }]), /owner or a co-admin remove/);
  throws(() => checkMemberships('user', [{ ...member, owner: true, other_active: false }]), /former members/);
  checkMemberships('user', [{ ...member, owner: true, other_active: false, other_members: false }]);
  checkMemberships('user', [{ ...member, owner: true, empty_household: true }]);
  checkMemberships('user', [{ ...member, owner: false, revoked_at: new Date() }]);
});

test('requires exact scoped prefixes from object storage', async () => {
  const prefix = `vault-backups/${id}/`;
  const objects = {
    async *listObjects(options) {
      equal(options.prefix, prefix);

      yield { key: `${prefix}synthetic` };
    },
  };

  const keys = await backupKeys(objects, [id]);

  deepEqual(keys, [`${prefix}synthetic`]);

  await rejects(
    backupKeys(
      {
        async *listObjects() {
          yield { key: `vault-backups/${id}-other/synthetic` };
        },
      },
      [id],
    ),
    /outside an account storage prefix/,
  );
});

test('counts notifications owned by the account or linked to its sessions', async () => {
  const db = {
    query: async (statement, args) => {
      if (statement.includes('FROM notification_push_subscriptions')) {
        equal(statement.includes('user_id = $1 OR session_id IN (SELECT sid FROM auth_sessions'), true);
        deepEqual(args, [id]);

        return { rows: [{ count: '2' }] };
      }

      if (statement.includes('FROM notification_payment_reminders')) {
        equal(statement.includes('WHERE user_id = $1'), true);
        deepEqual(args, [id]);

        return { rows: [{ count: '1' }] };
      }

      return { rows: [{ count: '0' }] };
    },
  };
  const rows = await countAccountRows(db, id, 'synthetic@example.test', { tenants: [] });
  const counts = new Map(rows);

  equal(counts.get('public.notification_push_subscriptions'), '2');
  equal(counts.get('public.notification_payment_reminders'), '1');
});

test('counts assistant jobs and checkpoints by the account that owns the job', async () => {
  const db = {
    query: async (statement, args) => {
      if (statement.includes('FROM assistant_job_steps')) {
        equal(statement.includes('job_id IN (SELECT id FROM assistant_jobs WHERE user_id = $1)'), true);
        deepEqual(args, [id]);

        return { rows: [{ count: '3' }] };
      }

      if (statement.includes('FROM assistant_jobs')) {
        equal(statement.includes('WHERE user_id = $1'), true);
        deepEqual(args, [id]);

        return { rows: [{ count: '2' }] };
      }

      return { rows: [{ count: '0' }] };
    },
  };
  const rows = await countAccountRows(db, id, 'synthetic@example.test', { tenants: [] });
  const counts = new Map(rows);

  equal(counts.get('public.assistant_jobs'), '2');
  equal(counts.get('public.assistant_job_steps'), '3');
});

test('uses an exact account document prefix and refuses sibling account keys', async () => {
  const prefix = `documents/${id}/`;
  const key = `${prefix}${id}/1`;

  const keys = await documentKeys(
    {
      async *listObjects(options) {
        equal(options.prefix, prefix);
        yield { key };
      },
    },
    id,
  );

  deepEqual(keys, [key]);

  await rejects(
    documentKeys(
      {
        async *listObjects() {
          yield { key: `documents/${id}-other/${id}/1` };
        },
      },
      id,
    ),
    /outside an account storage prefix/,
  );
});
