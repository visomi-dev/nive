import { DOCUMENT, Location } from '@angular/common';
import { Service, inject, signal } from '@angular/core';
import { Router } from '@angular/router';

import { DocumentNavigation } from '../../shared/document-navigation';
import { SurfaceLinks } from '../../shared/surface-links';
import { webSurface } from '../../shared/web-surface';
import { Session } from '../session/session';
import type { Notified, Pending, SessionView } from '../session/models';
import { destination, safeReturnTo } from '../session/navigation';

import type { Journey } from './journey';

@Service()
export class AuthNavigation {
  private readonly document = inject(DOCUMENT);
  private readonly documentNavigation = inject(DocumentNavigation);
  private readonly links = inject(SurfaceLinks);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly session = inject(Session);

  private readonly failedNotification = signal(false);

  readonly passkeyEntry = this.links.passkeyEntry();
  readonly notificationFailed = this.failedNotification.asReadonly();

  clearNotification(): void {
    this.failedNotification.set(false);
  }

  returnPath(): string | null {
    const { fragment, queryParams } = this.router.parseUrl(this.router.url);
    const value = queryParams['returnTo'];
    const target = safeReturnTo(typeof value === 'string' ? value : null, this.location.prepareExternalUrl('/'));

    const anchor = fragment ?? this.document.defaultView?.location.hash.slice(1);

    // A document redirect can carry the old public anchor into the sign-in URL.
    if (
      (target === '/vault' || target?.startsWith('/vault?')) &&
      (anchor === 'vault-access-heading' || anchor === 'vault-backup')
    ) {
      return safeReturnTo(`${target}#${anchor}`, '/');
    }

    return target;
  }

  returnQuery(): { returnTo?: string } {
    const value = this.returnPath();

    return value ? { returnTo: value } : {};
  }

  authEntryLink(path: string): string {
    const query = new URLSearchParams(this.returnQuery());

    return this.links.href('auth', `${path}${query.size ? `?${query}` : ''}`);
  }

  combinedPasskeyLink(action: 'sign-up' | 'sign-in', fallback?: string): string {
    const returnTo = this.returnPath() ?? fallback;
    const query = new URLSearchParams(returnTo ? { returnTo } : {});

    return this.links.href('vault', `/passkey/${action}${query.size ? `?${query}` : ''}`);
  }

  returnLink(): string {
    const target = this.returnPath() ?? '/security';
    const vault = /^\/(?:home|personal|household|menu|welcome|vault)(?:[/?]|$)/.test(target);

    return this.links.href(vault ? 'vault' : 'app', target);
  }

  async complete(result?: Notified, newPersonalAccount?: string, passkeySignIn = false): Promise<boolean> {
    this.failedNotification.set(result?.notificationSent === false);

    const full = this.session.full();
    const returnTo = full ? this.returnPath() : null;

    const welcome = full && !returnTo && newPersonalAccount && this.session.user()?.id === newPersonalAccount;

    const target = full ? this.fullDestination(returnTo, Boolean(welcome), passkeySignIn) : this.pendingDestination();

    if (this.redirectToAuth(target)) {
      return true;
    }

    if (webSurface(this.document) === 'auth' && full) {
      const localized = this.location.prepareExternalUrl(target);
      const query = new URLSearchParams({ lang: localized.split('/')[1], returnTo: localized });

      return this.documentNavigation.start(`/handoff/send?${query}`, { replace: true });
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

  private pendingDestination(): string {
    const target = destination(this.session.snapshot());

    if (!this.passkeyEntry || !target.startsWith('/auth/')) {
      return target;
    }

    const query = new URLSearchParams(this.returnQuery());

    return query.size ? `${target}?${query}` : target;
  }

  private fullDestination(returnTo: string | null, welcome: boolean, passkeySignIn: boolean): string {
    if (welcome) {
      return '/welcome';
    }

    if (passkeySignIn && (!returnTo || returnTo === '/vault')) {
      return '/vault?open=personal';
    }

    return returnTo ?? '/home';
  }

  private redirectToAuth(target: string): boolean {
    const view = this.document.defaultView;
    const origin = this.links.origin('auth');

    if (view && origin && origin !== view.location.origin && target.startsWith('/auth/')) {
      return this.documentNavigation.start(this.links.href('auth', target), { replace: true });
    }

    return false;
  }
}
