import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';

import { Pool } from 'pg';
import { generateVAPIDKeys } from 'web-push';

import { testPostgres } from '../../libs/development/testing/src/lib/postgres';
import { backupS3Client, testBackupS3 } from '../../libs/development/testing/src/lib/s3';

import { closeAccount, closeToken } from './close-account.mjs';
import { connectBackup, readTargets, wipeTables } from './data-operation-storage.mjs';

const privateValue = 'synthetic-private-value';
const closeEmail = 'synthetic-close@example.test';
const controlEmail = 'synthetic-control@example.test';
const scope = '14a6b186-6898-47c4-ae5d-92b422acbaa1';
const sibling = '14a6b186-6898-47c4-ae5d-92b422acbaa2';
const scopeKey = (id) => `vault-backups/${id}/`;
const signing = 'synthetic-signing-public-key';
const session = `${privateValue}-session`;
const anonymous = `${privateValue}-anonymous`;

function command(environment, email, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'tools/deployment/close-account.mjs', ...args], {
      env: environment,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';

    child.stdout.setEncoding('utf8').on('data', (value) => {
      stdout += value;
    });
    child.stderr.setEncoding('utf8').on('data', (value) => {
      stderr += value;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', reject);
    child.stdin.end(`${email}\n`);
  });
}

async function user(pg, email, role = 'user') {
  const id = randomUUID();

  await pg.query(
    'INSERT INTO auth_users (id, email, email_verified_at, password_hash, role) VALUES ($1, $2, now(), $3, $4)',
    [id, email, privateValue, role],
  );

  return id;
}

async function workspace(pg, owner, id = randomUUID(), kind = 'personal') {
  const tenant = randomUUID();

  await pg.query(
    "INSERT INTO persistence_tenants (id, product, policy_hash, vault_kind) VALUES ($1, 'fixture', 'fixture', $2)",
    [tenant, kind],
  );

  await pg.query(
    `
    INSERT INTO persistence_memberships (tenant_id, user_id, owner, household_id, household_role)
    VALUES ($1, $2, true, $3, $4)
  `,
    [tenant, owner, kind === 'family' ? randomUUID() : null, kind === 'family' ? 'owner' : null],
  );

  await pg.query(
    `
    INSERT INTO persistence_scopes (id, tenant_id, kind, parent_id, object_backup)
    VALUES ($1, $1, 'tenant', NULL, false), ($2, $1, 'resource', $1, true)
  `,
    [tenant, id],
  );

  return tenant;
}

async function devices(pg, tenant, id, owner) {
  const device = randomUUID();

  await pg.query(
    `
    INSERT INTO vault_key_scopes (tenant_id, scope_id, domain, generation)
    VALUES ($1, $2, 'private-resources', 1)
  `,
    [tenant, id],
  );

  await pg.query(
    `
    INSERT INTO vault_key_devices (tenant_id, scope_id, domain, id, owner_id, signing, encryption, local_agent)
    VALUES ($1, $2, 'private-resources', $3, $4, $5, $5, true)
  `,
    [tenant, id, device, owner, signing],
  );

  await pg.query(
    `
    INSERT INTO vault_recovery_copies (tenant_id, scope_id, domain, device_id, copy)
    VALUES ($1, $2, 'private-resources', $3, jsonb_build_object('synthetic', $4::text))
  `,
    [tenant, id, device, privateValue],
  );

  await pg.query(
    `
    INSERT INTO vault_opaque_streams (tenant_id, scope_id, domain, cursor, checkpoint)
    VALUES ($1, $2, 'private-resources', 1, $3)
  `,
    [tenant, id, privateValue],
  );

  await pg.query(
    `
    INSERT INTO vault_opaque_events (tenant_id, scope_id, domain, cursor, checkpoint, envelope, bytes)
    VALUES ($1, $2, 'private-resources', 1, $3, '{}'::jsonb, 2)
  `,
    [tenant, id, privateValue],
  );

  await pg.query(
    `
    INSERT INTO vault_sync_publish_proofs
      (tenant_id, scope_id, domain, cursor, device_id, epoch, operation_id, signature, member_count, protocol, local_agent)
    VALUES ($1, $2, 'private-resources', 1, $3, 1, $4, $5, 1, 2, true)
  `,
    [tenant, id, device, randomUUID(), privateValue],
  );
}

async function authRows(pg, id, email, sid, guest) {
  await pg.query(
    `
    INSERT INTO auth_sessions (sid, sess, expire)
    VALUES ($1, $3, now() + interval '1 hour'), ($2, '{}'::jsonb, now() + interval '1 hour')
  `,
    [sid, guest, JSON.stringify({ passport: { user: { id, email } } })],
  );

  await pg.query(
    `INSERT INTO notification_push_subscriptions (user_id, session_id, endpoint, p256dh, auth, locale)
     VALUES ($1, $2, $3, $4, $5, 'en')`,
    [
      id,
      sid,
      `https://fcm.googleapis.com/push/${sid}:${privateValue}`,
      generateVAPIDKeys().publicKey,
      randomBytes(16).toString('base64url'),
    ],
  );

  await pg.query(
    `INSERT INTO notification_payment_reminders
       (user_id, reference, local_date, local_time, time_zone, repeat, original_day, next_send_at)
     VALUES ($1, $2, '2099-01-15', '09:00', 'UTC', 'monthly', 15, '2099-01-15T09:00:00Z')`,
    [id, randomUUID()],
  );

  await pg.query(
    `WITH added AS (
       INSERT INTO assistant_jobs (user_id, next_step, expires_at)
       VALUES ($1, 2, now() + interval '1 hour') RETURNING id
     )
     INSERT INTO assistant_job_steps (job_id, number) SELECT id, 1 FROM added`,
    [id],
  );

  await pg.query(
    `
    INSERT INTO auth_credentials (id, user_id, credential_id, public_key, backup_eligible, backup_state, rp_id, purpose)
    VALUES ($1, $2, $3, $4, false, false, 'vault.nive.localhost', 'combined')
  `,
    [randomUUID(), id, `synthetic_credential_${id}`, privateValue],
  );

  await pg.query(
    `
    INSERT INTO auth_federated_identities (id, user_id, issuer, subject)
    VALUES ($1, $2, 'https://accounts.google.com', $3)
  `,
    [randomUUID(), id, `${id}-${privateValue}`],
  );

  await pg.query(
    `
    INSERT INTO auth_totp_enrollments (id, user_id, encrypted_secret, status, session_id, auth_version, expires_at)
    VALUES ($1, $2, $3, 'active', $4, 1, now() + interval '1 hour')
  `,
    [randomUUID(), id, privateValue, sid],
  );

  await pg.query('INSERT INTO auth_recovery_codes (id, user_id, code_hash) VALUES ($1, $2, $3)', [
    randomUUID(),
    id,
    privateValue,
  ]);

  await pg.query(
    `
    INSERT INTO auth_flows (id, session_id, user_id, purpose, email, expires_at)
    VALUES ($1, $3, $5, 'recovery', $6, now() + interval '1 hour'),
           ($2, $4, NULL, 'email_verify', $6, now() + interval '1 hour')
  `,
    [randomUUID(), randomUUID(), sid, guest, id, email],
  );

  await pg.query(
    `
    INSERT INTO auth_device_approvals (id, session_id, email, code_hash, expires_at)
    VALUES ($1, $2, $3, $4, now() + interval '1 hour')
  `,
    [randomUUID(), guest, email, privateValue],
  );

  await pg.query(
    `
    INSERT INTO auth_challenges (id, session_id, purpose, subject_id, email, challenge_hash, expires_at)
    VALUES ($1, $2, 'combined-signup', $3, $4, repeat('a', 64), now() + interval '1 hour')
  `,
    [randomUUID(), guest, randomUUID(), email],
  );
}

async function snapshot(pg) {
  const results = {};

  for (const table of [...wipeTables, 'drizzle.__drizzle_migrations']) {
    const { rows } = await pg.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`);

    results[table] = rows;
  }

  return results;
}

async function listObjects(objects) {
  const keys = [];

  for (const prefix of ['vault-backups/', 'documents/']) {
    for await (const entry of objects.listObjects({ prefix })) {
      keys.push(entry.key);
    }
  }

  return keys.toSorted();
}

test(
  'closes one account and safely repeats every stage on isolated Postgres and S3',
  { timeout: 180_000 },
  async (t) => {
    const fixture = await testPostgres(undefined, 'web-gateway');
    const pg = new Pool({ connectionString: fixture.url });

    t.after(async () => {
      try {
        await pg.end();
      } finally {
        await fixture.stop();
      }
    });

    const s3 = await testBackupS3(fixture.compose);
    const environment = {
      ...process.env,
      ...s3.environment,
      NODE_ENV: 'test',
      DATABASE_URL: fixture.url,
      REALTIME_REDIS_URL: 'redis://127.0.0.1:1',
      CLOSE_ACCOUNT_STATE_DIR: join(fixture.directory, 'closures'),
    };
    const targets = readTargets(environment);
    const objects = connectBackup(targets, environment);
    const request = backupS3Client(s3.endpoint);
    const id = await user(pg, closeEmail);
    const control = await user(pg, controlEmail);
    const controlTenant = await workspace(pg, control, sibling);

    await authRows(pg, control, controlEmail, 'control-browser', 'control-anonymous');

    await devices(pg, controlTenant, sibling, control);

    await pg.query("INSERT INTO auth_rate_limits VALUES ('synthetic_hash', 1, now() + interval '1 hour')");

    const controlKey = `${scopeKey(sibling)}retained`;
    const boundaryKey = `vault-backups/${scope}-different/retained`;
    const controlDocumentId = randomUUID();
    const controlDocument = `documents/${control}/${controlDocumentId}/1`;
    const retainedKeys = [controlKey, boundaryKey, controlDocument].toSorted();

    const put = async (key, value) => {
      const response = await request('PUT', key, value);

      await response.body?.cancel();
    };

    await put(controlKey, 'synthetic-control-object');

    await put(boundaryKey, 'synthetic-boundary-object');

    await pg.query("INSERT INTO assistant_grant_emails (fingerprint) VALUES (repeat('b', 64))");

    await pg.query(
      "INSERT INTO assistant_balance_months (month, model_micro_usd, server_ms) VALUES ('2026-01-01', 10, 100)",
    );

    const controlBytes = randomBytes(32);

    await pg.query(
      "INSERT INTO documents (id, user_id, ciphertext_bytes, received_bytes, state) VALUES ($1, $2, $3, $3, 'ready')",
      [controlDocumentId, control, controlBytes.length],
    );

    await objects.putObject(controlDocument, controlBytes);

    // The account row was inserted first to keep fixture setup simple.
    const controlRows = await snapshot(pg);

    controlRows['public.auth_users'] = controlRows['public.auth_users'].filter(({ row }) => row.id !== id);

    const tenant = await workspace(pg, id, scope);
    const soloScope = randomUUID();

    await workspace(pg, id, soloScope, 'family');

    await authRows(pg, id, closeEmail, session, anonymous);

    await pg.query('INSERT INTO assistant_balance_accounts (user_id, available_micro_usd) VALUES ($1, 4999990)', [id]);

    await pg.query(
      'INSERT INTO assistant_balance_ledger (operation_id, user_id, kind, amount_micro_usd) VALUES ($1, $1, 0, 5000000)',
      [id],
    );

    const ready = randomUUID();
    const pending = randomUUID();
    const ciphertext = randomBytes(32);

    await pg.query(
      `INSERT INTO documents (id, user_id, ciphertext_bytes, received_bytes, state, cleanup_at)
       VALUES ($1, $3, $4, $4, 'ready', null), ($2, $3, $4 * 2, $4, 'pending', now() + interval '1 hour')`,
      [ready, pending, id, ciphertext.length],
    );

    await pg.query(
      'INSERT INTO assistant_job_documents (user_id, job_id, document_id) SELECT user_id, id, $2 FROM assistant_jobs WHERE user_id = $1',
      [id, ready],
    );

    await objects.putObject(`documents/${id}/${ready}/1`, ciphertext);

    await objects.putObject(`documents/${id}/${pending}/1`, ciphertext);

    await devices(pg, tenant, scope, id);

    await pg.query(
      `
    INSERT INTO vault_household_invites (id, tenant_id, scope_id, digest, email, expires_at)
    VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')
  `,
      [randomUUID(), controlTenant, sibling, privateValue, closeEmail],
    );

    for (const key of [`${scopeKey(scope)}ledger`, `${scopeKey(scope)}recovery`, `${scopeKey(soloScope)}household`]) {
      await put(key, privateValue);
    }

    const args = ['--apply', '--confirm', closeToken(targets, id)];
    const run = async (email, ...flags) => {
      const result = await command(environment, email, ...flags);

      for (const secret of [
        closeEmail,
        controlEmail,
        privateValue,
        signing,
        'synthetic_credential_',
        'control-browser',
      ]) {
        equal((result.stdout + result.stderr).includes(secret), false);
      }

      return result;
    };
    const unchanged = async (email, flags, expected) => {
      const before = await snapshot(pg);
      const keys = await listObjects(objects);
      const result = await run(email, ...flags);

      equal(result.code, 1, result.stderr);
      match(result.stderr, expected);
      const after = await snapshot(pg);
      const afterKeys = await listObjects(objects);

      deepEqual(after, before);
      deepEqual(afterKeys, keys);
    };

    const before = await snapshot(pg);
    const beforeObjects = await listObjects(objects);
    const dry = await run(closeEmail);

    equal(dry.code, 0, dry.stderr);
    match(dry.stdout, /auth_credentials: 1 rows/);
    match(dry.stdout, /notification_push_subscriptions: 1 rows/);
    match(dry.stdout, /notification_payment_reminders: 1 rows/);
    match(dry.stdout, /assistant_jobs: 1 rows/);
    match(dry.stdout, /assistant_job_steps: 1 rows/);
    match(dry.stdout, /assistant_balance_accounts: 1 rows/);
    match(dry.stdout, /assistant_balance_ledger: 1 rows/);
    match(dry.stdout, /public.documents: 2 rows/);
    match(dry.stdout, /assistant_job_documents: 1 rows/);
    match(dry.stdout, /Account document objects: 2/);
    match(dry.stdout, /vault_sync_publish_proofs: 1 rows/);
    match(dry.stdout, /Account backup objects: 3/);
    match(dry.stdout, new RegExp(id));
    const afterDry = await snapshot(pg);
    const afterDryObjects = await listObjects(objects);

    deepEqual(afterDry, before);
    deepEqual(afterDryObjects, beforeObjects);

    await unchanged('absent@example.test', args, /Exactly one verified/);

    await unchanged(closeEmail, ['--apply', '--confirm', 'wrong'], /exact --confirm token/);

    await unchanged(
      closeEmail,
      ['--apply', '--confirm', closeToken(targets, control)],
      /now belongs to another account|exact --confirm token/,
    );

    await pg.query('CREATE TABLE future_account_data (user_id uuid REFERENCES auth_users(id))');

    await unchanged(closeEmail, args, /foreign-key inventory/);

    await pg.query('DROP TABLE future_account_data');

    await pg.query('ALTER TABLE vault_opaque_commands ADD FOREIGN KEY (user_id) REFERENCES auth_users(id) NOT VALID');

    await unchanged(closeEmail, args, /foreign-key inventory/);

    await pg.query('ALTER TABLE vault_opaque_commands DROP CONSTRAINT vault_opaque_commands_user_id_fkey');

    await pg.query(
      `
    INSERT INTO vault_backup_staging (scope_id, tenant_id, id, owner_id, operation_id, fingerprint, bytes, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, 2, now() + interval '1 hour')
  `,
      [scope, tenant, randomUUID(), id, randomUUID(), privateValue],
    );

    await unchanged(closeEmail, args, /upload reservation is still active/);

    await pg.query("UPDATE vault_backup_staging SET expires_at = now() - interval '1 hour'");

    const lateBackup = `${scopeKey(scope)}late`;
    const lateDocument = `documents/${id}/${pending}/2`;
    const expectedKeys = {
      access: beforeObjects,
      backups: retainedKeys,
      database: [...retainedKeys, lateBackup, lateDocument].toSorted(),
      'late-backups': retainedKeys,
    };
    const interrupt = new Error('synthetic interruption');

    for (const [step, keys] of Object.entries(expectedKeys)) {
      await rejects(
        closeAccount(args, environment, closeEmail, {
          emit: () => undefined,
          afterStage: async (stage) => {
            if (stage !== step) {
              return;
            }

            if (stage === 'database') {
              await put(lateBackup, privateValue);

              await objects.putObject(lateDocument, randomBytes(32));
            }

            throw interrupt;
          },
        }),
        interrupt,
      );

      const stageKeys = await listObjects(objects);

      deepEqual(stageKeys, keys, `Bucket keys after ${step}`);

      if (step === 'access') {
        const {
          rows: [fenced],
        } = await pg.query(
          'SELECT email, email_verified_at, password_hash, auth_version FROM auth_users WHERE id = $1',
          [id],
        );

        deepEqual(fenced, { email: null, email_verified_at: null, password_hash: null, auth_version: 2 });
      }
    }

    const done = await run(closeEmail, ...args);

    equal(done.code, 0, done.stderr);
    match(done.stdout, /Account closure complete/);
    const remainingRows = await snapshot(pg);
    const remainingKeys = await listObjects(objects);
    const controlObject = await request('GET', controlKey);
    const boundaryObject = await request('GET', boundaryKey);
    const controlDocumentObject = await request('GET', controlDocument);
    const controlBody = await controlObject.text();
    const boundaryBody = await boundaryObject.text();
    const controlDocumentBody = await controlDocumentObject.arrayBuffer();

    deepEqual(remainingRows, controlRows);
    deepEqual(remainingKeys, retainedKeys);
    equal(controlBody, 'synthetic-control-object');
    equal(boundaryBody, 'synthetic-boundary-object');
    deepEqual(Buffer.from(controlDocumentBody), controlBytes);

    // Refusals share the unchanged-state assertion with populated workspaces and objects.
    const adminEmail = 'admin@example.test';
    const ownerEmail = 'owner@example.test';
    const memberEmail = 'member@example.test';
    const admin = await user(pg, adminEmail, 'admin');
    const owner = await user(pg, ownerEmail);
    const member = await user(pg, memberEmail);

    await workspace(pg, admin);

    const householdTenant = await workspace(pg, owner, randomUUID(), 'family');

    await pg.query(
      `
    INSERT INTO persistence_memberships (tenant_id, user_id, household_id, household_role)
    VALUES ($1, $2, $3, 'co-admin')
  `,
      [householdTenant, member, randomUUID()],
    );

    await unchanged(adminEmail, ['--apply', '--confirm', closeToken(targets, admin)], /Administrator/);

    await unchanged(
      ownerEmail,
      ['--apply', '--confirm', closeToken(targets, owner)],
      /Delete the Household in the app/,
    );

    await unchanged(memberEmail, ['--apply', '--confirm', closeToken(targets, member)], /owner or a co-admin remove/);

    await pg.query('UPDATE persistence_memberships SET revoked_at = now() WHERE user_id = $1 AND tenant_id = $2', [
      member,
      householdTenant,
    ]);

    await unchanged(ownerEmail, ['--apply', '--confirm', closeToken(targets, owner)], /former members/);
  },
);
