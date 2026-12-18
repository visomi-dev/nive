import { DOCUMENT } from '@angular/common';
import { Component, afterNextRender, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { webOrigin } from '../../../shared/web-surface';
import { NavigationHeading } from '../../../shared/navigation-heading';
import { Button, Heading, Text, Link, Alert } from '../../../ui';
import { Session } from '../../session/session';
import { AuthHttp } from '../../shared/http';
import { Action } from '../../shared/action';
import { AuthFeedback } from '../../shared/feedback/feedback';
import { AuthNavigation } from '../../shared/navigation';
import { Journey } from '../../shared/journey';
import { GoogleButton } from '../../google/google-button/google-button';
import { GoogleProgress } from '../../google/google-progress/google-progress';
import type { Pending, SessionView } from '../../session/models';
import { Passkeys } from '../passkeys';

@Component({
  selector: 'app-sign-in',
  imports: [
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
  private readonly document = inject(DOCUMENT);

  protected readonly migrationDomain = signal<string | undefined>(undefined);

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

        await this.navigation.complete();
      },
      { name: 'passkey' },
    );
  }

  google(result: SessionView | (Pending & { factor: 'email' })): void {
    void this.action.run(() => this.navigation.completeGoogle(result, this.journey), { name: 'provider' });
  }

  private readonly migrationCopy = afterNextRender(() => {
    const auth = webOrigin(this.document, 'auth-origin');

    if (webOrigin(this.document, 'legacy-origin') && auth) {
      this.migrationDomain.set(new URL(auth).hostname.split('.').slice(1).join('.'));
    }
  });
}
