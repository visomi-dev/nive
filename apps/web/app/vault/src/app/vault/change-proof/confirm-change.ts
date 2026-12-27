import { DOCUMENT } from '@angular/common';
import { Component, afterNextRender, afterRenderEffect, inject, signal, untracked } from '@angular/core';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { Action } from '@nive/web-angular/auth/shared/action';
import {
  changeLabel,
  changeProofError,
  confirmationExpired,
} from '@nive/web-angular/auth/shared/change-proof/change-proof';
import { takeChangeFragment } from '@nive/web-angular/auth/shared/change-proof/fragment';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { DocumentNavigation } from '@nive/web-angular/shared/document-navigation';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { Button, Heading, Text } from '@nive/web-angular/ui';

import { canAutomaticallyAskForPasskey, type PasskeyAttempt } from '../../shared/passkey/passkey-entry-policy';

import { VaultChangeProof } from './passkey-confirmation';

@Component({
  selector: 'app-confirm-change',
  imports: [AuthShell, AuthFeedback, NavigationHeading, Button, Heading, Text],
  providers: [Action, AuthHttp, VaultChangeProof],
  templateUrl: './confirm-change.html',
})
export class ConfirmChange {
  private readonly document = inject(DOCUMENT);
  private readonly proof = inject(VaultChangeProof);
  private readonly navigation = inject(DocumentNavigation);
  private readonly links = inject(SurfaceLinks);

  private readonly view = this.document.defaultView;

  private returnTo: string | undefined;
  private launchRef = '';
  private attempt: PasskeyAttempt = 'none';

  protected readonly action = inject(Action);

  protected readonly expired = signal(false);

  protected readonly launch = signal<Awaited<ReturnType<VaultChangeProof['launch']>> | null>(null);
  protected readonly label = changeLabel;

  protected confirm(automatic = false): void {
    const launch = this.launch();

    if (!launch || this.expired() || this.action.busy()) {
      return;
    }

    this.attempt = 'asked';

    void this.action.run(
      async () => {
        try {
          const options = await this.proof.options(
            this.launchRef ? { launchRef: this.launchRef } : { operationId: launch.operationId },
          );

          this.launchRef = '';

          const result = await this.proof.assert(options);

          this.navigation.start(result.returnTo, { replace: true });
        } catch (error) {
          if (changeProofError(error, 'change_proof_required', 'permission_denied')) {
            this.expired.set(true);
            this.action.setError(confirmationExpired, true);

            return;
          }

          if (automatic && error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name)) {
            return;
          }

          this.action.setError(
            $localize`:@@changePasskeyFailed:We couldn’t confirm with your passkey. Try again.`,
            true,
          );
        }
      },
      { name: 'confirm' },
    );
  }

  protected back(): void {
    const view = this.view;

    if (!view) {
      return;
    }

    if (this.returnTo) {
      this.navigation.start(`${this.returnTo}#change-cancelled`, { replace: true });
    } else if (view.history.length > 1) {
      view.history.back();
    } else {
      this.navigation.start(this.links.href('app', '/security'), { replace: true });
    }
  }

  private askOnArrival(view: Window): void {
    if (
      canAutomaticallyAskForPasskey({
        visible: this.document.visibilityState === 'visible',
        online: view.navigator.onLine,
        attempt: this.attempt,
      })
    ) {
      this.confirm(true);
    }
  }

  private readonly initialize = afterNextRender(() => {
    const view = this.view;

    if (!view) {
      return;
    }

    this.launchRef = takeChangeFragment(view);
    this.returnTo = view.history.state?.changeReturnTo;

    if (!this.launchRef) {
      this.action.setError(confirmationExpired, true);

      return;
    }

    void this.action.run(
      async () => {
        try {
          const launch = await this.proof.launch(this.launchRef);

          this.returnTo = launch.returnTo;
          view.history.replaceState({ ...view.history.state, changeReturnTo: launch.returnTo }, '');
          this.launch.set(launch);
        } catch (error) {
          this.action.setError(
            changeProofError(error, 'permission_denied')
              ? $localize`:@@changeDifferentAccount:This change belongs to another account. Go back.`
              : confirmationExpired,
            true,
          );
        }
      },
      { name: 'load', queueBeforeReady: true },
    );
  });

  private readonly askAfterLaunch = afterRenderEffect({
    write: () => {
      const view = this.view;

      if (!view || !this.launch()) {
        return;
      }

      const visit = view.performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;

      if (visit?.type === 'navigate') {
        untracked(() => this.askOnArrival(view));
      }
    },
  });
}
