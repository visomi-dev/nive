import { vaultSchema } from '@visomi-stack/backend-db';
import {
  deviceProofSchema,
  deviceProofMessage,
  keyDomainId,
  membershipRecordSchema,
  recoveryApprovalSchema,
  type MembershipPayload,
  protocolIdSchema,
  type PairingCodeMessage,
  type PairingOrigin,
  type DeviceProof,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';

import { input, type Access, type ScopeAccess, type SessionActor } from '../access/service';
import { requireFullBrowser } from '../auth/shared/identity';
import { requireRecoveryAuthentication } from '../auth/shared/security';

import { enrollmentChallenge, verifyDeviceProof } from './device-proof';
import { keyPredicate, VaultAccess } from './vault-access';
import { requireHouseholdHistoryCapacity, requiredHistoryGenerations } from './device-history';
import {
  appendMembership,
  committedMembership,
  membershipRows,
  requireBrowserSigner,
  requireDeviceCapacity,
  requireHouseholdDirectApproval,
  requireHouseholdDeviceScope,
  requireHouseholdRecoveryCapacity,
  requireOwnHouseholdMembershipChange,
} from './membership';
import { recoveryCopyIds } from './recovery-copies';
import { requireDeferralEligibility } from './recovery-deferral';
import { bootstrapSchema, deviceRequestSchema } from './device-schemas';

// Published agents and already-open app versions use these capabilities to enable Household writes.
const householdCapabilities = { household: true, householdBlocks: true, householdAccounts: true } as const;

const { keyScopes, keyDevices, keyChallenges } = vaultSchema;

/** Cloud controls access and single-use challenges; only authorized clients can create deliveries. */
export class KeyDevices {
  private readonly vault: VaultAccess;

  constructor(private readonly access: Access) {
    this.vault = new VaultAccess(access);
  }

  async publishPairing(actor: SessionActor, target: unknown, raw: unknown, origin?: PairingOrigin) {
    const proof = input(deviceProofSchema, raw);

    if (proof.ownerId !== actor.principal.id) {
      throw new HttpError(403, 'scope_access_denied');
    }

    verifyDeviceProof(proof);

    return this.withExamplePairing(actor, target, proof.requestId, async (context, condition, challenge) => {
      const { localAgent, ...value } = challenge.value;

      if (
        deviceProofMessage(value) !== deviceProofMessage(proof) ||
        ('proof' in value && value.proof !== proof.proof)
      ) {
        throw new HttpError(400, 'device_challenge_invalid');
      }

      await context.tx
        .update(keyChallenges)
        .set({ value: { ...proof, localAgent }, pairingOrigin: challenge.pairingOrigin ?? origin })
        .where(condition);

      return proof;
    });
  }

  async readPairing(actor: SessionActor, target: unknown, id: string) {
    return this.withExamplePairing(actor, target, id, async (_context, _condition, challenge) => {
      const proof = publishedProof(challenge);

      if (!proof.success) {
        throw new HttpError(404, 'device_challenge_invalid');
      }

      return proof.data;
    });
  }

  async readPairingOrigin(actor: SessionActor, target: unknown, id: string) {
    return this.withExamplePairing(actor, target, id, async (_context, _condition, challenge) => {
      if (!publishedProof(challenge).success) {
        throw new HttpError(404, 'device_challenge_invalid');
      }

      return { origin: challenge.pairingOrigin };
    });
  }

  async cancelPairing(actor: SessionActor, target: unknown, id: string) {
    return this.withExamplePairing(actor, target, id, async ({ tx }, condition) => {
      await tx
        .update(keyChallenges)
        .set({ consumedAt: sql`clock_timestamp()`, pairingOrigin: null })
        .where(condition);

      return { cancelled: true as const };
    });
  }

  async readPairingCode(actor: SessionActor, target: unknown, id: string) {
    return this.withExamplePairing(actor, target, id, async (_context, _condition, challenge) => {
      if (!publishedProof(challenge).success) {
        throw new HttpError(404, 'device_challenge_invalid');
      }

      return { r1: challenge.pairingR1, a1: challenge.pairingA1, r2: challenge.pairingR2 };
    });
  }

  async writePairingCode(actor: SessionActor, target: unknown, id: string, message: PairingCodeMessage) {
    return this.withExamplePairing(actor, target, id, async (context, condition, challenge) => {
      if (!publishedProof(challenge).success) {
        throw new HttpError(404, 'device_challenge_invalid');
      }

      if (context.tenant.vaultKind === 'family' && message.step === 'a1') {
        requireFullBrowser(actor.principal);

        await requireBrowserSigner(context, 'private-resources', message.a1.signer);
      }

      const { slot, previous, values } = pairingStepUpdate(message);
      const [accepted] = await context.tx
        .update(keyChallenges)
        .set(values)
        .where(and(condition, isNull(slot), previous && isNotNull(previous)))
        .returning({ id: keyChallenges.id });

      if (!accepted) {
        throw new HttpError(409, 'device_state_conflict');
      }

      return { accepted: true as const };
    });
  }

  async request(actor: SessionActor, target: unknown, domain: string, raw: unknown) {
    const { recovery, ...value } = input(deviceRequestSchema, raw);
    const policy = this.vault.policy(domain);

    return this.access.withScope(actor, target, 'read', async (context) => {
      const initial = this.vault.key(context, policy, 1, true);
      const registry = await this.vault.findRegistry(context, initial);

      if (registry?.phase === 'rotating') {
        throw new HttpError(409, 'rotation_required');
      }

      const household = context.tenant.vaultKind === 'family';

      if (household) {
        requireHouseholdDeviceScope(context, domain);

        if (recovery) {
          requireFullBrowser(actor.principal);
          requireRecoveryAuthentication(actor.principal);
        }

        if (registry) {
          if (recovery) {
            const rows = await membershipRows(context, domain);

            requireHouseholdRecoveryCapacity(context, committedMembership(rows));
          }

          await requireHouseholdHistoryCapacity(context, { ...initial, generation: registry.generation });

          await requireDeviceCapacity(context, domain);
        } else if (actor.principal.method === 'local-agent') {
          throw new HttpError(403, 'scope_access_denied');
        }
      }

      const pending = await context.tx
        .select({ id: keyChallenges.id })
        .from(keyChallenges)
        .where(
          and(
            eq(keyChallenges.tenantId, initial.scope.tenantId),
            eq(keyChallenges.ownerId, actor.principal.id),
            isNull(keyChallenges.consumedAt),
            gt(keyChallenges.expiresAt, new Date()),
          ),
        )
        .limit(32);

      if (pending.length >= 32) {
        throw new HttpError(429, 'enrollment_quota');
      }

      const challenge = enrollmentChallenge(
        { ...initial, generation: registry?.generation ?? 1 },
        actor.principal.id,
        value,
      );

      await context.tx.insert(keyChallenges).values({
        tenantId: initial.scope.tenantId,
        scopeId: context.scope.id,
        domain,
        id: challenge.requestId,
        ownerId: actor.principal.id,
        value: household && actor.principal.method === 'local-agent' ? { ...challenge, localAgent: true } : challenge,
        expiresAt: new Date(challenge.expiresAt),
      });

      return challenge;
    });
  }

  async bootstrap(
    actor: SessionActor,
    target: unknown,
    domain: string,
    raw: unknown,
    { origin = '', deferred = false } = {},
  ) {
    const { primary, recovery, recoveryCopy } = input(bootstrapSchema, raw);
    const first = primary.payload.change;
    const second = recovery?.payload.change;

    if (first.kind !== 'bootstrap' || (recoveryCopy && !recovery)) {
      throw new HttpError(400, 'device_proof_invalid');
    }

    if (second) {
      const isOwnRecoveryApproval =
        second.kind === 'approve' &&
        second.memberKind === 'recovery' &&
        second.proof.ownerId === actor.principal.id &&
        recovery?.payload.signer === first.proof.deviceId;

      if (!isOwnRecoveryApproval) {
        throw new HttpError(400, 'device_proof_invalid');
      }

      await this.consumeBootstrap(actor, target, domain, second.proof);

      verifyDeviceProof(second.proof);
    }

    await this.consumeBootstrap(actor, target, domain, first.proof);

    verifyDeviceProof(first.proof);

    return this.access.withScope(actor, target, 'share', async (context) => {
      await requireDeferralEligibility(context, domain, deferred);

      const key = this.vault.key(context, this.vault.policy(domain), 1, true);
      const [existing] = await context.tx.select().from(keyScopes).where(keyPredicate(key));

      if (existing) {
        throw new HttpError(409, 'key_scope_initialized');
      }

      const [initial] = await context.tx
        .insert(keyScopes)
        .values({ ...context.target, domain, ...(deferred && { deferredRecovery: true }) })
        .returning();
      const begun = await appendMembership(this.access, context, key, { record: primary }, initial);
      const backup = recoveryCopy ? { copy: recoveryCopy, origin } : undefined;
      const final = await (recovery
        ? appendMembership(this.access, context, key, { record: recovery, backup }, begun)
        : begun);

      return { generation: final.generation, epoch: final.epoch, phase: final.phase };
    });
  }

  async approve(actor: SessionActor, target: unknown, domain: string, raw: unknown, origin = '') {
    const { recoveryCopy, ...record } = input(recoveryApprovalSchema, raw);
    const backup = recoveryCopy ? { copy: recoveryCopy, origin } : undefined;
    const { change } = record.payload;

    if (change.kind !== 'approve') {
      throw new HttpError(400, 'device_proof_invalid');
    }

    const { proof } = change;

    const action = proof.ownerId === actor.principal.id ? 'read' : 'share';
    const policy = this.vault.policy(domain);
    const approval = await this.access.withScope(actor, target, action, async (context) => {
      if (context.tenant.vaultKind !== 'family') {
        const key = this.vault.key(context, policy, proof.key.generation, true);
        const challenge = await this.consume(context, key, proof);

        return { personal: true as const, accepted: Boolean(challenge) };
      }

      requireFullBrowser(actor.principal);
      requireHouseholdDeviceScope(context, domain);

      if (proof.ownerId !== actor.principal.id) {
        throw new HttpError(403, 'scope_access_denied');
      }

      verifyDeviceProof(proof);
      const { key, registry } = await this.vault.registry(context, policy, true);
      const challenge = await this.consume(context, key, proof);

      if (!challenge) {
        throw new HttpError(400, 'device_challenge_invalid');
      }

      const runtime = challenge.value.localAgent === true;

      if (runtime || 'proof' in challenge.value) {
        await this.requireHouseholdPairingApproval(context, domain, challenge, record);
      } else {
        await requireHouseholdDirectApproval(context, domain, record.payload, Boolean(backup));
      }

      const final = await appendMembership(this.access, context, key, { record, backup }, registry);

      if (runtime) {
        await context.tx
          .update(keyDevices)
          .set({ localAgent: true })
          .where(and(this.deviceScope(context, domain), eq(keyDevices.id, proof.deviceId)));
      }

      return { generation: final.generation, epoch: final.epoch };
    });

    if ('personal' in approval) {
      if (!approval.accepted) {
        throw new HttpError(400, 'device_challenge_invalid');
      }

      verifyDeviceProof(proof);

      const personalApproval = await this.access.withScope(actor, target, 'share', async (context) => {
        const { key, registry } = await this.vault.registry(context, policy, true);
        const final = await appendMembership(this.access, context, key, { record, backup }, registry);

        return { generation: final.generation, epoch: final.epoch };
      });

      return { approval: personalApproval, ownerId: proof.ownerId };
    }

    return { approval, ownerId: proof.ownerId };
  }

  async roster(actor: SessionActor, target: unknown, domain: string) {
    const policy = this.vault.policy(domain);

    return this.access.withScope(actor, target, 'read', async (context) => {
      const { key, registry } = await this.vault.registry(context, policy, true);
      const devices = await context.tx
        .select({
          id: keyDevices.id,
          ownerId: keyDevices.ownerId,
          signing: keyDevices.signing,
          encryption: keyDevices.encryption,
          revokedAt: keyDevices.revokedAt,
          removalRequested: keyDevices.removalRequested,
          localAgent: keyDevices.localAgent,
        })
        .from(keyDevices)
        .where(this.deviceScope(context, domain));

      const log = await membershipRows(context, domain);
      const genesis = log[0].record.payload;
      const copies = await recoveryCopyIds(context, domain);

      const approvedAt = new Map<string, string>();

      for (const { record, approvedAt: date } of log) {
        const change = record.payload.change;

        if (change.kind === 'approve' || change.kind === 'bootstrap') {
          approvedAt.set(change.proof.deviceId, date.toISOString());
        }
      }

      const history = await (key.generation > 1 ? requiredHistoryGenerations(context, key) : []);

      return {
        key,
        membership: { ownerId: genesis.ownerId, records: log.map((row) => row.record) },
        epoch: registry.epoch,
        phase: registry.phase,
        history,
        devices: devices.map((device) => ({
          ...device,
          approvedAt: approvedAt.get(device.id),
          ...(copies.has(device.id) ? { recoveryCopyAvailable: true as const } : {}),
        })),
        ...(context.scope.objectBackup ? { objectBackup: true } : {}),
        ...(context.tenant.vaultKind === 'family' && householdCapabilities),
      };
    });
  }

  async deliveryFor(actor: SessionActor, target: unknown, domain: string, rawId: unknown) {
    const id = input(protocolIdSchema, rawId);
    const policy = this.vault.policy(domain);

    return this.access.withScope(actor, target, 'read', async (context) => {
      const { key, registry } = await this.vault.registry(context, policy, true);
      const device = await this.vault.currentDevice(context, key, id);

      if (!device) {
        throw new HttpError(404, 'device_delivery_unavailable');
      }

      const rows = await membershipRows(context, domain);
      const match = rows.reverse().find(({ record }) => {
        const { change } = record.payload;

        return (
          (change.kind === 'approve' && change.proof.deviceId === id) ||
          (change.kind === 'rotate' && change.deliveries.some(({ binding }) => binding.deviceId === id))
        );
      });
      const delivery = match?.record;

      if (!delivery) {
        throw new HttpError(404, 'device_delivery_unavailable');
      }

      // Restored registry and delivery records can disagree even if each record is intact.
      if (delivery.payload.key.generation !== registry.generation) {
        throw new HttpError(409, 'rotation_required');
      }

      return delivery;
    });
  }

  async changeMembership(
    actor: SessionActor,
    target: unknown,
    domain: string,
    raw: unknown,
    kind: Extract<MembershipPayload['change']['kind'], 'revoke' | 'rotate'>,
  ) {
    const record = input(membershipRecordSchema, raw);

    if (record.payload.change.kind !== kind) {
      throw new HttpError(400, 'device_proof_invalid');
    }

    return this.access.withScope(actor, target, 'read', async (context) => {
      const { key, registry } = await this.vault.registry(context, this.vault.policy(domain), true);

      if (context.tenant.vaultKind === 'family') {
        await requireOwnHouseholdMembershipChange(context, domain, record.payload);
      } else if (!context.actions.includes('share')) {
        throw new HttpError(403, 'scope_access_denied');
      }

      const final = await appendMembership(this.access, context, key, { record }, registry);
      const state = { generation: final.generation, epoch: final.epoch, phase: final.phase };

      const response =
        kind === 'revoke' ? { ...state, checkpoint: record.next, removalRequested: final.removalRequested } : state;

      return { response, objectBackup: context.scope.objectBackup };
    });
  }

  private async withExamplePairing<T>(
    actor: SessionActor,
    target: unknown,
    id: string,
    use: (
      context: ScopeAccess,
      condition: ReturnType<typeof and>,
      row: typeof keyChallenges.$inferSelect,
    ) => Promise<T>,
  ) {
    const domain = 'private-resources';
    const policy = this.vault.policy(domain);

    return this.access.withScope(actor, target, 'read', async (context) => {
      if (context.tenant.vaultKind === 'family') {
        requireHouseholdDeviceScope(context, domain);
      } else if (!context.membership.owner) {
        throw new HttpError(403, 'scope_access_denied');
      }

      const { key, registry } = await this.vault.registry(context, policy, true);

      if (!context.scope.objectBackup || registry.phase !== 'ready') {
        throw new HttpError(403, 'scope_access_denied');
      }

      const condition = and(
        eq(keyChallenges.tenantId, key.scope.tenantId),
        eq(keyChallenges.scopeId, context.scope.id),
        eq(keyChallenges.domain, domain),
        eq(keyChallenges.id, id),
        eq(keyChallenges.ownerId, actor.principal.id),
        isNull(keyChallenges.consumedAt),
        gt(keyChallenges.expiresAt, sql`clock_timestamp()`),
      );
      const [challenge] = await context.tx.select().from(keyChallenges).where(condition);

      if (!challenge || keyDomainId(actor.principal.id, challenge.value.key) !== keyDomainId(actor.principal.id, key)) {
        throw new HttpError(404, 'device_challenge_invalid');
      }

      return use(context, condition, challenge);
    });
  }

  private async requireHouseholdPairingApproval(
    context: ScopeAccess,
    domain: string,
    challenge: typeof keyChallenges.$inferSelect,
    record: ReturnType<typeof membershipRecordSchema.parse>,
  ) {
    const { signer, previous, epoch, change } = record.payload;
    const authenticated = challenge.pairingA1?.signer;
    const published = publishedProof(challenge);

    if (
      change.kind !== 'approve' ||
      change.memberKind !== 'device' ||
      !challenge.pairingR1 ||
      !challenge.pairingR2 ||
      !published.success ||
      published.data.proof !== change.proof.proof ||
      authenticated?.deviceId !== signer ||
      authenticated.membership.checkpoint !== previous ||
      authenticated.membership.epoch + 1 !== epoch
    ) {
      throw new HttpError(400, 'device_challenge_invalid');
    }

    await requireBrowserSigner(context, domain, authenticated);
  }

  private async consumeBootstrap(actor: SessionActor, target: unknown, domain: string, proof: DeviceProof) {
    const action = proof.ownerId === actor.principal.id ? 'read' : 'share';
    const accepted = await this.access.withScope(actor, target, action, async (context) => {
      if (context.tenant.vaultKind === 'family') {
        requireFullBrowser(actor.principal);
      }

      const key = this.vault.key(context, this.vault.policy(domain), proof.key.generation, true);

      return this.consume(context, key, proof);
    });

    if (!accepted) {
      throw new HttpError(400, 'device_challenge_invalid');
    }
  }

  private async consume(context: ScopeAccess, key: DeviceProof['key'], proof: DeviceProof) {
    const [challenge] = await context.tx
      .update(keyChallenges)
      .set({ consumedAt: sql`clock_timestamp()`, pairingOrigin: null })
      .where(
        and(
          eq(keyChallenges.tenantId, context.target.tenantId),
          eq(keyChallenges.scopeId, context.target.scopeId),
          eq(keyChallenges.domain, key.domain),
          eq(keyChallenges.id, proof.requestId),
          eq(keyChallenges.ownerId, proof.ownerId),
          isNull(keyChallenges.consumedAt),
          gt(keyChallenges.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .returning();

    if (!challenge) {
      return undefined;
    }

    const { localAgent: _localAgent, ...value } = challenge.value;

    if (
      deviceProofMessage(value) !== deviceProofMessage(proof) ||
      deviceProofMessage({ ...proof, key }) !== deviceProofMessage(proof)
    ) {
      return undefined;
    }

    return challenge;
  }

  private deviceScope(context: ScopeAccess, domain: string) {
    return and(
      eq(keyDevices.tenantId, context.target.tenantId),
      eq(keyDevices.scopeId, context.scope.id),
      eq(keyDevices.domain, domain),
    );
  }
}

function publishedProof({ value }: typeof keyChallenges.$inferSelect) {
  const { localAgent: _localAgent, ...proof } = value;

  return deviceProofSchema.safeParse(proof);
}

function pairingStepUpdate(message: PairingCodeMessage) {
  const { pairingR1, pairingA1, pairingR2 } = keyChallenges;

  switch (message.step) {
    case 'r1':
      return { slot: pairingR1, previous: undefined, values: { pairingR1: message.r1 } };
    case 'a1':
      return { slot: pairingA1, previous: pairingR1, values: { pairingA1: message.a1 } };
    case 'r2':
      return { slot: pairingR2, previous: pairingA1, values: { pairingR2: message.r2 } };
  }
}
