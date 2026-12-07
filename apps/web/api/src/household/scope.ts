import { randomUUID } from 'node:crypto';

import { authSchema, vaultSchema } from '@visomi-stack/backend-db';
import type { VaultWorkspaceKind } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNotNull } from 'drizzle-orm';

import type { AccessTarget } from '../access/contracts';
import type { Transaction } from '../auth/shared/identity';

const { householdInvites: invites } = vaultSchema;
const { users } = authSchema;

export function householdOwner(kind: VaultWorkspaceKind) {
  return kind === 'family' ? { householdRole: 'owner' as const, householdId: randomUUID() } : {};
}

export function scopeInvites(target: AccessTarget) {
  return and(eq(invites.tenantId, target.tenantId), eq(invites.scopeId, target.scopeId));
}

export function deny(): never {
  throw new HttpError(403, 'scope_access_denied');
}

export async function verifiedEmail(tx: Transaction, userId: string) {
  const [account] = await tx
    .select({ email: users.email })
    .from(users)
    .where(and(eq(users.id, userId), isNotNull(users.emailVerifiedAt)));

  return account?.email;
}
