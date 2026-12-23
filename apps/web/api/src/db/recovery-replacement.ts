import { persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { z } from 'zod';

import type { Access, SessionActor } from '../access/service';
import { requireFullBrowser } from '../auth/shared/identity';
import { requireRecoveryAuthentication } from '../auth/shared/security';

import type { recoveryReplacementSchema } from './device-schemas';
import { appendMembership, committedMembership, membershipRows, requireBrowserSigner } from './membership';
import { recoveryCopyIds } from './recovery-copies';
import { keyDevicePredicate, VaultAccess } from './vault-access';

export async function replaceRecovery(
  access: Access,
  actor: SessionActor,
  { tenantId, scopeId, domain }: { tenantId: string; scopeId: string; domain: string },
  { revoke, rotate }: z.infer<typeof recoveryReplacementSchema>,
) {
  const vault = new VaultAccess(access);

  const revocation = revoke.payload.change;

  if (revocation.kind !== 'revoke' || rotate.payload.change.kind !== 'rotate' || revocation.deviceIds.length !== 1) {
    throw new HttpError(400, 'device_proof_invalid');
  }

  return access.withScope(actor, { tenantId, scopeId }, 'share', async (context) => {
    const { key, registry } = await vault.registry(context, vault.policy(domain), true);
    const rows = await membershipRows(context, domain);
    const head = committedMembership(rows)!;
    const [retiringId] = revocation.deviceIds;
    const retiring = head.members.get(retiringId);

    if (context.tenant.vaultKind === 'family') {
      requireFullBrowser(actor.principal);
      const signer = head.members.get(revoke.payload.signer);

      if (signer?.memberKind !== 'device' || rotate.payload.signer !== revoke.payload.signer) {
        throw new HttpError(403, 'scope_access_denied');
      }

      await requireBrowserSigner(context, domain, {
        deviceId: revoke.payload.signer,
        signing: signer.challenge.keys.signing,
        membership: head.pin,
      });
    }

    if (retiring?.memberKind !== 'recovery') {
      throw new HttpError(403, 'scope_access_denied');
    }

    const ownerId = retiring.challenge.ownerId;
    const thirdParty = ownerId !== actor.principal.id;

    if (thirdParty) {
      const { memberships } = persistenceSchema;
      const [member] = await context.tx
        .select({ role: memberships.householdRole })
        .from(memberships)
        .where(and(eq(memberships.tenantId, tenantId), eq(memberships.userId, ownerId), isNull(memberships.revokedAt)));

      if (context.tenant.vaultKind !== 'family' || member?.role !== 'member') {
        throw new HttpError(403, 'scope_access_denied');
      }

      requireRecoveryAuthentication(actor.principal);
    }

    const { keyDevices } = vaultSchema;
    const [active] = await context.tx
      .select({ id: keyDevices.id })
      .from(keyDevices)
      .where(
        and(
          keyDevicePredicate(key, retiringId),
          eq(keyDevices.ownerId, ownerId),
          isNull(keyDevices.revokedAt),
          eq(keyDevices.removalRequested, false),
        ),
      );

    if (!active) {
      throw new HttpError(403, 'scope_access_denied');
    }

    const copies = await recoveryCopyIds(context, domain, ownerId);
    const approvalIndex = (id: string) =>
      rows.findIndex(
        ({
          record: {
            payload: { change },
          },
        }) => change.kind === 'approve' && change.proof.deviceId === id,
      );
    const retiringIndex = approvalIndex(retiringId);
    const hasOtherBackup = [...head.members].some(
      ([id, member]) =>
        id !== retiringId &&
        member.memberKind === 'recovery' &&
        member.challenge.ownerId === ownerId &&
        copies.has(id) &&
        (!thirdParty || approvalIndex(id) > retiringIndex),
    );

    if (!hasOtherBackup) {
      throw new HttpError(409, 'device_state_conflict');
    }

    const revoked = await appendMembership(access, context, key, { record: revoke }, registry);
    const final = await appendMembership(access, context, key, { record: rotate }, revoked);

    return { generation: final.generation, epoch: final.epoch, phase: final.phase };
  });
}
