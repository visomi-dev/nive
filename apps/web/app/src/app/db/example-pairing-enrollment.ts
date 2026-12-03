import { HttpErrorResponse } from '@angular/common/http';
import {
  VaultError,
  deviceProofMessage,
  signingPinSchema,
  keyDomainId,
  type DeviceProof,
  type SigningPin,
  wrappingAad,
  type WrappingContext,
  type VaultUnlock,
} from '@visomi-stack/shared-db';
import {
  WebCryptoCipher,
  WebCryptoDevices,
  encodeBytes,
  type PreparedKeyWrap,
  type PrfUnlock,
} from '@visomi-stack/web-frontend-db';

import type { ClientDatabase } from '../shared/db/database';
import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { exampleLocalKey, rosterSchema, type ExampleTarget } from './example-contracts';
import { loadOpaque } from './example-pairing-code';
import { installApprovedKey } from './example-vault-enrollment';
import { deliveryRecipient, recoverCheckpointApproval, type readRecovery } from './example-vault-recovery';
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

  preload(ownerId: string, signal: AbortSignal): void {
    void loadOpaque().catch(() => undefined);
    void this.options.database.replica(ownerId, signal).then(
      (storage) => storage.close(),
      () => undefined,
    );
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
      prf,
      delivering,
    }: {
      existing: WrappingContext;
      verification: string | ((signer: SigningPin) => Promise<void>);
      takePin: () => Uint8Array | undefined;
      prf?: PrfUnlock;
      delivering?: () => void;
    },
  ): Promise<'approved' | 'mismatch' | undefined> {
    const { api, crypto, vault, rpId, path } = this.options;

    signal.throwIfAborted();

    if (!vault.canResume(existing)) {
      throw new VaultError('locked');
    }

    vault.requirePrimary(existing);

    const clear = () => {
      secret?.fill(0);
      secret = undefined;
    };
    let secret: Uint8Array | undefined;
    let pin: Uint8Array | undefined;

    signal.addEventListener('abort', clear, { once: true });

    try {
      if (prf) {
        const value = await prf.secret(existing);

        secret = value;
        signal.throwIfAborted();
      }

      const registry = await this.roster(ownerId, signal);
      const membership = await this.membership(registry, ownerId, signal);
      const fingerprint = await new WebCryptoDevices(crypto).fingerprint(proof);

      if (typeof verification === 'string' && fingerprint !== verification.trim()) {
        return 'mismatch';
      }

      requireApprovalTarget(proof, ownerId, existing, registry.key, vault);

      const custody = await vault.device(existing, rpId, false, undefined, prf);

      pin = takePin();

      if (pin && !pin.length) {
        return;
      }

      if (typeof verification !== 'string') {
        const { signing } = await custody.publicKeys();

        await verification({ deviceId: existing.deviceId, signing, membership: membership.head.pin });
      }

      signal.throwIfAborted();
      delivering?.();

      const deliveryUnlock: VaultUnlock | undefined = prf && {
        secret: async (binding) => {
          signal.throwIfAborted();

          if (wrappingAad(binding) !== wrappingAad(existing) || !secret) {
            throw new VaultError('stale-operation');
          }

          const result = secret;

          secret = undefined;

          return result;
        },
        cancel: clear,
      };
      const recipient = deliveryRecipient(proof, fingerprint);
      const delivery = await (deliveryUnlock
        ? vault.withSelected(existing, (current) =>
            current.deliver(recipient, new WebCryptoDevices(crypto), deliveryUnlock),
          )
        : vault.deliver(existing, recipient, pin));
      const history = await deliverScopeHistory(vault, existing, delivery.binding, registry.history ?? [], prf);
      const payload = membershipChange(existing, membership.head, {
        kind: 'approve',
        memberKind: 'device',
        proof,
        delivery,
        ...(history.length ? { history } : {}),
      });
      const approval = await custody.signMembership(payload, membership.head);

      signal.throwIfAborted();

      if (!vault.canResume(existing)) {
        throw new VaultError('locked');
      }

      vault.requirePrimary(existing);

      await api.vault(`${path}/devices/approve`, approval, signal);

      return 'approved';
    } finally {
      signal.removeEventListener('abort', clear);
      clear();
      pin?.fill(0);
    }
  }

  async install(
    context: WrappingContext,
    proof: DeviceProof,
    {
      signer,
      signal,
      pin,
      verifyPin,
      registry,
      verified,
      prepared,
      prf,
      passive,
      custodyReady,
    }: {
      signer: SigningPin;
      signal: AbortSignal;
      pin?: Uint8Array;
      verifyPin?: boolean;
      registry?: ExampleRoster;
      verified?: VerifiedMembership;
      prepared?: PreparedKeyWrap;
      prf?: PrfUnlock;
      passive?: boolean;
      custodyReady?: boolean;
    },
  ): Promise<boolean> {
    const { database, vault, rpId, backed, crypto } = this.options;
    const { current, membership, grants, next, grant } = await this.verifyDelivery(context, proof, {
      signer,
      signal,
      registry,
      verified,
    });
    const { wrap, cold } = this.installationPasskey(next, prepared, custodyReady);

    if (passive && next.method === 'passkey-prf' && (!wrap || cold)) {
      return false;
    }

    signal.throwIfAborted();

    const combined = await (cold && !wrap ? prf?.forDevice(next, signal) : undefined);
    const unlock = combined ?? prf;
    let replacement: PreparedKeyWrap | undefined;

    try {
      if (!wrap && unlock) {
        const secret = await unlock.secret(next);
        const keyWrap = await new WebCryptoCipher(crypto).prepareWrap(secret, next, signal);

        replacement = keyWrap;
      }

      const custody = await vault.device(next, rpId, verifyPin && pin ? 'resume' : false, pin, unlock);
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

            try {
              await vault.install(next, rpId, raw, pin, wrap ?? replacement);
            } finally {
              raw.fill(0);
            }

            await installScopeHistory(vault, next, custody, grants, prf);
          },
        });

        return true;
      } finally {
        raw.fill(0);
      }
    } finally {
      replacement?.discard();
      combined?.cancel();
    }
  }

  async recover(
    authority: Awaited<ReturnType<typeof readRecovery>>,
    proof: DeviceProof,
    registry: ExampleRoster,
    options: {
      context: WrappingContext;
      enrolled: boolean;
      signal: AbortSignal;
      reset: () => void;
      pin?: Uint8Array;
      prepared?: PreparedKeyWrap;
      custodyReady?: boolean;
      prf?: PrfUnlock;
    },
  ) {
    const { api, path } = this.options;
    const { enrolled, signal, reset, context, ...install } = options;

    const membership = await this.membership(registry, proof.ownerId, signal, authority.pin);
    const approval = recoverCheckpointApproval(api, path, authority, proof, {
      membership,
      enrolled,
      signal,
      generations: registry.history ?? [],
    });

    const signer = await approval.catch((error: unknown) => {
      if (
        error instanceof HttpErrorResponse &&
        ['device_state_conflict', 'device_challenge_invalid'].includes(error.error?.error)
      ) {
        reset();
      }

      throw error;
    });

    return this.install(context, proof, {
      ...install,
      signer,
      signal,
      ...(enrolled ? { registry, verified: membership } : {}),
    });
  }

  async readManualApproval(context: WrappingContext, ownerId: string, signal: AbortSignal, expected: string) {
    const registry = await this.roster(ownerId, signal);
    const enrollment = this.enrollmentRecord(registry, context.deviceId);

    if (!enrollment?.previous) {
      throw new VaultError('corrupt');
    }

    const row = registry.devices.find(({ id }) => id === enrollment.signer);
    const signer = signingPinSchema.parse({
      deviceId: row?.id,
      signing: row?.signing,
      membership: { epoch: enrollment.epoch - 1, checkpoint: enrollment.previous },
    });
    const fingerprint = await this.signerFingerprint(signer);

    return fingerprint === expected.trim() ? { signer, registry } : undefined;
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

  private installationPasskey(context: WrappingContext, prepared?: PreparedKeyWrap, custodyReady?: boolean) {
    const wrap = prepared?.matches(context) ? prepared : undefined;

    if (!wrap) {
      prepared?.discard();
    }

    return { wrap, cold: context.method === 'passkey-prf' && !custodyReady };
  }

  private async verifyDelivery(
    context: WrappingContext,
    proof: DeviceProof,
    {
      signer,
      signal,
      registry,
      verified,
    }: {
      signer: SigningPin;
      signal: AbortSignal;
      registry?: ExampleRoster;
      verified?: VerifiedMembership;
    },
  ) {
    const current = await (registry ?? this.roster(context.ownerId, signal));
    const membership = await (verified ?? this.membership(current, context.ownerId, signal, signer.membership));
    const enrollment = this.enrollmentRecord(current, context.deviceId);

    if (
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

    return { current, membership, grants, next, grant };
  }

  private enrollmentRecord(registry: ExampleRoster, deviceId: string) {
    return registry.membership.records.find(
      ({ payload: { change } }) => change.kind === 'approve' && change.proof.deviceId === deviceId,
    )?.payload;
  }
}

export async function withPairingPin(pin: Uint8Array | undefined, signal: AbortSignal, work: () => Promise<void>) {
  const clear = () => pin?.fill(0);

  signal.addEventListener('abort', clear, { once: true });

  try {
    await work();
  } finally {
    signal.removeEventListener('abort', clear);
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
