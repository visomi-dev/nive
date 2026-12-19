import { DOCUMENT, Location } from '@angular/common';
import { Service, inject, signal } from '@angular/core';
import { Router, type UrlTree } from '@angular/router';

import { webSurface } from '../../shared/web-surface';
import { Session } from '../session/session';
import type { Notified, Pending, SessionView } from '../session/models';
import { destination, safeReturnTo } from '../session/navigation';

import type { Journey } from './journey';

@Service()
export class AuthNavigation {
  private readonly document = inject(DOCUMENT);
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

    const welcome = full && !returnTo && newPersonalAccount && this.session.user()?.id === newPersonalAccount;

    if (this.session.status() !== 'ready') {
      return this.router.navigateByUrl('/auth/sign-in');
    }

    const target = full ? (returnTo ?? (welcome ? '/welcome' : '/home')) : destination(this.session.snapshot());

    if (webSurface(this.document) === 'auth' && (full || target === '/auth/recovery/enroll')) {
      const localized = this.location.prepareExternalUrl(target);
      const query = new URLSearchParams({ lang: localized.split('/')[1], returnTo: localized });

      this.document.defaultView?.location.replace(`/handoff/send?${query}`);

      return true;
    }

    return this.router.navigateByUrl(target, { replaceUrl: Boolean(welcome) });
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
