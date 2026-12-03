import { randomBytes, randomUUID } from 'node:crypto';

import { vaultSchema } from '@visomi-stack/backend-db';
import {
  deviceProofSchema,
  deviceProofMessage,
  deviceActionMessage,
  deviceDeliveryLabel,
  keyDomainId,
  membershipRecordSchema,
  type MembershipPayload,
  type MembershipRecord,
  type ApprovedDelivery,
  protocolIdSchema,
  type PairingCodeMessage,
  type DeviceAction,
  type DeviceDelivery,
  type DeviceProof,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';

import { input, type Access, type ScopeAccess, type SessionActor } from '../access/service';

import { publicHash, verifyDeviceAction, verifyDeviceProof } from './device-proof';
import { keyPredicate, VaultAccess } from './vault-access';
import { requiredHistoryGenerations, requireHistory } from './device-history';
import { appendMembership, membershipRows } from './membership';
import type { approvalSchema } from './device-schemas';
import { bootstrapSchema, enrollmentRequestSchema, enrollmentApprovalSchema } from './device-schemas';

const { keyScopes, keyDevices, keyChallenges } = vaultSchema;

/** Cloud controls access and single-use challenges; only authorized clients can create deliveries. */
export class KeyDevices {
  private readonly vault: VaultAccess;

  constructor(private readonly access: Access) {
    this.vault = new VaultAccess(access);
  }

  async publishPairing(actor: SessionActor, target: unknown, raw: unknown) {
    const proof = input(deviceProofSchema, raw);

    if (proof.ownerId !== actor.principal.id) {
      throw new HttpError(403, 'scope_access_denied');
    }

    verifyDeviceProof(proof);

    return this.withExamplePairing(actor, target, proof.requestId, async (context, condition, challenge) => {
      if (
        deviceProofMessage(challenge.value) !== deviceProofMessage(proof) ||
        ('proof' in challenge.value && challenge.value.proof !== proof.proof)
      ) {
        throw new HttpError(400, 'device_challenge_invalid');
      }

      await context.tx.update(keyChallenges).set({ value: proof }).where(condition);

      return proof;
    });
  }

  async readPairing(actor: SessionActor, target: unknown, id: string) {
    return this.withExamplePairing(actor, target, id, async (_context, _condition, challenge) => {
      const proof = deviceProofSchema.safeParse(challenge.value);

      if (!proof.success) {
        throw new HttpError(404, 'device_challenge_invalid');
      }

      return proof.data;
    });
  }

  async cancelPairing(actor: SessionActor, target: unknown, id: string) {
    return this.withExamplePairing(actor, target, id, async ({ tx }, condition) => {
      await tx
        .update(keyChallenges)
        .set({ consumedAt: sql`clock_timestamp()` })
        .where(condition);

      return { cancelled: true as const };
    });
  }

  async readPairingCode(actor: SessionActor, target: unknown, id: string) {
    return this.withExamplePairing(actor, target, id, async (_context, _condition, challenge) => {
      if (!deviceProofSchema.safeParse(challenge.value).success) {
        throw new HttpError(404, 'device_challenge_invalid');
      }

      return { r1: challenge.pairingR1, a1: challenge.pairingA1, r2: challenge.pairingR2 };
    });
  }

  async writePairingCode(actor: SessionActor, target: unknown, id: string, message: PairingCodeMessage) {
    return this.withExamplePairing(actor, target, id, async (context, condition, challenge) => {
      if (!deviceProofSchema.safeParse(challenge.value).success) {
        throw new HttpError(404, 'device_challenge_invalid');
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
    const value = input(enrollmentRequestSchema, raw);
    const policy = this.vault.policy(domain);

    return this.access.withScope(actor, target, 'read', async (context) => {
      const initial = this.vault.key(context, policy, 1, true);
      const [registry] = await context.tx.select().from(keyScopes).where(keyPredicate(initial));

      if (registry?.phase === 'rotating') {
        throw new HttpError(409, 'rotation_required');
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

      const expiresAt = new Date(Date.now() + 300_000);
      const challenge = {
        format: 'visomi.device-enrollment' as const,
        version: 1 as const,
        key: { ...initial, generation: registry?.generation ?? 1 },
        ownerId: actor.principal.id,
        deviceId: value.deviceId,
        requestId: randomUUID(),
        challenge: randomBytes(32).toString('base64url'),
        expiresAt: expiresAt.toISOString(),
        keys: value.keys,
      };

      await context.tx.insert(keyChallenges).values({
        tenantId: initial.scope.tenantId,
        scopeId: context.scope.id,
        domain,
        id: challenge.requestId,
        ownerId: actor.principal.id,
        value: challenge,
        expiresAt,
      });

      return challenge;
    });
  }

  async bootstrap(actor: SessionActor, target: unknown, domain: string, raw: unknown) {
    const { primary, recovery } = input(bootstrapSchema, raw);
    const first = primary.payload.change;
    const second = recovery?.payload.change;

    if (first.kind !== 'bootstrap') {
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

      await this.consume(actor, target, domain, second.proof);

      verifyDeviceProof(second.proof);
    }

    await this.consume(actor, target, domain, first.proof);

    verifyDeviceProof(first.proof);

    return this.access.withScope(actor, target, 'share', async (context) => {
      const key = this.vault.key(context, this.vault.policy(domain), 1, true);
      const [existing] = await context.tx.select().from(keyScopes).where(keyPredicate(key));

      if (existing) {
        throw new HttpError(409, 'key_scope_initialized');
      }

      const [initial] = await context.tx
        .insert(keyScopes)
        .values({ ...context.target, domain })
        .returning();
      const begun = await appendMembership(this.access, context, key, primary, initial);
      let final = begun;

      if (recovery) {
        const completed = await appendMembership(this.access, context, key, recovery, begun);

        final = completed;
      }

      return { generation: final.generation, epoch: final.epoch, phase: final.phase };
    });
  }

  async approve(actor: SessionActor, target: unknown, domain: string, raw: unknown) {
    const value = input(enrollmentApprovalSchema, raw);
    let proof: DeviceProof;

    if ('payload' in value) {
      const { change } = value.payload;

      if (change.kind !== 'approve') {
        throw new HttpError(400, 'device_proof_invalid');
      }

      proof = change.proof;
    } else {
      proof = value.proof;
    }

    await this.consume(actor, target, domain, proof);

    verifyDeviceProof(proof);

    const approval = await this.access.withScope(actor, target, 'share', async (context) => {
      if ('authorization' in value) {
        return this.approveWithin(context, domain, value);
      }

      const { key, registry } = await this.vault.registry(context, this.vault.policy(domain), true);
      const final = await appendMembership(this.access, context, key, value, registry);

      return { generation: final.generation, epoch: final.epoch };
    });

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
          challenge: keyDevices.challenge,
        })
        .from(keyDevices)
        .where(this.deviceScope(context, domain));

      const log = await (registry.membershipHead ? membershipRows(context, domain) : []);
      const genesis = log[0]?.record.payload;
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
        ...(genesis ? { membership: { ownerId: genesis.ownerId, records: log.map((row) => row.record) } } : {}),
        epoch: registry.epoch,
        phase: registry.phase,
        history,
        devices: devices.map(({ challenge, ...device }) => ({
          ...device,
          approvedAt: approvedAt.get(device.id),
          legacyChallenge: genesis ? undefined : challenge,
        })),
        ...(context.scope.objectBackup ? { objectBackup: true } : {}),
      };
    });
  }

  async deliveryFor(actor: SessionActor, target: unknown, domain: string, rawId: unknown) {
    const id = input(protocolIdSchema, rawId);
    const policy = this.vault.policy(domain);

    return this.access.withScope(actor, target, 'read', async (context) => {
      const { registry } = await this.vault.registry(context, policy, true);
      const [device] = await context.tx
        .select({ delivery: keyDevices.delivery })
        .from(keyDevices)
        .where(
          and(
            this.deviceScope(context, domain),
            eq(keyDevices.id, id),
            eq(keyDevices.ownerId, actor.principal.id),
            isNull(keyDevices.revokedAt),
            eq(keyDevices.removalRequested, false),
          ),
        );

      if (!device) {
        throw new HttpError(404, 'device_delivery_unavailable');
      }

      let delivery: MembershipRecord | ApprovedDelivery | null | undefined;

      if (registry.membershipHead) {
        const rows = await membershipRows(context, domain);
        const match = rows.reverse().find(({ record }) => {
          const { change } = record.payload;

          return (
            (change.kind === 'approve' && change.proof.deviceId === id) ||
            (change.kind === 'rotate' && change.deliveries.some(({ binding }) => binding.deviceId === id))
          );
        });

        delivery = match?.record;
      } else if (registry.generation === 1) {
        delivery = device.delivery;
      }

      if (!delivery) {
        throw new HttpError(404, 'device_delivery_unavailable');
      }

      const generation =
        'payload' in delivery ? delivery.payload.key.generation : delivery.delivery.binding.key.generation;

      // Restored registry and delivery records can disagree even if each record is intact.
      if (generation !== registry.generation) {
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
    kind: Extract<MembershipPayload['change']['kind'], 'revoke' | 'rotate' | 'upgrade'>,
  ) {
    const record = input(membershipRecordSchema, raw);

    if (record.payload.change.kind !== kind) {
      throw new HttpError(400, 'device_proof_invalid');
    }

    return this.access.withScope(actor, target, 'share', async (context) => {
      const { key, registry } = await this.vault.registry(context, this.vault.policy(domain), true);

      if ((kind === 'upgrade') !== (registry.membershipHead === null)) {
        throw new HttpError(409, 'device_state_conflict');
      }

      const final = await appendMembership(this.access, context, key, record, registry);
      const state = { generation: final.generation, epoch: final.epoch, phase: final.phase };

      return kind === 'revoke'
        ? { ...state, checkpoint: record.next, removalRequested: final.removalRequested }
        : state;
    });
  }

  private async approveWithin(context: ScopeAccess, domain: string, value: z.infer<typeof approvalSchema>) {
    const policy = this.vault.policy(domain);
    const { key, registry } = await this.vault.registry(context, policy, true);

    if (registry.membershipHead || registry.generation !== 1) {
      throw new HttpError(409, 'device_state_conflict');
    }

    if (registry.phase !== 'ready') {
      throw new HttpError(409, 'rotation_required');
    }

    await this.authorize(context, registry, value.authorization, 'approve', {
      proof: value.proof,
      delivery: value.delivery,
      ...(value.history ? { history: value.history } : {}),
    });

    await this.access.requireRecipient(context, value.proof.ownerId);

    const count = await context.tx
      .select({ id: keyDevices.id })
      .from(keyDevices)
      .where(and(this.deviceScope(context, domain), isNull(keyDevices.revokedAt)))
      .limit(64);

    if (count.length >= 64) {
      throw new HttpError(413, 'device_quota');
    }

    this.delivery(value.proof, value.delivery, key.generation);

    await requireHistory(context, key, value.proof, value.history ?? []);

    const { proof: _proof, ...challenge } = value.proof;

    await context.tx.insert(keyDevices).values({
      tenantId: key.scope.tenantId,
      scopeId: context.scope.id,
      domain,
      id: value.proof.deviceId,
      ownerId: value.proof.ownerId,
      signing: value.proof.keys.signing,
      encryption: value.proof.keys.encryption,
      challenge,
      delivery: {
        format: 'visomi.approved-device-key',
        version: 1,
        delivery: value.delivery,
        authorization: value.authorization,
        witness: {
          kind: 'enrollment',
          proof: value.proof,
          delivery: value.delivery,
        },
      },
    });

    await context.tx
      .update(keyScopes)
      .set({ epoch: registry.epoch + 1 })
      .where(keyPredicate(key));

    return { generation: registry.generation, epoch: registry.epoch + 1 };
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

    return this.access.withScope(actor, target, 'share', async (context) => {
      const { key, registry } = await this.vault.registry(context, policy, true);

      if (!context.scope.objectBackup || !context.membership.owner || registry.phase !== 'ready') {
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

  private async consume(actor: SessionActor, target: unknown, domain: string, proof: DeviceProof) {
    const policy = this.vault.policy(domain);
    const accepted = await this.access.withScope(
      actor,
      target,
      proof.ownerId === actor.principal.id ? 'read' : 'share',
      async (context) => {
        const key = this.vault.key(context, policy, proof.key.generation, true);
        const [challenge] = await context.tx
          .update(keyChallenges)
          .set({ consumedAt: new Date() })
          .where(
            and(
              eq(keyChallenges.tenantId, key.scope.tenantId),
              eq(keyChallenges.scopeId, context.scope.id),
              eq(keyChallenges.domain, domain),
              eq(keyChallenges.id, proof.requestId),
              isNull(keyChallenges.consumedAt),
              gt(keyChallenges.expiresAt, new Date()),
            ),
          )
          .returning();

        return (
          challenge &&
          deviceProofMessage(challenge.value) === deviceProofMessage(proof) &&
          deviceProofMessage({ ...proof, key }) === deviceProofMessage(proof)
        );
      },
    );

    if (!accepted) {
      throw new HttpError(400, 'device_challenge_invalid');
    }
  }

  private async authorize(
    context: ScopeAccess,
    registry: typeof keyScopes.$inferSelect,
    action: DeviceAction,
    expected: DeviceAction['action'],
    body: unknown,
  ) {
    const policy = this.vault.policy(registry.domain);
    const key = this.vault.key(context, policy, registry.generation, true);

    if (
      action.action !== expected ||
      action.epoch !== registry.epoch ||
      deviceActionMessage({ ...action, key }) !== deviceActionMessage(action)
    ) {
      throw new HttpError(409, 'device_state_conflict');
    }

    const [device] = await context.tx
      .select()
      .from(keyDevices)
      .where(
        and(
          this.deviceScope(context, registry.domain),
          eq(keyDevices.id, action.deviceId),
          eq(keyDevices.ownerId, context.actor.principal.id),
          isNull(keyDevices.revokedAt),
          eq(keyDevices.removalRequested, false),
        ),
      );

    if (!device) {
      throw new HttpError(403, 'device_approval_required');
    }

    verifyDeviceAction(device.signing, action, body);
  }

  private delivery(challenge: Omit<DeviceProof, 'proof'>, delivery: DeviceDelivery, generation: number) {
    const expected = {
      key: { ...challenge.key, generation },
      ownerId: challenge.ownerId,
      deviceId: challenge.deviceId,
      requestId: challenge.requestId,
      challenge: challenge.challenge,
      fingerprint: publicHash(deviceProofMessage(challenge)),
      encryption: challenge.keys.encryption,
    };

    if (deviceDeliveryLabel(expected) !== deviceDeliveryLabel(delivery.binding)) {
      throw new HttpError(400, 'device_delivery_invalid');
    }
  }

  private deviceScope(context: ScopeAccess, domain: string) {
    return and(
      eq(keyDevices.tenantId, context.target.tenantId),
      eq(keyDevices.scopeId, context.scope.id),
      eq(keyDevices.domain, domain),
    );
  }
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
