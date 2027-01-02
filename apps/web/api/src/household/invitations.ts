import { randomBytes, randomUUID } from 'node:crypto';

import { householdInviteLimit, type RuntimePendingInvite } from '@nive/household/access';
import { persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import {
  deviceProofMessage,
  type DeviceProof,
  type MembershipRecord,
  type PairingCodeMessage,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt, lte, sql } from 'drizzle-orm';

import type { ScopeAccess } from '../access/service';
import type { Transaction } from '../auth/shared/identity';
import { publicHash } from '../db/device-proof';

import { scopeInvites } from './scope';

const { householdInvites: invites } = vaultSchema;
const now = sql`clock_timestamp()`;

const { memberships } = persistenceSchema;

type Invite = typeof invites.$inferSelect;
type InviteScope = Pick<ScopeAccess, 'tx' | 'target'>;

export function inviteUnavailable(): never {
  throw new HttpError(404, 'household_invite_unavailable');
}

export async function pendingInvites({ tx, target }: InviteScope) {
  const rows = await tx
    .select({
      id: invites.id,
      expiresAt: invites.expiresAt,
      inviteeId: invites.inviteeId,
      proof: invites.proof,
      r1: invites.pairingR1,
    })
    .from(invites)
    .where(and(scopeInvites(target), gt(invites.expiresAt, now)))
    .orderBy(invites.expiresAt);

  return rows.map(({ id, expiresAt, inviteeId, proof, r1 }) => ({
    id,
    expiresAt: expiresAt.toISOString(),
    requested: inviteeId !== null,
    enrollmentReady: Boolean(proof && r1 && Date.parse(proof.expiresAt) > Date.now()),
  }));
}

export async function issueInvite({ tx, target }: InviteScope, email: string) {
  await tx.delete(invites).where(and(scopeInvites(target), lte(invites.expiresAt, now)));

  const pending = await tx
    .select({ id: invites.id })
    .from(invites)
    .where(scopeInvites(target))
    .limit(householdInviteLimit);

  if (pending.length >= householdInviteLimit) {
    throw new HttpError(429, 'household_invite_quota');
  }

  const id = randomUUID();
  const secret = randomBytes(32).toString('base64url');

  await tx.insert(invites).values({
    ...target,
    id,
    digest: publicHash(secret),
    email,
    expiresAt: new Date(Date.now() + 7 * 86_400_000),
  });

  return { id, secret };
}

export async function revokePendingInvite(
  { tx, target }: InviteScope,
  id: string,
  expected?: Omit<RuntimePendingInvite, 'id'>,
) {
  const pending = and(scopeInvites(target), eq(invites.id, id), gt(invites.expiresAt, now));

  if (expected) {
    // The tenant lock also serializes requests to join, so the reviewed state holds through deletion.
    const [row] = await tx
      .select({ expiresAt: invites.expiresAt, inviteeId: invites.inviteeId })
      .from(invites)
      .where(pending);

    if (!row) {
      inviteUnavailable();
    }

    if (row.expiresAt.toISOString() !== expected.expiresAt || (row.inviteeId !== null) !== expected.requested) {
      throw new HttpError(409, 'plan_changed');
    }
  }

  const [revoked] = await tx.delete(invites).where(pending).returning({ id: invites.id });

  if (!revoked) {
    inviteUnavailable();
  }

  return { changed: true } as const;
}

export async function relay(tx: Transaction, row: Invite, message?: PairingCodeMessage) {
  const exchange = { r1: row.pairingR1, a1: row.pairingA1, r2: row.pairingR2 };

  if (!message) {
    return exchange;
  }

  switch (message.step) {
    case 'r1':
      if (exchange.r1) {
        break;
      }

      await tx.update(invites).set({ pairingR1: message.r1 }).where(eq(invites.id, row.id));

      return { ...exchange, r1: message.r1 };
    case 'a1':
      if (exchange.a1 || !exchange.r1) {
        break;
      }

      await tx.update(invites).set({ pairingA1: message.a1 }).where(eq(invites.id, row.id));

      return { ...exchange, a1: message.a1 };
    case 'r2':
      if (exchange.r2 || !exchange.a1) {
        break;
      }

      await tx.update(invites).set({ pairingR2: message.r2 }).where(eq(invites.id, row.id));

      return { ...exchange, r2: message.r2 };
  }

  throw new HttpError(409, 'device_state_conflict');
}

export function requireInviteApproval(row: Invite, record: MembershipRecord, proof: DeviceProof, approver: string) {
  const { change, signer, previous } = record.payload;
  const authenticated = row.pairingA1?.signer;

  if (
    change.kind !== 'approve' ||
    change.memberKind !== 'device' ||
    !row.pairingR2 ||
    authenticated?.deviceId !== signer ||
    authenticated.membership.checkpoint !== previous ||
    authenticated.membership.epoch + 1 !== record.payload.epoch ||
    proof.ownerId === approver ||
    deviceProofMessage(change.proof) !== deviceProofMessage(proof) ||
    change.proof.proof !== proof.proof
  ) {
    throw new HttpError(400, 'device_proof_invalid');
  }
}

export function requireProof(row: Invite): DeviceProof {
  const proof = row.proof;

  if (!proof || Date.parse(proof.expiresAt) <= Date.now()) {
    inviteUnavailable();
  }

  return proof;
}

export async function existingHouseholdMember(tx: Transaction, tenantId: string, userId: string) {
  const [member] = await tx
    .select()
    .from(memberships)
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.userId, userId)));

  return member;
}
