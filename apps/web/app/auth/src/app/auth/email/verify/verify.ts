import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { Component, DestroyRef, afterNextRender, computed, inject, signal } from '@angular/core';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Text } from '@nive/web-angular/ui';
import { Session } from '@nive/web-angular/auth/session/session';
import { Logout } from '@nive/web-angular/auth/session/logout';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { Action } from '@nive/web-angular/auth/shared/action';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { CodeEntry } from '@nive/web-angular/auth/shared/code-entry/code-entry';
import { EmailEntry } from '@nive/web-angular/auth/shared/email-entry/email-entry';
import { ResendCode } from '@nive/web-angular/auth/shared/resend/resend';
import { Email } from '@nive/web-angular/auth/email/email';

@Component({
  selector: 'app-email-verify',
  imports: [NavigationHeading, WelcomeArt, Button, Heading, Text, AuthFeedback, CodeEntry, EmailEntry, ResendCode],
  providers: [Action, AuthHttp, Email, Logout],
  templateUrl: './verify.html',
})
export class EmailVerify {
  private readonly email = inject(Email);
  private readonly signOut = inject(Logout);
  private readonly destroyRef = inject(DestroyRef);

  private readonly clock = signal(0);

  protected readonly navigation = inject(AuthNavigation);

  readonly session = inject(Session);
  readonly journey = inject(Journey);
  readonly action = inject(Action);

  readonly pending = computed(() => {
    const challenge = this.journey.challenge();

    return challenge?.purpose === 'email' && Date.parse(challenge.expiresAt) > this.clock() ? challenge : null;
  });

  request(address?: string): void {
    void this.action.run(
      async () => {
        const pending = await this.email.request(address);

        this.journey.start('email', pending);

        await this.session.load(true);
      },
      { name: 'request' },
    );
  }

  verify(code: string): void {
    const pending = this.pending();

    if (!pending) {
      return;
    }

    void this.action.run(
      async () => {
        const verified = await this.email.verify(pending.flowId, code);
        const newPersonalAccount = this.journey.verifiedSignupAccount(verified);

        try {
          await this.navigation.complete(undefined, newPersonalAccount);
        } finally {
          this.journey.clearAfterNavigation();
        }
      },
      { name: 'verify' },
    );
  }

  logout(): void {
    void this.signOut.run({ clearFlowState: () => this.journey.clear() });
  }

  private readonly initialize = afterNextRender(() => {
    this.clock.set(Date.now());
    const timer = setInterval(() => this.clock.set(Date.now()), 1000);

    this.destroyRef.onDestroy(() => clearInterval(timer));
  });
}
