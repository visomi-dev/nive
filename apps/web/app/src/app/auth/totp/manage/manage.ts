import { Component, DestroyRef, afterNextRender, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { LoadingSkeleton, Button, Heading, Text, Link, Card, Code } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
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
  ],
  providers: [Action, AuthHttp, Totp, Methods],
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

  readonly session = inject(Session);
  readonly action = inject(Action);

  readonly enabled = signal(false);
  readonly removing = signal(false);

  start(): void {
    void this.action.run(
      async () => {
        const setup = await this.api.setup();

        this.setup.set(setup);
      },
      { name: 'start' },
    );
  }

  confirmCode(code: string): void {
    const pending = this.setup();

    if (!pending) {
      return;
    }

    void this.action.run(
      async () => {
        const result = await this.api.confirm(pending.enrollmentId, code);

        this.setup.set(null);
        this.codes.set(result.recoveryCodes);
        this.enabled.set(true);

        if (result.notificationSent === false) {
          this.action.setNotice($localize`:@@authNotificationFailed:Saved, but we couldn't send the notice email.`);
        }
      },
      { name: 'confirmCode' },
    );
  }

  remove(): void {
    void this.action.run(
      async () => {
        const result = await this.api.remove();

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
