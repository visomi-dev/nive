import { Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Text, Link } from '@nive/web-angular/ui';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { Session } from '@nive/web-angular/auth/session/session';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { EmailEntry } from '@nive/web-angular/auth/shared/email-entry/email-entry';
import { CodeEntry } from '@nive/web-angular/auth/shared/code-entry/code-entry';
import type { Pending } from '@nive/web-angular/auth/session/models';
import { ChangeConfirmation } from '@nive/web-angular/auth/shared/change-proof/confirmation';
import {
  ChangeProof,
  changeProofError,
  confirmationExpired,
  type ChangeIntent,
  type ConfirmedChange,
} from '@nive/web-angular/auth/shared/change-proof/change-proof';
import { Email } from '@nive/web-angular/auth/email/email';

@Component({
  selector: 'app-account',
  imports: [
    NavigationHeading,
    Button,
    Heading,
    Text,
    Link,
    RouterLink,
    AuthFeedback,
    EmailEntry,
    CodeEntry,
    ChangeConfirmation,
  ],
  providers: [Action, AuthHttp, Email, ChangeProof],
  templateUrl: './account.html',
})
export class Account {
  private readonly email = inject(Email);

  protected readonly links = inject(SurfaceLinks);
  protected readonly proof = inject(ChangeProof);

  protected readonly draft = signal('');
  protected readonly focusStep = signal(false);

  readonly session = inject(Session);
  readonly action = inject(Action);

  readonly pending = signal<Pending | null>(null);

  readonly changeLabel = $localize`:@@authChangeEmail:Change email`;

  change(email: string): void {
    this.action.reset();
    this.draft.set(email);
    this.proof.begin({ action: 'change-email', target: email });
  }

  resend(): void {
    const pending = this.pending();

    if (pending && !this.expired(pending)) {
      void this.action.run(
        async () => {
          try {
            const next = await this.email.resend(pending.flowId);

            this.pending.set(next);
            this.action.setNotice($localize`:@@authCodeSent:Check your email for a new code.`);
          } catch (error) {
            if (changeProofError(error, 'mail_unavailable', 'change_proof_required') || this.expired(pending)) {
              this.pending.set(null);
              this.action.setError(confirmationExpired, true);

              return;
            }

            throw error;
          }
        },
        { name: 'resend' },
      );
    }
  }

  verify(code: string): void {
    const pending = this.pending();

    if (!pending || this.expired(pending)) {
      return;
    }

    void this.action.run(
      async () => {
        try {
          const result = await this.email.completeChange(pending.flowId, code);

          this.draft.set('');
          this.pending.set(null);
          this.action.setNotice(
            result.notificationSent === false
              ? $localize`:@@authNotificationFailed:Saved, but we couldn't send the notice email.`
              : $localize`:@@authEmailChanged:Email updated.`,
          );
        } catch (error) {
          if (changeProofError(error, 'change_proof_required') || this.expired(pending)) {
            this.pending.set(null);
            this.action.setError(confirmationExpired, true);

            return;
          }

          throw error;
        }
      },
      { name: 'verify' },
    );
  }

  protected restore(intent: ChangeIntent): void {
    if (!(intent.action === 'change-email')) {
      return;
    }

    this.draft.set(intent.target);
    this.focusStep.set(true);
  }

  protected confirmed({ intent, proof }: ConfirmedChange): void {
    if (intent.action !== 'change-email') {
      return;
    }

    const email = intent.target;

    this.restore(intent);

    void this.action.run(
      async () => {
        try {
          const pending = await this.email.change(email, proof);

          this.pending.set(pending);
        } catch (error) {
          if (changeProofError(error, 'mail_unavailable', 'change_proof_required')) {
            this.action.setError(
              changeProofError(error, 'mail_unavailable')
                ? $localize`:@@changeNewEmailDelivery:We couldn’t send the code. Confirm again to retry.`
                : confirmationExpired,
              true,
            );

            return;
          }

          throw error;
        }
      },
      { name: 'change' },
    );
  }

  protected cancelEmailChange(): void {
    this.pending.set(null);
  }

  private expired(pending: Pending): boolean {
    if (Date.parse(pending.expiresAt) > Date.now()) {
      return false;
    }

    this.pending.set(null);
    this.action.setError(confirmationExpired, true);

    return true;
  }
}
