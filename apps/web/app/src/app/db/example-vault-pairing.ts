import { DOCUMENT, Location } from '@angular/common';
import { DestroyRef, Service, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { VaultError, deviceProofSchema, type DeviceProof, type WrappingContext } from '@visomi-stack/shared-db';
import { WebCryptoDevices, isVaultPin } from '@visomi-stack/web-frontend-db';

import { AuthHttp } from '../auth/shared/http';
import { Session } from '../auth/session/session';
import { BrowserRealtimeSession } from '../auth/session/browser-realtime-session';
import { ClientDatabase } from '../shared/db/database';
import { DatabaseHttp } from '../shared/db/http';
import { UnlockCapabilities } from '../shared/vault/unlock-capabilities';
import { VaultSession } from '../shared/vault/vault-session';
import { vaultPrimaryMessage, vaultMessage } from '../shared/vault/vault-messages';

import { ExamplePairingEnrollment } from './example-pairing-enrollment';
import { requestPairingProof, refreshPairingProof } from './example-pairing-proof';
import { ExamplePairingDraft, openPairingDevice } from './example-pairing-draft';
import { ApproverPairingCode } from './example-pairing-code';
import { ExamplePairingExchange, PairingCodeReadUnavailable } from './example-pairing-exchange';
import { readRecovery, requireRecoveryGeneration } from './example-vault-recovery';
import { exampleLocalKey, examplePrivatePath, type ExampleTarget } from './example-contracts';

type PendingPairing = {
  context: WrappingContext;
  custody?: Awaited<ReturnType<VaultSession['device']>>;
  proof: DeviceProof;
  fingerprint: string;
  token: string;
  reviewLink?: string;
};

@Service({ autoProvided: false })
export class ExampleVaultPairing {
  private readonly auth = inject(AuthHttp);
  private readonly api = inject(DatabaseHttp);
  private readonly database = inject(ClientDatabase);
  private readonly session = inject(Session);
  private readonly vault = inject(VaultSession);
  private readonly view = inject(DOCUMENT).defaultView!;
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly realtime = inject(BrowserRealtimeSession, { optional: true });

  private readonly lifetime = new AbortController();
  private readonly exchange = new ExamplePairingExchange(
    this.view,
    (proof, abortSignal, message) =>
      this.api.vault(`${this.path()}/devices/pairing/${proof.requestId}/code`, message, abortSignal),
    () => Boolean(this.realtime?.connected()),
    (error) => this.drafts.retired(error),
    // The authenticated layout owns this request so retiring an attempt can outlive its view.
    (proof) => this.api.vault(`${this.path()}/devices/pairing/${proof.requestId}`, undefined, undefined, 'DELETE'),
  );

  readonly pending = signal<PendingPairing | null>(null);

  private readonly cleanup = inject(DestroyRef).onDestroy(() => {
    this.lifetime.abort();
    this.exchange.clearRecipient();
    const pending = this.pending();

    if (pending) {
      this.vault.lockContext(pending.context);
    }
  });

  private reviewSignal?: AbortSignal;
  private drafts!: ExamplePairingDraft;
  private enrollment!: ExamplePairingEnrollment;
  private target!: ExampleTarget;
  private rpId!: string;
  private backed = false;

  readonly capabilities = inject(UnlockCapabilities);

  readonly busy = signal(false);
  readonly message = signal('');
  readonly existing = signal<WrappingContext | null>(null);
  readonly pinSelected = signal(false);
  readonly recoveryInput = signal<File | string | null>(null);
  readonly ready = signal(false);
  readonly paired = signal(false);
  readonly approverFingerprint = signal('');
  readonly reviewProof = signal<DeviceProof | null>(null);
  readonly reviewFailure = signal<'unavailable' | 'ended' | null>(null);
  readonly pin = signal('');
  readonly confirmPin = signal('');

  readonly approverReady = computed(() => {
    const existing = this.existing();

    return existing !== null && this.vault.canResume(existing) && this.vault.openedWithPrimary(existing);
  });
  readonly approval = computed(() => this.exchange.approval());
  readonly code = computed(() => this.exchange.code());

  readonly recipientEnd = this.exchange.recipientEnd;

  async initialize(target: ExampleTarget, rpId: string, backed: boolean): Promise<void> {
    this.target = target;
    this.drafts = new ExamplePairingDraft(target, this.view, this.router, this.location, this.api);
    this.rpId = rpId;
    this.backed = backed;
    this.enrollment = new ExamplePairingEnrollment({
      api: this.api,
      database: this.database,
      vault: this.vault,
      crypto: this.view.crypto,
      rpId,
      path: this.path(),
      backed,
      target,
    });

    await this.run(async (abortSignal, ownerId) => {
      const local = await this.enrollment.openApprover(ownerId);
      const registry = await (local ? undefined : this.enrollment.roster(ownerId, abortSignal));
      const existing = await (registry ? this.enrollment.registeredBinding(registry) : local);

      abortSignal.throwIfAborted();
      this.existing.set(existing ?? null);

      if (registry && backed && !existing) {
        const pending = await this.drafts.resume(ownerId, registry.key, abortSignal);

        abortSignal.throwIfAborted();

        if (pending) {
          this.exchange.resume(pending.authenticatedSigner, pending.proof);
        }

        this.pending.set(pending);
      }

      this.ready.set(true);

      if (backed || !registry || !existing || !this.vault.canResume(existing)) {
        return;
      }

      const custody = await this.vault.device(existing, this.rpId);
      const keys = await custody.publicKeys();
      const membership = await this.enrollment.membership(registry, ownerId, abortSignal);
      const fingerprint = await this.enrollment.signerFingerprint({
        deviceId: existing.deviceId,
        signing: keys.signing,
        membership: membership.head.pin,
      });

      abortSignal.throwIfAborted();
      this.approverFingerprint.set(fingerprint);
    });
  }

  async loadReview(requestId: string | undefined, abortSignal: AbortSignal): Promise<void> {
    this.reviewSignal = abortSignal;
    this.reviewProof.set(null);
    this.reviewFailure.set(null);

    if (!requestId) {
      return;
    }

    try {
      const raw = await this.api.vault(`${this.path()}/devices/pairing/${requestId}`, undefined, abortSignal);
      const proof = deviceProofSchema.parse(raw);
      const verified = await new WebCryptoDevices(this.view.crypto).verify(proof);

      if (proof.requestId !== requestId || !verified) {
        throw new VaultError('corrupt');
      }

      abortSignal.throwIfAborted();

      if (this.exchange.attempted(requestId) || Date.parse(proof.expiresAt) <= Date.now()) {
        this.reviewFailure.set('ended');
      } else {
        this.reviewProof.set(proof);
      }
    } catch (error) {
      if (!abortSignal.aborted) {
        this.reviewFailure.set(this.drafts.retired(error) ? 'ended' : 'unavailable');
      }
    }
  }

  async request(usePin = false, createNew = false): Promise<void> {
    const supplied = this.takePin(usePin, true);

    if (usePin && !supplied?.length) {
      return;
    }

    try {
      await this.run(async (abortSignal, ownerId) => {
        if (this.pending() || this.existing()) {
          throw new VaultError('unavailable');
        }

        const recovery = this.recoveryInput();
        const authority = await (recovery
          ? readRecovery(recovery, exampleLocalKey(this.target), ownerId, this.view.location.origin)
          : undefined);
        const registry = await this.enrollment.roster(ownerId, abortSignal);
        const existing = await this.enrollment.registeredBinding(registry);

        if (existing) {
          throw new VaultError('revision-conflict');
        }

        if (authority) {
          requireRecoveryGeneration(authority, registry);
        }

        const draft = this.backed ? this.drafts.readDraft(ownerId, registry.key) : undefined;
        const { context, custody } = await openPairingDevice({
          auth: this.auth,
          view: this.view,
          rpId: this.rpId,
          vault: this.vault,
          drafts: this.drafts,
          backed: this.backed,
          ownerId,
          key: registry.key,
          draft,
          usePin,
          createNew,
          supplied,
          signal: abortSignal,
        });
        const keys = await custody.publicKeys();
        const enrolled = registry.devices.some(
          (device) => device.id === context.deviceId && device.ownerId === ownerId && !device.revokedAt,
        );
        let proof = draft?.context.deviceId === context.deviceId ? draft.proof : undefined;

        if (!proof || refreshPairingProof(proof, this.backed, Boolean(authority), enrolled)) {
          const signed = await requestPairingProof(this.api, this.path(), custody, {
            ownerId,
            deviceId: context.deviceId,
            keys,
            key: registry.key,
            backed: this.backed,
            abortSignal,
          });

          proof = signed;
        }

        const fingerprint = await new WebCryptoDevices(this.view.crypto).fingerprint(proof);

        if (authority) {
          this.drafts.save(context, { proof, recovering: true });

          const reset = () => this.drafts.save(context);
          const result = await this.enrollment.recover(authority, proof, registry, {
            enrolled,
            signal: abortSignal,
            reset,
          });

          await this.enrollment.install(context, proof, {
            signal: abortSignal,
            ...result,
            pin: supplied,
          });

          this.completed(ownerId);

          return;
        }

        abortSignal.throwIfAborted();
        this.exchange.approval.set('waiting');
        const pending = { context, custody, proof, fingerprint, token: JSON.stringify(proof) };

        if (this.backed) {
          this.drafts.save(context, { proof });

          try {
            await this.drafts.publish(context, proof, abortSignal);

            await this.exchange.startRecipient(proof, abortSignal, supplied);
          } catch {
            this.exchange.endRecipient(Date.parse(proof.expiresAt) <= Date.now() ? 'expired' : 'unconfirmed');
          }

          abortSignal.throwIfAborted();
          this.pending.set({ ...pending, reviewLink: this.drafts.reviewLink(proof) });
        } else {
          this.pending.set(pending);
        }
      }, true);
    } finally {
      supplied?.fill(0);
    }
  }

  hasDedicatedPasskey(): boolean {
    return this.drafts.dedicated();
  }

  restartRequest(): void {
    const pending = this.pending();

    if (!(pending && this.recipientEnd())) {
      return;
    }

    this.exchange.clearRecipient();
    this.exchange.authenticatedSigner = undefined;
    this.vault.lockContext(pending.context);

    if (this.backed) {
      this.drafts.save(pending.context);
    }

    this.pending.set(null);
    this.exchange.approval.set('waiting');
  }

  cancelRequest(): void {
    this.exchange.endRecipient('cancelled');
  }

  approveReview(value: string): Promise<void> {
    const proof = this.reviewProof();
    const reviewSignal = this.reviewSignal;
    const code = value.replaceAll(' ', '');

    if (!this.backed || !proof || !reviewSignal || this.busy() || !/^[0-9]{8}$/.test(code)) {
      return Promise.resolve();
    }

    const attempt = new ApproverPairingCode(code);
    const clear = () => attempt.clear();

    return this.run(async (abortSignal, ownerId) => {
      const deadline = AbortSignal.timeout(Math.min(300_000, Math.max(0, Date.parse(proof.expiresAt) - Date.now())));
      const active = AbortSignal.any([abortSignal, reviewSignal, deadline]);

      active.addEventListener('abort', clear, { once: true });

      try {
        await this.approveProof(proof, ownerId, active, attempt);
      } catch (error) {
        if (error instanceof VaultError && error.code === 'primary-required') {
          this.message.set(vaultPrimaryMessage(this.existing()?.method));

          return;
        }

        if (!active.aborted && error instanceof PairingCodeReadUnavailable) {
          this.message.set(error.message);
        } else if (!reviewSignal.aborted) {
          this.reviewProof.set(null);
          this.reviewFailure.set('ended');
        }
      } finally {
        active.removeEventListener('abort', clear);
        clear();
      }
    });
  }

  approve(token: string, verifiedFingerprint: string): Promise<void> {
    if (this.backed) {
      return Promise.resolve();
    }

    return this.run(async (abortSignal, ownerId) => {
      if (token.length > 4096) {
        throw new VaultError('locked');
      }

      await this.approveProof(deviceProofSchema.parse(JSON.parse(token)), ownerId, abortSignal, verifiedFingerprint);
    });
  }

  async finish(verifiedFingerprint: string): Promise<void> {
    const pending = this.pending();

    if (this.backed || !pending) {
      return;
    }

    const usePin = pending.context.method === 'pin-argon2id';
    const pin = this.takePin(usePin);

    if (usePin && !pin?.length) {
      return;
    }

    try {
      await this.run(async (abortSignal, ownerId) => {
        const { context, proof } = pending;
        const approval = await this.enrollment.readManualApproval(context, ownerId, abortSignal, verifiedFingerprint);

        if (!approval) {
          this.fingerprintMismatch();

          return;
        }

        if (pin) {
          pending.custody?.lock();
        }

        await this.enrollment.install(context, proof, {
          signer: approval.signer,
          signal: abortSignal,
          pin,
          registry: approval.registry,
        });

        this.completed(ownerId);
      });
    } finally {
      pin?.fill(0);
    }
  }

  async finishBacked(): Promise<void> {
    const pending = this.pending();
    const signer = this.exchange.authenticatedSigner;

    if (!pending?.reviewLink || !signer || this.approval() !== 'approved' || this.busy()) {
      return;
    }

    const usePin = pending.context.method === 'pin-argon2id';
    const provisionedPin = this.exchange.takePin();
    const pin = provisionedPin ?? this.takePin(usePin);

    if (usePin && !pin?.length) {
      return;
    }

    const clearPin = () => pin?.fill(0);

    try {
      await this.run(async (abortSignal, ownerId) => {
        abortSignal.addEventListener('abort', clearPin, { once: true });

        try {
          await this.enrollment.install(pending.context, pending.proof, {
            signer,
            signal: abortSignal,
            pin,
            verifyPin: !provisionedPin,
          });

          this.completed(ownerId);
        } finally {
          abortSignal.removeEventListener('abort', clearPin);
        }
      });
    } finally {
      pin?.fill(0);
    }
  }

  private async approveProof(
    proof: DeviceProof,
    ownerId: string,
    abortSignal: AbortSignal,
    verification: string | ApproverPairingCode,
  ): Promise<void> {
    const existing = this.existing();

    if (!existing) {
      throw new VaultError('locked');
    }

    const result = await this.enrollment.approve(proof, ownerId, abortSignal, {
      existing,
      verification:
        typeof verification === 'string'
          ? verification
          : (signer) => this.exchange.authenticateRecipient(proof, signer, verification, abortSignal),
      takePin: () => this.takePin(existing.method === 'pin-argon2id'),
    });

    if (result === 'mismatch') {
      this.fingerprintMismatch();
    } else if (result === 'approved') {
      this.reviewProof.set(null);
      this.message.set(
        this.backed
          ? $localize`:@@vaultPairingCodeApproved:Device approved. The new device can finish linking.`
          : $localize`:@@vaultDevicesApproved:Device approved. Finish on the other device.`,
      );
    }
  }

  private completed(ownerId: string): void {
    this.exchange.clearRecipient();
    this.exchange.authenticatedSigner = undefined;

    if (this.backed) {
      this.view.localStorage.removeItem(this.drafts.draftKey(ownerId));
    }

    this.pending.set(null);
    this.recoveryInput.set(null);
    this.paired.set(true);
    this.message.set($localize`:@@vaultDevicesPaired:Device paired. You can open the test private resource here.`);
  }

  private fingerprintMismatch(): void {
    this.message.set(
      $localize`:@@vaultDevicesFingerprintMismatch:The fingerprints don’t match. Check the fingerprint on the other device.`,
    );
  }

  private path(): string {
    return examplePrivatePath(this.target);
  }

  private takePin(usePin: boolean, confirm = false): Uint8Array | undefined {
    if (!usePin) {
      return undefined;
    }

    const value = this.pin();
    const confirmation = this.confirmPin();

    this.pin.set('');
    this.confirmPin.set('');
    const pin = new TextEncoder().encode(value);

    if (!isVaultPin(pin) || (confirm && value !== confirmation)) {
      pin.fill(0);
      this.message.set(vaultMessage('pin-invalid'));

      return new Uint8Array();
    }

    return pin;
  }

  private async run(action: (signal: AbortSignal, ownerId: string) => Promise<void>, probe = false): Promise<void> {
    const ownerId = this.session.user()?.id;

    if (this.busy() || !ownerId || !this.session.full()) {
      return;
    }

    const signals = [this.lifetime.signal, this.session.cancellation()];

    if (this.backed) {
      signals.push(this.vault.cancellation());
    }

    const abortSignal = AbortSignal.any(signals);

    this.busy.set(true);
    this.message.set('');

    try {
      abortSignal.throwIfAborted();

      await action(abortSignal, ownerId);
    } catch (error) {
      if (!abortSignal.aborted) {
        const code = error instanceof VaultError ? error.code : 'unavailable';

        if (probe && code === 'unsupported-prf') {
          this.capabilities.unavailable();
        }

        this.message.set(vaultMessage(code));
      }
    } finally {
      this.busy.set(false);
    }
  }

  private readonly pairingHints = effect(() => {
    this.realtime?.vaultPairingChanges();
    this.realtime?.connected();

    untracked(() => this.exchange.wake());
  });

  private readonly watchApproval = effect((cleanup) => {
    const pending = this.pending();

    if (!pending?.reviewLink || !this.session.full() || this.approval() !== 'waiting') {
      return;
    }

    const controller = new AbortController();
    const abortSignal = AbortSignal.any([controller.signal, this.lifetime.signal, this.session.cancellation()]);
    const { proof, context } = pending;
    const stop = this.exchange.watchRecipient(
      proof,
      abortSignal,
      (signer) =>
        this.drafts.save(context, {
          proof,
          published: true,
          verifiedPairing: signer && { requestId: proof.requestId, signer, verified: true },
        }),
      () => this.enrollment.hasDelivery(context.deviceId, abortSignal),
      (auto) => {
        if (auto && (context.method !== 'pin-argon2id' || this.exchange.hasPin())) {
          void this.finishBacked();
        }
      },
    );

    cleanup(() => {
      stop();
      controller.abort();
    });
  });
}
