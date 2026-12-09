import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { persistenceSchema } from '@visomi-stack/backend-db';
import { exampleWorkspaceTargetSchema } from '@visomi-stack/shared-db';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { enableBackupObjects, fixture, resource } from './support/persistence';
import { boot, identity, vaultBase } from './support/vault';

enableBackupObjects((objects) => objects);

it('backfills existing vault tenants as personal when applying the generated kind migration', async () => {
  const migration = await readFile(
    new URL(
      '../../../../../libs/backend/db/src/lib/migrations/20261207063159_family-vault-kind/migration.sql',
      import.meta.url,
    ),
    'utf8',
  );

  await resource.db.transaction(async (tx) => {
    // Shadow the real table so the checked-in migration can run on a pre-change row.
    await tx.execute(sql`create temporary table persistence_tenants (id uuid primary key) on commit drop`);

    const id = randomUUID();

    await tx.execute(sql`insert into persistence_tenants (id) values (${id})`);

    for (const statement of migration.split('--> statement-breakpoint')) {
      await tx.execute(sql.raw(statement));
    }

    const { tenants } = persistenceSchema;
    const backfilled = await tx.select({ kind: tenants.vaultKind }).from(tenants).where(eq(tenants.id, id));

    expect(backfilled).toEqual([{ kind: 'personal' }]);

    await expect(
      tx.transaction((savepoint) => savepoint.execute(sql`update persistence_tenants set vault_kind = 'unknown'`)),
    ).rejects.toThrow();
  });
});

it('persists Family independently of pending and initialized Personal vaults', async () => {
  const f = await fixture();
  const directory = '/vault/workspaces';
  const setup = `${directory}/setup`;
  const familyRequest = { kind: 'family' };
  const familySetup = await f.owner.call(setup, 'POST', familyRequest);
  const family = exampleWorkspaceTargetSchema.parse(familySetup.body);
  const personalSetup = await f.owner.call(setup, 'POST', {});
  const personal = exampleWorkspaceTargetSchema.parse(personalSetup.body);

  expect(family.tenantId).not.toBe(personal.tenantId);
  expect(family.scopeId).not.toBe(personal.scopeId);

  await expect(f.owner.call(setup, 'POST', familyRequest)).resolves.toMatchObject({ status: 200, body: family });

  await expect(f.owner.call(setup, 'POST', { kind: 'personal' })).resolves.toMatchObject({
    status: 200,
    body: personal,
  });

  await expect(f.owner.call(setup, 'POST', { kind: 'household' })).resolves.toMatchObject({ status: 400 });

  await boot({ ...f, target: family }, identity());

  await boot({ ...f, target: personal }, identity());

  await expect(f.owner.call(directory)).resolves.toMatchObject({
    status: 200,
    body: {
      items: expect.arrayContaining([
        { ...family, kind: 'family', owner: true, createdAt: expect.any(String), objectId: null },
        { ...personal, kind: 'personal', owner: true, createdAt: expect.any(String), objectId: null },
      ]),
      pendingSetup: false,
    },
  });

  await expect(f.owner.call(setup, 'POST', { ...familyRequest, additional: true })).resolves.toMatchObject({
    status: 200,
    body: null,
  });

  await expect(f.outsider.call(directory)).resolves.toMatchObject({ status: 200, body: { items: [] } });

  await expect(f.outsider.call(`${vaultBase(family)}/devices`)).resolves.toMatchObject({ status: 403 });
});
