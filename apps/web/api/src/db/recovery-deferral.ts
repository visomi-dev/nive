import { authSchema, vaultSchema } from '@visomi-stack/backend-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq } from 'drizzle-orm';

import type { Access, ScopeAccess, SessionActor } from '../access/service';

import { keyPredicate, scopeId, VaultAccess } from './vault-access';

const { keyMembership, keyScopes } = vaultSchema;

function requirePersonalBackup(context: ScopeAccess, domain: string): void {
  if (domain !== 'private-resources' || !context.scope.objectBackup || context.tenant.vaultKind !== 'personal') {
    throw new HttpError(403, 'scope_access_denied');
  }
}

async function eligibleForDeferral({ tx, actor }: ScopeAccess): Promise<boolean> {
  const { users } = authSchema;
  const [user] = await tx
    .select({ eligible: users.deferredRecoveryEligible })
    .from(users)
    .where(eq(users.id, actor.principal.id));

  return user?.eligible === true;
}

export async function readRecoveryDeferral(access: Access, actor: SessionActor, target: unknown, domain: string) {
  const vault = new VaultAccess(access);

  return access.withScope(actor, target, 'read', async (context) => {
    requirePersonalBackup(context, domain);
    const key = vault.key(context, vault.policy(domain), 1, true);
    const [initial] = await context.tx
      .select({ approvedAt: keyMembership.approvedAt })
      .from(keyMembership)
      .innerJoin(keyScopes, keyPredicate(key))
      .where(
        and(
          eq(keyMembership.tenantId, key.scope.tenantId),
          eq(keyMembership.scopeId, scopeId(key.scope)),
          eq(keyMembership.domain, domain),
          eq(keyMembership.epoch, 1),
          eq(keyScopes.deferredRecovery, true),
        ),
      );

    const eligible = await eligibleForDeferral(context);

    return { approvedAt: initial?.approvedAt.toISOString() ?? null, eligible, serverTime: new Date().toISOString() };
  });
}

export async function requireDeferralEligibility(
  context: ScopeAccess,
  domain: string,
  deferred: boolean,
): Promise<void> {
  if (!deferred) {
    return;
  }

  requirePersonalBackup(context, domain);
  const eligible = await eligibleForDeferral(context);

  if (!eligible) {
    throw new HttpError(403, 'scope_access_denied');
  }
}
