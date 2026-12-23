import { vaultSchema } from '@visomi-stack/backend-db';
import {
  keyDomainId,
  verifyMembershipRecord,
  type DeviceProof,
  type KeyDomain,
  type SigningPin,
  type MembershipHead,
  type MembershipMember,
  type MembershipPayload,
  type MembershipRecord,
  type RecoveryCopy,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';

import type { Access, ScopeAccess } from '../access/service';
import { requireFullBrowser } from '../auth/shared/identity';
import { requireRecoveryAuthentication } from '../auth/shared/security';

import { membershipCrypto } from './device-proof';
import { requireHistory, requireHouseholdHistoryCapacity } from './device-history';
import { saveRecoveryCopy } from './recovery-copies';
import { keyPredicate, VaultAccess, type PrivatePolicy } from './vault-access';

const { keyDevices, keyMembership, keyScopes } = vaultSchema;

type Registry = typeof keyScopes.$inferSelect;

export function membershipRows({ tx, target }: ScopeAccess, domain: string, scopeId = target.scopeId) {
  return tx
    .select()
    .from(keyMembership)
    .where(
      and(
        eq(keyMembership.tenantId, target.tenantId),
        eq(keyMembership.scopeId, scopeId),
        eq(keyMembership.domain, domain),
      ),
    )
    .orderBy(asc(keyMembership.epoch));
}

function devices({ target }: ScopeAccess, domain: string) {
  return and(
    eq(keyDevices.tenantId, target.tenantId),
    eq(keyDevices.scopeId, target.scopeId),
    eq(keyDevices.domain, domain),
    isNull(keyDevices.revokedAt),
  );
}

export async function requireDeviceCapacity(context: ScopeAccess, domain: string): Promise<void> {
  const active = await context.tx
    .select({ id: keyDevices.id })
    .from(keyDevices)
    .where(devices(context, domain))
    .limit(64);

  if (active.length === 64) {
    throw new HttpError(413, 'device_quota');
  }
}

export function requireHouseholdRecoveryCapacity(context: ScopeAccess, head?: MembershipHead): void {
  const ownerId = context.actor.principal.id;
  const active = [...(head?.members.values() ?? [])].filter(
    (member) => member.memberKind === 'recovery' && member.challenge.ownerId === ownerId,
  );

  if (active.length >= 2) {
    throw new HttpError(409, 'household_recovery_limit');
  }
}

async function verified(record: MembershipRecord, prior?: MembershipHead) {
  try {
    const head = await verifyMembershipRecord(membershipCrypto, record, prior);

    return head;
  } catch {
    throw new HttpError(400, 'device_proof_invalid');
  }
}

/** Replay the projection of the records already verified and committed by appendMembership. */
export function committedMembership(log: readonly { record: MembershipRecord }[]): MembershipHead | undefined {
  const first = log[0]?.record;

  if (first?.payload.change.kind !== 'bootstrap') {
    return;
  }

  const members = new Map<string, MembershipMember>();
  const previouslyEnrolled = new Set<string>();
  const add = ({ challenge, memberKind }: MembershipMember) => {
    previouslyEnrolled.add(challenge.deviceId);
    members.set(challenge.deviceId, { challenge, memberKind });
  };
  let rotating = false;

  for (const {
    record: {
      payload: { change },
    },
  } of log) {
    switch (change.kind) {
      case 'bootstrap':
      case 'approve': {
        const { proof: _proof, ...challenge } = change.proof;

        add({ challenge, memberKind: change.memberKind });
        break;
      }
      case 'revoke':
        change.deviceIds.forEach((id) => members.delete(id));
        rotating = true;
        break;
      case 'rotate':
        rotating = false;
        break;
    }
  }

  const last = log.at(-1)!.record;
  const { ownerId, key, epoch } = last.payload;

  return { ownerId, key, pin: { epoch, checkpoint: last.next }, members, previouslyEnrolled, rotating };
}

export async function appendMembership(
  access: Access,
  context: ScopeAccess,
  key: KeyDomain,
  { record, backup }: { record: MembershipRecord; backup?: { copy: RecoveryCopy; origin: string } },
  registry: Registry,
) {
  const { tx, actor } = context;
  const { payload } = record;
  const change = payload.change;
  const current = registry.membershipHead;

  requireMembershipPosition(key, payload, registry);

  const log = await (registry.membershipHead ? membershipRows(context, key.domain) : []);
  const prior = currentMembership(log, registry);

  const rows = await tx.select().from(keyDevices).where(devices(context, key.domain));
  const signer = rows.find((row) => row.id === payload.signer && row.ownerId === actor.principal.id);

  if (change.kind !== 'bootstrap' && (!signer || signer.removalRequested)) {
    throw new HttpError(403, 'device_approval_required');
  }

  requireEnrollmentPolicy(context, record.payload, { registry, active: rows.length, log, prior });

  const next = await verified(record, prior);
  const { phase, removalRequested } = await applyMembershipChange(access, context, key, {
    change,
    registry,
    rows,
    next,
  });

  if (backup) {
    await saveRecoveryCopy(context, record, prior?.members.get(payload.signer), backup);
  }

  const [committed] = await tx
    .update(keyScopes)
    .set({
      membershipHead: next.pin.checkpoint,
      epoch: next.pin.epoch,
      generation: next.key.generation,
      phase,
      ...(change.kind === 'rotate' && { acceptedWrites: 0, nonceRotationRequired: false }),
    })
    .where(
      and(
        keyPredicate(key),
        current ? eq(keyScopes.membershipHead, current) : isNull(keyScopes.membershipHead),
        eq(keyScopes.epoch, registry.epoch),
      ),
    )
    .returning();

  if (!committed) {
    throw new HttpError(409, 'device_state_conflict');
  }

  await tx.insert(keyMembership).values({
    tenantId: context.target.tenantId,
    scopeId: context.target.scopeId,
    domain: key.domain,
    epoch: next.pin.epoch,
    record,
  });

  return { ...committed, removalRequested };
}

function requireEnrollmentPolicy(
  context: ScopeAccess,
  { signer, change }: MembershipPayload,
  {
    registry,
    active,
    log,
    prior,
  }: {
    registry: Registry;
    active: number;
    log: Awaited<ReturnType<typeof membershipRows>>;
    prior?: MembershipHead;
  },
): void {
  const recoverySigner = prior?.members.get(signer)?.memberKind === 'recovery';

  if (recoverySigner) {
    requireRecoveryAuthentication(context.actor.principal);
  }

  if (change.kind !== 'approve') {
    return;
  }

  if (registry.phase !== 'ready') {
    throw new HttpError(409, 'rotation_required');
  }

  if (recoverySigner) {
    const { signing, encryption } = change.proof.keys;

    if (
      log.some(
        ({
          record: {
            payload: { change: earlier },
          },
        }) =>
          (earlier.kind === 'bootstrap' || earlier.kind === 'approve') &&
          (earlier.proof.keys.signing === signing || earlier.proof.keys.encryption === encryption),
      )
    ) {
      throw new HttpError(400, 'device_proof_invalid');
    }
  }

  if (context.tenant.vaultKind === 'family' && change.memberKind === 'recovery') {
    requireRecoveryAuthentication(context.actor.principal);
    requireHouseholdRecoveryCapacity(context, prior);
  }

  if (active >= 64) {
    throw new HttpError(413, 'device_quota');
  }
}

function currentMembership(log: Awaited<ReturnType<typeof membershipRows>>, registry: Registry) {
  if (!registry.membershipHead) {
    return;
  }

  const prior = committedMembership(log);

  if (prior?.pin.checkpoint !== registry.membershipHead || prior.pin.epoch !== registry.epoch) {
    throw new HttpError(409, 'device_state_conflict');
  }

  return prior;
}

function requireMembershipPosition(key: KeyDomain, payload: MembershipRecord['payload'], registry: Registry): void {
  const { change } = payload;
  const current = registry.membershipHead;
  const expectedEpoch = change.kind === 'bootstrap' ? 1 : registry.epoch + 1;

  if (change.kind === 'rotate' && registry.generation === 2_147_483_647) {
    throw new HttpError(409, 'generation_exhausted');
  }

  if (
    payload.previous !== current ||
    payload.epoch !== expectedEpoch ||
    keyDomainId(payload.ownerId, payload.key) !==
      keyDomainId(payload.ownerId, {
        ...key,
        generation: registry.generation + Number(change.kind === 'rotate'),
      })
  ) {
    throw new HttpError(409, 'device_state_conflict');
  }
}

async function applyMembershipChange(
  access: Access,
  context: ScopeAccess,
  key: KeyDomain,
  {
    change,
    registry,
    rows,
    next,
  }: {
    change: MembershipRecord['payload']['change'];
    registry: Registry;
    rows: (typeof keyDevices.$inferSelect)[];
    next: MembershipHead;
  },
) {
  const { tx, actor } = context;
  let phase = registry.phase;
  let removalRequested: string[] = [];

  switch (change.kind) {
    case 'bootstrap':
      if (!context.membership.owner || change.proof.ownerId !== actor.principal.id || rows.length) {
        throw new HttpError(403, 'scope_access_denied');
      }

      await insertMember(context, key.domain, change.proof);

      break;
    case 'approve':
      requireRecoveryApproval(context, change, new VaultAccess(access).policy(key.domain));

      if (context.tenant.vaultKind === 'family') {
        await requireHouseholdHistoryCapacity(context, key);
      }

      await access.requireRecipient(context, change.proof.ownerId);

      await requireHistory(context, key, change.history ?? []);

      await insertMember(context, key.domain, change.proof);

      break;
    case 'revoke':
      requireOwnBackedRevocation(context, rows, change.deviceIds);

      await tx
        .update(keyDevices)
        .set({ revokedAt: new Date(), removalRequested: false })
        .where(and(devices(context, key.domain), inArray(keyDevices.id, change.deviceIds)));

      phase = 'rotating';
      removalRequested = rows.filter((row) => row.removalRequested && next.members.has(row.id)).map(({ id }) => id);
      break;
    case 'rotate':
      if (registry.phase !== 'rotating' && !registry.nonceRotationRequired) {
        throw new HttpError(409, 'rotation_not_required');
      }

      if (rows.some((row) => row.removalRequested) || rows.length !== next.members.size) {
        throw new HttpError(409, 'rotation_incomplete');
      }

      for (const member of next.members.values()) {
        await access.requireRecipient(context, member.challenge.ownerId);
      }

      phase = 'ready';
      break;
  }

  return { phase, removalRequested };
}

function requireOwnBackedRevocation(
  { tenant, scope, actor }: ScopeAccess,
  rows: (typeof keyDevices.$inferSelect)[],
  ids: readonly string[],
): void {
  // Grant removal can mark another account's recipients for eviction before rotation.
  if (
    tenant.vaultKind === 'personal' &&
    scope.objectBackup &&
    rows.some(
      ({ id, ownerId, removalRequested }) => ids.includes(id) && ownerId !== actor.principal.id && !removalRequested,
    )
  ) {
    throw new HttpError(403, 'scope_access_denied');
  }
}

async function insertMember({ tx, target }: ScopeAccess, domain: string, proof: DeviceProof) {
  await tx.insert(keyDevices).values({
    ...target,
    domain,
    id: proof.deviceId,
    ownerId: proof.ownerId,
    ...proof.keys,
  });
}

function requireRecoveryApproval(
  context: ScopeAccess,
  change: Extract<MembershipRecord['payload']['change'], { kind: 'approve' }>,
  policy: PrivatePolicy,
): void {
  const recovery = context.scope.objectBackup ? (policy.objectBackedRecovery ?? policy.recovery) : policy.recovery;

  if (
    change.memberKind === 'recovery' &&
    (recovery !== 'user-held-recovery-key' || change.proof.ownerId !== context.actor.principal.id)
  ) {
    throw new HttpError(403, 'scope_access_denied');
  }
}

export async function requireBrowserSigner(context: ScopeAccess, domain: string, signer: SigningPin) {
  const [device] = await context.tx
    .select({ id: keyDevices.id })
    .from(keyDevices)
    .where(
      and(
        devices(context, domain),
        eq(keyDevices.id, signer.deviceId),
        eq(keyDevices.ownerId, context.actor.principal.id),
        eq(keyDevices.signing, signer.signing),
        isNull(keyDevices.revokedAt),
        eq(keyDevices.removalRequested, false),
        eq(keyDevices.localAgent, false),
      ),
    );
  const rows = await membershipRows(context, domain);
  const current = committedMembership(rows);

  if (!device || current?.members.get(device.id)?.memberKind !== 'device') {
    throw new HttpError(403, 'device_approval_required');
  }

  if (current.pin.checkpoint !== signer.membership.checkpoint || current.pin.epoch !== signer.membership.epoch) {
    throw new HttpError(409, 'device_state_conflict');
  }
}

export async function requireHouseholdDirectApproval(
  context: ScopeAccess,
  domain: string,
  { signer, change }: MembershipPayload,
  hasCopy: boolean,
) {
  const rows = await membershipRows(context, domain);
  const head = committedMembership(rows);
  const member = head?.members.get(signer);

  if (!head || member?.challenge.ownerId !== context.actor.principal.id || change.kind !== 'approve') {
    throw new HttpError(403, 'scope_access_denied');
  }

  if (member.memberKind === 'recovery') {
    if (change.memberKind !== 'device' || hasCopy) {
      throw new HttpError(403, 'scope_access_denied');
    }

    // appendMembership checks recent account verification and the active signer under this lock.
    return;
  }

  if ((change.memberKind !== 'recovery' || !hasCopy) && !context.actions.includes('share')) {
    throw new HttpError(403, 'scope_access_denied');
  }

  await requireBrowserSigner(context, domain, {
    deviceId: signer,
    signing: member.challenge.keys.signing,
    membership: head.pin,
  });
}

export function requireHouseholdDeviceScope(context: ScopeAccess, domain: string) {
  if (domain !== 'private-resources' || !context.scope.objectBackup || !context.membership.householdRole) {
    throw new HttpError(403, 'scope_access_denied');
  }
}

export async function requireOwnHouseholdMembershipChange(
  context: ScopeAccess,
  domain: string,
  { signer, change }: MembershipPayload,
) {
  const actor = requireFullBrowser(context.actor.principal);

  requireHouseholdDeviceScope(context, domain);
  const rows = await membershipRows(context, domain);
  const head = committedMembership(rows);
  const member = head?.members.get(signer);

  if (!head || member?.memberKind !== 'device') {
    throw new HttpError(403, 'scope_access_denied');
  }

  if (change.kind === 'revoke') {
    const removed = change.deviceIds.map((id) => head.members.get(id));

    if (
      removed.some((entry) => entry?.challenge.ownerId !== actor.id) ||
      removed.every((entry) => entry?.memberKind !== 'device')
    ) {
      throw new HttpError(403, 'scope_access_denied');
    }

    await requireBrowserSigner(context, domain, {
      deviceId: signer,
      signing: member.challenge.keys.signing,
      membership: head.pin,
    });
  } else if (!context.actions.includes('share')) {
    const last = rows.at(-1)?.record.payload;

    // A member can finish a rotation started by their own browser's revocation.
    if (last?.change.kind !== 'revoke' || last.signer !== signer) {
      throw new HttpError(403, 'scope_access_denied');
    }
  }
}
