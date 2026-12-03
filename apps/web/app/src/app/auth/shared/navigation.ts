import { Location } from '@angular/common';
import { Service, inject, signal } from '@angular/core';
import { Router, type UrlTree } from '@angular/router';

import { welcomeEntry } from '../../onboarding/welcome-entry';
import { Session } from '../session/session';
import type { Notified, Pending, SessionView } from '../session/models';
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
    const value = this.router.parseUrl(this.router.url).queryParams['returnTo'];

    return safeReturnTo(typeof value === 'string' ? value : null, this.location.prepareExternalUrl('/'));
  }

  returnQuery(): { returnTo?: string } {
    const value = this.returnPath();

    return value ? { returnTo: value } : {};
  }

  returnLink(): UrlTree {
    return this.router.parseUrl(this.returnPath() ?? '/security');
  }

  async complete(result?: Notified, newPersonalAccount?: string): Promise<boolean> {
    this.failedNotification.set(result?.notificationSent === false);

    const full = this.session.full();
    const returnTo = full ? this.returnPath() : null;

    if (full && !returnTo && newPersonalAccount && this.session.user()?.id === newPersonalAccount) {
      return this.router.navigateByUrl('/welcome', { info: welcomeEntry(newPersonalAccount), replaceUrl: true });
    }

    if (this.session.status() !== 'ready') {
      return this.router.navigateByUrl('/auth/sign-in');
    }

    const target = full ? (returnTo ?? '/home') : destination(this.session.snapshot());

    return this.router.navigateByUrl(target);
  }

  async completeGoogle(result: SessionView | (Pending & { factor: 'email' }), journey: Journey): Promise<void> {
    let navigation: Promise<boolean>;

    if ('access' in result) {
      navigation = this.complete();
    } else {
      journey.start('google', result);
      navigation = this.router.navigate(['/auth/google/verify-email'], { queryParams: this.returnQuery() });
    }

    const navigated = await navigation;

    if (!navigated) {
      throw new Error('navigation_cancelled');
    }
  }
}
