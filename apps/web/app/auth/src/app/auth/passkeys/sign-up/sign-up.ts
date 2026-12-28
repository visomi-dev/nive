import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { Component, inject } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Session } from '@nive/web-angular/auth/session/session';
import { GoogleButton } from '@nive/web-angular/auth/google/google-button/google-button';

@Component({
  selector: 'app-sign-up',
  imports: [NavigationHeading, Button, Heading, ActionRow, RouterLink, AuthFeedback, GoogleButton],
  providers: [Action, AuthHttp],
  templateUrl: './sign-up.html',
})
export class SignUp {
  protected readonly googleFailed = inject(ActivatedRoute).snapshot.queryParamMap.get('google') === 'failed';

  readonly session = inject(Session);
  readonly navigation = inject(AuthNavigation);
  readonly action = inject(Action);
}
