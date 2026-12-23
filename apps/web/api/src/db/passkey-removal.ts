import { persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';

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
