import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { DocumentNavigation } from '@nive/web-angular/shared/document-navigation';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Text, Link } from '@nive/web-angular/ui';
import { EmailEntry } from '@nive/web-angular/auth/shared/email-entry/email-entry';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { Session } from '@nive/web-angular/auth/session/session';
import type { Pending, SessionView } from '@nive/web-angular/auth/session/models';
import { Passkeys } from '@nive/web-angular/auth/passkeys/passkeys';
import { GoogleProgress } from '@nive/web-angular/auth/google/google-progress/google-progress';
import { GoogleButton } from '@nive/web-angular/auth/google/google-button/google-button';

@Component({
  selector: 'app-sign-up',
  imports: [
    NavigationHeading,
    Button,
    Heading,
    Text,
    Link,
    RouterLink,
    EmailEntry,
    AuthFeedback,
    GoogleButton,
    GoogleProgress,
    WelcomeArt,
  ],
  providers: [Action, AuthHttp, Passkeys],
  templateUrl: './sign-up.html',
})
export class SignUp {
  private readonly documentNavigation = inject(DocumentNavigation);
  private readonly keys = inject(Passkeys);
  private readonly journey = inject(Journey);

  readonly session = inject(Session);
  readonly navigation = inject(AuthNavigation);
  readonly action = inject(Action);

  readonly createLabel = $localize`:@@shortCreatePasskeyAccount:Create with fingerprint or face`;

  register(email: string): void {
    void this.action.run(
      async () => {
        const result = await this.keys.register(email).catch((error: unknown) => {
          if (error instanceof HttpErrorResponse && error.error?.error === 'combined_signup_required') {
            this.documentNavigation.start(this.navigation.combinedPasskeyLink('sign-up'));

            return null;
          }

          throw error;
        });

        if (!result) {
          return;
        }

        if (result.flowId && result.expiresAt) {
          this.journey.recordSignup(result);
          this.journey.start('email', { flowId: result.flowId, expiresAt: result.expiresAt });
        }

        await this.navigation.complete();
      },
      { name: 'register' },
    );
  }

  google(result: SessionView | (Pending & { factor: 'email' })): void {
    void this.action.run(() => this.navigation.completeGoogle(result, this.journey), { name: 'provider' });
  }
}
