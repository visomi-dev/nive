import { Component, inject } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Heading, Text, Link } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { EmailEntry } from '@nive/web-angular/auth/shared/email-entry/email-entry';
import { Passwords } from '@nive/web-angular/auth/password/passwords';

@Component({
  selector: 'app-reset-request',
  imports: [NavigationHeading, Heading, Text, Link, RouterLink, AuthFeedback, EmailEntry],
  providers: [Action, AuthHttp, Passwords],
  templateUrl: './reset-request.html',
})
export class ResetRequest {
  private readonly passwords = inject(Passwords);
  private readonly journey = inject(Journey);
  private readonly router = inject(Router);

  protected readonly navigation = inject(AuthNavigation);

  readonly action = inject(Action);

  request(email: string): void {
    void this.action.run(
      async () => {
        const pending = await this.passwords.reset(email);

        this.journey.start('reset', pending);

        await this.router.navigate(['/auth/reset-password'], {
          queryParams: this.navigation.passkeyEntry ? this.navigation.returnQuery() : undefined,
        });
      },
      { name: 'request' },
    );
  }
}
