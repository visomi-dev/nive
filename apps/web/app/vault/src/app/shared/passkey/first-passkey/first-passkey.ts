import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, inject, signal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { firstPasskeyReturnTo } from '@nive/web-angular/auth/session/navigation';
import type { FactorPending } from '@nive/web-angular/auth/session/models';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { CodeEntry } from '@nive/web-angular/auth/shared/code-entry/code-entry';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Link } from '@nive/web-angular/ui';

import { CombinedPasskey } from '../combined-passkey';

@Component({
  selector: 'app-first-passkey',
  imports: [AuthShell, AuthFeedback, CodeEntry, Button, Heading, Link, NavigationHeading, RouterLink],
  providers: [Action, AuthHttp, CombinedPasskey],
  templateUrl: './first-passkey.html',
})
export class FirstPasskey {
  private readonly passkeys = inject(CombinedPasskey);
  private readonly router = inject(Router);
  private readonly view = inject(DOCUMENT).defaultView;

  private readonly lifetime = new AbortController();
  private readonly cleanup = inject(DestroyRef).onDestroy(() => this.lifetime.abort());

  private readonly returnTo = firstPasskeyReturnTo(inject(ActivatedRoute).snapshot.queryParamMap.get('returnTo'));

  protected readonly action = inject(Action);

  protected readonly pending = signal<FactorPending | null>(null);
  protected readonly backup = signal(false);
  protected readonly alreadyEnrolled = signal(false);

  protected readonly returnLink = this.returnTo ? this.router.parseUrl(this.returnTo) : null;

  protected start(): void {
    const abortSignal = this.lifetime.signal;

    this.run(async () => {
      const proof = await this.passkeys.startFirst(abortSignal);

      this.pending.set(proof);
      this.backup.set(false);
    });
  }

  protected verify(code: string): void {
    const pending = this.pending();
    const view = this.view;
    const abortSignal = this.lifetime.signal;

    if (!pending || !view) {
      return;
    }

    const kind = this.backup() ? 'recovery_code' : pending.factor;

    this.run(async () => {
      const options = await this.passkeys.firstOptions(pending.flowId, { kind, code }, abortSignal);

      this.pending.set(null);

      await this.passkeys.registerFirst(view, options, abortSignal);

      await this.router.navigateByUrl(this.returnTo ?? '/vault/passkeys', { replaceUrl: true });
    }, 'verify');
  }

  private run(work: () => Promise<void>, name?: string): void {
    const abortSignal = this.lifetime.signal;

    void this.action.run(
      async () => {
        try {
          await work();
        } catch (error) {
          if (abortSignal.aborted) {
            return;
          }

          if (
            error instanceof HttpErrorResponse &&
            error.status === 409 &&
            error.error?.error === 'active_passkey_exists'
          ) {
            this.pending.set(null);
            this.alreadyEnrolled.set(true);
            this.action.setError($localize`:@@firstPasskeyExists:You already have a passkey.`);

            return;
          }

          if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')) {
            this.action.setError($localize`:@@firstPasskeyCancelled:Passkey setup stopped. Try again.`);

            return;
          }

          throw error;
        }
      },
      { signal: abortSignal, name },
    );
  }
}
