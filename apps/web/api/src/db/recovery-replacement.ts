import { HttpError } from '@visomi-stack/web-backend-shared';
import type { z } from 'zod';

import type { Access, SessionActor } from '../access/service';
import { requireFullBrowser } from '../auth/shared/identity';

import type { recoveryReplacementSchema } from './device-schemas';
import { appendMembership, committedMembership, membershipRows } from './membership';
import { recoveryCopyIds } from './recovery-copies';
import { VaultAccess } from './vault-access';

export async function replaceRecovery(
  access: Access,
  actor: SessionActor,
  { tenantId, scopeId, domain }: { tenantId: string; scopeId: string; domain: string },
  { revoke, rotate }: z.infer<typeof recoveryReplacementSchema>,
) {
  const vault = new VaultAccess(access);

  const { change } = revoke.payload;

  if (change.kind !== 'revoke' || rotate.payload.change.kind !== 'rotate' || change.deviceIds.length !== 1) {
    throw new HttpError(400, 'device_proof_invalid');
  }

  return access.withScope(actor, { tenantId, scopeId }, 'share', async (context) => {
    const { key, registry } = await vault.registry(context, vault.policy(domain), true);
    const rows = await membershipRows(context, domain);
    const head = committedMembership(rows)!;
    const [retiringId] = change.deviceIds;
    const retiring = head.members.get(retiringId);
    const ownerId = actor.principal.id;

    if (context.tenant.vaultKind === 'family') {
      requireFullBrowser(actor.principal);

      if (head.members.get(revoke.payload.signer)?.memberKind !== 'device') {
        throw new HttpError(403, 'scope_access_denied');
      }
    }

    if (retiring?.memberKind !== 'recovery' || retiring.challenge.ownerId !== ownerId) {
      throw new HttpError(403, 'scope_access_denied');
    }

    const active = await vault.currentDevice(context, key, retiringId);

    if (!active) {
      throw new HttpError(403, 'scope_access_denied');
    }

    const copies = await recoveryCopyIds(context, domain);
    const hasOtherBackup = [...head.members].some(
      ([id, member]) => id !== retiringId && member.memberKind === 'recovery' && copies.has(id),
    );

    if (!hasOtherBackup) {
      throw new HttpError(409, 'device_state_conflict');
    }

    const revoked = await appendMembership(access, context, key, { record: revoke }, registry);
    const final = await appendMembership(access, context, key, { record: rotate }, revoked);

    return { generation: final.generation, epoch: final.epoch, phase: final.phase };
  });
}
