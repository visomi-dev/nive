import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { Pool } from 'pg';
import { expect, it } from 'vitest';

import { testPostgres } from './postgres';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('../../../../../libs/backend/db/tools/migrate.mjs', import.meta.url));

it('applies the production migration command to an empty isolated database and can repeat it', async ({ signal }) => {
  const database = await testPostgres(undefined, 'web-api', signal);
  const pool = new Pool({ connectionString: database.url });

  try {
    // This fixture owns an isolated disposable database, never the developer's DATABASE_URL.
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public; DROP SCHEMA drizzle CASCADE;');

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
          'vault_key_membership',
          'vault_household_invites',
          'site_visit_days',
        ]),
      );
      const history = await pool.query('SELECT * FROM drizzle.__drizzle_migrations');

      expect(history.rows).toHaveLength(21);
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
}, 60000);

it('fails with a controlled message when configuration is absent or unreachable', async () => {
  for (const url of ['', 'postgresql://synthetic:synthetic-private-password@127.0.0.1:1/unused']) {
    await expect(
      execute(process.execPath, [script], { env: { ...process.env, DATABASE_URL: url } }),
    ).rejects.toMatchObject({ code: 1, stdout: '', stderr: 'database_migration_failed\n' });
  }
});
