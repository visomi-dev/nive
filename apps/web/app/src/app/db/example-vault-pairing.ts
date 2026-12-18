/* eslint-disable max-lines -- Keep vault operation lifecycle and its terminal telemetry in one owner. */
import { DOCUMENT, Location } from '@angular/common';
import { DestroyRef, Service, computed, effect, inject, signal, untracked } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { Router } from '@angular/router';
import {
  VaultError,
  deviceProofSchema,
  pairingOriginSchema,
  type PairingOrigin,
  type DeviceProof,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { isVaultPin, type PreparedKeyWrap } from '@visomi-stack/web-frontend-db';
import { type ApproverPairingCode } from '@visomi-stack/web-frontend-db/pairing';

import { BrowserTelemetry, activityFailure } from '../observability/browser-telemetry';
import { vaultCeremony, vaultPhase } from '../observability/vault-activity';
import { listVaultPasskeyIds } from '../auth/passkeys/passkeys';
import { AuthHttp } from '../auth/shared/http';
import { Session } from '../auth/session/session';
import { BrowserRealtimeSession } from '../auth/session/browser-realtime-session';
import { ClientDatabase } from '../shared/db/database';
import { DatabaseHttp } from '../shared/db/http';
import { UnlockCapabilities } from '../shared/vault/unlock-capabilities';
import { VaultSession } from '../shared/vault/vault-session';
import { vaultPrimaryMessage, vaultMessage } from '../shared/vault/vault-messages';

import { ExamplePairingEnrollment, withPairingPin } from './example-pairing-enrollment';
import { ExamplePairingDraft } from './example-pairing-draft';
import { ExamplePairingPasskey } from './example-pairing-passkey';
import { ExamplePairingExchange, PairingCodeReadUnavailable } from './example-pairing-exchange';
import { vaultPrivatePath, type VaultTarget } from './vault-contracts';

import type { BrowserOutcome } from '@visomi-stack/web-shared-observability';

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
  private readonly telemetry = inject(BrowserTelemetry, { optional: true });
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
    {
      // The authenticated layout owns this request so retiring an attempt can outlive its view.
      cancelRequest: (proof) =>
        this.api.vault(`${this.path()}/devices/pairing/${proof.requestId}`, undefined, undefined, 'DELETE'),
      telemetry: this.telemetry,
      end: (reason) => this.finishPairing(reason === 'cancelled' ? 'cancelled' : 'error'),
    },
  );

  readonly pending = signal<PendingPairing | null>(null);

  private readonly cleanup = inject(DestroyRef).onDestroy(() => {
    this.finishPairing('cancelled');
    this.lifetime.abort();
    this.exchange.clearRecipient();
    const pending = this.pending();

    if (pending) {
      this.vault.lockContext(pending.context);
    }
  });

  private readonly passkey = new ExamplePairingPasskey(this.view, (prompted) =>
    this.phase.set(prompted ? 'passkey' : null),
  );

  private pairingFlow?: ReturnType<BrowserTelemetry['timer']>;
  private approvalPhase?: ReturnType<typeof vaultPhase>;
  private reviewSignal?: AbortSignal;
  private operation?: AbortController;
  private drafts!: ExamplePairingDraft;
  private enrollment!: ExamplePairingEnrollment;
  private target!: VaultTarget;
  private rpId!: string;
  private backed = false;

  readonly capabilities = inject(UnlockCapabilities);

  readonly busy = signal(false);
  readonly message = signal('');
  readonly phase = signal<'preparing' | 'passkey' | 'code' | 'delivering' | 'installing' | null>(null);
  readonly existing = signal<WrappingContext | null>(null);
  readonly pinSelected = signal(false);
  readonly recoveryPassphrase = signal('');
  readonly recoveryReauth = signal(false);
  readonly legacyRecovery = signal(false);
  readonly recoveryInput = signal<File | string | null>(null);
  readonly ready = signal(false);
  readonly paired = signal(false);
  readonly approverFingerprint = signal('');
  readonly reviewOrigin = signal<PairingOrigin | null>(null);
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
  readonly hasDedicatedPasskey = computed(() => this.ready() && this.drafts.dedicated());

  readonly passkeyAction = this.passkey.action;
  readonly verifyingCode = this.exchange.verifyingCode;
  readonly recipientEnd = this.exchange.recipientEnd;

  async initialize(target: VaultTarget, rpId: string, backed: boolean): Promise<void> {
    this.target = target;
    this.drafts = new ExamplePairingDraft(target, this.view, this.router, this.location, { api: this.api });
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
      if (backed) {
        this.enrollment.preload(ownerId, abortSignal);
      }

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

        if (!pending) {
          const credentials = await listVaultPasskeyIds(this.auth, abortSignal).catch(() => undefined);

          abortSignal.throwIfAborted();
          this.drafts.prepare(ownerId, registry, credentials?.credentialIds);
        }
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
    this.reviewOrigin.set(null);
    this.reviewProof.set(null);
    this.reviewFailure.set(null);

    if (!requestId) {
      return;
    }

    const review = await this.exchange.readReview(requestId, abortSignal, () =>
      this.api.vault(`${this.path()}/devices/pairing/${requestId}`, undefined, abortSignal),
    );

    if (abortSignal.aborted) {
      return;
    }

    if (review && typeof review === 'object') {
      const details = await this.api
        .vault(`${this.path()}/devices/pairing/${requestId}/origin`, undefined, abortSignal)
        .catch(() => null);
      const origin = pairingOriginSchema.safeParse((details as { origin?: unknown } | null)?.origin);

      if (abortSignal.aborted) {
        return;
      }

      this.reviewOrigin.set(origin.success ? origin.data : null);
    }

    this.reviewProof.set(typeof review === 'object' ? review : null);
    this.reviewFailure.set(typeof review === 'string' ? review : null);
  }

  async request(usePin = false, createNew = false): Promise<void> {
    const supplied = this.takePin(usePin, true);

    if (usePin && !supplied?.length) {
      return;
    }

    let prepared: PreparedKeyWrap | undefined;

    try {
      await this.run(
        async (abortSignal, ownerId) => {
          if (this.pending() || this.existing()) {
            throw new VaultError('unavailable');
          }

          if (this.recoveryInput()) {
            await this.api.vault('/recovery-authentication', undefined, abortSignal);
          }

          this.pairingFlow = this.telemetry?.timer();
          const ceremony = this.telemetry ? vaultCeremony(this.telemetry) : undefined;
          const request = await this.drafts.openRequest({
            auth: this.auth,
            enrollment: this.enrollment,
            passkey: this.passkey,
            vault: this.vault,
            rpId: this.rpId,
            backed: this.backed,
            ownerId,
            usePin,
            createNew,
            supplied,
            recovery: this.recoveryInput(),
            passphrase: this.recoveryPassphrase(),
            signal: abortSignal,
            preparing: () => this.phase.set('preparing'),
            ceremony,
          });

          const { context, custody, proof, fingerprint, authority } = request;

          prepared = request.prepared;

          if (authority) {
            this.drafts.save(context, { proof, recovering: true });

            await this.enrollment.recover(authority, proof, request.registry, {
              context,
              enrolled: request.enrolled,
              signal: abortSignal,
              reset: () => this.drafts.save(context),
              pin: supplied,
              prepared,
              custodyReady: custody.ready,
              prf: this.passkeyFor(context, abortSignal, true),
            });

            this.legacyRecovery.set(authority.legacy);
            this.completed(ownerId);

            return;
          }

          abortSignal.throwIfAborted();
          this.exchange.approval.set('waiting');
          const pending = { context, custody, proof, fingerprint, token: JSON.stringify(proof) };

          if (this.backed) {
            this.drafts.save(context, { proof });

            await this.exchange.startRecipient(proof, abortSignal, {
              pin: supplied,
              prepared,
              publish: (active) => this.drafts.publish(context, proof, active),
            });

            prepared = undefined;
            abortSignal.throwIfAborted();
            this.pending.set({ ...pending, reviewLink: this.drafts.reviewLink(proof) });
          } else {
            this.pending.set(pending);
          }
        },
        true,
        (outcome) => this.finishPairing(outcome),
      );
    } finally {
      prepared?.discard();
      supplied?.fill(0);
    }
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

  continueWithPasskey(): void {
    this.passkey.continue();
  }

  cancelOperation(): void {
    this.exchange.discardWrap();
    this.operation?.abort();
  }

  approveReview(value: string): Promise<void> {
    const proof = this.reviewProof();
    const reviewSignal = this.reviewSignal;
    const code = value.replaceAll(' ', '');

    if (!this.backed || !proof || !reviewSignal || this.busy() || !/^[0-9]{8}$/.test(code)) {
      return Promise.resolve();
    }

    return this.run(async (abortSignal, ownerId) => {
      const review = AbortSignal.any([abortSignal, reviewSignal]);
      const outcome = await this.exchange
        .review(code, proof, review, (attempt, active) => this.approveProof(proof, ownerId, active, attempt))
        .catch((error: unknown) => {
          const message =
            error instanceof PairingCodeReadUnavailable ? error.message : vaultPrimaryMessage(this.existing()?.method);

          this.message.set(message);
        });

      if (outcome === 'cancelled') {
        this.message.set(vaultMessage('cancelled'));
      } else if (outcome === 'ended' && !reviewSignal.aborted) {
        this.reviewProof.set(null);
        this.reviewFailure.set('ended');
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

    await this.withFinishPin(pending.context, undefined, async (abortSignal, ownerId, pin) => {
      this.pairingFlow ??= this.telemetry?.timer();
      const { context, proof } = pending;
      const approval = await this.enrollment.readManualApproval(context, ownerId, abortSignal, verifiedFingerprint);

      if (!approval) {
        this.fingerprintMismatch();
        this.finishPairing('error');

        return;
      }

      this.approvalPhase = vaultPhase(this.telemetry, 'approval_to_install');

      if (pin) {
        pending.custody?.lock();
      }

      await this.enrollment.install(context, proof, {
        signer: approval.signer,
        signal: abortSignal,
        pin,
        registry: approval.registry,
      });

      this.approvalPhase?.('success', pending.custody?.ready ? 'warm' : 'cold');
      this.completed(ownerId);
    });
  }

  async finishBacked(passive = false): Promise<void> {
    const pending = this.pending();
    const signer = this.exchange.authenticatedSigner;

    if (!pending?.reviewLink || !signer || this.approval() !== 'approved' || this.busy()) {
      return;
    }

    const prepared = this.exchange.wrappingCapability();
    const custodyReady = pending.custody?.ready;

    if (passive && pending.context.method === 'passkey-prf' && (!prepared?.matches(pending.context) || !custodyReady)) {
      return;
    }

    const provisionedPin = this.exchange.takePin();

    await this.withFinishPin(pending.context, provisionedPin, async (abortSignal, ownerId, pin) => {
      this.pairingFlow ??= this.telemetry?.timer();
      this.approvalPhase ??= vaultPhase(this.telemetry, 'approval_to_install');
      const temperature = prepared?.matches(pending.context) && custodyReady ? 'warm' : 'cold';

      this.phase.set('installing');

      const installed = await this.enrollment.install(pending.context, pending.proof, {
        signer,
        signal: abortSignal,
        pin,
        verifyPin: !provisionedPin,
        prepared,
        passive,
        custodyReady,
        prf: this.passkeyFor(pending.context, abortSignal, passive),
      });

      if (!installed) {
        return;
      }

      this.approvalPhase?.('success', temperature);
      this.completed(ownerId);
    });
  }

  async denyReview(): Promise<void> {
    const proof = this.reviewProof();

    if (!proof) {
      return;
    }

    await this.run(async (abortSignal) => {
      await this.api.vault(`${this.path()}/devices/pairing/${proof.requestId}`, undefined, abortSignal, 'DELETE');

      this.reviewProof.set(null);
      this.reviewOrigin.set(null);
      this.reviewFailure.set('ended');
    });
  }

  private async withFinishPin(
    context: WrappingContext,
    existingPin: Uint8Array | undefined,
    install: (abortSignal: AbortSignal, ownerId: string, pin?: Uint8Array) => Promise<void>,
  ): Promise<void> {
    const usePin = context.method === 'pin-argon2id';
    const pin = existingPin ?? this.takePin(usePin);

    if (usePin && !pin?.length) {
      return;
    }

    try {
      await this.run(
        (abortSignal, ownerId) => withPairingPin(pin, abortSignal, () => install(abortSignal, ownerId, pin)),
        false,
        (outcome) => this.finishPairing(outcome),
      );
    } finally {
      pin?.fill(0);
    }
  }

  private passkeyFor(binding: WrappingContext, abortSignal: AbortSignal, requireClick: boolean) {
    return binding.method === 'passkey-prf'
      ? this.passkey.unlock(this.rpId, abortSignal, 'finish', {
          requireClick,
          ceremony: this.telemetry ? vaultCeremony(this.telemetry) : undefined,
        })
      : undefined;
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

    const verifying = typeof verification !== 'string';
    const result = await this.enrollment.approve(proof, ownerId, abortSignal, {
      existing,
      verification:
        typeof verification === 'string'
          ? verification
          : (signer) => {
              this.phase.set('code');

              return this.exchange.authenticateRecipient(proof, signer, verification, abortSignal);
            },
      prf:
        verifying && existing.method === 'passkey-prf'
          ? this.passkey.unlock(this.rpId, abortSignal, 'approve', {
              ceremony: this.telemetry ? vaultCeremony(this.telemetry) : undefined,
              temperature: 'warm',
            })
          : undefined,
      delivering: verifying ? () => this.phase.set('delivering') : undefined,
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

  private finishPairing(outcome: BrowserOutcome): void {
    if (outcome !== 'success') {
      this.approvalPhase?.(outcome);
    }

    this.approvalPhase = undefined;
    void this.pairingFlow?.({ kind: 'flow', flow: 'vault_pairing', outcome });
    this.pairingFlow = undefined;
  }

  private completed(ownerId: string): void {
    this.finishPairing('success');
    this.exchange.clearRecipient();
    this.exchange.authenticatedSigner = undefined;

    if (this.backed) {
      this.view.localStorage.removeItem(this.drafts.draftKey(ownerId));
    }

    this.pending.set(null);
    this.recoveryInput.set(null);
    this.recoveryPassphrase.set('');
    this.paired.set(true);
    this.message.set($localize`:@@vaultDevicesPaired:Device paired. You can open the test private resource here.`);
  }

  private fingerprintMismatch(): void {
    this.message.set(
      $localize`:@@vaultDevicesFingerprintMismatch:The fingerprints don’t match. Check the fingerprint on the other device.`,
    );
  }

  private path(): string {
    return vaultPrivatePath(this.target);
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

  private async run(
    action: (signal: AbortSignal, ownerId: string) => Promise<void>,
    requesting = false,
    onFailure?: (outcome: BrowserOutcome) => void,
  ): Promise<void> {
    const ownerId = this.session.user()?.id;

    if (this.busy() || !ownerId || !this.session.full()) {
      return;
    }

    const operation = new AbortController();

    this.operation = operation;
    const signals = [this.lifetime.signal, this.session.cancellation(), operation.signal];

    if (this.backed) {
      signals.push(this.vault.cancellation());
    }

    const abortSignal = AbortSignal.any(signals);

    this.busy.set(true);
    this.phase.set('preparing');
    this.message.set('');

    try {
      abortSignal.throwIfAborted();

      await action(abortSignal, ownerId);
    } catch (error) {
      onFailure?.(activityFailure(error, abortSignal));

      if (!abortSignal.aborted) {
        this.showFailure(error, requesting);
      }
    } finally {
      this.operation = undefined;
      this.phase.set(null);
      this.busy.set(false);
    }
  }

  private showFailure(error: unknown, requesting: boolean): void {
    if (
      requesting &&
      this.recoveryInput() &&
      error instanceof HttpErrorResponse &&
      error.error?.error === 'reauthentication_required'
    ) {
      this.recoveryReauth.set(true);

      return;
    }

    const code = error instanceof VaultError ? error.code : 'unavailable';

    if (requesting && code === 'unsupported-prf') {
      this.capabilities.unavailable();
    }

    if (requesting && code === 'pin-retry') {
      this.message.set(
        $localize`:@@vaultPairingResumePin:We couldn’t verify the key on this device. Enter the PIN from your previous attempt.`,
      );

      return;
    }

    if (code === 'recovery-file-invalid') {
      this.message.set(
        $localize`:@@vaultRecoveryFileRetry:We couldn’t open this recovery file. Check the file and its passphrase.`,
      );

      return;
    }

    this.message.set(vaultMessage(code));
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
        this.approvalPhase = vaultPhase(this.telemetry, 'approval_to_install');

        if (auto && (context.method !== 'pin-argon2id' || this.exchange.hasPin())) {
          void this.finishBacked(true);
        }
      },
    );

    cleanup(() => {
      stop();
      controller.abort();
    });
  });
}
