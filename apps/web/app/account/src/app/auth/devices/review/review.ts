import { Component, afterNextRender, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { form, FormField, required, pattern, disabled, submit } from '@angular/forms/signals';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Text, Link, Field, PinInput } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { codeLength, codeMessage, requiredMessage, focusInvalid } from '@nive/web-angular/auth/shared/form-errors';
import { Devices, type DeviceReview as Review, type DeviceStatus } from '@nive/web-angular/auth/devices/devices';

function validRequestId(value: string | null): string | null {
  return value && /^[a-f0-9-]{36}$/.test(value) ? value : null;
}

@Component({
  selector: 'app-device-review',
  imports: [NavigationHeading, Button, Heading, Text, Link, Field, PinInput, FormField, RouterLink, AuthFeedback],
  providers: [Action, AuthHttp, Devices],
  templateUrl: './review.html',
})
export class DeviceReview {
  private readonly api = inject(Devices);
  private readonly route = inject(ActivatedRoute);

  private readonly rendered = signal(false);
  private readonly query = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });

  private review: { requestId: string | null; signal: AbortSignal } | undefined;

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

  readonly requestId = computed(() => validRequestId(this.query().get('requestId')));

  readonly codeLength = codeLength;
  readonly codeLabel = $localize`:@@authPairingCode:Pairing code`;

  decide(event: Event, approve: boolean): void {
    event.preventDefault();
    const requestId = this.requestId();
    const review = this.review;

    if (!requestId || review?.requestId !== requestId || review.signal.aborted || this.status() !== 'pending') {
      return;
    }

    const { signal: abortSignal } = review;
    const isCurrent = () => !abortSignal.aborted && this.requestId() === requestId;

    this.attempted.set(true);
    void submit(this.fields, {
      action: async () =>
        this.action.run(
          async () => {
            if (!isCurrent()) {
              return;
            }

            try {
              await this.api.decide(requestId, this.model().code, approve, abortSignal);

              if (isCurrent()) {
                this.status.set(approve ? 'approved' : 'denied');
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

  private loadReview(requestId: string | null, abortSignal: AbortSignal): void {
    this.review = { requestId, signal: abortSignal };
    this.status.set(null);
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

          this.kind.set(review.kind);
          this.status.set(review.status);
        },
        { signal: abortSignal, name: 'load' },
      );
    }
  }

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
