import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Alert } from '@nive/web-angular/ui';
import { Session } from '@nive/web-angular/auth/session/session';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import type { Pending, SessionView } from '@nive/web-angular/auth/session/models';
import { GoogleProgress } from '@nive/web-angular/auth/google/google-progress/google-progress';
import { GoogleButton } from '@nive/web-angular/auth/google/google-button/google-button';

@Component({
  selector: 'app-sign-in',
  imports: [
    NavigationHeading,
    Button,
    Heading,
    Alert,
    ActionRow,
    RouterLink,
    AuthFeedback,
    GoogleButton,
    GoogleProgress,
  ],
  providers: [Action, AuthHttp],
  templateUrl: './sign-in.html',
})
export class SignIn {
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

  google(result: SessionView | (Pending & { factor: 'email' })): void {
    void this.action.run(() => this.navigation.completeGoogle(result, this.journey), { name: 'provider' });
  }
}
