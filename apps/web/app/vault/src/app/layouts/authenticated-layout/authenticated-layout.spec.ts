import { provideHttpClient } from '@angular/common/http';
import { Component, computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { Action } from '@nive/web-angular/auth/shared/action';
import { Session } from '@nive/web-angular/auth/session/session';
import type { Method, SessionSnapshot } from '@nive/web-angular/auth/session/models';

import { ExampleVaultPairingNotices } from '../../db/example-vault-pairing-notices';
import { Menu } from '../../menu/menu';
import { VaultSignOut } from '../../shared/vault/vault-sign-out';
import { VaultSyncStatus } from '../../shared/vault/vault-sync-status';

import { AuthenticatedLayout } from './authenticated-layout';

@Component({ selector: 'app-vault-route-fixture', template: '<h1>Fixture route</h1>' })
class VaultRouteFixture {}

@Component({ selector: 'app-vault-setup-fixture', template: '<h1>Vault setup</h1>' })
class VaultSetupFixture {
  readonly hideAppNavigation = signal(true);
}

afterEach(() => vi.restoreAllMocks());

async function setupLayout(path = '/home', role?: 'admin') {
  const user = signal<NonNullable<SessionSnapshot['user']>>({
    id: '11111111-1111-4111-8111-111111111111',
    email: 'synthetic@example.test',
    emailVerified: true,
    role,
  });
  const method = signal<Method>('password');
  const logout = vi.spyOn(VaultSignOut.prototype, 'run').mockResolvedValue(undefined);

  TestBed.configureTestingModule({
    providers: [
      provideHttpClient(),
      provideRouter([
        {
          path: '',
          component: AuthenticatedLayout,
          children: [
            { path: 'home', component: VaultRouteFixture },
            { path: 'personal/movements', component: VaultRouteFixture },
            { path: 'household/expenses', component: VaultRouteFixture },
            { path: 'vault', component: VaultRouteFixture },
            { path: 'vault/setup', component: VaultSetupFixture },
            { path: 'welcome', component: VaultRouteFixture },
            { path: 'menu', component: Menu },
            { path: 'menu/account', component: Menu, data: { menuSection: 'account' } },
          ],
        },
      ]),
      {
        provide: Session,
        useValue: {
          user,
          snapshot: computed<SessionSnapshot>(() => ({
            authenticated: true,
            user: user(),
            access: 'full',
            method: method(),
            nextStep: null,
          })),
          full: signal(true),
          status: signal('ready'),
          operationVersion: signal(0),
          cancellation: () => new AbortController().signal,
        },
      },
    ],
  });

  TestBed.overrideProvider(ExampleVaultPairingNotices, { useValue: { pending: signal([]) } });
  TestBed.overrideProvider(Action, {
    useValue: { busy: () => false, pending: () => null, error: () => '', errorFocus: () => 0, notice: () => '' },
  });

  const harness = await RouterTestingHarness.create(path);

  return { harness, logout, user, method };
}

it('renders the same four destinations in both navigation landmarks', async () => {
  const { harness } = await setupLayout();
  const root = harness.routeNativeElement!;
  const mobile = [...root.querySelectorAll('nav[appUI="navbar"] a')];
  const desktop = [...root.querySelectorAll('app-sidebar nav a')];

  expect(root.querySelector('header[app-topbar]')).toBeNull();
  expect(mobile.map((link) => link.textContent?.trim())).toEqual(['Home', 'Personal', 'Household', 'Menu']);
  expect(desktop.map((link) => link.textContent?.trim())).toEqual(mobile.map((link) => link.textContent?.trim()));
  expect(new Set(mobile.map((link) => link.querySelector('path')?.getAttribute('d'))).size).toBe(4);
  expect(root.querySelector('nav[appUI="navbar"] a[aria-current="page"]')?.getAttribute('href')).toBe('/home');
});

it.each([
  ['/personal/movements', 'Waiting for backup'],
  ['/household/expenses', 'Waiting for the household backup.'],
])('keeps passive sync notices outside the page layout on %s', async (path, backupMessage) => {
  const { harness } = await setupLayout(path);
  const sync = TestBed.inject(VaultSyncStatus);
  const indicator = harness.routeNativeElement!.querySelector('app-vault-sync-indicator')!;
  const message = indicator.querySelector('[data-sync-status]')!;
  const banner = message.closest('[appUI="alert"]')!;
  const retry = vi.fn();
  let resume!: () => void;

  expect(indicator.children).toHaveLength(1);
  expect(banner.classList.contains('sr-only')).toBe(true);

  sync.setPending(true);

  await harness.fixture.whenStable();

  expect(message.textContent?.trim()).toBe(backupMessage);
  expect(banner.classList.contains('absolute')).toBe(true);
  expect(banner.classList.contains('pointer-events-none')).toBe(true);

  sync.setPending(false);
  sync.show('syncing');
  const waiting = sync.duringLimitWait(() => new Promise<void>((resolve) => (resume = resolve)));

  try {
    await harness.fixture.whenStable();

    expect(message.textContent?.trim()).toBe('Syncing will continue in a moment.');
    expect(indicator.querySelector('[role="status"]')).toBe(message);
    expect(banner.classList.contains('absolute')).toBe(true);
    expect(banner.classList.contains('pointer-events-none')).toBe(true);
    expect(banner.classList.contains('sr-only')).toBe(false);
  } finally {
    resume();

    await waiting;
  }

  sync.show('retry', retry);

  await harness.fixture.whenStable();

  expect(banner.classList.contains('absolute')).toBe(false);
  expect(banner.classList.contains('pointer-events-none')).toBe(false);
  banner.querySelector('button')?.click();
  expect(retry).toHaveBeenCalledOnce();
});

it('adds the admin link only to the desktop sidebar while keeping the current destination', async () => {
  const { harness } = await setupLayout('/home', 'admin');
  const root = harness.routeNativeElement!;
  const sidebar = root.querySelector('app-sidebar')!;

  expect(sidebar.querySelector('a[href="/admin/observability"]')?.textContent?.trim()).toBe('Observability');
  expect(sidebar.querySelector('a[aria-current="page"]')?.getAttribute('href')).toBe('/home');
  expect(root.querySelector('nav[appUI="navbar"] a[href="/admin/observability"]')).toBeNull();
  expect(root.querySelector('header[app-topbar]')).toBeNull();
});

it.each(['/vault', '/menu/account'])('marks Menu current for %s', async (path) => {
  const { harness } = await setupLayout(path);

  expect(
    harness.routeNativeElement!.querySelector('nav[appUI="navbar"] a[aria-current="page"]')?.getAttribute('href'),
  ).toBe('/menu');
});

it.each(['/welcome', '/vault/setup'])('keeps a sign-out action and hides navigation on %s', async (path) => {
  const { harness, logout } = await setupLayout(path);
  const root = harness.routeNativeElement!;

  expect(root.querySelectorAll('app-sidebar, nav[appUI="navbar"]')).toHaveLength(0);
  expect(root.querySelectorAll('main h1')).toHaveLength(1);
  expect(root.querySelector('a[href$="#workspace-main"]')?.textContent?.trim()).toBe('Skip to content');

  const button = root.querySelector('header button') as HTMLButtonElement;

  expect(button.textContent?.trim()).toBe('Sign out');

  expect(button.disabled).toBe(false);

  button.click();

  expect(logout).toHaveBeenCalledOnce();
});

it('puts six actions on Menu and signs out through the shared action', async () => {
  const { harness, logout } = await setupLayout('/menu');
  const root = harness.routeNativeElement!;
  const items = [...root.querySelectorAll('main li')];

  expect(root.querySelector('main h1')?.textContent?.trim()).toBe('Menu');
  expect(items.map((item) => item.textContent?.trim())).toEqual([
    'Your AI assistant',
    'Security',
    'Your account',
    'Preferences',
    'Help and privacy',
    'Sign out',
  ]);

  expect(items.flatMap((item) => [...item.querySelectorAll('a')].map((link) => link.getAttribute('href')))).toEqual([
    '/welcome/agent',
    '/menu/security',
    '/menu/account',
    '/menu/preferences',
    '/menu/help',
  ]);

  const button = items[5].querySelector('button')!;

  expect(button.disabled).toBe(false);
  expect(button.querySelector('.menu-chevron')).toBeNull();

  button.click();

  expect(logout).toHaveBeenCalledOnce();
});

it('shows Observability after Security only for an admin browser session', async () => {
  const { harness, user, method } = await setupLayout('/menu');
  const root = harness.routeNativeElement!;
  const observability = () => root.querySelector('main a[href="/admin/observability"]');

  expect(observability()).toBeNull();

  user.update((current) => ({ ...current, role: 'admin' }));

  await harness.fixture.whenStable();

  const link = observability();

  expect(link?.textContent?.trim()).toBe('Observability');
  expect(link?.closest('li')?.previousElementSibling?.textContent?.trim()).toBe('Security');

  method.set('local-agent');

  await harness.fixture.whenStable();

  expect(observability()).toBeNull();
});
