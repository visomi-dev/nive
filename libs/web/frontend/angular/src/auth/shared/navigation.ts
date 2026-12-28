import { Location } from '@angular/common';
import { Service, inject, signal } from '@angular/core';
import { Router } from '@angular/router';

import { Session } from '../session/session';
import type { GoogleResult } from '../google/google';
import type { Notified } from '../session/models';
import { destination, safeReturnTo } from '../session/navigation';

import type { Journey } from './journey';

@Service()
export class AuthNavigation {
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly session = inject(Session);

  private readonly failedNotification = signal(false);

  readonly notificationFailed = this.failedNotification.asReadonly();

  clearNotification(): void {
    this.failedNotification.set(false);
  }

  returnPath(): string | null {
    const { queryParams } = this.router.parseUrl(this.router.url);
    const value = queryParams['returnTo'];

    return safeReturnTo(typeof value === 'string' ? value : null, this.location.prepareExternalUrl('/'));
  }

  returnQuery(): { returnTo?: string } {
    const value = this.returnPath();

    return value ? { returnTo: value } : {};
  }

  authEntryRoute(path: string) {
    return this.router.createUrlTree([path], { queryParams: this.returnQuery() });
  }

  combinedPasskeyRoute(action: 'sign-up' | 'sign-in') {
    return this.authEntryRoute(`/passkey/${action}`);
  }

  returnRoute() {
    return this.router.parseUrl(this.returnPath() ?? '/security');
  }

  async complete(result?: Notified, newPersonalAccount?: string): Promise<boolean> {
    this.failedNotification.set(result?.notificationSent === false);

    const full = this.session.full();
    const returnTo = full ? this.returnPath() : null;

    const welcome = full && !returnTo && newPersonalAccount && this.session.user()?.id === newPersonalAccount;

    const signedInDestination = welcome ? '/welcome' : (returnTo ?? '/home');
    const target = full ? signedInDestination : this.pendingDestination();

    return this.router.navigateByUrl(target, { replaceUrl: Boolean(welcome) });
  }

  async completeGoogle(result: GoogleResult, journey: Journey): Promise<void> {
    let navigation: Promise<boolean>;

    if ('access' in result) {
      navigation = this.complete();
    } else if (result.factor === 'account') {
      journey.clear();
      journey.googleAccount.set(result);
      navigation = this.router.navigate(['/auth/google/confirm'], {
        queryParams: this.returnQuery(),
        replaceUrl: true,
      });
    } else {
      journey.start('google', result);
      navigation = this.router.navigate(['/auth/google/verify-email'], { queryParams: this.returnQuery() });
    }

    const navigated = await navigation;

    if (!navigated) {
      throw new Error('navigation_cancelled');
    }
  }

  private pendingDestination(): string {
    const target = destination(this.session.snapshot());

    if (!target.startsWith('/auth/')) {
      return target;
    }

    const query = new URLSearchParams(this.returnQuery());

    return query.size ? `${target}?${query}` : target;
  }
}
