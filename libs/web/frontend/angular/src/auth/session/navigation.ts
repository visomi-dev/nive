import { DOCUMENT, Location } from '@angular/common';
import { inject, REQUEST, RESPONSE_INIT } from '@angular/core';
import {
  RedirectCommand,
  Router,
  type CanActivateFn,
  type CanMatchFn,
  type RouterStateSnapshot,
  type UrlTree,
} from '@angular/router';

import { DocumentNavigation } from '../../shared/document-navigation';
import { SurfaceLinks } from '../../shared/surface-links';

import { isAdminSession, Session } from './session';
import type { SessionSnapshot } from './models';
import { householdPath, personalPath, rememberWorkspaceFragment, takeWorkspaceReturn } from './workspace-return';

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

  if (!/^\/(?!\/)/.test(path)) {
    return null;
  }

  const pathname = path.split(/[?#]/, 1)[0];

  if (personalPath.test(pathname)) {
    return personalReturn(path);
  }

  if (/^\/vault(?:\/(?:unlock|delete|(?:devices|words)(?:\/unlock)?))?$/.test(pathname)) {
    return vaultReturn(path, pathname);
  }

  if (householdPath.test(pathname)) {
    return householdReturn(path, pathname);
  }

  if (['/welcome/agent', '/welcome'].includes(pathname)) {
    return agentReturn(path, pathname);
  }

  if (pathname === '/household/invite') {
    return path === pathname ? pathname : null;
  }

  if (
    !/^\/(?:home|menu(?:\/(?:security|account|preferences|help))?|household|welcome|account|admin\/observability|vault\/pairing|vault\/passkeys(?:\/create)?|security(?:\/(?:passkeys|password|google|totp|recovery-codes|sessions|devices\/review))?)\/?$/.test(
      pathname,
    )
  ) {
    return null;
  }

  return accountReturn(path, pathname);
}

export function firstPasskeyReturnTo(value: string | null): string | null {
  const direct = safeReturnTo(value, '/');

  if (direct || !value || !/^\/(?:welcome|vault)\?returnTo=/.test(value)) {
    return direct;
  }

  const { pathname, hash, searchParams } = new URL(value, 'https://internal.invalid');
  const target = safeReturnTo(searchParams.get('returnTo'), '/');

  return !hash && searchParams.size === 1 && target ? `${pathname}?${new URLSearchParams({ returnTo: target })}` : null;
}

function personalReturn(path: string): string | null {
  const { pathname, search, searchParams } = new URL(path, 'https://internal.invalid');
  const day = searchParams.get('day');
  const schedule = searchParams.get('schedule');
  const setup = searchParams.get('setup');
  const entry = searchParams.get('entry');
  const queryCount = [day, schedule, setup, entry].filter((value) => value !== null).length;
  const validSetup = setup === null || (/^\/personal\/?$/.test(pathname) && /^(web|choose|local)$/.test(setup));
  const validEntry = entry === null || (setup === 'local' && entry === 'welcome');

  if (
    searchParams.size !== queryCount ||
    (day !== null && !/^\d{4}-\d{2}-\d{2}$/.test(day)) ||
    (schedule !== null && !/^(monthly|biweekly|weekly)$/.test(schedule)) ||
    !validSetup ||
    !validEntry
  ) {
    return null;
  }

  return pathname + search;
}

function agentReturn(path: string, pathname: string): string | null {
  const { hash, searchParams } = new URL(path, 'https://internal.invalid');
  const requestId = searchParams.get('requestId');
  const signIn = searchParams.get('signIn');
  const step = signIn === '1' || signIn === '2' || searchParams.get('join') === '1';

  if (hash || searchParams.size > 1 || (searchParams.size && !step && !vaultReturnUuid.test(requestId ?? ''))) {
    return null;
  }

  return searchParams.size ? `${pathname}?${searchParams}` : pathname;
}

function vaultReturn(path: string, pathname: string): string | null {
  const { hash, searchParams } = new URL(path, 'https://internal.invalid');
  const base = pathname.replace(/\/unlock$/, '');
  const legacySection = new Map([
    ['#vault-backup', 'words'],
    ['#vault-access-heading', 'devices'],
  ]).get(hash);
  const returnPath = base === '/vault' && legacySection ? `/vault/${legacySection}` : base;
  const open = searchParams.get('open');

  if (open === 'personal' || open === 'combined') {
    searchParams.delete('open');
  }

  const target = {
    tenantId: searchParams.get('tenantId') ?? '',
    scopeId: searchParams.get('scopeId') ?? '',
    objectId: searchParams.get('objectId') ?? '',
  };

  if (
    (!hash || legacySection) &&
    searchParams.size === 3 &&
    Object.values(target).every((id) => vaultReturnUuid.test(id))
  ) {
    return `${returnPath}?${new URLSearchParams(target)}`;
  }

  if (searchParams.size || (pathname === '/vault/unlock' && !legacySection)) {
    return null;
  }

  return returnPath;
}

function householdReturn(path: string, pathname: string): string | null {
  const { searchParams } = new URL(path, 'https://internal.invalid');

  // Private entry fragments must stay out of the sign-in and handoff return query.
  if (!searchParams.size) {
    return pathname;
  }

  const tenantId = searchParams.get('tenantId') ?? '';
  const scopeId = searchParams.get('scopeId') ?? '';
  const backup = searchParams.get('backup');
  const backupRoute = pathname === '/household' || pathname === '/household/settings/backup';
  const invalidBackup = backup !== null && backup !== 'new' && !vaultReturnUuid.test(backup);

  if (
    [tenantId, scopeId].some((id) => !vaultReturnUuid.test(id)) ||
    searchParams.size !== (backup === null ? 2 : 3) ||
    invalidBackup ||
    (backup !== null && !backupRoute)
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

  const publicFragment =
    pathname === '/vault/pairing' && ['#vault-local-methods', '#12-words', '#another-browser'].includes(url.hash);

  return (!url.hash || publicFragment) &&
    (kind === null || kind === 'family') &&
    url.searchParams.size === expected &&
    keys.every((key) => vaultReturnUuid.test(url.searchParams.get(key) ?? ''))
    ? pathname + url.search + url.hash
    : null;
}

function pinResetReturn(url: URL): string | null {
  const { searchParams } = url;
  const kind = searchParams.get('kind');
  const from = searchParams.get('from');
  const expected = kind || from ? 6 : 5;
  const invalidKind = kind !== null && kind !== 'family';
  const invalidSource = from !== null && (!['personal', 'home'].includes(from) || kind !== null);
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

export const anonymousGuard: CanActivateFn = async (route, state) => {
  const documentNavigation = inject(DocumentNavigation);
  const session = inject(Session);
  const router = inject(Router);
  const document = inject(DOCUMENT);
  const location = inject(Location);
  const links = inject(SurfaceLinks);
  const request = inject(REQUEST, { optional: true });
  const redirect = sessionRedirect();

  await session.load();

  if (session.status() === 'offline') {
    return router.parseUrl('/personal');
  }

  const auth = links.surface() === 'vault' && links.origin('auth');

  if (!request && auth && session.status() === 'ready' && document.defaultView?.navigator.onLine) {
    documentNavigation.start(new URL(location.prepareExternalUrl(state.url), auth).href, { replace: true });

    return false;
  }

  if (links.surface() === 'auth' && session.full()) {
    // The gateway resumes full sessions from the canonical sign-in URL.
    return !request || route.routeConfig?.path === 'sign-in' || redirect(state, '/auth/sign-in');
  }

  return session.status() !== 'ready' || session.snapshot().access === 'anonymous'
    ? true
    : redirect(state, destination(session.snapshot()));
};

export const passkeyEntryGuard: CanActivateFn = (route) => {
  const request = inject(REQUEST, { optional: true });
  const links = inject(SurfaceLinks);
  const session = inject(Session);
  const location = inject(Location);
  const navigation = inject(DocumentNavigation);

  if (request || !links.passkeyEntry() || session.status() !== 'ready' || session.snapshot().access !== 'anonymous') {
    return true;
  }

  const returnTo = safeReturnTo(route.queryParamMap.get('returnTo'), location.prepareExternalUrl('/'));
  const query = new URLSearchParams(returnTo ? { returnTo } : {});

  navigation.start(links.href('vault', `/passkey/sign-in${query.size ? `?${query}` : ''}`), { replace: true });

  return false;
};

function sessionRedirect() {
  const links = inject(SurfaceLinks);
  const location = inject(Location);
  const router = inject(Router);

  return (state: RouterStateSnapshot, target: string) => {
    const path = target === '/home' && links.surface() === 'auth' ? '/auth/sign-in' : target;
    const requested = router.parseUrl(state.url).queryParams['returnTo'];
    const returnTo = safeReturnTo(typeof requested === 'string' ? requested : null, location.prepareExternalUrl('/'));

    return router.createUrlTree([path], { queryParams: returnTo ? { returnTo } : {} });
  };
}
export const fullGuard: CanActivateFn = async (route, state) => {
  const view = inject(DOCUMENT).defaultView;
  const request = inject(REQUEST, { optional: true });
  const links = inject(SurfaceLinks);
  const location = inject(Location);
  const session = inject(Session);
  const router = inject(Router);
  const redirect = authRedirect();
  const redirectSession = sessionRedirect();

  await session.load();

  if (session.full()) {
    const pending = request ? undefined : takeWorkspaceReturn(view, state.url);

    if (pending) {
      return new RedirectCommand(router.parseUrl(pending), { replaceUrl: true });
    }

    return true;
  }

  if (session.status() === 'offline' && links.surface() !== 'app') {
    if (route.data['offlinePersonal'] !== true) {
      return router.parseUrl('/personal');
    }

    // The vault configures Zod before bootstrap, including when served by the offline shell.
    if (links.surface() !== 'vault') {
      const { config } = await import('zod');

      config({ jitless: true });
    }

    return true;
  }

  const target = session.status() === 'ready' ? destination(session.snapshot()) : '/auth/sign-in';

  if (state.url.startsWith('/auth/')) {
    return redirect(redirectSession(state, target));
  }

  const returnTo = target === '/auth/sign-in' ? safeReturnTo(state.url, location.prepareExternalUrl('/')) : null;

  if (returnTo && !request) {
    rememberWorkspaceFragment(view, state.url);
  }

  return redirect(router.createUrlTree([target], { queryParams: returnTo ? { returnTo } : {} }));
};

function authRedirect() {
  const documentNavigation = inject(DocumentNavigation);
  const document = inject(DOCUMENT);
  const request = inject(REQUEST, { optional: true });
  const router = inject(Router);
  const links = inject(SurfaceLinks);
  const session = inject(Session);

  return (tree: UrlTree) => {
    const path = router.serializeUrl(tree);
    const surface = links.surface();

    if (request || !path.startsWith('/auth/') || surface === 'auth' || !links.origin('auth')) {
      return tree;
    }

    if (surface === 'vault' && session.status() === 'no-connection') {
      return router.parseUrl('/vault/offline');
    }

    const target = links.href('auth', path);

    if (document.defaultView?.navigator.onLine) {
      documentNavigation.start(target, { replace: true });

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
