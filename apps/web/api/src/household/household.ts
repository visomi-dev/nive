import {
  householdDirectorySchema,
  householdLedgerObjectId,
  householdParticipantsBody,
  householdParticipantsSchema,
  householdSelfSchema,
  runtimeHouseholdInvitesBody,
  type RuntimeHouseholdInvitesRequest,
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
import { and, eq, gt, ne, or, sql } from 'drizzle-orm';

import type { AccessTarget } from '../access/contracts';
import type { Access, ScopeAccess, SessionActor } from '../access/service';
import { normalizeEmail } from '../auth/email/normalization';
import type { Transaction } from '../auth/shared/identity';
import { requireHouseholdHistoryCapacity } from '../db/device-history';
import { enrollmentChallenge, publicHash, verifyDeviceProof } from '../db/device-proof';
import { appendMembership, requireBrowserSigner } from '../db/membership';
import { authorizeSyncDevice } from '../db/sync-device';
import { VaultAccess } from '../db/vault-access';
import { requireProductAware } from '../db/vault-product';

import { householdDomain, type HouseholdEnrollmentStep } from './contracts';
import {
  existingHouseholdMember,
  inviteUnavailable,
  issueInvite,
  pendingInvites,
  relay,
  requireInviteApproval,
  requireProof,
  revokePendingInvite,
} from './invitations';
import { removeHouseholdMember, reviewHouseholdRemoval, setHouseholdRole } from './members';
import { activeMembers, deny, householdRole, scopeInvites, verifiedEmail } from './scope';

const { householdInvites: invites, opaqueUnits } = vaultSchema;
const { memberships, grants, scopes } = persistenceSchema;
const changed = { changed: true } as const;
const now = sql`clock_timestamp()`;

type Invite = typeof invites.$inferSelect;
type InviteTarget = AccessTarget & { id: string };
type InviteScope = Pick<ScopeAccess, 'tx' | 'target'>;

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
        .select({ id: memberships.householdId })
        .from(memberships)
        .where(and(activeMembers(target.tenantId), ne(memberships.householdRole, 'owner')))
        .orderBy(memberships.householdId);

      // Existing runtimes expect a label field in the participant response.
      return householdParticipantsSchema.parse(rows.map(({ id }) => ({ id, label: null })));
    });
  }

  self(actor: SessionActor, target: AccessTarget) {
    return this.access.withScope(actor, target, 'read', async (context) =>
      householdSelfSchema.parse({ role: householdRole(context), self: context.membership.householdId }),
    );
  }

  directory(actor: SessionActor, target: AccessTarget) {
    return this.access.withScope(actor, target, 'read', async (context) => {
      const role = householdRole(context);
      const { tx, membership } = context;
      const rows = await tx
        .select({ id: memberships.householdId, role: memberships.householdRole })
        .from(memberships)
        .where(activeMembers(target.tenantId))
        .orderBy(memberships.householdId);

      const pending = await (role === 'member' ? [] : pendingInvites(context));

      return householdDirectorySchema.parse({
        role,
        self: membership.householdId,
        members: rows,
        invites: pending.map(({ id, expiresAt, enrollmentReady }) => ({ id, expiresAt, enrollmentReady })),
      });
    });
  }

  createInvite(actor: SessionActor, target: AccessTarget, { email }: { email: string }) {
    return this.admin(actor, target, (context) => this.createPendingInvite(context, email));
  }

  revokeInvite(actor: SessionActor, target: InviteTarget) {
    return this.admin(actor, target, (context) => revokePendingInvite(context, target.id));
  }

  runtimeInvites(
    actor: SessionActor,
    target: AccessTarget,
    { version, command, authorization }: RuntimeHouseholdInvitesRequest,
    csrf?: string,
  ) {
    return this.admin(actor, target, async (context) => {
      const policy = this.vault.policy(householdDomain);
      const body = runtimeHouseholdInvitesBody(version, command, csrf);
      const { registry, localAgent } = await authorizeSyncDevice(this.vault, context, policy, { authorization, body });

      if (!localAgent) {
        throw new HttpError(403, 'device_approval_required');
      }

      this.requireReady(registry.phase);
      const base = { version, action: command.action };

      switch (command.action) {
        case 'list': {
          const pending = await pendingInvites(context);

          return { ...base, invites: pending.map(({ id, expiresAt, requested }) => ({ id, expiresAt, requested })) };
        }
        case 'create': {
          const invite = await this.createPendingInvite(context, normalizeEmail(command.email));

          return { ...base, ...invite };
        }
        case 'cancel': {
          const result = await revokePendingInvite(context, command.id, command.expected);

          return { ...base, ...result };
        }
      }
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

      requireProductAware(tenant.product, actor.productAware, true);
      const context = { tx, target, tenant, scope, ancestry: [scope] };
      const { key, registry } = await this.registry(context);

      await allowNewEnrollment(context, key, this.access.householdBlocks);

      this.requireReady(registry.phase);

      if (input.step === 'preview') {
        return { key, expiresAt: row.expiresAt.toISOString() };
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
      const member = await existingHouseholdMember(context.tx, target.tenantId, proof.ownerId);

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

      const member = await existingHouseholdMember(tx, target.tenantId, proof.ownerId);

      if (member && !member.revokedAt) {
        inviteUnavailable();
      }

      const identity = {
        householdRole: 'member' as const,
        householdId: member?.householdId ?? row.id,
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

  private async createPendingInvite(context: ScopeAccess, email: string) {
    const { key, registry } = await this.registry(context);

    await allowNewEnrollment(context, key, this.access.householdBlocks);

    this.requireReady(registry.phase);

    return issueInvite(context, email);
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
    const member = await existingHouseholdMember(tx, target.tenantId, account);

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
}
