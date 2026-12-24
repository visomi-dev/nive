import { DOCUMENT, Location } from '@angular/common';
import { inject, RESPONSE_INIT } from '@angular/core';
import { Router, type CanActivateFn, type CanMatchFn, type UrlTree } from '@angular/router';

import { SurfaceLinks } from '../../shared/surface-links';
import { webOrigin, webSurface } from '../../shared/web-surface';

import { isAdminSession, Session } from './session';
import type { SessionSnapshot } from './models';

const vaultReturnUuid =
  /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;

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

export function safeReturnTo(value: string | null, base: string): string | null {
  if (
    !value ||
    value.includes('\\') ||
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  ) {
    return null;
  }

  let path = value;

  if (path.startsWith(base)) {
    path = `/${path.slice(base.length)}`;
  }

  if (!path.startsWith('/') || path.startsWith('//')) {
    return null;
  }

  const pathname = path.split(/[?#]/, 1)[0];

  const vaultPath = '/vault';

  if (pathname === vaultPath || pathname === '/vault/unlock') {
    return vaultReturn(path, pathname, vaultPath);
  }

  if (pathname === '/household' && path !== pathname) {
    return householdReturn(path, pathname);
  }

  if (pathname === '/welcome/agent') {
    return agentReturn(path, pathname);
  }

  if (pathname === '/household/invite') {
    return path === pathname ? pathname : null;
  }

  if (
    !/^\/(?:home|personal|household|welcome|account|admin\/observability|vault\/pairing|vault\/passkeys|security(?:\/(?:passkeys|password|google|totp|recovery-codes|sessions|devices\/review))?)\/?$/.test(
      pathname,
    )
  ) {
    return null;
  }

  return accountReturn(path, pathname);
}

function agentReturn(path: string, pathname: string): string | null {
  const { hash, searchParams } = new URL(path, 'https://internal.invalid');
  const requestId = searchParams.get('requestId');
  const signIn = searchParams.get('signIn') === '1';

  if (hash || searchParams.size > 1 || (searchParams.size && !signIn && !vaultReturnUuid.test(requestId ?? ''))) {
    return null;
  }

  return searchParams.size ? `${pathname}?${searchParams}` : pathname;
}

function vaultReturn(path: string, pathname: string, vaultPath: string): string | null {
  if (path === pathname) {
    return pathname === vaultPath ? vaultPath : null;
  }

  const { hash, searchParams } = new URL(path, 'https://internal.invalid');
  const target = {
    tenantId: searchParams.get('tenantId') ?? '',
    scopeId: searchParams.get('scopeId') ?? '',
    objectId: searchParams.get('objectId') ?? '',
  };

  return !hash && searchParams.size === 3 && Object.values(target).every((id) => vaultReturnUuid.test(id))
    ? `${vaultPath}?${new URLSearchParams(target)}`
    : null;
}

function householdReturn(path: string, pathname: string): string | null {
  const { hash, searchParams } = new URL(path, 'https://internal.invalid');
  const tenantId = searchParams.get('tenantId') ?? '';
  const scopeId = searchParams.get('scopeId') ?? '';
  const backup = searchParams.get('backup');

  if (
    hash ||
    [tenantId, scopeId].some((id) => !vaultReturnUuid.test(id)) ||
    searchParams.size !== (backup === null ? 2 : 3) ||
    (backup !== null && backup !== 'new' && !vaultReturnUuid.test(backup))
  ) {
    return null;
  }

  return `${pathname}?${new URLSearchParams({ tenantId, scopeId, ...(backup && { backup }) })}`;
}

function accountReturn(path: string, pathname: string): string | null {
  const url = new URL(path, 'https://internal.invalid');

  if (pathname === '/vault/pairing' && url.searchParams.has('reset')) {
    return pinResetReturn(url);
  }

  if (['/security', '/vault/pairing'].includes(pathname) && url.searchParams.get('sample') === 'vault-backup') {
    return pairingReturn(url, pathname);
  }

  if (
    url.search &&
    !(
      pathname === '/security/devices/review' &&
      url.searchParams.size === 1 &&
      /^[a-f0-9-]{36}$/.test(url.searchParams.get('requestId') ?? '')
    )
  ) {
    return null;
  }

  return pathname + url.search;
}

function pairingReturn(url: URL, pathname: string): string | null {
  const keys = ['tenantId', 'scopeId', 'objectId'];

  if (url.searchParams.has('requestId')) {
    keys.push('requestId');
  }

  const kind = url.searchParams.get('kind');
  const expected = keys.length + (kind === 'family' ? 2 : 1);

  return !url.hash &&
    (kind === null || kind === 'family') &&
    url.searchParams.size === expected &&
    keys.every((key) => vaultReturnUuid.test(url.searchParams.get(key) ?? ''))
    ? pathname + url.search
    : null;
}

function pinResetReturn(url: URL): string | null {
  const { searchParams } = url;
  const kind = searchParams.get('kind');
  const from = searchParams.get('from');
  const expected = kind || from ? 6 : 5;
  const invalidKind = kind !== null && kind !== 'family';
  const invalidSource = from !== null && (from !== 'personal' || kind !== null);
  const identifiers = ['tenantId', 'scopeId', 'objectId'];

  if (
    url.hash ||
    searchParams.get('sample') !== 'vault-backup' ||
    searchParams.get('reset') !== 'pin' ||
    invalidKind ||
    invalidSource ||
    searchParams.size !== expected ||
    identifiers.some((key) => !vaultReturnUuid.test(searchParams.get(key) ?? ''))
  ) {
    return null;
  }

  return url.pathname + url.search;
}

export const anonymousGuard: CanActivateFn = async (_route, state) => {
  const session = inject(Session);
  const router = inject(Router);
  const document = inject(DOCUMENT);
  const location = inject(Location);

  await session.load();

  if (session.status() === 'offline') {
    return router.parseUrl('/personal');
  }

  const auth = webSurface(document) === 'vault' && webOrigin(document, 'auth-origin');

  if (auth && session.status() === 'ready' && document.defaultView?.navigator.onLine) {
    document.defaultView.location.replace(new URL(location.prepareExternalUrl(state.url), auth));

    return false;
  }

  return (webSurface(document) === 'auth' && session.full()) ||
    session.status() !== 'ready' ||
    session.snapshot().access === 'anonymous'
    ? true
    : router.parseUrl(destination(session.snapshot()));
};
export const fullGuard: CanActivateFn = async (route, state) => {
  const document = inject(DOCUMENT);
  const location = inject(Location);
  const session = inject(Session);
  const router = inject(Router);
  const redirect = authRedirect();

  await session.load();

  if (session.full()) {
    return true;
  }

  if (session.status() === 'offline' && webSurface(document) !== 'app') {
    if (route.data['offlinePersonal'] !== true) {
      return router.parseUrl('/personal');
    }

    // The shell permits WebAssembly for PIN unlock and forbids JavaScript code generation.
    const { config } = await import('zod');

    config({ jitless: true });

    return true;
  }

  const target = session.status() === 'ready' ? destination(session.snapshot()) : '/auth/sign-in';

  const returnTo = target === '/auth/sign-in' ? safeReturnTo(state.url, location.prepareExternalUrl('/')) : null;

  return redirect(router.createUrlTree([target], { queryParams: returnTo ? { returnTo } : {} }));
};

function authRedirect() {
  const document = inject(DOCUMENT);
  const router = inject(Router);
  const links = inject(SurfaceLinks);
  const session = inject(Session);

  return (tree: UrlTree) => {
    const path = router.serializeUrl(tree);
    const surface = webSurface(document);

    if (!path.startsWith('/auth/') || surface === 'auth' || !links.origin('auth')) {
      return tree;
    }

    if (surface === 'vault' && session.status() === 'no-connection') {
      return router.parseUrl('/vault/offline');
    }

    const target = links.href('auth', path);

    if (document.defaultView?.navigator.onLine) {
      document.defaultView.location.replace(target);

      return false;
    }

    return tree;
  };
}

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
export const unverifiedGuard: CanActivateFn = async () => {
  const session = inject(Session);
  const router = inject(Router);

  await session.load();

  return session.status() === 'ready' && session.snapshot().access === 'unverified'
    ? true
    : router.parseUrl(session.status() === 'ready' ? destination(session.snapshot()) : '/auth/sign-in');
};
export const enrollmentGuard: CanActivateFn = async () => {
  const session = inject(Session);
  const router = inject(Router);

  await session.load();

  return session.status() === 'ready' && ['recovery', 'enrollment'].includes(session.snapshot().access)
    ? true
    : router.parseUrl(session.status() === 'ready' ? destination(session.snapshot()) : '/auth/sign-in');
};
export const entryGuard: CanActivateFn = async (route) => {
  const session = inject(Session);
  const router = inject(Router);
  const redirect = authRedirect();

  await session.load();

  if (session.status() === 'offline') {
    return router.parseUrl('/personal');
  }

  if (session.full() && typeof route.data['landing'] === 'string') {
    return router.parseUrl(route.data['landing']);
  }

  return redirect(router.parseUrl(session.status() === 'ready' ? destination(session.snapshot()) : '/auth/sign-in'));
};
