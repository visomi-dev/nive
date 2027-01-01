import { persistenceSchema, vaultSchema, type Database } from '@visomi-stack/backend-db';
import { vaultWireProductSchema, type VaultProduct } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';

import { Access } from '../access/service';
import type { Transaction } from '../auth/shared/identity';

import { hasActiveRecoveryCopy } from './recovery-copies';
import { vaultHasBootstrap } from './vault-access';
import { requireProductAware, requireUnfrozenVaults } from './vault-product';

const { tenants, memberships, scopes } = persistenceSchema;
const { keyScopes } = vaultSchema;
const domain = 'private-resources';

// The caller holds the account and session locks shared with vault bootstrap.
export async function requirePersonalVaultBackup(tx: Transaction, ownerId: string, aware?: boolean): Promise<void> {
  await requireUnfrozenVaults(tx, ownerId);

  const personal = await tx
    .select({
      tenantId: tenants.id,
      scopeId: keyScopes.scopeId,
      product: tenants.product,
    })
    .from(memberships)
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .innerJoin(scopes, and(eq(scopes.tenantId, tenants.id), eq(scopes.parentId, tenants.id)))
    .innerJoin(keyScopes, and(eq(keyScopes.tenantId, tenants.id), eq(keyScopes.scopeId, scopes.id)))
    .where(
      and(
        eq(memberships.userId, ownerId),
        eq(memberships.owner, true),
        isNull(memberships.revokedAt),
        eq(tenants.vaultKind, 'personal'),
        eq(scopes.kind, 'resource'),
        eq(scopes.objectBackup, true),
        eq(keyScopes.domain, domain),
        isNotNull(keyScopes.membershipHead),
        vaultHasBootstrap(tx),
      ),
    )
    .orderBy(asc(tenants.id))
    .for('update', { of: tenants });

  for (const { product, ...target } of personal) {
    requireProductAware(product, aware, true);
    const backedUp = await hasActiveRecoveryCopy({ tx, target }, domain, ownerId);

    if (!backedUp) {
      throw new HttpError(409, 'vault_backup_required', undefined, target);
    }
  }
}

export type ReplacementPinScope = { tenantId: string; scopeId: string; generation: number; product?: VaultProduct };

export async function replacementVaults(
  database: Database,
  tx: Transaction,
  userId: string,
  lock = false,
  aware?: boolean,
) {
  const access = Access.vault(database);

  await requireUnfrozenVaults(tx, userId);

  if (lock) {
    await access.vaultWorkspaces(tx, userId, { lock: true });
  }

  const workspaces = access.vaultWorkspaces(tx, userId).as('replacement_vaults');
  const targets = await tx
    .select({
      tenantId: workspaces.tenantId,
      scopeId: workspaces.scopeId,
      objectId: workspaces.objectId,
      kind: workspaces.kind,
      product: workspaces.product,
      generation: keyScopes.generation,
    })
    .from(workspaces)
    .innerJoin(
      keyScopes,
      and(
        eq(keyScopes.tenantId, workspaces.tenantId),
        eq(keyScopes.scopeId, workspaces.scopeId),
        eq(keyScopes.domain, domain),
      ),
    )
    .orderBy(asc(workspaces.tenantId), asc(workspaces.scopeId));

  return Promise.all(
    targets.map(async ({ product, ...target }) => {
      requireProductAware(product, aware, true);
      const words = await hasActiveRecoveryCopy({ tx, target }, domain, userId, target.generation);

      return { ...target, words, ...(aware ? { product } : {}) };
    }),
  );
}

// The browser opens both local wrappers with the PIN. The server cannot verify that check.
export async function requireReplacementBackup(
  database: Database,
  tx: Transaction,
  userId: string,
  pins: ReplacementPinScope[],
  aware?: boolean,
) {
  const targets = await replacementVaults(database, tx, userId, true, aware);

  for (const { words, product, ...target } of targets) {
    const verifiedPin = pins.some(
      (pin) =>
        pin.tenantId === target.tenantId &&
        pin.scopeId === target.scopeId &&
        pin.generation === target.generation &&
        (!aware || vaultWireProductSchema.parse(pin.product) === product),
    );

    if (!words && !verifiedPin) {
      throw new HttpError(409, 'vault_backup_required', undefined, target);
    }
  }
}
