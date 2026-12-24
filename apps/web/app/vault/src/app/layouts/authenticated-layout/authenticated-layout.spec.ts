import { provideHttpClient } from '@angular/common/http';
import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { Session } from '@nive/web-angular/auth/session/session';

import { VaultSession } from '../../shared/vault/vault-session';

import { AuthenticatedLayout } from './authenticated-layout';

@Component({ selector: 'app-vault-route-fixture', template: '<h1>Fixture route</h1>' })
class VaultRouteFixture {}

async function setupLayout() {
  const user = signal({
    id: '11111111-1111-4111-8111-111111111111',
    email: 'synthetic@example.test',
    emailVerified: true,
  });
  const resumable = signal(false);
  const vault = {
    knownBindings: () => [{}],
    canResume: resumable,
    lockExplicitly: vi.fn(() => resumable.set(false)),
  };

  TestBed.configureTestingModule({
    providers: [
      provideHttpClient(),
      provideRouter([
        {
          path: '',
          component: AuthenticatedLayout,
          children: [
            { path: 'home', component: VaultRouteFixture },
            { path: 'account', component: VaultRouteFixture },
          ],
        },
      ]),
      {
        provide: Session,
        useValue: {
          user,
          full: signal(true),
          status: signal('ready'),
          operationVersion: signal(0),
          cancellation: () => new AbortController().signal,
        },
      },
    ],
  });

  TestBed.overrideProvider(VaultSession, { useValue: vault });

  const harness = await RouterTestingHarness.create('/home');

  return { harness, resumable, vault };
}

it('keeps primary navigation icons distinct and shortens the mobile Personal label', async () => {
  const { harness } = await setupLayout();
  const links = [...harness.routeNativeElement!.querySelectorAll('nav[appUI="navbar"] a')];

  expect(links.map((link) => link.textContent?.trim())).toEqual(['Home', 'Personal', 'Household', 'Vault']);
  expect(new Set(links.map((link) => link.querySelector('path')?.getAttribute('d'))).size).toBe(links.length);
  expect(harness.routeNativeElement!.querySelector('app-sidebar a[href="/personal"]')?.textContent?.trim()).toBe(
    'Personal finances',
  );
});

it('offers to lock an open vault in the account menu', async () => {
  const { harness, resumable, vault } = await setupLayout();
  const lockButtons = () =>
    [...(harness.routeNativeElement?.querySelectorAll('button') ?? [])].filter(
      (button) => button.textContent?.trim() === 'Lock vault',
    );

  expect(lockButtons()).toHaveLength(0);
  resumable.set(true);

  await harness.fixture.whenStable();

  expect(lockButtons().length).toBeGreaterThan(0);
  lockButtons()[0].click();

  await harness.fixture.whenStable();

  expect(vault.lockExplicitly).toHaveBeenCalledOnce();
  expect(lockButtons()).toHaveLength(0);
});
