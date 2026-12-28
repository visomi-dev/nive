import { DOCUMENT, Location } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, afterNextRender, inject, signal } from '@angular/core';
import { disabled, form, FormField, required, submit } from '@angular/forms/signals';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Google, type GoogleAccountPending } from '@nive/web-angular/auth/google/google';
import type { FactorPending } from '@nive/web-angular/auth/session/models';
import { safeReturnTo } from '@nive/web-angular/auth/session/navigation';
import { Action } from '@nive/web-angular/auth/shared/action';
import { takeChangeFragment } from '@nive/web-angular/auth/shared/change-proof/fragment';
import { CodeEntry } from '@nive/web-angular/auth/shared/code-entry/code-entry';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { focusInvalid, requiredMessage } from '@nive/web-angular/auth/shared/form-errors';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { ResendCode } from '@nive/web-angular/auth/shared/resend/resend';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { DocumentNavigation } from '@nive/web-angular/shared/document-navigation';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { Alert, Button, Field, Heading, Input, Link, Text } from '@nive/web-angular/ui';

const tabKey = 'nive.google-account';

type TabProof = { pending: GoogleAccountPending; verifier: string; returnTo: string | null };

@Component({
  selector: 'app-google-confirm',
  imports: [
    ActionRow,
    Alert,
    AuthFeedback,
    Button,
    CodeEntry,
    Field,
    FormField,
    Heading,
    Input,
    Link,
    NavigationHeading,
    ResendCode,
    RouterLink,
    Text,
  ],
  providers: [Action, AuthHttp, Google],
  templateUrl: './confirm.html',
})
export class GoogleConfirm {
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly destroyRef = inject(DestroyRef);
  private readonly google = inject(Google);
  private readonly journey = inject(Journey);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly location = inject(Location);
  private readonly documentNavigation = inject(DocumentNavigation);
  private readonly links = inject(SurfaceLinks);

  protected readonly action = inject(Action);
  protected readonly navigation = inject(AuthNavigation);

  protected readonly ready = signal(false);
  protected readonly expired = signal(false);
  protected readonly usePassword = signal(false);
  protected readonly factor = signal<FactorPending | null>(null);
  protected readonly backup = signal(false);
  protected readonly visible = signal(false);
  protected readonly attempted = signal(false);
  protected readonly model = signal({ password: '' });

  protected readonly fields = form(this.model, (path) => {
    required(path.password, { message: requiredMessage });
    disabled(path, { when: () => this.action.busy() });
  });

  protected readonly pending = this.journey.googleAccount.asReadonly();
  protected readonly passwordLabel = $localize`:@@authPassword:Password`;
  protected readonly showLabel = $localize`:@@authShowPassword:Show`;
  protected readonly hideLabel = $localize`:@@authHidePassword:Hide`;
  protected readonly emailHint = $localize`:@@authEmailFactorHint:Enter the code we sent to your email.`;
  protected readonly totpHint = $localize`:@@authTotpFactorHint:Enter a code from your authenticator app or a backup code.`;
  protected readonly useAuthenticator = $localize`:@@authUseAuthenticator:Use authenticator app`;
  protected readonly useBackup = $localize`:@@authUseBackup:Use a backup code`;

  protected passkey(): void {
    const pending = this.pending();
    const view = this.view;

    if (!pending || !view) {
      return;
    }

    void this.run('passkey', async () => {
      const verifier = view
        .btoa(String.fromCharCode(...view.crypto.getRandomValues(new Uint8Array(32))))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', '');
      const { launchRef } = await this.google.startAccountPasskey(pending.flowId, verifier);

      view.sessionStorage.setItem(
        tabKey,
        JSON.stringify({ pending, verifier, returnTo: this.navigation.returnPath() }),
      );

      this.documentNavigation.start(this.links.href('vault', `/vault/google-confirm#${launchRef}`), { replace: true });
    });
  }

  protected sendPassword(event: Event): void {
    event.preventDefault();
    this.attempted.set(true);
    void submit(this.fields, {
      action: async () =>
        this.run('password', async () => {
          try {
            const pending = this.pending();

            if (!pending) {
              return;
            }

            const factor = await this.google.startAccountPassword(pending.flowId, this.model().password);

            this.journey.start('password', factor);
            this.factor.set(factor);
            this.backup.set(false);
          } finally {
            this.fields.password().reset('');
            this.attempted.set(false);
          }
        }),
      onInvalid: focusInvalid,
    });
  }

  protected verify(code: string): void {
    void this.run('verify', async () => {
      const factor = this.journey.challenge();

      if (factor?.purpose !== 'password') {
        return;
      }

      await this.google.verifyAccountPassword(factor.flowId, {
        kind: this.backup() ? 'recovery_code' : (factor.factor ?? 'email'),
        code,
      });

      await this.complete();
    });
  }

  protected leave(path: '/auth/sign-in' | '/auth/recovery'): void {
    const pending = this.pending();

    void this.run('cancel', async () => {
      if (pending && !this.expired()) {
        try {
          await this.google.cancelAccountConfirmation(pending.flowId);
        } catch (error) {
          if (!(error instanceof HttpErrorResponse && error.error?.error === 'google_confirmation_expired')) {
            throw error;
          }
        }
      }

      this.journey.clear();

      await this.router.navigate([path], { queryParams: this.navigation.returnQuery(), replaceUrl: true });
    });
  }

  private run(name: string, execute: () => Promise<void>) {
    return this.action.run(
      async () => {
        try {
          await execute();
        } catch (error) {
          if (error instanceof HttpErrorResponse && error.error?.error === 'google_confirmation_expired') {
            this.expired.set(true);
          } else {
            throw error;
          }
        }
      },
      { name, queueBeforeReady: true },
    );
  }

  private async complete() {
    try {
      await this.navigation.complete();
    } finally {
      this.journey.clearAfterNavigation();
    }
  }

  private takeTabProof(view: Window): TabProof | null {
    try {
      const stored = view.sessionStorage.getItem(tabKey);

      view.sessionStorage.removeItem(tabKey);

      return stored ? JSON.parse(stored) : null;
    } catch {
      return null;
    }
  }

  private async restoreConfirmation() {
    const view = this.view;

    if (!view) {
      return;
    }

    const fragment = takeChangeFragment(view);
    const stored = this.takeTabProof(view);
    const tab = fragment && !this.pending() ? stored : null;

    if (tab) {
      this.journey.googleAccount.set(tab.pending);

      const returnTo = safeReturnTo(tab.returnTo, this.location.prepareExternalUrl('/'));

      if (returnTo) {
        await this.router.navigate([], {
          relativeTo: this.route,
          queryParams: { returnTo },
          replaceUrl: true,
        });
      }
    }

    if (this.destroyRef.destroyed) {
      return;
    }

    const pending = this.pending();
    const remaining = pending ? Date.parse(pending.expiresAt) - Date.now() : 0;

    this.expired.set(remaining <= 0);
    this.ready.set(true);

    if (!pending || remaining <= 0) {
      return;
    }

    const timer = view.setTimeout(() => this.expired.set(true), remaining);

    this.destroyRef.onDestroy(() => view.clearTimeout(timer));

    if (fragment === 'google-cancelled') {
      this.leave('/auth/sign-in');
    } else if (fragment && tab) {
      await this.run('passkey', async () => {
        await this.google.completeAccountPasskey(pending.flowId, tab.verifier, fragment);

        await this.complete();
      });
    }
  }

  private readonly initialize = afterNextRender(() => {
    void this.restoreConfirmation();
  });
}
