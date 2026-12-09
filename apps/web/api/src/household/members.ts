import { authSchema, persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import type { MembershipRecord } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull, or, sql } from 'drizzle-orm';

import type { ScopeAccess } from '../access/service';
import { appendMembership, committedMembership, membershipRows } from '../db/membership';
import type { VaultAccess } from '../db/vault-access';

import { householdDomain } from './contracts';
import { deny, scopeInvites } from './scope';

const { householdInvites: invites, keyChallenges } = vaultSchema;
const { memberships, grants } = persistenceSchema;
const changed = { changed: true } as const;

export async function setHouseholdRole(context: ScopeAccess, id: string, role: 'member' | 'co-admin') {
  if (context.membership.householdRole !== 'owner') {
    deny();
  }

  const member = await managedMember(context, id);
  const { tx, target } = context;

  if (role === 'co-admin' && member.householdRole !== role) {
    const [existing] = await tx
      .select({ id: memberships.householdId })
      .from(memberships)
      .where(
        and(
          eq(memberships.tenantId, target.tenantId),
          eq(memberships.householdRole, role),
          isNull(memberships.revokedAt),
        ),
      );

    if (existing) {
      throw new HttpError(409, 'household_co_admin_exists');
    }
  }

  await tx
    .update(memberships)
    .set({ householdRole: role })
    .where(and(eq(memberships.tenantId, target.tenantId), eq(memberships.userId, member.userId)));

  await tx
    .update(grants)
    .set({ role: role === 'co-admin' ? 'manager' : 'editor' })
    .where(
      and(eq(grants.tenantId, target.tenantId), eq(grants.scopeId, target.scopeId), eq(grants.userId, member.userId)),
    );

  return changed;
}

export async function removeHouseholdMember(
  vault: VaultAccess,
  context: ScopeAccess,
  id: string,
  record: MembershipRecord,
) {
  const member = await managedMember(context, id);
  const { change } = record.payload;
  const { key, registry } = await vault.registry(context, vault.policy(householdDomain), true);
  const { ids: required } = await removalDecision(context, member.userId);

  if (
    change.kind !== 'revoke' ||
    !required.length ||
    change.deviceIds.length !== required.length ||
    required.some((deviceId) => !change.deviceIds.includes(deviceId))
  ) {
    throw new HttpError(409, 'device_state_conflict');
  }

  const { tx, target } = context;
  const memberInTenant = and(eq(memberships.tenantId, target.tenantId), eq(memberships.userId, member.userId));

  await tx.update(memberships).set({ revokedAt: new Date() }).where(memberInTenant);

  await tx.delete(grants).where(and(eq(grants.tenantId, target.tenantId), eq(grants.userId, member.userId)));

  const { users } = authSchema;
  const email = tx.select({ value: users.email }).from(users).where(eq(users.id, member.userId));

  await tx
    .delete(invites)
    .where(and(scopeInvites(target), or(eq(invites.inviteeId, member.userId), eq(invites.email, email))));

  await tx
    .update(keyChallenges)
    .set({ consumedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(keyChallenges.tenantId, target.tenantId),
        eq(keyChallenges.ownerId, member.userId),
        isNull(keyChallenges.consumedAt),
      ),
    );

  const final = await appendMembership(vault.access, context, key, record, registry);

  return {
    generation: final.generation,
    epoch: final.epoch,
    phase: final.phase,
    checkpoint: record.next,
    removalRequested: final.removalRequested,
  };
}

export async function reviewHouseholdRemoval(context: ScopeAccess, id: string) {
  const member = await managedMember(context, id);

  return removalDecision(context, member.userId);
}

async function removalDecision(context: ScopeAccess, userId: string) {
  const rows = await membershipRows(context, householdDomain);
  const head = committedMembership(rows);

  if (!head) {
    throw new HttpError(409, 'key_scope_uninitialized');
  }

  const ids = [...head.members]
    .filter(([, item]) => item.challenge.ownerId === userId || item.memberKind === 'recovery')
    .map(([id]) => id);

  return { ids, checkpoint: head.pin.checkpoint };
}

async function managedMember(context: ScopeAccess, id: string) {
  const [member] = await context.tx
    .select()
    .from(memberships)
    .where(
      and(
        eq(memberships.tenantId, context.target.tenantId),
        eq(memberships.householdId, id),
        isNull(memberships.revokedAt),
      ),
    );

  if (
    !member ||
    member.owner ||
    (member.householdRole === 'co-admin' && context.membership.householdRole !== 'owner')
  ) {
    deny();
  }

  return member;
}
