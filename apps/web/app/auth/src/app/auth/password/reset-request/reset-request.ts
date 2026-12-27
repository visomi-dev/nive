import { Component, inject } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Heading, Text, Link } from '@nive/web-angular/ui';
import { Session } from '@nive/web-angular/auth/session/session';
import { Methods } from '@nive/web-angular/auth/session/methods';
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
  providers: [Action, AuthHttp, Methods, Passwords],
  templateUrl: './reset-request.html',
})
export class ResetRequest {
  private readonly passwords = inject(Passwords);
  private readonly journey = inject(Journey);
  private readonly session = inject(Session);
  private readonly methods = inject(Methods);
  private readonly router = inject(Router);

  protected readonly navigation = inject(AuthNavigation);

  readonly action = inject(Action);

  request(email: string): void {
    void this.action.run(
      async () => {
        const pending = await this.passwords.reset(email);

        const ownAccount = this.session.full() && this.session.user()?.email?.toLowerCase() === email.toLowerCase();
        let totp = false;

        if (ownAccount) {
          const methods = await this.methods.list();

          totp = methods.totp;
        }

        this.journey.start('reset', totp ? { ...pending, factor: 'totp' } : pending);

        await this.router.navigate(['/auth/reset-password'], {
          queryParams: this.navigation.returnQuery(),
        });
      },
      { name: 'request' },
    );
  }
}
