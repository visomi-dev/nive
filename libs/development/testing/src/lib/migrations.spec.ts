import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { productPolicyHash } from '@visomi-stack/backend-db';
import { parseProductPolicy, syntheticHybridPolicy } from '@visomi-stack/shared-db';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { expect, it } from 'vitest';

import { testPostgres } from './postgres';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('../../../../../libs/backend/db/tools/migrate.mjs', import.meta.url));
const migrationDirectory = new URL('../../../../../libs/backend/db/src/lib/migrations/', import.meta.url);

it('upgrades only tenants with the previous Nive recovery policy through the production command', async ({
  signal,
}) => {
  const database = await testPostgres(undefined, 'web-api', signal, { applyMigrations: false });
  const pool = new Pool({ connectionString: database.url });

  try {
    const recoveryMigration = '20261215062824_vault-recovery-policy';
    const prior = join(database.directory, 'prior-migrations');
    const entries = await readdir(migrationDirectory, { withFileTypes: true });

    await mkdir(prior);

    for (const entry of entries.filter((candidate) => candidate.isDirectory() && candidate.name < recoveryMigration)) {
      const source = new URL(entry.name, migrationDirectory);

      await cp(source, join(prior, entry.name), { recursive: true });
    }

    await migrate(drizzle({ client: pool, logger: false }), { migrationsFolder: prior });

    const previous = structuredClone(syntheticHybridPolicy);
    const domain = previous.domains.find((entry) => entry.domain === 'private-resources');

    if (domain?.readers !== 'client-keys-only') {
      throw new Error('synthetic_fixture_invalid');
    }

    delete domain.objectBackedRecovery;
    const oldHash = productPolicyHash(parseProductPolicy(previous));
    const newHash = productPolicyHash(syntheticHybridPolicy);
    const otherProduct = 'synthetic-other';
    const otherHash = productPolicyHash(parseProductPolicy({ ...previous, product: otherProduct }));
    const tenants = [
      { id: randomUUID(), product: previous.product, policy_hash: oldHash },
      { id: randomUUID(), product: otherProduct, policy_hash: oldHash },
      { id: randomUUID(), product: previous.product, policy_hash: otherHash },
    ];

    expect(newHash).not.toBe(oldHash);

    for (const tenant of tenants) {
      await pool.query('INSERT INTO persistence_tenants (id, product, policy_hash) VALUES ($1, $2, $3)', [
        tenant.id,
        tenant.product,
        tenant.policy_hash,
      ]);
    }

    const result = await execute(process.execPath, [script], {
      signal,
      env: { ...process.env, DATABASE_URL: database.url },
    });

    expect(result.stderr).toBe('');
    const { rows } = await pool.query('SELECT id, product, policy_hash FROM persistence_tenants');

    expect(rows).toHaveLength(tenants.length);
    expect(rows).toEqual(expect.arrayContaining([{ ...tenants[0], policy_hash: newHash }, ...tenants.slice(1)]));
  } finally {
    await pool.end();

    await database.stop();
  }
}, 120_000);

it('applies the production migration command to an empty isolated database and can repeat it', async ({ signal }) => {
  const database = await testPostgres(undefined, 'web-api', signal, { applyMigrations: false });
  const pool = new Pool({ connectionString: database.url });

  try {
    const migrations = await readdir(migrationDirectory, { withFileTypes: true });
    const names = migrations
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await execute(process.execPath, [script], {
        signal,
        env: { ...process.env, DATABASE_URL: database.url },
      });

      expect(result.stderr).toBe('');
      const tables = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");

      expect(tables.rows.map((row) => row.tablename)).toEqual(
        expect.arrayContaining([
          'auth_users',
          'auth_sessions',
          'auth_credentials',
          'auth_flows',
          'persistence_tenants',
          'persistence_records',
          'persistence_grants',
          'cloud_share_links',
          'vault_backup_staging',
          'vault_backup_reclamation',
          'vault_key_membership',
          'vault_household_invites',
          'site_visit_days',
        ]),
      );
      const history = await pool.query<{ name: string }>('SELECT name FROM drizzle.__drizzle_migrations ORDER BY id');

      expect(history.rows.map(({ name }) => name)).toEqual(names);
      const authRole = await pool.query(`
        select column_default, is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'auth_users' and column_name = 'role'
      `);

      expect(authRole.rows).toEqual([{ column_default: "'user'::text", is_nullable: 'NO' }]);
      const vaultKind = await pool.query(`
        select column_default, is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'persistence_tenants' and column_name = 'vault_kind'
      `);

      expect(vaultKind.rows).toEqual([{ column_default: "'personal'::text", is_nullable: 'NO' }]);
      const legacyColumns = await pool.query(`
        select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'vault_key_devices' and column_name in ('challenge', 'delivery')
      `);

      expect(legacyColumns.rows).toEqual([]);
      const runtimeMembership = await pool.query(`
        select column_default, is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'vault_key_devices' and column_name = 'local_agent'
      `);

      expect(runtimeMembership.rows).toEqual([{ column_default: 'false', is_nullable: 'NO' }]);
      const syncColumns = await pool.query(`
        select table_name, column_name, column_default, is_nullable
        from information_schema.columns
        where table_schema = 'public' and (table_name, column_name) in (
          ('vault_key_devices', 'accepted_writes'), ('vault_key_devices', 'write_generation'),
          ('vault_key_scopes', 'accepted_writes'), ('vault_key_scopes', 'nonce_rotation_required'),
          ('vault_opaque_streams', 'snapshot_proof'), ('vault_opaque_streams', 'snapshot_units')
        )
        order by table_name, column_name
      `);

      expect(syncColumns.rows).toEqual([
        { table_name: 'vault_key_devices', column_name: 'accepted_writes', column_default: '0', is_nullable: 'NO' },
        { table_name: 'vault_key_devices', column_name: 'write_generation', column_default: '1', is_nullable: 'NO' },
        { table_name: 'vault_key_scopes', column_name: 'accepted_writes', column_default: '0', is_nullable: 'NO' },
        {
          table_name: 'vault_key_scopes',
          column_name: 'nonce_rotation_required',
          column_default: 'false',
          is_nullable: 'NO',
        },
        { table_name: 'vault_opaque_streams', column_name: 'snapshot_proof', column_default: null, is_nullable: 'YES' },
        { table_name: 'vault_opaque_streams', column_name: 'snapshot_units', column_default: null, is_nullable: 'YES' },
      ]);
      const backupFlags = await pool.query(`
        select column_name, column_default, is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'persistence_scopes' and column_name in ('deleting_backup', 'object_backup')
        order by column_name
      `);

      expect(backupFlags.rows).toEqual([
        { column_name: 'deleting_backup', column_default: 'false', is_nullable: 'NO' },
        { column_name: 'object_backup', column_default: 'false', is_nullable: 'NO' },
      ]);
    }
  } finally {
    await pool.end();

    await database.stop();
  }
}, 120_000);

it('fails with a controlled message when configuration is absent or unreachable', async () => {
  for (const url of ['', 'postgresql://synthetic:synthetic-private-password@127.0.0.1:1/unused']) {
    await expect(
      execute(process.execPath, [script], { env: { ...process.env, DATABASE_URL: url } }),
    ).rejects.toMatchObject({ code: 1, stdout: '', stderr: 'database_migration_failed\n' });
  }
});
