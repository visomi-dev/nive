import { NgTemplateOutlet } from '@angular/common';
import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Text, Link, Alert } from '@nive/web-angular/ui';
import { Session } from '@nive/web-angular/auth/session/session';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import type { Pending, SessionView } from '@nive/web-angular/auth/session/models';
import { Passkeys } from '@nive/web-angular/auth/passkeys/passkeys';
import { GoogleProgress } from '@nive/web-angular/auth/google/google-progress/google-progress';
import { GoogleButton } from '@nive/web-angular/auth/google/google-button/google-button';

@Component({
  selector: 'app-sign-in',
  imports: [
    NgTemplateOutlet,
    NavigationHeading,
    Button,
    Heading,
    Text,
    Link,
    Alert,
    RouterLink,
    AuthFeedback,
    GoogleButton,
    GoogleProgress,
  ],
  providers: [Action, AuthHttp, Passkeys],
  templateUrl: './sign-in.html',
})
export class SignIn {
  private readonly keys = inject(Passkeys);
  private readonly journey = inject(Journey);

  readonly session = inject(Session);
  readonly navigation = inject(AuthNavigation);
  readonly action = inject(Action);

  retry(): void {
    void this.action.run(
      async () => {
        await this.session.load(true);

        await this.session.loadProviders();

        if (this.session.status() === 'ready' && this.session.snapshot().access !== 'anonymous') {
          await this.navigation.complete();
        }
      },
      { name: 'retry' },
    );
  }

  passkey(): void {
    void this.action.run(
      async () => {
        await this.keys.authenticate(false);

        await this.navigation.complete(undefined, undefined, true);
      },
      { name: 'passkey' },
    );
  }

  google(result: SessionView | (Pending & { factor: 'email' })): void {
    void this.action.run(() => this.navigation.completeGoogle(result, this.journey), { name: 'provider' });
  }
}
