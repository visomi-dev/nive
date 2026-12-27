import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Heading, Text, Link, Alert, Button } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { CodeEntry } from '@nive/web-angular/auth/shared/code-entry/code-entry';
import { ResendCode } from '@nive/web-angular/auth/shared/resend/resend';
import { Passwords } from '@nive/web-angular/auth/password/passwords';

@Component({
  selector: 'app-password-verify',
  imports: [NavigationHeading, Heading, Text, Link, Alert, Button, RouterLink, AuthFeedback, CodeEntry, ResendCode],
  providers: [Action, AuthHttp, Passwords],
  templateUrl: './verify.html',
})
export class PasswordVerify {
  private readonly journey = inject(Journey);
  private readonly passwords = inject(Passwords);

  readonly navigation = inject(AuthNavigation);
  readonly action = inject(Action);

  readonly backup = signal(false);

  readonly pending = computed(() => {
    const challenge = this.journey.challenge();

    return challenge?.purpose === 'password' ? challenge : null;
  });

  readonly emailHint = $localize`:@@authEmailFactorHint:Enter the code we sent to your email.`;
  readonly totpHint = $localize`:@@authTotpFactorHint:Enter a code from your authenticator app or a backup code.`;
  readonly useAuthenticator = $localize`:@@authUseAuthenticator:Use authenticator app`;
  readonly useBackup = $localize`:@@authUseBackup:Use a backup code`;

  verify(code: string): void {
    const pending = this.journey.challenge();

    if (pending?.purpose !== 'password') {
      return;
    }

    void this.action.run(
      async () => {
        await this.passwords.verify(pending.flowId, {
          kind: this.backup() ? 'recovery_code' : (pending.factor ?? 'email'),
          code,
        });

        try {
          await this.navigation.complete();
        } finally {
          this.journey.clearAfterNavigation();
        }
      },
      { name: 'verify' },
    );
  }

  protected switchVerificationMethod(): void {
    this.backup.update((value) => !value);
  }
}
