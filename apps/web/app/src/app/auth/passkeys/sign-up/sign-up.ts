import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { BrowserTelemetry, measureFlow } from '../../../observability/browser-telemetry';
import { NavigationHeading } from '../../../shared/navigation-heading';
import { Button, Heading, Text, Link } from '../../../ui';
import { EmailEntry } from '../../shared/email-entry/email-entry';
import { AuthHttp } from '../../shared/http';
import { Action } from '../../shared/action';
import { AuthFeedback } from '../../shared/feedback/feedback';
import { AuthNavigation } from '../../shared/navigation';
import { Journey } from '../../shared/journey';
import { Session } from '../../session/session';
import { GoogleButton } from '../../google/google-button/google-button';
import { GoogleProgress } from '../../google/google-progress/google-progress';
import type { Pending, SessionView } from '../../session/models';
import { Passkeys } from '../passkeys';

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
  ],
  providers: [Action, AuthHttp, Passkeys],
  templateUrl: './sign-up.html',
})
export class SignUp {
  private readonly telemetry = inject(BrowserTelemetry, { optional: true });
  private readonly keys = inject(Passkeys);
  private readonly journey = inject(Journey);

  readonly session = inject(Session);
  readonly navigation = inject(AuthNavigation);
  readonly action = inject(Action);

  readonly createLabel = $localize`:@@authCreatePasskeyAccount:Create account with a passkey`;

  register(email: string): void {
    void this.action.run(
      async () => {
        const result = await measureFlow(this.telemetry, 'signup', () => this.keys.register(email));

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
