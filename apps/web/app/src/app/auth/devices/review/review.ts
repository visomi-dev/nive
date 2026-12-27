import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, afterNextRender, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { form, FormField, required, pattern, disabled, submit } from '@angular/forms/signals';
import { watchReconciliation } from '@nive/web-angular/shared/realtime/watch-reconciliation';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Alert, Button, Heading, Text, Link, Field, PinInput } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { ChangeConfirmation } from '@nive/web-angular/auth/shared/change-proof/confirmation';
import {
  ChangeProof,
  changeProofError,
  confirmationExpired,
  type ChangeIntent,
  type ChangeProofRef,
  type ConfirmedChange,
} from '@nive/web-angular/auth/shared/change-proof/change-proof';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { codeLength, codeMessage, requiredMessage, focusInvalid } from '@nive/web-angular/auth/shared/form-errors';
import { Devices, type DeviceReview as Review, type DeviceStatus } from '@nive/web-angular/auth/devices/devices';

function validRequestId(value: string | null): string | null {
  return value && /^[a-f0-9-]{36}$/.test(value) ? value : null;
}

@Component({
  selector: 'app-device-review',
  imports: [
    NavigationHeading,
    Alert,
    Button,
    Heading,
    Text,
    Link,
    Field,
    PinInput,
    FormField,
    RouterLink,
    AuthFeedback,
    ChangeConfirmation,
  ],
  providers: [Action, AuthHttp, Devices, ChangeProof],
  templateUrl: './review.html',
})
export class DeviceReview {
  private readonly api = inject(Devices);
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly route = inject(ActivatedRoute);

  private readonly expiresAt = signal<number | null>(null);
  private readonly rendered = signal(false);
  private readonly query = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  private readonly returnedRequest = signal<string | null>(null);

  private review: { requestId: string | null; signal: AbortSignal } | undefined;

  protected readonly links = inject(SurfaceLinks);
  protected readonly proof = inject(ChangeProof);

  protected readonly authorized = signal<ChangeProofRef | null>(null);
  protected readonly denying = signal(false);
  protected readonly focusCode = signal(false);

  readonly action = inject(Action);

  readonly inline = input(false);

  readonly status = signal<DeviceStatus['status'] | null>(null);
  readonly kind = signal<Review['kind'] | null>(null);
  readonly attempted = signal(false);
  readonly model = signal({ code: '' });

  readonly fields = form(
    this.model,
    (path) => {
      required(path.code, { message: requiredMessage });
      pattern(path.code, /^\d{6}$/, { message: codeMessage });
      disabled(path, { when: () => this.action.busy() });
    },
    { name: 'device-pairing' },
  );

  readonly accountApproved = computed(() => {
    const status = this.status();

    return this.kind() === 'local-agent' && (status === 'approved' || status === 'consumed');
  });
  readonly needsNewCode = computed(() => {
    const status = this.status();

    if (this.kind() !== 'local-agent') {
      return false;
    }

    return status === 'denied' || status === 'cancelled' || status === 'expired';
  });
  readonly requestId = computed(() => validRequestId(this.query().get('requestId')) ?? this.returnedRequest());

  readonly codeLength = codeLength;
  readonly codeLabel = $localize`:@@authPairingCode:Pairing code`;

  decide(event: Event, approve: boolean): void {
    event.preventDefault();
    const requestId = this.requestId();
    const review = this.review;
    const proof = this.authorized();

    if (
      (approve && !proof) ||
      !requestId ||
      review?.requestId !== requestId ||
      review.signal.aborted ||
      this.status() !== 'pending'
    ) {
      return;
    }

    const { signal: abortSignal } = review;
    const isCurrent = () => !abortSignal.aborted && this.requestId() === requestId;

    if (this.expired()) {
      this.status.set('expired');

      return;
    }

    this.attempted.set(true);
    void submit(this.fields, {
      action: async () =>
        this.action.run(
          async () => {
            if (!isCurrent()) {
              return;
            }

            try {
              await this.api.decide(requestId, this.model().code, approve, abortSignal, proof ?? undefined);

              if (isCurrent()) {
                this.authorized.set(null);
                this.status.set(approve ? 'approved' : 'denied');
              }
            } catch (error) {
              if (approve && changeProofError(error, 'change_proof_required')) {
                this.authorized.set(null);
                this.action.setError(confirmationExpired, true);

                return;
              }

              if (
                this.kind() !== 'local-agent' ||
                !(error instanceof HttpErrorResponse) ||
                error.error?.error !== 'verification_failed'
              ) {
                throw error;
              }

              const current = await this.api.review(requestId, abortSignal);

              if (isCurrent()) {
                this.status.set(current.status);

                if (current.status === 'pending') {
                  this.action.setError(
                    $localize`:@@agentAccountUnverified:We couldn’t check the code. Check the six digits in your terminal or get a new code.`,
                  );
                }
              }
            } finally {
              if (isCurrent()) {
                this.fields().reset({ code: '' });
                this.attempted.set(false);
              }
            }
          },
          { signal: abortSignal, name: approve ? 'approve' : 'deny' },
        ),
      onInvalid: focusInvalid,
    });
  }

  protected approve(): void {
    const requestId = this.requestId();
    const kind = this.kind();

    if (!(requestId && kind && this.status() === 'pending' && !this.expired())) {
      return;
    }

    this.action.reset();
    this.proof.begin({ action: 'approve-device', target: { requestId, kind } });
  }

  protected restore(intent: ChangeIntent): void {
    if (!(intent.action === 'approve-device')) {
      return;
    }

    this.returnedRequest.set(intent.target.requestId);
    this.focusCode.set(true);
  }

  protected confirmed({ intent, proof }: ConfirmedChange): void {
    if (!(intent.action === 'approve-device' && intent.target.requestId === this.requestId())) {
      return;
    }

    this.fields().reset({ code: '' });
    this.authorized.set(proof);
    this.focusCode.set(true);
  }

  private loadReview(requestId: string | null, abortSignal: AbortSignal): void {
    if (this.review?.requestId && this.review.requestId !== requestId) {
      this.proof.cancel(this.authorized() ?? undefined);
      this.authorized.set(null);
      this.denying.set(false);
    }

    this.review = { requestId, signal: abortSignal };
    this.status.set(null);
    this.expiresAt.set(null);
    this.kind.set(null);
    this.fields().reset({ code: '' });
    this.attempted.set(false);
    this.action.reset();

    if (requestId) {
      void this.action.run(
        async () => {
          const review = await this.api.review(requestId, abortSignal);
          const current = this.requestId() === requestId;

          if (abortSignal.aborted || !current) {
            return;
          }

          if (this.inline() && review.kind !== 'local-agent') {
            throw new Error('invalid_agent_review');
          }

          this.expiresAt.set(Date.parse(review.expiresAt));
          this.kind.set(review.kind);
          this.status.set(review.status);
        },
        { signal: abortSignal, name: 'load' },
      );
    }
  }

  private expired(): boolean {
    return (this.expiresAt() ?? Infinity) <= Date.now();
  }

  private readonly watchReview = effect((cleanup) => {
    const requestId = this.requestId();
    const expires = this.expiresAt();
    const view = this.view;
    const review = this.review;

    if (!view || !requestId || !review || expires === null || this.status() !== 'pending') {
      return;
    }

    const elapsed = () => {
      if (!(this.expired() && !this.action.busy())) {
        return;
      }

      this.action.reset();
      this.fields().reset({ code: '' });
      this.status.set('expired');
    };
    const timeout = view.setTimeout(elapsed, Math.min(2_147_483_647, Math.max(0, expires - Date.now())));
    const watch = watchReconciliation(
      view,
      async () => {
        elapsed();

        if (this.status() !== 'pending' || this.action.busy()) {
          return;
        }

        const result = await this.api.review(requestId, review.signal).catch(() => null);

        if (!(result && !review.signal.aborted && !this.action.busy() && this.status() === 'pending')) {
          return;
        }

        if (result.status !== 'pending') {
          this.action.reset();
          this.fields().reset({ code: '' });
        }

        this.status.set(result.status);
      },
      () => false,
    );

    cleanup(() => {
      view.clearTimeout(timeout);
      watch.stop();
    });
  });

  private readonly syncReview = effect((onCleanup) => {
    if (!this.rendered()) {
      return;
    }

    const requestId = this.requestId();
    const controller = new AbortController();

    onCleanup(() => controller.abort());
    untracked(() => this.loadReview(requestId, controller.signal));
  });

  private readonly initialize = afterNextRender(() => this.rendered.set(true));
}
