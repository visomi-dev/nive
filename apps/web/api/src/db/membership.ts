import { vaultSchema } from '@visomi-stack/backend-db';
import {
  deviceProofMessage,
  keyDomainId,
  verifyMembershipRecord,
  type DeviceProof,
  type KeyDomain,
  type MembershipHead,
  type MembershipMember,
  type MembershipRecord,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';

import type { Access, ScopeAccess } from '../access/service';

import { membershipCrypto } from './device-proof';
import { requireHistory } from './device-history';
import { keyPredicate } from './vault-access';

const { keyDevices, keyMembership, keyScopes } = vaultSchema;

type Registry = typeof keyScopes.$inferSelect;

export function membershipRows({ tx, target }: ScopeAccess, domain: string) {
  return tx
    .select()
    .from(keyMembership)
    .where(
      and(
        eq(keyMembership.tenantId, target.tenantId),
        eq(keyMembership.scopeId, target.scopeId),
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
  const last = log.at(-1)?.record;

  if (!last) {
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
      case 'upgrade':
        change.members.forEach(add);
        rotating = change.requiresRotation;
        break;
      case 'revoke':
        change.deviceIds.forEach((id) => members.delete(id));
        rotating = true;
        break;
      case 'rotate':
        rotating = false;
        break;
    }
  }

  const { ownerId, key, epoch } = last.payload;

  return { ownerId, key, pin: { epoch, checkpoint: last.next }, members, previouslyEnrolled, rotating };
}

export async function appendMembership(
  access: Access,
  context: ScopeAccess,
  key: KeyDomain,
  record: MembershipRecord,
  registry: Registry,
) {
  const { tx, actor } = context;
  const { payload } = record;
  const change = payload.change;
  const current = registry.membershipHead;

  requireMembershipPosition(key, payload, registry);

  let prior: MembershipHead | undefined;

  if (current) {
    const log = await membershipRows(context, key.domain);

    prior = committedMembership(log);

    if (prior?.pin.checkpoint !== current || prior.pin.epoch !== registry.epoch) {
      throw new HttpError(409, 'device_state_conflict');
    }
  }

  const rows = await tx.select().from(keyDevices).where(devices(context, key.domain));
  const signer = rows.find((row) => row.id === payload.signer && row.ownerId === actor.principal.id);

  if (change.kind !== 'bootstrap' && (!signer || signer.removalRequested)) {
    throw new HttpError(403, 'device_approval_required');
  }

  if (change.kind === 'approve') {
    if (registry.phase !== 'ready') {
      throw new HttpError(409, 'rotation_required');
    }

    if (rows.length >= 64) {
      throw new HttpError(413, 'device_quota');
    }
  }

  const next = await verified(record, prior);
  const { phase, removalRequested } = await applyMembershipChange(access, context, key, {
    change,
    registry,
    rows,
    next,
  });

  const [committed] = await tx
    .update(keyScopes)
    .set({
      membershipHead: next.pin.checkpoint,
      epoch: next.pin.epoch,
      generation: next.key.generation,
      phase,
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
    case 'upgrade':
      requireUpgradeRoster(change.requiresRotation, registry, rows, next);

      break;
    case 'approve':
      requireRecoveryApproval(context, change);

      await access.requireRecipient(context, change.proof.ownerId);

      await requireHistory(context, key, change.proof, change.history ?? []);

      await insertMember(context, key.domain, change.proof);

      break;
    case 'revoke':
      await tx
        .update(keyDevices)
        .set({ revokedAt: new Date(), delivery: null, removalRequested: false })
        .where(and(devices(context, key.domain), inArray(keyDevices.id, change.deviceIds)));

      phase = 'rotating';
      removalRequested = rows.filter((row) => row.removalRequested && next.members.has(row.id)).map(({ id }) => id);
      break;
    case 'rotate':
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

function requireUpgradeRoster(
  requiresRotation: boolean,
  registry: Registry,
  rows: (typeof keyDevices.$inferSelect)[],
  next: MembershipHead,
): void {
  if (
    requiresRotation !== (registry.phase === 'rotating') ||
    rows.length !== next.members.size ||
    rows.some((row) => {
      const member = next.members.get(row.id);

      return !member || deviceProofMessage(member.challenge) !== deviceProofMessage(row.challenge);
    })
  ) {
    throw new HttpError(409, 'device_state_conflict');
  }
}

async function insertMember({ tx, target }: ScopeAccess, domain: string, { proof: _proof, ...challenge }: DeviceProof) {
  await tx.insert(keyDevices).values({
    ...target,
    domain,
    id: challenge.deviceId,
    ownerId: challenge.ownerId,
    ...challenge.keys,
    challenge,
  });
}

function requireRecoveryApproval(
  context: ScopeAccess,
  change: Extract<MembershipRecord['payload']['change'], { kind: 'approve' }>,
): void {
  if (
    change.memberKind === 'recovery' &&
    (!context.scope.objectBackup || change.proof.ownerId !== context.actor.principal.id)
  ) {
    throw new HttpError(403, 'scope_access_denied');
  }
}
