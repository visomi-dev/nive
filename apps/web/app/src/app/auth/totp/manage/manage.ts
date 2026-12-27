import { Component, DestroyRef, afterNextRender, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { LoadingSkeleton, Button, Heading, Text, Link, Card, Code } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { ChangeConfirmation } from '@nive/web-angular/auth/shared/change-proof/confirmation';
import {
  ChangeProof,
  changeProofError,
  confirmationExpired,
  type ConfirmedChange,
} from '@nive/web-angular/auth/shared/change-proof/change-proof';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { CodeEntry } from '@nive/web-angular/auth/shared/code-entry/code-entry';
import { Session } from '@nive/web-angular/auth/session/session';
import { Methods } from '@nive/web-angular/auth/session/methods';

import { Totp, type TotpSetup } from '../totp';
import { BackupDisplay } from '../backup-display/backup-display';
import { QrCode } from '../qr-code/qr-code';

@Component({
  selector: 'app-manage-totp',
  imports: [
    LoadingSkeleton,
    NavigationHeading,
    Button,
    Heading,
    Text,
    Link,
    RouterLink,
    AuthFeedback,
    CodeEntry,
    QrCode,
    BackupDisplay,
    Card,
    Code,
    ChangeConfirmation,
  ],
  providers: [Action, AuthHttp, Totp, Methods, ChangeProof],
  templateUrl: './manage.html',
})
export class ManageTotp {
  private readonly api = inject(Totp);
  private readonly methods = inject(Methods);
  private readonly destroyRef = inject(DestroyRef);

  readonly setup = signal<TotpSetup | null>(null);
  readonly codes = signal<string[]>([]);

  private readonly cleanup = this.destroyRef.onDestroy(() => {
    this.setup.set(null);
    this.codes.set([]);
  });

  protected readonly proof = inject(ChangeProof);

  protected readonly focusStep = signal(false);

  readonly enabled = signal(false);
  protected readonly setupLabel = computed(() =>
    this.enabled()
      ? $localize`:@@changeReplaceAuthenticator:Replace authenticator app`
      : $localize`:@@changeSetUpAuthenticator:Set up an authenticator app`,
  );

  readonly session = inject(Session);
  readonly action = inject(Action);

  readonly removing = signal(false);

  start(): void {
    this.action.reset();
    this.proof.begin({ action: 'setup-totp' });
  }

  remove(): void {
    this.action.reset();
    this.removing.set(false);
    this.proof.begin({ action: 'remove-totp' });
  }

  confirmCode(code: string): void {
    const pending = this.setup();

    if (!pending) {
      return;
    }

    void this.action.run(
      async () => {
        try {
          const result = await this.api.confirm(pending.enrollmentId, code);

          this.setup.set(null);
          this.codes.set(result.recoveryCodes);
          this.enabled.set(true);

          if (result.notificationSent === false) {
            this.action.setNotice($localize`:@@authNotificationFailed:Saved, but we couldn't send the notice email.`);
          }
        } catch (error) {
          if (changeProofError(error, 'change_proof_required')) {
            this.setup.set(null);
            this.action.setError(confirmationExpired, true);

            return;
          }

          throw error;
        }
      },
      { name: 'confirmCode' },
    );
  }

  protected confirmed(change: ConfirmedChange): void {
    this.focusStep.set(true);

    if (change.intent.action === 'remove-totp') {
      this.disable(change);

      return;
    }

    this.setupConfirmed(change);
  }

  protected cancelRemoval(trigger: HTMLButtonElement): void {
    this.removing.set(false);
    trigger.focus();
  }

  protected cancelSetup(): void {
    this.setup.set(null);
  }

  protected toggleRemovalConfirmation(): void {
    this.removing.update((value) => !value);
  }

  private setupConfirmed({ proof }: ConfirmedChange): void {
    void this.action.run(
      async () => {
        const setup = await this.api.setup(proof);

        this.setup.set(setup);
      },
      { name: 'start' },
    );
  }

  private disable({ proof }: ConfirmedChange): void {
    void this.action.run(
      async () => {
        const result = await this.api.remove(proof);

        this.enabled.set(false);
        this.removing.set(false);
        this.codes.set([]);

        if (result.notificationSent === false) {
          this.action.setNotice($localize`:@@authNotificationFailed:Saved, but we couldn't send the notice email.`);
        }
      },
      { name: 'remove' },
    );
  }

  private readonly initialize = afterNextRender(
    () =>
      void this.action.run(
        async () => {
          const methods = await this.methods.list();

          this.enabled.set(methods.totp);

          await this.session.loadProviders();
        },
        { name: 'load' },
      ),
  );
}
