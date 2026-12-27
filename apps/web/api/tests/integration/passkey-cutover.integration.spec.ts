import { randomUUID } from 'node:crypto';
import { cp, mkdir, readdir } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';

import { createDatabase } from '@visomi-stack/backend-db';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { expect, it } from 'vitest';

it('refuses to migrate two active rows for one account and preserves both rows', async ({ signal }) => {
  const postgres = await testPostgres(undefined, 'web-api', signal, { applyMigrations: false });
  const fixture = createDatabase(postgres.url);
  const directory = resolvePath(__dirname, '../../../../../libs/backend/db/src/lib/migrations');
  const prior = resolvePath(postgres.directory, 'pre-cutover-migrations');

  try {
    await mkdir(prior);

    const entries = await readdir(directory, { withFileTypes: true });

    const cutover = '20261227054413_one-active-passkey';

    for (const entry of entries.filter((candidate) => candidate.isDirectory() && candidate.name < cutover)) {
      await cp(resolvePath(directory, entry.name), resolvePath(prior, entry.name), { recursive: true });
    }

    await migrate(fixture.db, { migrationsFolder: prior });

    const id = randomUUID();

    await fixture.pool.query('INSERT INTO auth_users (id) VALUES ($1)', [id]);

    await fixture.pool.query(
      `INSERT INTO auth_credentials (id, user_id, credential_id, public_key, backup_eligible, backup_state, rp_id, purpose)
       VALUES ($1, $3, 'synthetic_first', 'key', false, false, 'localhost', 'combined'),
              ($2, $3, 'synthetic_second', 'key', false, false, 'localhost', 'combined')`,
      [randomUUID(), randomUUID(), id],
    );

    await expect(migrate(fixture.db, { migrationsFolder: directory })).rejects.toMatchObject({
      cause: { code: '23505' },
    });

    const result = await fixture.pool.query('SELECT credential_id FROM auth_credentials ORDER BY credential_id');

    expect(result.rows).toEqual([{ credential_id: 'synthetic_first' }, { credential_id: 'synthetic_second' }]);
  } finally {
    await fixture.close();

    await postgres.stop();
  }
}, 120_000);
