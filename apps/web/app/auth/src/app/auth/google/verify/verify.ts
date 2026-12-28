import { Component, afterNextRender, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Heading, Text, LinkButton, Alert } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { CodeEntry } from '@nive/web-angular/auth/shared/code-entry/code-entry';
import { ResendCode } from '@nive/web-angular/auth/shared/resend/resend';
import { Google } from '@nive/web-angular/auth/google/google';

@Component({
  selector: 'app-google-verify',
  imports: [NavigationHeading, Heading, Text, LinkButton, Alert, RouterLink, AuthFeedback, CodeEntry, ResendCode],
  providers: [Action, AuthHttp, Google],
  templateUrl: './verify.html',
})
export class GoogleVerify {
  private readonly google = inject(Google);
  private readonly navigation = inject(AuthNavigation);

  readonly journey = inject(Journey);
  readonly action = inject(Action);

  verify(code: string): void {
    const pending = this.journey.challenge();

    if (pending?.purpose !== 'google') {
      return;
    }

    void this.action.run(
      async () => {
        const result = await this.google.verify(pending.flowId, code);

        if (!('access' in result)) {
          await this.navigation.completeGoogle(result, this.journey);

          return;
        }

        try {
          await this.navigation.complete();
        } finally {
          this.journey.clearAfterNavigation();
        }
      },
      { name: 'verify' },
    );
  }

  private readonly restore = afterNextRender(() => {
    if (!this.journey.challenge()) {
      void this.action.run(
        async () => {
          const { pending } = await this.google.pending();

          if (pending?.factor === 'email') {
            this.journey.start('google', pending);
          }
        },
        { name: 'load', queueBeforeReady: true },
      );
    }
  });
}
