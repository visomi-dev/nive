import { DOCUMENT, Location } from '@angular/common';
import { inject, REQUEST, RESPONSE_INIT } from '@angular/core';
import {
  RedirectCommand,
  Router,
  type CanActivateFn,
  type CanMatchFn,
  type RouterStateSnapshot,
} from '@angular/router';
import { safeReturnTo } from '@nive/web-navigation';

import { isAdminSession, Session } from './session';
import type { SessionSnapshot } from './models';
import { rememberWorkspaceFragment, takeWorkspaceReturn } from './workspace-return';

export { firstPasskeyReturnTo, safeReturnTo } from '@nive/web-navigation';

export function destination(session: SessionSnapshot): string {
  switch (session.access) {
    case 'unverified':
      return '/auth/verify-email';
    case 'recovery':
    case 'enrollment':
      return '/auth/recovery/enroll';
    case 'full':
      return session.user?.emailVerified ? '/home' : '/auth/sign-in';
    default:
      return '/auth/sign-in';
  }
}

export const anonymousGuard: CanActivateFn = async (route, state) => {
  const session = inject(Session);
  const router = inject(Router);
  const redirect = sessionRedirect();

  await session.load();

  if (session.status() === 'offline') {
    return router.parseUrl('/personal');
  }

  return session.status() !== 'ready' ||
    session.snapshot().access === 'anonymous' ||
    (session.full() && route.data['allowFull'] === true)
    ? true
    : redirect(state, destination(session.snapshot()));
};

export const vaultSignInRedirect: CanActivateFn = (route) => {
  const router = inject(Router);
  const location = inject(Location);
  const session = inject(Session);

  if (session.status() !== 'ready' || session.snapshot().access !== 'anonymous') {
    return true;
  }

  const returnTo = safeReturnTo(route.queryParamMap.get('returnTo'), location.prepareExternalUrl('/'));
  const action = route.routeConfig?.path === 'sign-up' ? 'sign-up' : 'sign-in';

  return router.createUrlTree(['/passkey', action], { queryParams: returnTo ? { returnTo } : {} });
};

function sessionRedirect() {
  const location = inject(Location);
  const router = inject(Router);

  return (state: RouterStateSnapshot, target: string) => {
    const requested = router.parseUrl(state.url).queryParams['returnTo'];
    const returnTo = safeReturnTo(typeof requested === 'string' ? requested : null, location.prepareExternalUrl('/'));

    if (target === '/home' && returnTo) {
      return router.parseUrl(returnTo);
    }

    return router.createUrlTree([target], { queryParams: returnTo ? { returnTo } : {} });
  };
}

export const fullGuard: CanActivateFn = async (route, state) => {
  const view = inject(DOCUMENT).defaultView;
  const request = inject(REQUEST, { optional: true });
  const location = inject(Location);
  const session = inject(Session);
  const router = inject(Router);
  const redirect = sessionRedirect();

  await session.load();

  if (session.full()) {
    const pending = request ? undefined : takeWorkspaceReturn(view, state.url);

    return pending ? new RedirectCommand(router.parseUrl(pending), { replaceUrl: true }) : true;
  }

  if (session.status() === 'offline') {
    return route.data['offlinePersonal'] === true || router.parseUrl('/personal');
  }

  if (session.status() === 'no-connection' && !request) {
    return router.parseUrl('/vault/offline');
  }

  const target = session.status() === 'ready' ? destination(session.snapshot()) : '/auth/sign-in';

  if (state.url.startsWith('/auth/')) {
    return redirect(state, target);
  }

  const returnTo = target === '/auth/sign-in' ? safeReturnTo(state.url, location.prepareExternalUrl('/')) : null;

  if (returnTo && !request) {
    rememberWorkspaceFragment(view, state.url);
  }

  return router.createUrlTree([target], { queryParams: returnTo ? { returnTo } : {} });
};

export const adminGuard: CanMatchFn = async () => {
  const session = inject(Session);
  const response = inject(RESPONSE_INIT, { optional: true });

  if (response) {
    const headers = new Headers(response.headers);

    headers.set('Cache-Control', 'private, no-store');
    headers.append('Vary', 'Cookie');
    response.headers = headers;
  }

  await session.load();

  return isAdminSession(session);
};
export const unverifiedGuard: CanActivateFn = async (_route, state) => {
  const session = inject(Session);
  const redirect = sessionRedirect();

  await session.load();

  if (session.status() !== 'ready') {
    return redirect(state, '/auth/sign-in');
  }

  const snapshot = session.snapshot();

  return snapshot.access === 'unverified' || redirect(state, destination(snapshot));
};
export const enrollmentGuard: CanActivateFn = async (_route, state) => {
  const session = inject(Session);
  const redirect = sessionRedirect();

  await session.load();

  if (session.status() !== 'ready') {
    return redirect(state, '/auth/sign-in');
  }

  const snapshot = session.snapshot();

  return ['recovery', 'enrollment'].includes(snapshot.access) || redirect(state, destination(snapshot));
};
export const entryGuard: CanActivateFn = async (route) => {
  const session = inject(Session);
  const router = inject(Router);

  await session.load();

  if (session.status() === 'offline') {
    return router.parseUrl('/personal');
  }

  if (session.full() && typeof route.data['landing'] === 'string') {
    return router.parseUrl(route.data['landing']);
  }

  return router.parseUrl(session.status() === 'ready' ? destination(session.snapshot()) : '/auth/sign-in');
};
