import { persistenceSchema, vaultSchema, type Database } from '@visomi-stack/backend-db';
import { syntheticHybridPolicy } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';

import { Access } from '../access/service';
import type { Transaction } from '../auth/shared/identity';

import { hasActiveRecoveryCopy } from './recovery-copies';
import { vaultHasBootstrap } from './vault-access';

const { tenants, memberships, scopes } = persistenceSchema;
const { keyScopes } = vaultSchema;
const domain = 'private-resources';

// The caller holds the account and session locks shared with vault bootstrap.
export async function requirePersonalVaultBackup(tx: Transaction, ownerId: string): Promise<void> {
  const personal = await tx
    .select({ tenantId: tenants.id, scopeId: keyScopes.scopeId })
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

  for (const target of personal) {
    const backedUp = await hasActiveRecoveryCopy({ tx, target }, domain, ownerId);

    if (!backedUp) {
      throw new HttpError(409, 'vault_backup_required', undefined, target);
    }
  }
}

export type ReplacementPinScope = { tenantId: string; scopeId: string; generation: number };

export async function replacementVaults(database: Database, tx: Transaction, userId: string, lock = false) {
  const access = new Access(database, syntheticHybridPolicy);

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
    targets.map(async (target) => {
      const words = await hasActiveRecoveryCopy({ tx, target }, domain, userId, target.generation);

      return { ...target, words };
    }),
  );
}

// The browser opens both local wrappers with the PIN. The server cannot verify that check.
export async function requireReplacementBackup(
  database: Database,
  tx: Transaction,
  userId: string,
  pins: ReplacementPinScope[],
) {
  const targets = await replacementVaults(database, tx, userId, true);

  for (const { words, ...target } of targets) {
    const verifiedPin = pins.some(
      ({ tenantId, scopeId, generation }) =>
        tenantId === target.tenantId && scopeId === target.scopeId && generation === target.generation,
    );

    if (!words && !verifiedPin) {
      throw new HttpError(409, 'vault_backup_required', undefined, target);
    }
  }
}
