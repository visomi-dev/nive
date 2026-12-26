import { randomBytes, randomUUID } from 'node:crypto';

import {
  householdDirectorySchema,
  householdLedgerObjectId,
  householdParticipantsBody,
  householdParticipantsSchema,
} from '@nive/household/access';
import { persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import {
  deviceProofMessage,
  keyDomainId,
  type DeviceAction,
  type DeviceProof,
  type KeyDomain,
  type MembershipRecord,
  type PairingCodeMessage,
  type PairingOrigin,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';

import type { AccessTarget } from '../access/contracts';
import type { Access, ScopeAccess, SessionActor } from '../access/service';
import type { Transaction } from '../auth/shared/identity';
import { requireHouseholdHistoryCapacity } from '../db/device-history';
import { enrollmentChallenge, publicHash, verifyDeviceProof } from '../db/device-proof';
import { appendMembership, requireBrowserSigner } from '../db/membership';
import { authorizeSyncDevice } from '../db/sync-device';
import { VaultAccess } from '../db/vault-access';

import { householdDomain, type HouseholdEnrollmentStep } from './contracts';
import { clearHouseholdLabels, removeHouseholdMember, reviewHouseholdRemoval, setHouseholdRole } from './members';
import { deny, scopeInvites, verifiedEmail } from './scope';

const { householdInvites: invites, opaqueUnits } = vaultSchema;
const { memberships, grants, scopes } = persistenceSchema;
const changed = { changed: true } as const;
const now = sql`clock_timestamp()`;

type Invite = typeof invites.$inferSelect;
type InviteTarget = AccessTarget & { id: string };
type InviteScope = Pick<ScopeAccess, 'tx' | 'target'>;

function inviteUnavailable(): never {
  throw new HttpError(404, 'household_invite_unavailable');
}

function householdRole({ tenant, membership, scope }: ScopeAccess) {
  if (tenant.vaultKind !== 'family' || !scope.objectBackup || !membership.householdRole) {
    deny();
  }

  return membership.householdRole;
}

const activeMembers = (tenantId: string) =>
  and(eq(memberships.tenantId, tenantId), isNull(memberships.revokedAt), isNotNull(memberships.householdRole));

function requireProof(row: Invite): DeviceProof {
  const proof = row.proof;

  if (!proof || Date.parse(proof.expiresAt) <= Date.now()) {
    inviteUnavailable();
  }

  return proof;
}

async function allowNewEnrollment(context: InviteScope, key: KeyDomain, householdBlocks: boolean) {
  await requireHouseholdHistoryCapacity(context, key);

  if (householdBlocks) {
    return;
  }

  const { target, tx } = context;
  const [otherUnit] = await tx
    .select({ id: opaqueUnits.id })
    .from(opaqueUnits)
    .where(
      and(
        eq(opaqueUnits.tenantId, target.tenantId),
        eq(opaqueUnits.scopeId, target.scopeId),
        eq(opaqueUnits.domain, householdDomain),
        ne(opaqueUnits.id, householdLedgerObjectId),
      ),
    )
    .limit(1);

  // Existing authenticated cursor chains must replay intact. Their scope key covers every object.
  if (otherUnit) {
    throw new HttpError(409, 'household_history_unshareable');
  }
}

async function relay(tx: Transaction, row: Invite, message?: PairingCodeMessage) {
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

function requireInviteApproval(row: Invite, record: MembershipRecord, proof: DeviceProof, approver: string) {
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

export class HouseholdVault {
  private readonly vault: VaultAccess;

  constructor(private readonly access: Access) {
    this.vault = new VaultAccess(access);
  }

  participants(actor: SessionActor, target: AccessTarget, authorization: DeviceAction, csrf: string) {
    return this.access.withScope(actor, target, 'read', async (context) => {
      householdRole(context);

      const { registry } = await this.registry(context);

      this.requireReady(registry.phase);

      await authorizeSyncDevice(this.vault, context, this.vault.policy(householdDomain), {
        authorization,
        body: householdParticipantsBody(csrf),
      });

      const rows = await context.tx
        .select({ id: memberships.householdId, label: memberships.householdLabel })
        .from(memberships)
        .where(and(activeMembers(target.tenantId), ne(memberships.householdRole, 'owner')))
        .orderBy(memberships.householdId);

      return householdParticipantsSchema.parse(rows);
    });
  }

  directory(actor: SessionActor, target: AccessTarget) {
    return this.access.withScope(actor, target, 'read', async (context) => {
      const role = householdRole(context);
      const { tx, membership } = context;
      const rows = await tx
        .select({ id: memberships.householdId, label: memberships.householdLabel, role: memberships.householdRole })
        .from(memberships)
        .where(activeMembers(target.tenantId))
        .orderBy(memberships.householdId);

      const pending = await (role === 'member'
        ? []
        : tx
            .select({
              id: invites.id,
              label: invites.label,
              expiresAt: invites.expiresAt,
              proof: invites.proof,
              r1: invites.pairingR1,
            })
            .from(invites)
            .where(and(scopeInvites(target), gt(invites.expiresAt, now)))
            .orderBy(invites.expiresAt));

      const retiredLabels = await (role === 'owner'
        ? tx
            .select({ id: memberships.householdId, label: memberships.householdLabel })
            .from(memberships)
            .where(
              and(
                eq(memberships.tenantId, target.tenantId),
                isNotNull(memberships.revokedAt),
                isNotNull(memberships.householdLabel),
              ),
            )
        : []);

      return householdDirectorySchema.parse({
        ...(retiredLabels.length && { retiredLabels }),
        role,
        self: membership.householdId,
        members: rows,
        invites: pending.map(({ id, label, expiresAt, proof, r1 }) => ({
          id,
          label,
          expiresAt: expiresAt.toISOString(),
          enrollmentReady: Boolean(proof && r1 && Date.parse(proof.expiresAt) > Date.now()),
        })),
      });
    });
  }

  clearLabels(
    actor: SessionActor,
    target: AccessTarget,
    input: { revision: number; members: string[]; invites: string[] },
  ) {
    return this.access.withScope(actor, target, 'write', async (context) => {
      if (householdRole(context) !== 'owner') {
        deny();
      }

      return clearHouseholdLabels(context, input);
    });
  }

  createInvite(actor: SessionActor, target: AccessTarget, { email }: { email: string }) {
    return this.admin(actor, target, async (context) => {
      const { key, registry } = await this.registry(context);

      await allowNewEnrollment(context, key, this.access.householdBlocks);

      this.requireReady(registry.phase);

      const { tx } = context;

      await tx.delete(invites).where(and(scopeInvites(target), lte(invites.expiresAt, now)));

      const pending = await tx.select({ id: invites.id }).from(invites).where(scopeInvites(target)).limit(32);

      if (pending.length >= 32) {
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
    });
  }

  revokeInvite(actor: SessionActor, target: InviteTarget) {
    return this.admin(actor, target, async ({ tx }) => {
      const [revoked] = await tx
        .delete(invites)
        .where(and(scopeInvites(target), eq(invites.id, target.id), gt(invites.expiresAt, now)))
        .returning({ id: invites.id });

      if (!revoked) {
        inviteUnavailable();
      }

      return changed;
    });
  }

  enroll(
    actor: SessionActor,
    { id, tenantId, scopeId }: InviteTarget,
    input: HouseholdEnrollmentStep,
    origin: PairingOrigin,
  ) {
    const target = { tenantId, scopeId };

    return this.access.withTenant(actor, tenantId, async (tx, tenant) => {
      if (tenant.vaultKind !== 'family') {
        inviteUnavailable();
      }

      const [scope] = await tx
        .select()
        .from(scopes)
        .where(and(eq(scopes.id, scopeId), eq(scopes.tenantId, tenantId)));
      const [row] = await tx
        .select()
        .from(invites)
        .where(
          and(
            scopeInvites(target),
            eq(invites.id, id),
            eq(invites.digest, publicHash(input.secret)),
            gt(invites.expiresAt, now),
          ),
        );
      const account = actor.principal.id;
      const email = await verifiedEmail(tx, account);

      if (
        !scope?.objectBackup ||
        scope.deletingBackup ||
        !row ||
        (row.inviteeId && row.inviteeId !== account) ||
        email !== row.email
      ) {
        inviteUnavailable();
      }

      const context = { tx, target, scope, ancestry: [scope] };
      const { key, registry } = await this.registry(context);

      await allowNewEnrollment(context, key, this.access.householdBlocks);

      this.requireReady(registry.phase);

      if (input.step === 'preview') {
        return { label: row.label, key, expiresAt: row.expiresAt.toISOString() };
      }

      if (input.step === 'request') {
        return this.request(context, row, account, key, { device: input.device, origin });
      }

      return this.continueEnrollment(tx, row, key, account, input);
    });
  }

  origin(actor: SessionActor, target: InviteTarget) {
    return this.admin(actor, target, async (context) => {
      const { row, proof } = await this.reviewable(context, target.id);
      const member = await this.existing(context.tx, target.tenantId, proof.ownerId);

      return { origin: row.pairingOrigin, memberId: member?.householdId ?? row.id };
    });
  }

  review(actor: SessionActor, target: InviteTarget, code?: { message?: PairingCodeMessage }) {
    return this.admin(actor, target, async (context) => {
      const { row, proof } = await this.reviewable(context, target.id);

      if (!code) {
        return proof;
      }

      if (code.message) {
        if (code.message.step !== 'a1') {
          deny();
        }

        await requireBrowserSigner(context, householdDomain, code.message.a1.signer);
      }

      return relay(context.tx, row, code.message);
    });
  }

  approve(actor: SessionActor, target: InviteTarget, record: MembershipRecord) {
    return this.admin(actor, target, async (context) => {
      const { row, proof, key, registry } = await this.reviewable(context, target.id);

      requireInviteApproval(row, record, proof, actor.principal.id);

      const { tx } = context;

      const email = await verifiedEmail(tx, proof.ownerId);

      if (email !== row.email) {
        inviteUnavailable();
      }

      const member = await this.existing(tx, target.tenantId, proof.ownerId);

      if (member && !member.revokedAt) {
        inviteUnavailable();
      }

      const identity = {
        householdRole: 'member' as const,
        householdId: member?.householdId ?? row.id,
        householdLabel: null,
      };

      await tx
        .insert(memberships)
        .values({ tenantId: target.tenantId, userId: proof.ownerId, ...identity })
        .onConflictDoUpdate({
          target: [memberships.tenantId, memberships.userId],
          set: { ...identity, revokedAt: null },
        });

      await tx.insert(grants).values({
        tenantId: target.tenantId,
        scopeId: target.scopeId,
        userId: proof.ownerId,
        role: 'editor',
      });

      const final = await appendMembership(this.access, context, key, { record }, registry);

      await tx
        .delete(invites)
        .where(and(scopeInvites(target), or(eq(invites.email, row.email), eq(invites.inviteeId, proof.ownerId))));

      return { approval: { generation: final.generation, epoch: final.epoch }, ownerId: proof.ownerId };
    });
  }

  setRole(actor: SessionActor, target: InviteTarget, role: 'member' | 'co-admin') {
    return this.admin(actor, target, (context) => setHouseholdRole(context, target.id, role));
  }

  remove(actor: SessionActor, target: InviteTarget, record: MembershipRecord) {
    return this.admin(actor, target, (context) => removeHouseholdMember(this.vault, context, target.id, record));
  }

  removal(actor: SessionActor, target: InviteTarget) {
    return this.admin(actor, target, (context) => reviewHouseholdRemoval(context, target.id));
  }

  private async continueEnrollment(
    tx: Transaction,
    row: Invite,
    key: KeyDomain,
    account: string,
    input: Exclude<HouseholdEnrollmentStep, { step: 'preview' | 'request' }>,
  ) {
    const challenge = row.challenge;

    if (
      row.inviteeId !== account ||
      !challenge ||
      Date.parse(challenge.expiresAt) <= Date.now() ||
      keyDomainId(account, challenge.key) !== keyDomainId(account, key)
    ) {
      inviteUnavailable();
    }

    if (input.step === 'publish') {
      const proof = input.proof;

      if (row.proof || deviceProofMessage(proof) !== deviceProofMessage(challenge)) {
        throw new HttpError(400, 'device_challenge_invalid');
      }

      verifyDeviceProof(proof);

      await tx.update(invites).set({ proof }).where(eq(invites.id, row.id));

      return changed;
    }

    if (input.requestId !== challenge.requestId) {
      inviteUnavailable();
    }

    if (input.step === 'cancel') {
      await tx
        .update(invites)
        .set({ challenge: null, proof: null, pairingOrigin: null, pairingR1: null, pairingA1: null, pairingR2: null })
        .where(eq(invites.id, row.id));

      return changed;
    }

    requireProof(row);

    if (input.message?.step === 'a1') {
      deny();
    }

    return relay(tx, row, input.message);
  }

  private admin<T>(
    actor: SessionActor,
    { tenantId, scopeId }: AccessTarget,
    work: (context: ScopeAccess) => Promise<T>,
  ) {
    return this.access.withScope(actor, { tenantId, scopeId }, 'read', async (context) => {
      if (householdRole(context) === 'member') {
        deny();
      }

      return work(context);
    });
  }

  private registry(context: Parameters<VaultAccess['registry']>[0]) {
    return this.vault.registry(context, this.vault.policy(householdDomain), true);
  }

  private requireReady(phase: string) {
    if (phase !== 'ready') {
      throw new HttpError(409, 'rotation_required');
    }
  }

  private async reviewable(context: ScopeAccess, id: string) {
    const { tx, target } = context;
    const { key, registry } = await this.registry(context);

    await allowNewEnrollment(context, key, this.access.householdBlocks);

    this.requireReady(registry.phase);
    const [row] = await tx
      .select()
      .from(invites)
      .where(and(scopeInvites(target), eq(invites.id, id), gt(invites.expiresAt, now)));

    if (!row) {
      inviteUnavailable();
    }

    const proof = requireProof(row);

    if (keyDomainId(proof.ownerId, proof.key) !== keyDomainId(proof.ownerId, key)) {
      inviteUnavailable();
    }

    return { row, proof, key, registry };
  }

  private async request(
    { tx, target }: InviteScope,
    row: Invite,
    account: string,
    key: KeyDomain,
    { device, origin }: { device: Pick<DeviceProof, 'deviceId' | 'keys'>; origin: PairingOrigin },
  ) {
    const member = await this.existing(tx, target.tenantId, account);

    if (member && !member.revokedAt) {
      inviteUnavailable();
    }

    if (
      row.challenge &&
      Date.parse(row.challenge.expiresAt) > Date.now() &&
      keyDomainId(account, row.challenge.key) === keyDomainId(account, key)
    ) {
      throw new HttpError(409, 'device_state_conflict');
    }

    const challenge = enrollmentChallenge(key, account, device);

    await tx
      .update(invites)
      .set({
        inviteeId: account,
        challenge,
        proof: null,
        pairingOrigin: origin,
        pairingR1: null,
        pairingA1: null,
        pairingR2: null,
      })
      .where(eq(invites.id, row.id));

    return challenge;
  }

  private async existing(tx: Transaction, tenantId: string, userId: string) {
    const [member] = await tx
      .select()
      .from(memberships)
      .where(and(eq(memberships.tenantId, tenantId), eq(memberships.userId, userId)));

    return member;
  }
}
