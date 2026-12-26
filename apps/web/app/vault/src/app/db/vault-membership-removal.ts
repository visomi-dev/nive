import { VaultError } from '@visomi-stack/shared-db';

import type { AccessDecision, CheckedMembership, VerifiedMembership } from './example-membership';

export class HouseholdRemovalUnconfirmed extends Error {
  constructor(cause: unknown) {
    super('Household removal or key change could not be confirmed', { cause });
  }
}

export function membershipRemoval(
  { verified }: CheckedMembership,
  decision: AccessDecision,
): { ids: string[]; householdMemberId?: string } | undefined {
  if (!('ids' in decision)) {
    return;
  }

  const { head } = verified;

  if ((decision.ids.length || decision.checkpoint) && decision.checkpoint !== head.pin.checkpoint) {
    throw new VaultError('revision-conflict');
  }

  if (!decision.ids.length) {
    return;
  }

  // Older servers can include other accounts' recovery identities in the decision.
  const owners = new Set(decision.ids.map((id) => head.members.get(id)?.challenge.ownerId));

  if (decision.householdMemberId && (owners.size !== 1 || owners.has(undefined))) {
    throw Object.assign(new Error(), { code: 'vault_reload' });
  }

  const backups = decision.lostOrStolen ? recoveryApprovedBy(verified, decision.ids) : [];

  return { ids: [...new Set([...decision.ids, ...backups])].sort(), householdMemberId: decision.householdMemberId };
}

/** Follow same-account approvals, including inactive intermediate identities. */
export function recoveryApprovedBy({ head, records }: VerifiedMembership, devices: readonly string[]): string[] {
  const descendants = new Map(devices.map((id) => [id, head.members.get(id)?.challenge.ownerId]));
  const backups: string[] = [];

  for (const {
    payload: { signer, change },
  } of records) {
    if (change.kind !== 'approve' || descendants.get(signer) !== change.proof.ownerId) {
      continue;
    }

    const { deviceId, ownerId } = change.proof;

    descendants.set(deviceId, ownerId);

    if (change.memberKind === 'recovery' && head.members.has(deviceId)) {
      backups.push(deviceId);
    }
  }

  return backups;
}
