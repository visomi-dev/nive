import { TestBed } from '@angular/core/testing';
import { convertToParamMap, provideRouter, Router } from '@angular/router';
import { Location } from '@angular/common';
import { signal } from '@angular/core';
import type { ActivatedRouteSnapshot, RouterStateSnapshot } from '@angular/router';

import { DocumentNavigation } from '../../shared/document-navigation';
import { SurfaceLinks } from '../../shared/surface-links';

import {
  destination,
  safeReturnTo,
  firstPasskeyReturnTo,
  anonymousGuard,
  vaultSignInRedirect,
  fullGuard,
  unverifiedGuard,
  enrollmentGuard,
  entryGuard,
} from './navigation';
import { Session } from './session';
import type { SessionSnapshot, Access } from './models';

function snapshot(access: Access): SessionSnapshot {
  return {
    authenticated: access !== 'anonymous',
    user:
      access === 'anonymous' ? null : { id: 'synthetic', email: 'demo@example.test', emailVerified: access === 'full' },
    access,
    method: access === 'anonymous' ? null : 'passkey',
    nextStep: access === 'unverified' ? 'verify_email' : null,
  };
}
it.each([
  ['anonymous', '/auth/sign-in'],
  ['unverified', '/auth/verify-email'],
  ['full', '/home'],
  ['recovery', '/auth/recovery/enroll'],
  ['enrollment', '/auth/recovery/enroll'],
] as const)('routes %s to its allowed destination', (access, target) => {
  expect(destination(snapshot(access))).toBe(target);
});

it.each([
  'https://evil.example/home',
  '//evil.example/home',
  '/auth/sign-in',
  '/en/auth/sign-in',
  '/home?token=synthetic',
  '/security/../home',
  '/es/home',
  '/home#synthetic',
  '/home\\evil',
  '/db-example/cloud/join#synthetic-link',
  '/db-example/cloud/join?token=synthetic',
  '/db-example/cloud/not-a-tenant/not-a-workspace',
])('rejects unsafe return targets %s', (value) => {
  expect(safeReturnTo(value, '/en/')).toBe(value === '/home#synthetic' ? '/home' : null);
});

it('preserves only the allowed device review handle', () => {
  const target = '/es/security/devices/review?requestId=11111111-1111-4111-8111-111111111111';

  expect(safeReturnTo(target, '/es/')).toBe('/security/devices/review?requestId=11111111-1111-4111-8111-111111111111');

  expect(
    safeReturnTo('/security/devices/review?requestId=11111111-1111-4111-8111-111111111111&code=123456', '/es/'),
  ).toBeNull();

  expect(safeReturnTo(`${target}&requestId=synthetic-proof`, '/es/')).toBeNull();
});

it.each(['/welcome', '/welcome/agent'])('resumes a guide step at %s with only its safe query', (path) => {
  for (const query of ['signIn=1', 'signIn=2', 'join=1', 'requestId=11111111-1111-4111-8111-111111111111']) {
    expect(safeReturnTo(`/es${path}?${query}`, '/es/')).toBe(`${path}?${query}`);
  }

  expect(safeReturnTo(`${path}?join=1&scopeId=synthetic`, '/es/')).toBeNull();
  expect(safeReturnTo(`${path}?requestId=invalid`, '/es/')).toBeNull();
});

it('preserves an exact Vault review link across sign-in', () => {
  const target =
    '/security?sample=vault-backup&tenantId=11111111-1111-4111-8111-111111111111' +
    '&scopeId=22222222-2222-4222-8222-222222222222&objectId=33333333-3333-4333-8333-333333333333' +
    '&requestId=44444444-4444-4444-8444-444444444444';

  expect(safeReturnTo(`/es${target}`, '/es/')).toBe(target);
  expect(safeReturnTo(`${target}&requestId=invalid`, '/es/')).toBeNull();
  expect(safeReturnTo(`${target}&returnTo=/home`, '/es/')).toBeNull();
  expect(safeReturnTo(`${target}&kind=family`, '/es/')).toBe(`${target}&kind=family`);
  expect(safeReturnTo(`${target}&kind=personal`, '/es/')).toBeNull();
  expect(safeReturnTo(`${target}&kind=family&kind=family`, '/es/')).toBeNull();
  expect(safeReturnTo(`${target}#extra`, '/es/')).toBeNull();
});

it('preserves only the scoped PIN reset return target through verification', () => {
  const target =
    '/vault/pairing?tenantId=11111111-1111-4111-8111-111111111111' +
    '&scopeId=22222222-2222-4222-8222-222222222222&objectId=33333333-3333-4333-8333-333333333333' +
    '&sample=vault-backup&reset=pin';

  expect(safeReturnTo(target, '/en/')).toBe(target);
  expect(safeReturnTo(`/es${target}&kind=family`, '/es/')).toBe(`${target}&kind=family`);
  expect(safeReturnTo(`${target}&from=personal`, '/en/')).toBe(`${target}&from=personal`);
  expect(safeReturnTo(`${target}&kind=family&from=personal`, '/en/')).toBeNull();
  expect(safeReturnTo(`${target}&pin=123456`, '/en/')).toBeNull();
  expect(safeReturnTo(`${target}&reset=pin`, '/en/')).toBeNull();
  expect(safeReturnTo(`${target}#forgot-pin`, '/en/')).toBeNull();
});

it('preserves the Vault note destination and accepts only its three opaque identifiers', () => {
  const workspace = '/vault';
  const query =
    'tenantId=11111111-1111-4111-8111-111111111111&scopeId=22222222-2222-4222-8222-222222222222&objectId=33333333-3333-4333-8333-333333333333';

  expect(safeReturnTo(workspace, '/es/')).toBe(workspace);
  expect(safeReturnTo(`/es${workspace}?${query}`, '/es/')).toBe(`${workspace}?${query}`);
  expect(safeReturnTo(`${workspace}?${query}&token=synthetic`, '/es/')).toBeNull();
  expect(safeReturnTo(`${workspace}?${query.replace('scopeId=', 'tenantId=')}`, '/es/')).toBeNull();
  expect(safeReturnTo(`${workspace}?${query.replace('-4222-', '-0222-')}`, '/es/')).toBeNull();
  expect(safeReturnTo(`${workspace}?${query}#synthetic`, '/es/')).toBeNull();
  expect(safeReturnTo(`${workspace}?tenantId=missing`, '/es/')).toBeNull();
  expect(safeReturnTo(`/es/vault/unlock?${query}`, '/es/')).toBe(`${workspace}?${query}`);
  expect(safeReturnTo(`/vault/unlock?${query}&returnTo=https://evil.example`, '/es/')).toBeNull();
  expect(safeReturnTo('/vault/unlock', '/es/')).toBeNull();
});

it('guards share loaded state and distinguish identity from full access', async () => {
  const current = signal(snapshot('unverified'));
  const load = vi.fn().mockResolvedValue(undefined);

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: Session,
        useValue: { load, snapshot: current, status: () => 'ready', full: () => current().access === 'full' },
      },
    ],
  });
  const router = TestBed.inject(Router);
  const route = {} as ActivatedRouteSnapshot;
  const state = { url: '/security/sessions' } as RouterStateSnapshot;
  const run = (guard: typeof fullGuard) => TestBed.runInInjectionContext(() => guard(route, state));
  const result1 = await run(fullGuard);

  expect(router.serializeUrl(result1 as ReturnType<Router['parseUrl']>)).toBe('/auth/verify-email');

  const result2 = await run(unverifiedGuard);

  expect(result2).toBe(true);
  current.set(snapshot('recovery'));

  const result3 = await run(enrollmentGuard);

  expect(result3).toBe(true);
  current.set(snapshot('full'));

  const result4 = await run(fullGuard);

  expect(result4).toBe(true);

  const result5 = await run(anonymousGuard);

  expect(router.serializeUrl(result5 as ReturnType<Router['parseUrl']>)).toBe('/home');
  current.set(snapshot('anonymous'));

  const result6 = await run(anonymousGuard);

  expect(result6).toBe(true);

  const result7 = await run(entryGuard);

  expect(router.serializeUrl(result7 as ReturnType<Router['parseUrl']>)).toBe('/auth/sign-in');
});

it('redirects an unavailable former full session to sign-in instead of looping through home', async () => {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: Session,
        useValue: {
          load: async () => undefined,
          snapshot: () => snapshot('full'),
          status: () => 'unavailable',
          full: () => false,
        },
      },
    ],
  });
  const router = TestBed.inject(Router);
  const result = await TestBed.runInInjectionContext(() =>
    fullGuard({} as ActivatedRouteSnapshot, { url: '/home' } as RouterStateSnapshot),
  );

  expect(router.serializeUrl(result as ReturnType<Router['parseUrl']>)).toBe('/auth/sign-in?returnTo=%2Fhome');
});

it('returns to the inline agent review after reauthentication with only the request ID', () => {
  const review = '/welcome/agent?requestId=11111111-1111-4111-8111-111111111111';
  const base = '/en/';

  expect(safeReturnTo(review, base)).toBe(review);
  expect(safeReturnTo('/welcome/agent?signIn=1', base)).toBe('/welcome/agent?signIn=1');
  expect(safeReturnTo(`${review}&code=000000`, base)).toBeNull();
  expect(safeReturnTo('/welcome/agent?requestId=invalid', base)).toBeNull();
});

it('accepts only a Household backup action scoped to a Household', () => {
  const backupTarget =
    '/household/settings/backup?tenantId=11111111-1111-4111-8111-111111111111' +
    '&scopeId=22222222-2222-4222-8222-222222222222&backup=new';

  expect(safeReturnTo(`/es${backupTarget}`, '/es/')).toBe(backupTarget);
  expect(safeReturnTo(`${backupTarget}&returnTo=https://example.test`, '/es/')).toBeNull();
  expect(safeReturnTo(`https://example.test${backupTarget}`, '/es/')).toBeNull();
  expect(safeReturnTo('/household?backup=new', '/es/')).toBeNull();
  expect(safeReturnTo(backupTarget.replace('backup=new', 'backup=/account'), '/es/')).toBeNull();
  expect(safeReturnTo(backupTarget.replace('/settings/backup', ''), '/es/')).toBeNull();
});

it('returns to fixed Household screens without placing a private fragment in a query', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const target = `tenantId=${id}&scopeId=${id}`;

  expect(safeReturnTo(`/en/household/expenses/detail#expense-${id}`, '/en/')).toBe('/household/expenses/detail');
  expect(safeReturnTo(`/es/household/settings/backup?${target}&backup=new`, '/es/')).toBe(
    `/household/settings/backup?${target}&backup=new`,
  );

  expect(safeReturnTo(`/household/expenses/detail?id=${id}`, '/')).toBeNull();
  expect(safeReturnTo(`/household/expenses/detail/${id}`, '/')).toBeNull();
  expect(safeReturnTo(`/household/settings/people?${target}&backup=new`, '/')).toBeNull();
});

it.each([
  ['/vault/words/unlock', '/vault/words'],
  ['/vault/devices#vault=private-identifiers', '/vault/devices'],
  ['/vault/delete#private-identifiers', '/vault/delete'],
  ['/vault/devices?unknown=private-identifiers', null],
  ['/vault/words/unlock?returnTo=https://evil.example', null],
])('keeps the vault settings destination for %s', (path, expected) => {
  expect(safeReturnTo(path, '/en/')).toBe(expected);
});

it('returns from first passkey creation to allowlisted setup and pairing screens', () => {
  expect(firstPasskeyReturnTo('/welcome?returnTo=%2Fpersonal%3Fsetup%3Dweb')).toBe(
    '/welcome?returnTo=%2Fpersonal%3Fsetup%3Dweb',
  );

  expect(firstPasskeyReturnTo('/household/invite#private-invitation')).toBeNull();
  expect(firstPasskeyReturnTo('/vault?returnTo=%2F%2Fexternal.example')).toBeNull();
  expect(firstPasskeyReturnTo('/welcome?returnTo=%2Fhome&code=123456')).toBeNull();
});

it.each([
  ['anonymous', '/es/vault/words', '/passkey/sign-up?returnTo=%2Fvault%2Fwords'],
  ['anonymous', '//outside.example.test', '/passkey/sign-up'],
  ['full', '/vault/words', undefined],
  ['unverified', '/vault/words', undefined],
] as const)('handles a client sign-up navigation for %s with %s', (access, requested, target) => {
  const start = vi.fn();
  const href = vi.fn((_surface: string, path: string) => `https://vault.example.test/es${path}`);

  TestBed.configureTestingModule({
    providers: [
      { provide: Session, useValue: { status: () => 'ready', snapshot: () => snapshot(access) } },
      { provide: SurfaceLinks, useValue: { href } },
      { provide: DocumentNavigation, useValue: { start } },
      { provide: Location, useValue: { prepareExternalUrl: () => '/es/' } },
    ],
  });
  const route = {
    routeConfig: { path: 'sign-up' },
    queryParamMap: convertToParamMap({ returnTo: requested, ignored: 'synthetic' }),
  } as ActivatedRouteSnapshot;

  const allowed = TestBed.runInInjectionContext(() => vaultSignInRedirect(route, {} as RouterStateSnapshot));

  expect(allowed).toBe(target === undefined);

  if (target) {
    expect(href).toHaveBeenCalledWith('vault', target);
    expect(start).toHaveBeenCalledWith(`https://vault.example.test/es${target}`, { replace: true });
  } else {
    expect(start).not.toHaveBeenCalled();
  }
});
