import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, afterNextRender, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Google, type GooglePasskeyLaunch } from '@nive/web-angular/auth/google/google';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Alert, Button, Heading, Text } from '@nive/web-angular/ui';

import { canAutomaticallyAskForPasskey } from '../../shared/passkey/passkey-entry-policy';

import { GooglePasskey } from './google-passkey';

@Component({
  selector: 'app-google-confirm-passkey',
  imports: [Alert, AuthShell, AuthFeedback, Button, Heading, NavigationHeading, Text],
  providers: [Action, AuthHttp, Google, GooglePasskey],
  templateUrl: './google-confirm.html',
})
export class GoogleConfirmPasskey {
  private readonly document = inject(DOCUMENT);
  private readonly google = inject(Google);
  private readonly passkey = inject(GooglePasskey);
  private readonly router = inject(Router);

  private readonly launch = this.router.currentNavigation()?.extras.info as GooglePasskeyLaunch | undefined;
  private readonly view = this.document.defaultView;

  private reference: { launchRef: string } | { operationId: string } | undefined;

  protected readonly action = inject(Action);

  protected readonly expired = signal(false);
  protected readonly available = signal(false);

  protected confirm(automatic = false): void {
    const view = this.view;
    const reference = this.reference;
    const launch = this.launch;

    if (!view || !reference || !launch || this.expired() || (!automatic && this.action.busy())) {
      return;
    }

    void this.action.run(
      async () => {
        try {
          const options = await this.passkey.options(reference);

          this.reference = { operationId: options.operationId };

          const { completion } = await this.passkey.assert(options);

          await this.google.completeAccountPasskey(launch.flowId, launch.verifier, completion);

          await this.router.navigateByUrl(launch.returnTo ?? '/home', { replaceUrl: true });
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

  protected cancel(): void {
    void this.action.run(
      async () => {
        let flowId = this.launch?.flowId;

        if (!flowId) {
          const result = await this.google.pending().catch(() => null);
          const pending = result?.pending;

          flowId = pending?.factor === 'account' ? pending.flowId : undefined;
        }

        if (flowId) {
          try {
            await this.google.cancelAccountConfirmation(flowId);
          } catch (error) {
            if (!(error instanceof HttpErrorResponse && error.error?.error === 'google_confirmation_expired')) {
              throw error;
            }
          }
        }

        const returnTo = this.launch?.returnTo;

        await this.router.navigate(['/auth/sign-in'], {
          queryParams: returnTo ? { returnTo } : {},
          replaceUrl: true,
        });
      },
      { name: 'cancel' },
    );
  }

  private readonly initialize = afterNextRender(() => {
    const view = this.view;

    if (!view) {
      return;
    }

    const launchRef = this.launch?.launchRef;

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
