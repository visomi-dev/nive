/* eslint-disable max-lines -- The pairing session owns the operation and its cleanup. */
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
  type VaultPasskeyUse,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { checkRecoveryWords, isVaultPin, type PreparedKeyWrap } from '@visomi-stack/web-frontend-db';
import { type ApproverPairingCode } from '@visomi-stack/web-frontend-db/pairing';
import { Session } from '@nive/web-angular/auth/session/session';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { watchReconciliation } from '@nive/web-angular/shared/realtime/watch-reconciliation';

import { evaluateVaultPasskey, listVaultPasskeyIds } from '../shared/vault/unlock-passkeys';
import { clearCombinedPrf, evaluatedVaultUnlock } from '../shared/passkey/combined-prf';
import { ClientDatabase } from '../shared/db/database';
import { DatabaseHttp } from '../shared/db/http';
import { UnlockCapabilities } from '../shared/vault/unlock-capabilities';
import { watchVaultActivity } from '../shared/vault/vault-auto-lock';
import { VaultSession } from '../shared/vault/vault-session';
import { vaultPrimaryMessage, vaultMessage, vaultReload } from '../shared/vault/vault-messages';
import { BrowserRealtimeSession } from '../shared/realtime/browser-realtime-session';

import { ExamplePairingEnrollment, withPairingPin } from './example-pairing-enrollment';
import { ExamplePairingDraft } from './example-pairing-draft';
import { ExamplePairingPasskey } from './example-pairing-passkey';
import { ExamplePairingExchange, PairingCodeReadUnavailable } from './example-pairing-exchange';
import { forgetPersonalMembership, type VaultRoster } from './example-membership';
import {
  RecoveryCopiesMissing,
  RecoveryCopiesRateLimited,
  RecoveryWordsRejected,
  UnsupportedRecoveryFile,
} from './example-vault-recovery';
import { vaultLocalKey, vaultPrivatePath, type VaultTarget } from './vault-contracts';
import { requirePasskeyBindingUse } from './vault-enrollment';
import { VaultWorkspaces } from './vault-workspaces';

type PendingPairing = {
  context: WrappingContext;
  custody?: Awaited<ReturnType<VaultSession['device']>>;
  proof: DeviceProof;
  fingerprint: string;
  token: string;
  reviewLink?: string;
};

type WordRecoveryOptions = {
  ownerId: string;
  usePin: boolean;
  supplied?: Uint8Array;
  signal: AbortSignal;
  evaluate?: Parameters<ExamplePairingDraft['openRequest']>[0]['evaluate'];
};

type WordRecoveryStatus = 'recovered' | 'wrong-words' | 'missing' | 'try-later' | 'verify';

type WordRecoveryResult = { target: VaultTarget; path: string; status: WordRecoveryStatus };

@Service({ autoProvided: false })
export class ExampleVaultPairing {
  private readonly auth = inject(AuthHttp);
  private readonly api = inject(DatabaseHttp);
  private readonly database = inject(ClientDatabase);
  private readonly session = inject(Session);
  private readonly vault = inject(VaultSession);
  private readonly document = inject(DOCUMENT);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly realtime = inject(BrowserRealtimeSession, { optional: true });
  private readonly workspaces = inject(VaultWorkspaces);

  private readonly lifetime = new AbortController();
  private readonly view = this.document.defaultView!;
  private readonly exchange = new ExamplePairingExchange(
    this.view,
    (proof, abortSignal, message) =>
      this.api.vault(`${this.path()}/devices/pairing/${proof.requestId}/code`, message, abortSignal, undefined, {
        waitIfLimited: true,
      }),
    () => Boolean(this.realtime?.connected()),
    (error) => this.drafts.retired(error),
    {
      // The authenticated layout owns this request so retiring an attempt can outlive its view.
      cancelRequest: (proof) =>
        this.api.vault(`${this.path()}/devices/pairing/${proof.requestId}`, undefined, undefined, 'DELETE'),
    },
  );

  readonly pending = signal<PendingPairing | null>(null);

  readonly clearRecoveryInputs = () => {
    this.recoveryLock?.removeEventListener('abort', this.clearRecoveryInputs);
    this.recoveryLock = undefined;
    this.recoveryActivity?.stop();
    this.recoveryActivity = undefined;

    if (this.recoveryMode() || this.recoveryInput()) {
      this.pin.set('');
      this.confirmPin.set('');
    }

    this.recoveryMaterial.set(null);
    this.recoveryPassphrase.set('');
  };

  private readonly cleanup = inject(DestroyRef).onDestroy(() => {
    this.lifetime.abort();
    this.clearRecoveryInputs();
    this.exchange.clearRecipient();
    const pending = this.pending();

    if (pending) {
      this.vault.lockContext(pending.context);
    }
  });

  private readonly recoveryMaterial = signal<File | string | null>(null);
  private readonly recoveryDiscoveryFailed = signal(false);
  private readonly use = signal<VaultPasskeyUse | undefined>(undefined);
  private readonly allowPasskeyCreation = signal(false);

  private readonly passkey = new ExamplePairingPasskey(this.view, (prompted) =>
    this.phase.set(prompted ? 'passkey' : null),
  );

  private reviewSignal?: AbortSignal;
  private operation?: AbortController;
  private drafts!: ExamplePairingDraft;
  private enrollment!: ExamplePairingEnrollment;
  private target!: VaultTarget;
  private rpId!: string;
  private backed = false;
  private recoveryLock?: AbortSignal;
  private recoveryActivity?: ReturnType<typeof watchVaultActivity>;

  readonly capabilities = inject(UnlockCapabilities);

  readonly busy = signal(false);
  readonly message = signal('');
  readonly phase = signal<'preparing' | 'passkey' | 'code' | 'delivering' | 'installing' | null>(null);
  readonly existing = signal<WrappingContext | null>(null);
  readonly pinSelected = signal(false);
  readonly recoveryPassphrase = signal('');
  readonly recoveryReauth = signal(false);
  readonly recoveryVerified = signal(false);
  readonly recoveryResults = signal<WordRecoveryResult[]>([]);
  readonly recoveryMode = signal<'words' | 'file' | null>(null);
  readonly ready = signal(false);
  readonly paired = signal(false);
  readonly recoveredFileIdentity = signal<string | undefined>(undefined);
  readonly approverFingerprint = signal('');
  readonly reviewOrigin = signal<PairingOrigin | null>(null);
  readonly reviewProof = signal<DeviceProof | null>(null);
  readonly reviewFailure = signal<'unavailable' | 'ended' | 'expired' | 'denied' | null>(null);
  readonly pin = signal('');
  readonly confirmPin = signal('');

  readonly hasUnfinishedRecovery = computed(
    () => this.recoveryDiscoveryFailed() || this.recoveryResults().some(({ status }) => status !== 'recovered'),
  );
  readonly approverReady = computed(() => {
    const existing = this.existing();

    return existing !== null && this.vault.canResume(existing) && this.vault.openedWithPrimary(existing);
  });
  readonly approval = computed(() => this.exchange.approval());
  readonly code = computed(() => this.exchange.code());

  readonly mayCreatePasskey = this.allowPasskeyCreation.asReadonly();
  readonly vaultUse = this.use.asReadonly();
  readonly recoveryInput = this.recoveryMaterial.asReadonly();
  readonly passkeyAction = this.passkey.action;
  readonly verifyingCode = this.exchange.verifyingCode;
  readonly recipientEnd = this.exchange.recipientEnd;

  async initialize(target: VaultTarget, rpId: string, backed: boolean): Promise<void> {
    this.target = target;
    this.recoveryResults.set([]);
    this.rpId = rpId;
    this.backed = backed;
    this.use.set(undefined);
    this.allowPasskeyCreation.set(false);

    await this.run(async (abortSignal, ownerId) => {
      const reads = new AbortController();
      const readSignal = AbortSignal.any([abortSignal, reads.signal]);
      const [use, { binding, local, registry }] = await Promise.all([
        this.workspaces.passkeyUse(target, readSignal),
        this.readInitialRoster(target, backed, ownerId, readSignal),
      ]).finally(() => reads.abort());

      abortSignal.throwIfAborted();

      if (!use) {
        throw new VaultError('recovery-required');
      }

      requirePasskeyBindingUse(binding, use);

      const enrollment = new ExamplePairingEnrollment({
        api: this.api,
        database: this.database,
        vault: this.vault,
        crypto: this.view.crypto,
        rpId,
        path: this.path(),
        backed,
        target,
        use,
      });

      if (registry) {
        enrollment.checkRoster(registry, ownerId);
      }

      this.use.set(use);
      this.drafts = new ExamplePairingDraft(target, this.view, this.router, this.location, { api: this.api, use });
      this.enrollment = enrollment;

      if (backed) {
        enrollment.preload(ownerId, abortSignal);
      }

      const existing = await (registry ? enrollment.registeredBinding(registry) : local);

      abortSignal.throwIfAborted();
      this.existing.set(existing ?? null);

      if (registry && backed && !existing) {
        await this.restoreRequest(ownerId, registry, abortSignal);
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
      this.api.vault(`${this.path()}/devices/pairing/${requestId}`, undefined, abortSignal, 'GET', {
        waitIfLimited: true,
      }),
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

  verifyRecovery(): Promise<void> {
    return this.run(async (abortSignal) => {
      await this.api.vault('/recovery-authentication', undefined, abortSignal, 'GET', { waitIfLimited: true });

      abortSignal.throwIfAborted();
      this.recoveryVerified.set(true);
    }, true);
  }

  selectRecovery(mode: 'words' | 'file' | null): void {
    this.clearRecoveryInputs();
    this.recoveryMode.set(mode);

    if (mode !== 'words') {
      this.recoveryResults.set([]);
    }

    this.recoveryReauth.set(false);

    if (mode && !this.recoveryVerified()) {
      void this.verifyRecovery();
    }
  }

  setRecoveryWords(value: string): void {
    this.recoveryPassphrase.set(value);
    this.watchRecoveryLock();
  }

  setRecoveryInput(input: File | string | null): void {
    this.recoveryPassphrase.set('');
    this.recoveryMaterial.set(input);

    if (input) {
      this.watchRecoveryLock();
    }
  }

  setRequestPin(value: string, confirm = false): void {
    (confirm ? this.confirmPin : this.pin).set(value);

    if (value && this.recoveryMode()) {
      this.watchRecoveryLock();
    }
  }

  async request(usePin = false): Promise<void> {
    if (this.busy()) {
      return;
    }

    let words: string | undefined;

    if (this.recoveryMode() === 'words') {
      const checked = checkRecoveryWords(this.recoveryPassphrase());

      if (checked.kind === 'count') {
        this.message.set($localize`:@@vaultRecoveryWordsCount:Enter all 12 recovery words.`);

        return;
      }

      if (checked.kind === 'word') {
        this.message.set(
          $localize`:@@vaultRecoveryWordUnknown:Word ${checked.position}:position: isn’t on the recovery word list.`,
        );

        return;
      }

      words = checked.normalized;
    }

    // The submitted request owns its inputs even if the draft is cleared while it waits.
    const file = this.recoveryInput();
    const passphrase = this.recoveryPassphrase();
    const supplied = this.takePin(usePin, true);

    if (usePin && !supplied?.length) {
      this.clearRecoveryInputs();

      return;
    }

    let prepared: PreparedKeyWrap | undefined;

    try {
      await this.run(async (abortSignal, ownerId) => {
        if (this.pending() || this.existing() || !this.vaultUse()) {
          throw new VaultError('unavailable');
        }

        if (words !== undefined) {
          await this.recoverWords(words, { ownerId, usePin, supplied, signal: abortSignal });

          return;
        }

        // File recovery also checks again at submission. The words endpoint performs this check itself.
        if (file) {
          await this.api.vault('/recovery-authentication', undefined, abortSignal, 'GET', { waitIfLimited: true });
        }

        abortSignal.throwIfAborted();

        const request = await this.drafts.openRequest({
          auth: this.auth,
          enrollment: this.enrollment,
          passkey: this.passkey,
          vault: this.vault,
          rpId: this.rpId,
          backed: this.backed,
          ownerId,
          usePin,
          supplied,
          recovery: file,
          passphrase,
          signal: abortSignal,
          preparing: () => this.phase.set('preparing'),
        });

        const { context, custody, proof, fingerprint, authority } = request;

        prepared = request.prepared;

        if (context.method === 'passkey-prf') {
          this.allowPasskeyCreation.set(false);
        }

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

          this.completed(ownerId);

          if (file) {
            this.message.set(
              authority.legacy
                ? $localize`:@@vaultLegacyRecoveryWarning:This older file opens your vault without the six words. Open your vault to replace the backup.`
                : $localize`:@@vaultFileRecoveryComplete:Open your vault to replace this file backup with 12 words.`,
            );

            this.recoveredFileIdentity.set(authority.recipient.deviceId);
          }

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
      }, true);
    } finally {
      this.clearRecoveryInputs();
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
    clearCombinedPrf(this.view);
    this.exchange.endRecipient('cancelled');
  }

  continueWithPasskey(): void {
    this.passkey.continue();
  }

  cancelOperation(): void {
    clearCombinedPrf(this.view);
    this.clearRecoveryInputs();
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
        this.endReview(Date.parse(proof.expiresAt) <= Date.now() ? 'expired' : 'ended');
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

      this.endReview('denied');
    });
  }

  private async readInitialRoster(target: VaultTarget, backed: boolean, ownerId: string, abortSignal: AbortSignal) {
    const binding = await (backed ? this.vault.localLatestBinding(vaultLocalKey(target)) : undefined);
    const local = binding?.ownerId === ownerId && this.vault.canResume(binding) ? binding : undefined;

    abortSignal.throwIfAborted();

    const registry = await (local
      ? undefined
      : ExamplePairingEnrollment.readRoster(this.api, vaultPrivatePath(target), abortSignal));

    return { binding, local, registry };
  }

  private async restoreRequest(ownerId: string, registry: VaultRoster, abortSignal: AbortSignal): Promise<void> {
    const pending = await this.drafts.resume(ownerId, registry.key, abortSignal);

    abortSignal.throwIfAborted();

    if (pending) {
      this.exchange.resume(pending.authenticatedSigner, pending.proof);
      this.pending.set(pending);

      return;
    }

    this.pending.set(null);

    const credentials = await listVaultPasskeyIds(this.auth, abortSignal).catch(() => undefined);

    abortSignal.throwIfAborted();
    this.allowPasskeyCreation.set(credentials?.credentialIds.length === 0);
    this.drafts.prepare(ownerId, registry, credentials?.credentialIds);
  }

  private endReview(reason: 'ended' | 'expired' | 'denied'): void {
    this.reviewProof.set(null);
    this.reviewOrigin.set(null);
    this.reviewFailure.set(reason);
  }

  private async recoverWords(words: string, options: WordRecoveryOptions) {
    const { signal: abortSignal } = options;
    const use = this.vaultUse();

    if (!use) {
      throw new VaultError('recovery-required');
    }

    const previous = new Map(this.recoveryResults().map((result) => [result.path, result]));
    const selectedTarget = { target: this.target, use };
    const targets = new Map([[this.path(), selectedTarget]]);
    let discoveryFailed = false;

    try {
      const available = await this.workspaces.recoveryTargets(abortSignal);

      for (const workspace of available) {
        const path = vaultPrivatePath(workspace.target);

        targets.set(path, workspace);
      }
    } catch {
      discoveryFailed = true;
    }

    // Keep the selected URL's object ID when its scope is also in the directory.
    targets.set(this.path(), selectedTarget);

    abortSignal.throwIfAborted();
    this.recoveryResults.set(
      [...targets].map(([path, { target }]) => previous.get(path) ?? { path, target, status: 'try-later' }),
    );

    const remaining = new Map([...targets].filter(([path]) => previous.get(path)?.status !== 'recovered'));
    const uses = new Set([...remaining.values()].map((workspace) => workspace.use));
    const evaluation = !options.usePin && remaining.size > 1 ? this.recoveryEvaluation(uses, abortSignal) : undefined;

    await this.recoverWordTargets(words, { ...options, evaluate: evaluation?.select }, remaining).finally(() =>
      evaluation?.dispose(),
    );

    this.recoveryDiscoveryFailed.set(discoveryFailed);

    if (discoveryFailed) {
      this.message.set($localize`:@@vaultRecoveryDiscoveryFailed:We couldn’t check all your vaults. Try again.`);
    }
  }

  private async recoverWordTargets(
    words: string,
    options: WordRecoveryOptions,
    targets: ReadonlyMap<string, { target: VaultTarget; use: VaultPasskeyUse }>,
  ) {
    const { signal: abortSignal } = options;
    const update = (path: string, status: WordRecoveryStatus) =>
      this.recoveryResults.update((results) =>
        results.map((result) => (result.path === path ? { ...result, status } : result)),
      );
    let blocked: WordRecoveryStatus | undefined;

    for (const [path, { target, use: workspaceUse }] of targets) {
      if (abortSignal.aborted) {
        return;
      }

      const selected = path === this.path();
      const enrollment = selected
        ? this.enrollment
        : new ExamplePairingEnrollment({
            api: this.api,
            database: this.database,
            vault: this.vault,
            crypto: this.view.crypto,
            rpId: this.rpId,
            path,
            backed: true,
            target,
            use: workspaceUse,
          });
      const drafts = selected
        ? this.drafts
        : new ExamplePairingDraft(target, this.view, this.router, this.location, {
            api: this.api,
            use: workspaceUse,
          });

      try {
        const status = await this.recoverScope(words, options, drafts, enrollment, blocked);

        update(path, status);
      } catch (error) {
        if (abortSignal.aborted) {
          return;
        }

        blocked = this.recoveryBlock(error) ?? blocked;

        update(path, this.wordRecoveryFailure(error));
      }
    }
  }

  private recoveryEvaluation(uses: ReadonlySet<VaultPasskeyUse>, cancellation: AbortSignal) {
    const view = this.view;
    const lifetime = new AbortController();
    const active = AbortSignal.any([cancellation, lifetime.signal]);
    const gesture = this.passkey.gesture('continue');
    const prompt = async () => {
      const {
        credentialIds: [credentialId],
      } = await listVaultPasskeyIds(this.auth, active);

      if (!credentialId) {
        throw new VaultError('passkey-required');
      }

      const evaluation = await evaluateVaultPasskey(
        view,
        credentialId,
        uses.size === 2 ? ['personal', 'household'] : [uses.values().next().value!],
        active,
        gesture,
      );

      active.addEventListener('abort', evaluation.discard, { once: true });

      return { credentialId, evaluation };
    };
    let pending: ReturnType<typeof prompt> | undefined;
    const dispose = () => {
      lifetime.abort();
      view.removeEventListener('pagehide', dispose);
    };

    view.addEventListener('pagehide', dispose, { once: true });

    return {
      select: async (context: Omit<WrappingContext, 'methodId'>, retained?: WrappingContext) => {
        const { credentialId, evaluation } = await (pending ??= prompt());
        const binding = retained?.methodId === credentialId ? retained : { ...context, methodId: credentialId };

        active.throwIfAborted();

        return { binding, unlock: evaluatedVaultUnlock(binding, evaluation, active) };
      },
      dispose,
    };
  }

  private recoveryBlock(error: unknown): WordRecoveryStatus | undefined {
    if (this.requiresRecoveryAuthentication(error)) {
      return 'verify';
    }

    if (error instanceof RecoveryCopiesRateLimited) {
      this.message.set($localize`:@@vaultRecoveryCopiesRateLimited:Wait ten minutes before trying again.`);

      return 'try-later';
    }

    if (error instanceof HttpErrorResponse && error.error?.error === 'scope_access_denied') {
      this.message.set(vaultReload());
    }

    if (
      error instanceof VaultError &&
      ['pin-retry', 'unsupported-prf', 'passkey-required', 'cancelled'].includes(error.code)
    ) {
      this.showFailure(error, true);
    }

    return undefined;
  }

  private async recoverScope(
    words: string,
    options: WordRecoveryOptions,
    drafts: ExamplePairingDraft,
    enrollment: ExamplePairingEnrollment,
    blocked: WordRecoveryStatus | undefined,
  ): Promise<WordRecoveryStatus> {
    const { ownerId, signal: abortSignal } = options;
    const recover = async () => {
      const registry = await enrollment.roster(ownerId, abortSignal);
      const installed = await enrollment.registeredBinding(registry);

      if (installed) {
        return 'recovered';
      }

      if (registry.devices.every((device) => device.ownerId !== ownerId || !device.recoveryCopyAvailable)) {
        return 'missing';
      }

      if (blocked) {
        return blocked;
      }

      await this.installWords(words, options, drafts, enrollment);

      return 'recovered';
    };
    const locks = this.view.navigator?.locks;

    return locks ? locks.request(drafts.draftKey(ownerId), { signal: abortSignal }, recover) : recover();
  }

  private wordRecoveryFailure(error: unknown): WordRecoveryStatus {
    if (error instanceof RecoveryWordsRejected) {
      return 'wrong-words';
    }

    if (
      error instanceof RecoveryCopiesMissing ||
      (error instanceof HttpErrorResponse && error.error?.error === 'key_scope_uninitialized')
    ) {
      return 'missing';
    }

    return this.requiresRecoveryAuthentication(error) ? 'verify' : 'try-later';
  }

  private async installWords(
    words: string,
    options: WordRecoveryOptions,
    drafts: ExamplePairingDraft,
    enrollment: ExamplePairingEnrollment,
  ) {
    const { signal: abortSignal } = options;
    const request = await drafts.openRequest({
      ...options,
      auth: this.auth,
      enrollment,
      passkey: this.passkey,
      vault: this.vault,
      rpId: this.rpId,
      backed: this.backed,
      recovery: null,
      words,
      preparing: () => this.phase.set('preparing'),
    });
    const { context, custody, proof, authority, prepared } = request;

    try {
      if (!authority) {
        throw new RecoveryWordsRejected();
      }

      drafts.save(context, { proof, recovering: true });

      const installed = await enrollment.recover(authority, proof, request.registry, {
        context,
        enrolled: request.enrolled,
        signal: abortSignal,
        reset: () => drafts.save(context),
        pin: options.supplied,
        prepared,
        custodyReady: custody.ready,
        prf: this.passkeyFor(context, abortSignal, true),
      });

      if (!installed) {
        throw new VaultError('unavailable');
      }

      drafts.clearRecovery(context, proof);
    } finally {
      prepared?.discard();
    }
  }

  private watchRecoveryLock(): void {
    this.recoveryActivity ??= watchVaultActivity(this.document, this.clearRecoveryInputs);
    this.recoveryLock?.removeEventListener('abort', this.clearRecoveryInputs);
    this.recoveryLock = this.vault.cancellation();
    this.recoveryLock.addEventListener('abort', this.clearRecoveryInputs, { once: true });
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
      );
    } finally {
      pin?.fill(0);
    }
  }

  private passkeyFor(binding: WrappingContext, abortSignal: AbortSignal, requireClick: boolean) {
    return binding.method === 'passkey-prf'
      ? this.passkey.unlock(this.rpId, abortSignal, 'finish', {
          requireClick,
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
    const session = this.session.cancellation();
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
          ? this.passkey.unlock(this.rpId, abortSignal, 'approve')
          : undefined,
      delivering: verifying ? () => this.phase.set('delivering') : undefined,
      takePin: () => this.takePin(existing.method === 'pin-argon2id'),
    });

    if (result === 'mismatch') {
      this.fingerprintMismatch();
    } else if (result === 'approved') {
      // The approval advanced the roster epoch. A warm return needs the newly verified roster.
      forgetPersonalMembership(session, existing);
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
    this.clearRecoveryInputs();
    this.paired.set(true);
    this.message.set($localize`:@@vaultDevicesPaired:Device linked. You can unlock your vault here.`);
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
      if (!abortSignal.aborted) {
        this.showFailure(error, requesting);
      }
    } finally {
      this.operation = undefined;
      this.phase.set(null);
      this.busy.set(false);
    }
  }

  private requiresRecoveryAuthentication(error: unknown): boolean {
    return (
      Boolean(this.recoveryMode() ?? this.recoveryInput()) &&
      error instanceof HttpErrorResponse &&
      error.error?.error === 'reauthentication_required'
    );
  }

  private showFailure(error: unknown, requesting: boolean): void {
    if (requesting && this.requiresRecoveryAuthentication(error)) {
      this.recoveryVerified.set(false);
      this.recoveryReauth.set(true);

      return;
    }

    if (error instanceof RecoveryCopiesRateLimited) {
      this.message.set($localize`:@@vaultRecoveryCopiesRateLimited:Wait ten minutes before trying again.`);

      return;
    }

    if (error instanceof RecoveryWordsRejected) {
      this.message.set(
        $localize`:@@vaultRecoveryWordsRetry:We couldn’t use those words. Check the order and spelling, then try again.`,
      );

      return;
    }

    if (error instanceof UnsupportedRecoveryFile) {
      const messages = {
        visomi: $localize`:@@vaultRecoveryUnsupportedVisomi:This Visomi Vault file is too old. Link from a device that can open this vault and save a new backup there.`,
        v2: $localize`:@@vaultRecoveryUnsupportedV2:This TXT file is version 2. Find a newer backup or link from a device that can open this vault.`,
        json: $localize`:@@vaultRecoveryUnsupportedJson:This older JSON file can’t open this vault. Find your Nive recovery TXT file or link a device.`,
      };

      this.message.set(messages[error.format]);

      return;
    }

    const code = error instanceof VaultError ? error.code : 'unavailable';

    if (requesting && code === 'passkey-required') {
      this.allowPasskeyCreation.set(true);
    }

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
        $localize`:@@vaultRecoveryFileRetry:We couldn’t open the file. Check the file and its six words, then try again.`,
      );

      return;
    }

    this.message.set(vaultMessage(code));
  }

  private readonly watchReview = effect((cleanup) => {
    const proof = this.reviewProof();

    if (!proof || this.busy()) {
      return;
    }

    const controller = new AbortController();
    const abortSignal = AbortSignal.any([controller.signal, this.lifetime.signal]);
    const expire = () => this.endReview('expired');
    const timeout = this.view.setTimeout(expire, Math.max(0, Date.parse(proof.expiresAt) - Date.now()));
    const watch = watchReconciliation(
      this.view,
      async () => {
        try {
          await this.api.vault(`${this.path()}/devices/pairing/${proof.requestId}`, undefined, abortSignal);
        } catch (error) {
          if (!abortSignal.aborted && this.drafts.retired(error)) {
            this.endReview(Date.parse(proof.expiresAt) <= Date.now() ? 'expired' : 'ended');
          }
        }
      },
      () => Boolean(this.realtime?.connected()),
    );

    cleanup(() => {
      controller.abort();
      this.view.clearTimeout(timeout);
      watch.stop();
    });
  });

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
