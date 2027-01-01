import {
  type BrowserVaultUnlock,
  WebCryptoCipher,
  WebCryptoDevices,
  encodeBytes,
  type PreparedKeyWrap,
  type PrfUnlock,
} from '@visomi-stack/web-frontend-db';
import { HttpErrorResponse } from '@angular/common/http';
import {
  VaultError,
  deviceHistoryLimit,
  deviceProofMessage,
  signingPinSchema,
  keyDomainId,
  type DeviceProof,
  type MembershipRecord,
  type SigningPin,
  type VaultPasskeyUse,
  wrappingAad,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { loadOpaque } from '@visomi-stack/web-frontend-db/pairing';

import type { ClientDatabase } from '../shared/db/database';
import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { vaultLocalKey, vaultPrivatePath, rosterSchema, type VaultTarget } from './vault-contracts';
import { rethrowVaultDenial, rollbackVaultDenial } from './vault-workspace-product';
import { DeferredRecovery } from './deferred-recovery';
import { installApprovedKey, requirePasskeyBindingUse } from './vault-enrollment';
import { deliveryRecipient, recoverCheckpointApproval, type readRecovery } from './example-vault-recovery';
import {
  checkMembership,
  deliverScopeHistory,
  installScopeHistory,
  membershipChange,
  verifiedGrants,
  verifiedSigningKey,
  type VaultRoster,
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
      target: VaultTarget;
      use: VaultPasskeyUse;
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
        error.error?.error === 'device_delivery_unavailable' &&
        !rollbackVaultDenial(error, this.options.target.product)
      ) {
        return false;
      }

      rethrowVaultDenial(error, this.options.target.product);
    }
  }

  async openApprover(ownerId: string): Promise<WrappingContext | undefined> {
    if (!this.options.backed) {
      return;
    }

    const { vault, target } = this.options;
    const binding = await vault.localLatestBinding(vaultLocalKey(target));

    requirePasskeyBindingUse(binding, this.options.use);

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
      submit,
    }: {
      existing: WrappingContext;
      verification: string | ((signer: SigningPin) => Promise<void>);
      takePin: () => Uint8Array | undefined;
      prf?: PrfUnlock;
      delivering?: () => void;
      submit?: (record: MembershipRecord) => Promise<unknown>;
    },
  ): Promise<'approved' | 'mismatch' | undefined> {
    const { api, crypto, vault, rpId, path } = this.options;

    signal.throwIfAborted();

    if (!vault.canResume(existing)) {
      throw new VaultError('locked');
    }

    vault.requirePrimary(existing);

    const resourceUnlock = approvalResourceUnlock(existing, prf, signal);
    let pin: Uint8Array | undefined;

    signal.addEventListener('abort', resourceUnlock.cancel, { once: true });

    try {
      await resourceUnlock.prepare();

      const registry = await this.roster(ownerId, signal);

      requireEnrollmentCapacity(registry);

      const membership = await this.membership(registry, ownerId, signal);
      const fingerprint = await new WebCryptoDevices(crypto).fingerprint(proof);

      if (typeof verification === 'string' && fingerprint !== verification.trim()) {
        return 'mismatch';
      }

      const recipientOwner = approvalRecipient(proof, ownerId, { submit, registry, verification });

      requireApprovalTarget(proof, recipientOwner, existing, registry.key, vault);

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

      const deliveryUnlock = resourceUnlock.unlock;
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

      await (submit
        ? submit(approval)
        : api.vault(`${path}/devices/approve`, approval, signal, 'POST', { waitIfLimited: true }));

      return 'approved';
    } finally {
      signal.removeEventListener('abort', resourceUnlock.cancel);
      resourceUnlock.cancel();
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
      exactSigner,
    }: {
      signer: SigningPin;
      signal: AbortSignal;
      pin?: Uint8Array;
      verifyPin?: boolean;
      registry?: VaultRoster;
      verified?: VerifiedMembership;
      prepared?: PreparedKeyWrap;
      prf?: PrfUnlock;
      passive?: boolean;
      custodyReady?: boolean;
      exactSigner?: boolean;
    },
  ): Promise<boolean> {
    const { database, vault, rpId, backed, crypto } = this.options;
    const { current, membership, grants, next, grant, invitation } = await this.verifyDelivery(context, proof, {
      signer,
      signal,
      registry,
      verified,
      exactSigner,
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
          invitation,
          install: async (resume) => {
            signal.throwIfAborted();

            try {
              if (resume) {
                await vault.connect(next, rpId, false, { pin, unlock });
              } else {
                await vault.install(next, rpId, raw, pin, wrap ?? replacement);
              }
            } finally {
              raw.fill(0);
            }

            await installScopeHistory(vault, next, custody, grants, prf);
          },
        });

        await this.rememberDeferral(current, membership, next.deviceId, signal);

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
    registry: VaultRoster,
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

  static async readRoster(api: DatabaseHttp, target: VaultTarget, signal: AbortSignal): Promise<VaultRoster> {
    const raw = await api
      .vault(`${vaultPrivatePath(target)}/devices`, undefined, signal, 'GET', {
        waitIfLimited: true,
      })
      .catch((error: unknown) => rethrowVaultDenial(error, target.product));

    return rosterSchema.parse(raw);
  }

  async roster(ownerId: string, signal: AbortSignal): Promise<VaultRoster> {
    const registry = await ExamplePairingEnrollment.readRoster(this.options.api, this.options.target, signal);

    this.checkRoster(registry, ownerId);

    return registry;
  }

  checkRoster(registry: VaultRoster, ownerId: string): void {
    const expected = { ...vaultLocalKey(this.options.target), generation: registry.key.generation };

    if (
      Boolean(registry.objectBackup) !== this.options.backed ||
      Boolean(registry.household) !== (this.options.use === 'household') ||
      registry.phase !== 'ready' ||
      keyDomainId(ownerId, registry.key) !== keyDomainId(ownerId, expected)
    ) {
      throw new VaultError('recovery-required');
    }
  }

  async membership(registry: VaultRoster, ownerId: string, signal: AbortSignal, anchor?: SigningPin['membership']) {
    const storage = await this.options.database.replica(ownerId, signal);

    try {
      const verified = await checkMembership(registry, ownerId, storage, vaultLocalKey(this.options.target), {
        anchor,
      });

      return verified;
    } finally {
      storage.close();
    }
  }

  async registeredBinding(registry: ReturnType<typeof rosterSchema.parse>) {
    const local = await this.options.vault.localBinding(registry.key);

    requirePasskeyBindingUse(local, this.options.use);

    if (!local || !this.options.backed) {
      return local;
    }

    const device = registry.devices.find(({ id }) => id === local.deviceId);

    if (device && (device.revokedAt || device.ownerId !== local.ownerId)) {
      throw new VaultError('recovery-required');
    }

    return device ? local : undefined;
  }

  private async rememberDeferral(
    registry: VaultRoster,
    verified: VerifiedMembership,
    deviceId: string,
    signal: AbortSignal,
  ) {
    const { api, path, backed } = this.options;

    if (!backed || registry.household) {
      return;
    }

    const deferral = new DeferredRecovery(api, () => globalThis.localStorage);

    await deferral.read(path, { registry, verified, deviceId }, signal, true).catch(() => undefined);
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
      exactSigner,
    }: {
      signer: SigningPin;
      signal: AbortSignal;
      registry?: VaultRoster;
      verified?: VerifiedMembership;
      exactSigner?: boolean;
    },
  ) {
    const current = await (registry ?? this.roster(context.ownerId, signal));
    const membership = await (verified ?? this.membership(current, context.ownerId, signal, signer.membership));
    const enrollment = this.enrollmentRecord(current, context.deviceId);

    const matchesAnchor =
      enrollment?.previous === signer.membership.checkpoint && enrollment.epoch === signer.membership.epoch + 1;

    if (
      verifiedSigningKey(membership, signer.deviceId) !== signer.signing ||
      enrollment?.change.kind !== 'approve' ||
      enrollment.signer !== signer.deviceId ||
      (exactSigner && !matchesAnchor) ||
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

    return { current, membership, grants, next, grant, invitation: exactSigner ? membership.head : undefined };
  }

  private enrollmentRecord(registry: VaultRoster, deviceId: string) {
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

function requireEnrollmentCapacity(registry: VaultRoster): void {
  if (registry.household && (registry.history?.length ?? 0) > deviceHistoryLimit) {
    throw Object.assign(new Error('household_history_limit'), { code: 'household_history_limit' });
  }
}

function approvalRecipient(
  proof: DeviceProof,
  ownerId: string,
  { submit, registry, verification }: { submit?: unknown; registry: VaultRoster; verification: unknown },
) {
  return submit && registry.household && typeof verification === 'function' ? proof.ownerId : ownerId;
}

function approvalResourceUnlock(existing: WrappingContext, prf: PrfUnlock | undefined, signal: AbortSignal) {
  let secret: Uint8Array | undefined;
  const cancel = () => {
    secret?.fill(0);
    secret = undefined;
  };
  const prepare = async () => {
    const supplied = await prf?.secret(existing);

    if (signal.aborted) {
      supplied?.fill(0);
      signal.throwIfAborted();
    }

    secret = supplied;
  };
  const unlock: BrowserVaultUnlock | undefined = prf && {
    secret: async (binding) => {
      signal.throwIfAborted();

      if (wrappingAad(binding) !== wrappingAad(existing) || !secret) {
        throw new VaultError('stale-operation');
      }

      const value = secret;

      secret = undefined;

      return value;
    },
    cancel,
  };

  return { cancel, prepare, unlock };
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
