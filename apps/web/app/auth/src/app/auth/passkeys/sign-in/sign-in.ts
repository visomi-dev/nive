import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { Component, inject } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Alert } from '@nive/web-angular/ui';
import { Session } from '@nive/web-angular/auth/session/session';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { GoogleButton } from '@nive/web-angular/auth/google/google-button/google-button';

@Component({
  selector: 'app-sign-in',
  imports: [NavigationHeading, Button, Heading, Alert, ActionRow, RouterLink, AuthFeedback, GoogleButton],
  providers: [Action, AuthHttp],
  templateUrl: './sign-in.html',
})
export class SignIn {
  protected readonly googleFailed = inject(ActivatedRoute).snapshot.queryParamMap.get('google') === 'failed';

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
}
