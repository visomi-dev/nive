import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, afterNextRender, inject, signal } from '@angular/core';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { takeChangeFragment } from '@nive/web-angular/auth/shared/change-proof/fragment';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { DocumentNavigation } from '@nive/web-angular/shared/document-navigation';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { Alert, Button, Heading, Text } from '@nive/web-angular/ui';

import { canAutomaticallyAskForPasskey } from '../../shared/passkey/passkey-entry-policy';

import { GooglePasskey } from './google-passkey';

@Component({
  selector: 'app-google-confirm-passkey',
  imports: [Alert, AuthShell, AuthFeedback, Button, Heading, NavigationHeading, Text],
  providers: [Action, AuthHttp, GooglePasskey],
  templateUrl: './google-confirm.html',
})
export class GoogleConfirmPasskey {
  private readonly document = inject(DOCUMENT);
  private readonly passkey = inject(GooglePasskey);
  private readonly navigation = inject(DocumentNavigation);
  private readonly links = inject(SurfaceLinks);

  private readonly view = this.document.defaultView;

  private reference: { launchRef: string } | { operationId: string } | undefined;

  protected readonly action = inject(Action);

  protected readonly expired = signal(false);
  protected readonly available = signal(false);

  protected confirm(automatic = false): void {
    const view = this.view;
    const reference = this.reference;

    if (!view || !reference || this.expired() || (!automatic && this.action.busy())) {
      return;
    }

    void this.action.run(
      async () => {
        try {
          const options = await this.passkey.options(reference);

          this.reference = { operationId: options.operationId };

          const { completion } = await this.passkey.assert(options);

          this.returnToAuth(completion);
        } catch (error) {
          if (error instanceof HttpErrorResponse && error.error?.error === 'google_confirmation_expired') {
            this.expired.set(true);
          } else if (!(
            automatic &&
            error instanceof DOMException &&
            ['NotAllowedError', 'SecurityError'].includes(error.name)
          )) {
            this.action.setError(
              $localize`:@@changePasskeyFailed:We couldn’t confirm with your passkey. Try again.`,
              true,
            );
          }
        }
      },
      { name: 'confirm', queueBeforeReady: automatic },
    );
  }

  protected returnToAuth(fragment = 'google-cancelled'): void {
    this.navigation.start(this.links.href('auth', `/auth/google/confirm#${fragment}`), { replace: true });
  }

  private readonly initialize = afterNextRender(() => {
    const view = this.view;

    if (!view) {
      return;
    }

    const launchRef = takeChangeFragment(view);

    if (!launchRef) {
      this.expired.set(true);

      return;
    }

    this.reference = { launchRef };
    this.available.set(true);

    if (
      canAutomaticallyAskForPasskey({
        visible: this.document.visibilityState === 'visible',
        online: view.navigator.onLine,
        attempt: 'none',
      })
    ) {
      this.confirm(true);
    }
  });
}
