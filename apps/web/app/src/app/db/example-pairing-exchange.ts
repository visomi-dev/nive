import { HttpErrorResponse } from '@angular/common/http';
import { computed, signal } from '@angular/core';
import {
  VaultError,
  deviceProofSchema,
  pairingCodeExchangeSchema,
  type DeviceProof,
  type PairingCodeExchange,
  type PairingCodeMessage,
  type SigningPin,
} from '@visomi-stack/shared-db';
import { WebCryptoDevices, type PreparedKeyWrap } from '@visomi-stack/web-frontend-db';
import { ApproverPairingCode, RecipientPairingCode } from '@visomi-stack/web-frontend-db/pairing';

import { activityFailure, type BrowserTelemetry } from '../observability/browser-telemetry';
import { vaultPhase } from '../observability/vault-activity';

import { watchVaultPairing } from './example-vault-pairing-watch';

import type { BrowserOutcome } from '@visomi-stack/web-shared-observability';

type RecipientEnd = 'unconfirmed' | 'expired' | 'cancelled';

export class PairingCodeReadUnavailable extends Error {
  constructor() {
    super($localize`:@@vaultPairingReadRetry:Couldn’t load the pairing exchange. Enter the code again to retry.`);
  }
}

function requestRejected(error: unknown): boolean {
  return error instanceof HttpErrorResponse && error.status >= 400 && error.status < 500 && error.status !== 408;
}

export class ExamplePairingExchange {
  private readonly attemptedReviews = new Set<string>();
  private readonly buildingReviews = new Set<string>();

  private recipientRequest?: DeviceProof;
  private recipientAttempt?: RecipientPairingCode;
  private recipientPin?: Uint8Array;
  private recipientWrap?: PreparedKeyWrap;
  private recipientCancellation?: AbortController;
  private stopRecipientCancellation?: () => void;
  private wakeRecipient?: () => void;
  private wakeApprover?: () => void;
  private wasCancelled = false;
  private codePhase?: ReturnType<typeof vaultPhase>;

  readonly code = signal('');
  readonly verifyingCode = signal(false);
  readonly approval = signal<'waiting' | 'approved' | RecipientEnd>('waiting');

  readonly recipientEnd = computed(() => {
    const approval = this.approval();

    return approval === 'waiting' || approval === 'approved' ? null : approval;
  });

  authenticatedSigner?: SigningPin;

  constructor(
    private readonly view: Window,
    private readonly send: (proof: DeviceProof, signal: AbortSignal, message?: PairingCodeMessage) => Promise<unknown>,
    private readonly connected: () => boolean,
    private readonly retired: (error: unknown) => boolean,
    private readonly activity: {
      telemetry?: BrowserTelemetry | null;
      end?: (reason: RecipientEnd) => void;
      cancelRequest: (proof: DeviceProof) => Promise<unknown>;
    },
  ) {}

  resume(signer: SigningPin | undefined, proof: DeviceProof): void {
    this.authenticatedSigner = signer;
    this.recipientRequest = proof;

    if (!signer) {
      this.endRecipient(Date.parse(proof.expiresAt) <= Date.now() ? 'expired' : 'unconfirmed');
    }
  }

  attempted(requestId: string): boolean {
    return this.attemptedReviews.has(requestId);
  }

  hasPin(): boolean {
    return Boolean(this.recipientPin);
  }

  takePin(): Uint8Array | undefined {
    const pin = this.recipientPin;

    this.recipientPin = undefined;

    return pin;
  }

  wake(): void {
    this.wakeRecipient?.();
    this.wakeApprover?.();
  }

  watchRecipient<Approval>(
    proof: DeviceProof,
    abortSignal: AbortSignal,
    checkpoint: (signer?: SigningPin) => void,
    readApproval: () => Promise<Approval | false>,
    onApproved: (auto: boolean, approval: Approval) => void,
  ): () => void {
    let retired = false;
    const watch = watchVaultPairing(
      this.view,
      async () => {
        try {
          const expired = Date.parse(proof.expiresAt) <= Date.now();
          const exchange = await (expired ? null : this.readPairingCode(proof, abortSignal));

          abortSignal.throwIfAborted();

          if (exchange === undefined) {
            return;
          }

          if (exchange) {
            retired = false;

            if (Boolean(exchange.r2) !== Boolean(this.authenticatedSigner)) {
              end();
            } else if (exchange.r2) {
              this.finishCode('success');
            } else if (exchange.a1) {
              await this.acceptApprover(proof, exchange.a1, abortSignal, checkpoint);
            }

            return;
          }

          if (!this.authenticatedSigner) {
            end();

            return;
          }

          const approval = await readApproval().catch(() => undefined);

          abortSignal.throwIfAborted();

          if (approval === undefined) {
            return;
          }

          if (approval !== false) {
            const auto = !this.wasCancelled;

            stop();
            this.finishCode('success');
            this.approval.set('approved');
            onApproved(auto, approval);
          } else if (retired || expired) {
            end();
          } else {
            // A concurrent approval may be between challenge consumption and committing its delivery.
            retired = true;
          }
        } catch {
          if (!abortSignal.aborted) {
            end();
          }
        }
      },
      this.connected,
    );

    const stop = () => {
      if (this.wakeRecipient === watch.wake) {
        this.wakeRecipient = undefined;
      }

      watch.stop();
      abortSignal.removeEventListener('abort', stop);
    };
    const end = () => {
      stop();

      if (this.approval() === 'waiting') {
        this.endRecipient(Date.parse(proof.expiresAt) <= Date.now() ? 'expired' : 'unconfirmed');
      }
    };

    this.wakeRecipient = watch.wake;

    if (abortSignal.aborted) {
      stop();
    } else {
      abortSignal.addEventListener('abort', stop, { once: true });
    }

    return stop;
  }

  async startRecipient(
    proof: DeviceProof,
    abortSignal: AbortSignal,
    {
      pin,
      prepared,
      publish,
    }: {
      pin?: Uint8Array;
      prepared?: PreparedKeyWrap;
      publish?: (active: AbortSignal) => Promise<void>;
    } = {},
  ): Promise<void> {
    const cancellation = new AbortController();
    const active = AbortSignal.any([abortSignal, cancellation.signal]);
    const timeout = AbortSignal.timeout(Math.min(300_000, Math.max(0, Date.parse(proof.expiresAt) - Date.now())));
    const cancel = () => {
      this.wasCancelled = true;

      if (this.authenticatedSigner) {
        this.clearRecipient();
      } else {
        this.endRecipient();
      }
    };
    const expire = () => {
      this.discardWrap();

      if (this.authenticatedSigner) {
        this.recipientPin?.fill(0);
        this.recipientPin = undefined;
      } else {
        this.endRecipient('expired');
      }
    };

    this.wasCancelled = false;
    this.recipientRequest = proof;
    this.recipientWrap = prepared;
    this.recipientCancellation = cancellation;
    this.stopRecipientCancellation = () => {
      active.removeEventListener('abort', cancel);
      timeout.removeEventListener('abort', expire);
    };

    active.addEventListener('abort', cancel, { once: true });
    timeout.addEventListener('abort', expire, { once: true });

    this.codePhase = vaultPhase(this.activity.telemetry ?? null, 'code_exchange');

    try {
      await publish?.(active);

      const attempt = await RecipientPairingCode.start(this.view.crypto, active);

      this.recipientAttempt = attempt;

      await this.send(proof, active, { step: 'r1', r1: attempt.r1 });

      active.throwIfAborted();

      this.recipientPin = pin?.slice();
      const code = this.recipientAttempt.code;

      this.code.set(`${code.slice(0, 4)} ${code.slice(4)}`);
    } catch {
      if (this.approval() === 'waiting') {
        this.endRecipient(Date.parse(proof.expiresAt) <= Date.now() ? 'expired' : 'unconfirmed');
      }
    }
  }

  async readReview(
    requestId: string,
    abortSignal: AbortSignal,
    fetchProof: () => Promise<unknown>,
  ): Promise<DeviceProof | 'ended' | 'unavailable' | null> {
    try {
      const raw = await fetchProof();
      const proof = deviceProofSchema.parse(raw);
      const verified = await new WebCryptoDevices(this.view.crypto).verify(proof);

      if (proof.requestId !== requestId || !verified) {
        throw new VaultError('corrupt');
      }

      abortSignal.throwIfAborted();

      return this.attempted(requestId) || Date.parse(proof.expiresAt) <= Date.now() ? 'ended' : proof;
    } catch (error) {
      if (abortSignal.aborted) {
        return null;
      }

      return this.retired(error) ? 'ended' : 'unavailable';
    }
  }

  async review(
    code: string,
    proof: DeviceProof,
    abortSignal: AbortSignal,
    approve: (attempt: ApproverPairingCode, active: AbortSignal) => Promise<void>,
  ): Promise<'ended' | 'cancelled' | 'approved'> {
    const attempt = new ApproverPairingCode(code);
    const clear = () => attempt.clear();
    const deadline = AbortSignal.timeout(Math.min(300_000, Math.max(0, Date.parse(proof.expiresAt) - Date.now())));
    const active = AbortSignal.any([abortSignal, deadline]);

    active.addEventListener('abort', clear, { once: true });

    try {
      await approve(attempt, active);

      return 'approved';
    } catch (error) {
      if (
        error instanceof PairingCodeReadUnavailable ||
        (error instanceof Error && 'code' in error && error.code === 'household_history_limit') ||
        (error instanceof HttpErrorResponse &&
          ['household_history_limit', 'household_history_unshareable'].includes(error.error?.error)) ||
        (error instanceof VaultError && error.code === 'primary-required')
      ) {
        throw error;
      }

      if (
        !active.aborted &&
        !this.attempted(proof.requestId) &&
        error instanceof VaultError &&
        error.code === 'cancelled'
      ) {
        return 'cancelled';
      }

      return 'ended';
    } finally {
      active.removeEventListener('abort', clear);
      clear();
    }
  }

  async authenticateRecipient(
    proof: DeviceProof,
    signer: SigningPin,
    attempt: ApproverPairingCode,
    abortSignal: AbortSignal,
  ): Promise<void> {
    const finish = vaultPhase(this.activity.telemetry ?? null, 'code_exchange');

    try {
      await this.exchangeCode(proof, signer, attempt, abortSignal);

      finish('success');
    } catch (error) {
      finish(activityFailure(error, abortSignal));

      throw error;
    }
  }

  endRecipient(reason: RecipientEnd = 'unconfirmed'): void {
    this.finishCode(reason === 'cancelled' ? 'cancelled' : 'error');
    this.activity.end?.(reason);
    this.authenticatedSigner = undefined;
    this.clearRecipient();
    this.approval.set(reason);
  }

  wrappingCapability(): PreparedKeyWrap | undefined {
    return this.recipientWrap;
  }

  discardWrap(): void {
    this.recipientWrap?.discard();
    this.recipientWrap = undefined;
  }

  clearRecipient(): void {
    this.finishCode('cancelled');
    this.discardWrap();
    const request = this.recipientRequest;

    this.recipientRequest = undefined;
    this.stopRecipientCancellation?.();
    this.stopRecipientCancellation = undefined;
    this.recipientCancellation?.abort();
    this.recipientCancellation = undefined;
    this.recipientAttempt?.clear();
    this.recipientAttempt = undefined;
    this.code.set('');
    this.recipientPin?.fill(0);
    this.recipientPin = undefined;

    if (request && !this.authenticatedSigner) {
      void this.activity.cancelRequest(request).catch(() => undefined);
    }
  }

  private async exchangeCode(
    proof: DeviceProof,
    signer: SigningPin,
    attempt: ApproverPairingCode,
    abortSignal: AbortSignal,
  ): Promise<void> {
    const { requestId } = proof;

    if (this.attemptedReviews.has(requestId)) {
      throw new VaultError('corrupt');
    }

    const exchange = await this.readPairingCode(proof, abortSignal);

    if (exchange === undefined) {
      throw new PairingCodeReadUnavailable();
    }

    if (
      !exchange?.r1 ||
      exchange.a1 ||
      exchange.r2 ||
      this.attempted(requestId) ||
      this.buildingReviews.has(requestId)
    ) {
      throw new VaultError('corrupt');
    }

    abortSignal.throwIfAborted();
    this.buildingReviews.add(requestId);

    const a1 = await attempt
      .start(this.view.crypto, proof, exchange.r1, signer)
      .then((message) => {
        this.attemptedReviews.add(requestId);

        return message;
      })
      .finally(() => this.buildingReviews.delete(requestId));

    abortSignal.throwIfAborted();

    try {
      await this.send(proof, abortSignal, { step: 'a1', a1 });
    } catch (error) {
      if (requestRejected(error)) {
        throw error;
      }
      // Read the relay next. A lost reply can leave A1 committed.
    }

    const r2 = await this.waitForRecipient(proof, abortSignal);

    abortSignal.throwIfAborted();
    attempt.finish(r2);
  }

  private finishCode(outcome: BrowserOutcome): void {
    this.codePhase?.(outcome);
    this.codePhase = undefined;
  }

  private async readRecipientConfirmation(proof: DeviceProof, abortSignal: AbortSignal) {
    const exchange = await this.readPairingCode(proof, abortSignal);

    abortSignal.throwIfAborted();

    if (exchange === null || (exchange && !exchange.a1) || Date.parse(proof.expiresAt) <= Date.now()) {
      throw new VaultError('unavailable');
    }

    return exchange?.r2;
  }

  private waitForRecipient(proof: DeviceProof, abortSignal: AbortSignal): Promise<string> {
    abortSignal.throwIfAborted();

    return new Promise<string>((resolve, reject) => {
      const watch = watchVaultPairing(
        this.view,
        async () => {
          try {
            const r2 = await this.readRecipientConfirmation(proof, abortSignal);

            if (r2) {
              stop();
              resolve(r2);
            }
          } catch {
            stop();
            reject(new VaultError('unavailable'));
          }
        },
        this.connected,
      );
      const stop = () => {
        this.wakeApprover = undefined;
        watch.stop();
        abortSignal.removeEventListener('abort', cancel);
      };
      const cancel = () => {
        stop();
        reject(new VaultError('locked'));
      };

      this.wakeApprover = watch.wake;
      abortSignal.addEventListener('abort', cancel, { once: true });
    });
  }

  private async readPairingCode(proof: DeviceProof, abortSignal: AbortSignal) {
    let raw: unknown;

    try {
      const response = await this.send(proof, abortSignal);

      raw = response;
    } catch (error) {
      abortSignal.throwIfAborted();

      if (this.retired(error)) {
        return null;
      }

      if (requestRejected(error)) {
        throw new VaultError('unavailable');
      }

      return undefined;
    }

    return pairingCodeExchangeSchema.parse(raw);
  }

  private async acceptApprover(
    proof: DeviceProof,
    answer: NonNullable<PairingCodeExchange['a1']>,
    abortSignal: AbortSignal,
    checkpoint: (signer?: SigningPin) => void,
  ): Promise<void> {
    const attempt = this.recipientAttempt;
    const cancellation = this.recipientCancellation;

    if (!attempt || !cancellation) {
      throw new VaultError('corrupt');
    }

    const active = AbortSignal.any([abortSignal, cancellation.signal]);
    const { signer } = answer;

    active.throwIfAborted();

    if (Date.parse(proof.expiresAt) <= Date.now()) {
      throw new VaultError('corrupt');
    }

    this.code.set('');
    this.recipientAttempt = undefined;

    this.verifyingCode.set(true);

    try {
      const r2 = await attempt.finish(proof, answer);

      active.throwIfAborted();

      // Checkpoint the authenticated pin before sending R2. A reload still checks that R2 landed.
      checkpoint(signer);
      this.authenticatedSigner = signer;

      try {
        await this.send(proof, active, { step: 'r2', r2 });

        this.finishCode('success');
      } catch (error) {
        if (requestRejected(error)) {
          checkpoint();

          throw new VaultError('corrupt');
        }
        // A lost reply can leave R2 committed. Check its slot or a completed delivery on the next read.
      }
    } finally {
      this.verifyingCode.set(false);
    }
  }
}
