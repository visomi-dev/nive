import { HttpErrorResponse } from '@angular/common/http';
import {
  VaultError,
  approvedDeliverySchema,
  deviceProofMessage,
  signingPinSchema,
  keyDomainId,
  type DeviceProof,
  type SigningPin,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { WebCryptoDevices, encodeBytes } from '@visomi-stack/web-frontend-db';

import type { ClientDatabase } from '../shared/db/database';
import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { exampleLocalKey, rosterSchema, type ExampleTarget } from './example-contracts';
import { installApprovedKey } from './example-vault-enrollment';
import {
  approvalAction,
  deliveryRecipient,
  recoverApproval,
  recoverCheckpointApproval,
  type readRecovery,
} from './example-vault-recovery';
import {
  checkMembership,
  deliverScopeHistory,
  installScopeHistory,
  membershipChange,
  verifiedGrants,
  verifiedSigningKey,
  type ExampleRoster,
  type VerifiedMembership,
} from './example-membership';

export class ExamplePairingEnrollment {
  constructor(
    private readonly options: {
      api: DatabaseHttp;
      database: ClientDatabase;
      vault: VaultSession;
      crypto: Crypto;
      rpId: string;
      path: string;
      backed: boolean;
      target: ExampleTarget;
    },
  ) {}

  async readDelivery(deviceId: string, signal: AbortSignal) {
    const raw = await this.options.api.vault(`${this.options.path}/devices/${deviceId}/delivery`, undefined, signal);

    return approvedDeliverySchema.parse(raw);
  }

  async hasDelivery(deviceId: string, signal: AbortSignal): Promise<boolean> {
    try {
      await this.options.api.vault(`${this.options.path}/devices/${deviceId}/delivery`, undefined, signal);

      return true;
    } catch (error) {
      if (
        error instanceof HttpErrorResponse &&
        error.status === 404 &&
        error.error?.error === 'device_delivery_unavailable'
      ) {
        return false;
      }

      throw error;
    }
  }

  async openApprover(ownerId: string): Promise<WrappingContext | undefined> {
    if (!this.options.backed) {
      return;
    }

    const { vault, target } = this.options;
    const binding = await vault.localLatestBinding(exampleLocalKey(target));

    return binding?.ownerId === ownerId && vault.canResume(binding) ? binding : undefined;
  }

  async approve(
    proof: DeviceProof,
    ownerId: string,
    signal: AbortSignal,
    {
      existing,
      verification,
      takePin,
    }: {
      existing: WrappingContext;
      verification: string | ((signer: SigningPin) => Promise<void>);
      takePin: () => Uint8Array | undefined;
    },
  ): Promise<'approved' | 'mismatch' | undefined> {
    const { api, crypto, vault, rpId, path } = this.options;

    signal.throwIfAborted();

    if (!vault.canResume(existing)) {
      throw new VaultError('locked');
    }

    const registry = await this.roster(ownerId, signal);
    const membership = await this.membership(registry, ownerId, signal);
    const fingerprint = await new WebCryptoDevices(crypto).fingerprint(proof);

    if (typeof verification === 'string' && fingerprint !== verification.trim()) {
      return 'mismatch';
    }

    requireApprovalTarget(proof, ownerId, existing, registry.key, vault);

    const custody = await vault.device(existing, rpId);
    const pin = takePin();

    if (pin && !pin.length) {
      return;
    }

    try {
      if (typeof verification !== 'string') {
        const { signing } = await custody.publicKeys();

        await verification({ deviceId: existing.deviceId, signing, membership: membership?.head.pin });
      }

      signal.throwIfAborted();

      const delivery = await vault.deliver(existing, deliveryRecipient(proof, fingerprint), pin);
      let approval;

      if (membership) {
        const history = await deliverScopeHistory(vault, existing, delivery.binding, registry.history ?? []);
        const payload = membershipChange(existing, membership.head, {
          kind: 'approve',
          memberKind: 'device',
          proof,
          delivery,
          ...(history.length ? { history } : {}),
        });

        const signed = await custody.signMembership(payload, membership.head);

        approval = signed;
      } else {
        const body = { proof, delivery };
        const action = await approvalAction(crypto, registry.key, existing.deviceId, registry.epoch, body);

        const authorization = await custody.sign(action);

        approval = { ...body, authorization };
      }

      signal.throwIfAborted();

      if (!vault.canResume(existing)) {
        throw new VaultError('locked');
      }

      await api.vault(`${path}/devices/approve`, approval, signal);

      return 'approved';
    } finally {
      pin?.fill(0);
    }
  }

  async install(
    context: WrappingContext,
    proof: DeviceProof,
    fingerprint: string,
    {
      signer,
      signal,
      ...options
    }: { signer: SigningPin; signal: AbortSignal } & {
      pin?: Uint8Array;
      approved?: ReturnType<typeof approvedDeliverySchema.parse>;
      verifyPin?: boolean;
      registry?: ExampleRoster;
      verified?: VerifiedMembership;
    },
  ) {
    const { database, vault, rpId, backed } = this.options;
    const { pin, approved, verifyPin, registry } = options;
    const current = await (registry ?? this.roster(context.ownerId, signal));

    if (signer.membership) {
      await this.installVerified(context, proof, signer, current, {
        signal,
        pin,
        verifyPin,
        anchor: signer.membership,
        verified: options.verified,
      });

      return;
    }

    await this.membership(current, context.ownerId, signal);

    if (current.membership) {
      throw new VaultError('corrupt');
    }

    const delivery = await (approved ?? this.readDelivery(context.deviceId, signal));

    if (delivery.witness.kind !== 'enrollment' || delivery.witness.history) {
      throw new VaultError('corrupt');
    }

    const custody = await vault.device(context, rpId, verifyPin && pin ? 'resume' : false, pin);
    const key = await custody.open(deliveryRecipient(proof, fingerprint), delivery, signer);

    try {
      signal.throwIfAborted();

      await installApprovedKey({
        database,
        vault,
        context,
        signal,
        backed,
        roster: async () => current,
        install: () => {
          if (!custody.ready) {
            throw new VaultError('locked');
          }

          return vault.install(context, rpId, key, pin);
        },
        epoch: delivery.authorization.epoch + 1,
      });
    } finally {
      key.fill(0);
    }
  }

  async recover(
    authority: Awaited<ReturnType<typeof readRecovery>>,
    proof: DeviceProof,
    registry: ExampleRoster,
    { enrolled, signal, reset }: { enrolled: boolean; signal: AbortSignal; reset: () => void },
  ) {
    const { api, path } = this.options;

    const membership = await this.membership(registry, proof.ownerId, signal, authority.pin);
    const approval = membership
      ? recoverCheckpointApproval(api, path, authority, proof, {
          membership,
          enrolled,
          signal,
          generations: registry.history ?? [],
        })
      : recoverApproval(api, path, authority, proof, { epoch: registry.epoch, enrolled, signal });

    const signer = await approval.catch((error: unknown) => {
      if (
        error instanceof HttpErrorResponse &&
        ['device_state_conflict', 'device_challenge_invalid'].includes(error.error?.error)
      ) {
        reset();
      }

      throw error;
    });

    return { signer, ...(enrolled ? { registry, verified: membership } : {}) };
  }

  async readManualApproval(context: WrappingContext, ownerId: string, signal: AbortSignal, expected: string) {
    const registry = await this.roster(ownerId, signal);
    const enrollment = this.enrollmentRecord(registry, context.deviceId);

    if (registry.membership && enrollment?.previous) {
      const row = registry.devices.find(({ id }) => id === enrollment.signer);
      const signer = signingPinSchema.parse({
        deviceId: row?.id,
        signing: row?.signing,
        membership: { epoch: enrollment.epoch - 1, checkpoint: enrollment.previous },
      });

      const fingerprint = await this.signerFingerprint(signer);

      return fingerprint === expected.trim() ? { signer, registry } : undefined;
    }

    const delivery = await this.readDelivery(context.deviceId, signal);
    const candidate = registry.devices.find(
      ({ id, revokedAt }) => id === delivery.authorization.deviceId && !revokedAt,
    );
    const signer = signingPinSchema.parse({ deviceId: candidate?.id, signing: candidate?.signing });
    const fingerprint = await this.signerFingerprint(signer);

    return fingerprint === expected.trim() ? { delivery, signer, registry } : undefined;
  }

  async signerFingerprint(signer: SigningPin): Promise<string> {
    const bytes = new TextEncoder().encode(JSON.stringify(signer));
    const digest = await this.options.crypto.subtle.digest('SHA-256', bytes);

    return encodeBytes(new Uint8Array(digest));
  }

  async roster(ownerId: string, signal: AbortSignal) {
    const raw = await this.options.api.vault(`${this.options.path}/devices`, undefined, signal);
    const registry = rosterSchema.parse(raw);
    const expected = { ...exampleLocalKey(this.options.target), generation: registry.key.generation };

    if (
      Boolean(registry.objectBackup) !== this.options.backed ||
      registry.phase !== 'ready' ||
      keyDomainId(ownerId, registry.key) !== keyDomainId(ownerId, expected)
    ) {
      throw new VaultError('recovery-required');
    }

    return registry;
  }

  async membership(registry: ExampleRoster, ownerId: string, signal: AbortSignal, anchor?: SigningPin['membership']) {
    const storage = await this.options.database.replica(ownerId, signal);

    try {
      const verified = await checkMembership(registry, ownerId, storage, exampleLocalKey(this.options.target), {
        anchor,
      });

      return verified;
    } finally {
      storage.close();
    }
  }

  async registeredBinding(registry: ReturnType<typeof rosterSchema.parse>) {
    const local = await this.options.vault.localBinding(registry.key);

    if (!local || !this.options.backed) {
      return local;
    }

    const device = registry.devices.find(({ id }) => id === local.deviceId);

    if (device && (device.revokedAt || device.ownerId !== local.ownerId)) {
      throw new VaultError('recovery-required');
    }

    return device ? local : undefined;
  }

  private async installVerified(
    context: WrappingContext,
    proof: DeviceProof,
    signer: SigningPin,
    current: ExampleRoster,
    {
      signal,
      pin,
      verifyPin,
      anchor,
      verified,
    }: {
      signal: AbortSignal;
      pin?: Uint8Array;
      verifyPin?: boolean;
      anchor: NonNullable<SigningPin['membership']>;
      verified?: VerifiedMembership;
    },
  ): Promise<void> {
    const { database, vault, rpId, backed } = this.options;
    const membership = await (verified ?? this.membership(current, context.ownerId, signal, anchor));
    const enrollment = membership && this.enrollmentRecord(current, context.deviceId);

    if (
      !membership ||
      verifiedSigningKey(membership, signer.deviceId) !== signer.signing ||
      enrollment?.change.kind !== 'approve' ||
      enrollment.signer !== signer.deviceId ||
      deviceProofMessage(enrollment.change.proof) !== deviceProofMessage(proof) ||
      enrollment.change.proof.proof !== proof.proof
    ) {
      throw new VaultError('corrupt');
    }

    const grants = verifiedGrants(membership, context.deviceId);
    const next = { ...context, key: membership.head.key };
    const grant = grants.get(next.key.generation);

    if (!grant) {
      throw new VaultError('recovery-required');
    }

    const custody = await vault.device(next, rpId, verifyPin && pin ? 'resume' : false, pin);
    const raw = await custody.openMembership(grant.binding, grant);

    try {
      await installApprovedKey({
        database,
        vault,
        context: next,
        signal,
        backed,
        roster: async () => current,
        epoch: membership.head.pin.epoch,
        install: async () => {
          signal.throwIfAborted();

          await vault.install(next, rpId, raw, pin);

          await installScopeHistory(vault, next, custody, grants);
        },
      });
    } finally {
      raw.fill(0);
    }
  }

  private enrollmentRecord(registry: ExampleRoster, deviceId: string) {
    return registry.membership?.records.find(
      ({ payload: { change } }) => change.kind === 'approve' && change.proof.deviceId === deviceId,
    )?.payload;
  }
}

function requireApprovalTarget(
  proof: DeviceProof,
  ownerId: string,
  existing: WrappingContext,
  key: WrappingContext['key'],
  vault: VaultSession,
): void {
  if (
    proof.ownerId !== ownerId ||
    proof.deviceId === existing.deviceId ||
    Date.parse(proof.expiresAt) <= Date.now() ||
    keyDomainId(ownerId, proof.key) !== keyDomainId(ownerId, key) ||
    !vault.resume(existing)
  ) {
    throw new VaultError('corrupt');
  }
}
