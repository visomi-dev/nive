import { Component, afterNextRender, computed, effect, inject, input, output, signal, untracked } from '@angular/core';

import { NavigationHeading } from '../../../shared/navigation-heading';
import { SurfaceLinks } from '../../../shared/surface-links';
import { Button, Heading, Link, Text } from '../../../ui';
import { Action } from '../action';
import { CodeEntry } from '../code-entry/code-entry';
import { AuthFeedback } from '../feedback/feedback';

import {
  ChangeProof,
  changeLabel,
  changeProofError,
  confirmationExpired,
  type ChangeIntent,
  type ChangeProofRef,
  type ConfirmedChange,
  type ProofMethod,
} from './change-proof';

@Component({
  selector: 'app-change-confirmation',
  imports: [NavigationHeading, Button, Heading, Link, Text, CodeEntry, AuthFeedback],
  providers: [Action],
  templateUrl: './confirmation.html',
})
export class ChangeConfirmation {
  private readonly proof = inject(ChangeProof);
  private readonly links = inject(SurfaceLinks);

  private readonly verified = signal<ConfirmedChange | null>(null);

  protected readonly action = inject(Action);

  protected readonly selected = signal<ProofMethod | null>(null);
  protected readonly choosing = signal(false);
  protected readonly returning = signal(false);
  protected readonly codeProof = signal<ChangeProofRef | null>(null);

  protected readonly intent = this.proof.intent;

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Kebab-case template input.
  readonly actionLabel = input('', { alias: 'action-label' });

  protected readonly context = computed(() => {
    const intent = this.intent();

    if (!intent || this.returning()) {
      return '';
    }

    if (intent.action === 'change-email') {
      return $localize`:@@changeEmailContext:Confirm the change to ${intent.target}:email:.`;
    }

    return (
      this.actionLabel() ||
      changeLabel(intent.action, intent.action === 'approve-device' ? intent.target.kind : undefined)
    );
  });

  protected readonly available = signal<Awaited<ReturnType<ChangeProof['methods']>> | null>(null);
  protected readonly recovery = this.links.href('vault', '/passkey/recovery');
  protected readonly confirmLabel = $localize`:@@changeConfirm:Confirm change`;
  protected readonly labels: Record<ProofMethod, string> = {
    passkey: $localize`:@@changeConfirmPasskey:Confirm with a passkey`,
    totp: $localize`:@@changeUseAuthenticator:Use my authenticator app`,
    email: $localize`:@@changeSendCurrentEmail:Send a code to my current email`,
  };

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Kebab-case template input.
  readonly parentBusy = input(false, { alias: 'parent-busy' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Kebab-case template input.
  readonly headingClass = input('', { alias: 'heading-class' });
  readonly actions = input.required<readonly ChangeIntent['action'][]>();
  readonly confirmed = output<ConfirmedChange>();
  readonly restored = output<ChangeIntent>();
  readonly cancelled = output<void>();

  protected pick(method: ProofMethod): void {
    this.selected.set(method);
    this.choosing.set(false);
    this.codeProof.set(null);
    void this.action.run(() => this.start(method), { name: 'start' });
  }

  protected load(intent: ChangeIntent): void {
    void this.action.run(
      async () => {
        const available = await this.proof.methods(intent);

        this.available.set(available);
        const [method] = available.methods;

        if (!method) {
          return;
        }

        this.selected.set(method);

        if (available.methods.length === 1 && method !== 'passkey') {
          await this.start(method);
        }
      },
      { name: 'start', queueBeforeReady: true },
    );
  }

  protected verify(code: string): void {
    const proof = this.codeProof();
    const intent = this.intent();

    if (!proof || !intent) {
      return;
    }

    void this.action.run(
      async () => {
        try {
          await this.proof.verify(proof, { code });

          this.complete(intent, proof);
        } catch (error) {
          if (changeProofError(error, 'change_proof_required')) {
            this.codeProof.set(null);
            this.action.setError(confirmationExpired, true);

            return;
          }

          if (changeProofError(error, 'verification_failed')) {
            this.action.setError($localize`:@@changeCheckCode:Check the code and try again.`, true);

            return;
          }

          throw error;
        }
      },
      { name: 'verify' },
    );
  }

  protected cancel(): void {
    this.proof.cancel(this.verified()?.proof);
    this.verified.set(null);
    this.action.reset();
    this.cancelled.emit();
  }

  private async start(method: ProofMethod): Promise<void> {
    const intent = this.intent();

    if (!intent) {
      return;
    }

    try {
      const proof = await this.proof.start(intent, method);

      if (!proof) {
        return;
      }

      if (method === 'passkey') {
        this.complete(intent, proof);
      } else {
        this.codeProof.set(proof);
      }
    } catch (error) {
      if (changeProofError(error, 'change_proof_required')) {
        this.action.setError(confirmationExpired, true);

        return;
      }

      throw error;
    }
  }

  private complete(intent: ChangeIntent, proof: ChangeProofRef): void {
    this.verified.set({ intent, proof });
  }

  private readonly initialize = afterNextRender(() => {
    const { pending, fragment } = this.proof.restore(this.actions());

    if (!fragment) {
      return;
    }

    if (!pending) {
      this.action.setError(confirmationExpired, true);

      return;
    }

    this.returning.set(true);
    this.proof.begin(pending.intent);

    void this.action.run(
      async () => {
        try {
          if (fragment === 'change-cancelled') {
            await this.proof.cancelPending(pending.proof);

            this.restored.emit(pending.intent);
            this.proof.finish();
            this.cancelled.emit();

            return;
          }

          await this.proof.verify(pending.proof, { completion: fragment });

          this.restored.emit(pending.intent);
          this.complete(pending.intent, pending.proof);
        } catch {
          this.proof.finish();
          this.action.setError(confirmationExpired, true);
        } finally {
          this.returning.set(false);
        }
      },
      { name: 'resume', queueBeforeReady: true },
    );
  });

  private readonly deliver = effect(() => {
    const change = this.verified();

    if (!change || this.parentBusy()) {
      return;
    }

    untracked(() => {
      this.verified.set(null);

      if (!this.intent()) {
        return;
      }

      this.proof.finish();
      this.confirmed.emit(change);
    });
  });

  private readonly refresh = effect(() => {
    const intent = this.intent();

    untracked(() => {
      this.available.set(null);
      this.selected.set(null);
      this.codeProof.set(null);
      this.choosing.set(false);

      if (intent && !this.returning() && !this.verified()) {
        this.load(intent);
      }
    });
  });
}
