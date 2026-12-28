import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Text, Link, LinkButton } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { Session } from '@nive/web-angular/auth/session/session';
import type { Pending, SessionView } from '@nive/web-angular/auth/session/models';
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
    LinkButton,
    RouterLink,
    AuthFeedback,
    GoogleButton,
    GoogleProgress,
  ],
  providers: [Action, AuthHttp],
  templateUrl: './sign-up.html',
})
export class SignUp {
  private readonly journey = inject(Journey);

  readonly session = inject(Session);
  readonly navigation = inject(AuthNavigation);
  readonly action = inject(Action);

  google(result: SessionView | (Pending & { factor: 'email' })): void {
    void this.action.run(() => this.navigation.completeGoogle(result, this.journey), { name: 'provider' });
  }
}
