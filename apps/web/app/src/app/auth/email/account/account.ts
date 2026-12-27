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
import { Email } from '@nive/web-angular/auth/email/email';

@Component({
  selector: 'app-account',
  imports: [NavigationHeading, Button, Heading, Text, Link, RouterLink, AuthFeedback, EmailEntry, CodeEntry],
  providers: [Action, AuthHttp, Email],
  templateUrl: './account.html',
})
export class Account {
  private readonly email = inject(Email);

  protected readonly links = inject(SurfaceLinks);

  readonly session = inject(Session);
  readonly action = inject(Action);

  readonly pending = signal<Pending | null>(null);

  readonly changeLabel = $localize`:@@authChangeEmail:Change email`;

  change(email: string): void {
    void this.action.run(
      async () => {
        const pending = await this.email.change(email);

        this.pending.set(pending);
      },
      { name: 'change' },
    );
  }

  resend(): void {
    const pending = this.pending();

    if (pending) {
      void this.action.run(
        async () => {
          const next = await this.email.resend(pending.flowId);

          this.pending.set(next);
          this.action.setNotice($localize`:@@authCodeSent:Check your email for a new code.`);
        },
        { name: 'resend' },
      );
    }
  }

  verify(code: string): void {
    const pending = this.pending();

    if (!pending) {
      return;
    }

    void this.action.run(
      async () => {
        const result = await this.email.completeChange(pending.flowId, code);

        this.pending.set(null);
        this.action.setNotice(
          result.notificationSent === false
            ? $localize`:@@authNotificationFailed:Saved, but we couldn't send the notice email.`
            : $localize`:@@authEmailChanged:Email updated.`,
        );
      },
      { name: 'verify' },
    );
  }

  protected cancelEmailChange(): void {
    this.pending.set(null);
  }
}
