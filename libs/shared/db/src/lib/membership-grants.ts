import { VaultError } from './vault-contract';
import type { WrappingContext } from './crypto-contract';
import type { MembershipHead, MembershipPayload, MembershipRecord } from './membership';
import type { DeviceDelivery } from './device-contract';

export type VerifiedMembership = { head: MembershipHead; records: readonly MembershipRecord[] };

export function membershipChange(
  binding: WrappingContext,
  head: MembershipHead,
  change: MembershipPayload['change'],
): MembershipPayload {
  return {
    ownerId: head.ownerId,
    signer: binding.deviceId,
    key: { ...head.key, generation: head.key.generation + Number(change.kind === 'rotate') },
    epoch: head.pin.epoch + 1,
    previous: head.pin.checkpoint,
    change,
  };
}

export function verifiedGrants(membership: VerifiedMembership, deviceId: string): Map<number, DeviceDelivery> {
  if (!membership.head.members.has(deviceId)) {
    throw new VaultError('recovery-required');
  }

  const grants = new Map<number, DeviceDelivery>();

  for (const {
    payload: { change },
  } of membership.records) {
    if (change.kind === 'approve' && change.proof.deviceId === deviceId) {
      for (const grant of [change.delivery, ...(change.history ?? [])]) {
        grants.set(grant.binding.key.generation, grant);
      }
    } else if (change.kind === 'rotate') {
      const grant = change.deliveries.find(({ binding }) => binding.deviceId === deviceId);

      if (grant) {
        grants.set(grant.binding.key.generation, grant);
      }
    }
  }

  return grants;
}

export function verifiedSigningKey(membership: VerifiedMembership, deviceId: string): string | undefined {
  for (const {
    payload: { change },
  } of membership.records) {
    if ((change.kind === 'approve' || change.kind === 'bootstrap') && change.proof.deviceId === deviceId) {
      return change.proof.keys.signing;
    }
  }

  return undefined;
}
