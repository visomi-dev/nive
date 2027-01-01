import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, RouterOutlet, type Routes } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { legacyVaultProduct, niveVaultProduct } from '@visomi-stack/shared-db';
import { Session } from '@nive/web-angular/auth/session/session';

import { vaultRoutes as appRoutes } from '../app.routes';
import type { VaultAddress } from '../db/vault-contracts';
import { VaultProfile } from '../db/vault-profile';
import { VaultResource } from '../db/vault-resource';
import { VaultWorkspace } from '../db/vault-workspace';
import { VaultWorkspaces } from '../db/vault-workspaces';
import { VaultSyncStatus } from '../shared/vault/vault-sync-status';

import { VaultNavigation, vaultSetupReturn } from './vault-navigation';
import { vaultRoutes } from './vault-routes';

@Component({
  selector: 'app-setup-redirect-fixture',
  template: '<router-outlet />',
  imports: [RouterOutlet],
  providers: [VaultWorkspace, VaultNavigation],
})
class WorkspaceFixture {
  readonly workspace = inject(VaultWorkspace);
}

@Component({ template: '' })
class VaultViewFixture {}

const target = { product: 'synthetic-example' as const, tenantId: 'tenant', scopeId: 'scope', objectId: 'ledger' };
const binding = { method: 'passkey-prf', use: 'personal' as const };

async function setup(url: string, { online = true, open = false, hasHousehold = false } = {}) {
  const discover = vi.fn<() => Promise<typeof target | null>>().mockResolvedValue(null);
  const discoverHousehold = vi.fn(async () => ({ target: hasHousehold ? target : null, hasPersonal: hasHousehold }));
  const synchronize = vi.fn();
  const routerRoutes: Routes = appRoutes
    .find((route) => route.children)!
    .children!.map(({ path, matcher, data }) => ({
      path,
      matcher,
      data,
      component: WorkspaceFixture,
    }));

  const vaultRoute = routerRoutes.find(({ path }) => path === 'vault')!;

  vaultRoute.children = vaultRoutes[0].children!.map(({ path, pathMatch, data, canActivate }) => ({
    path,
    pathMatch,
    data,
    canActivate,
    component: VaultViewFixture,
  }));

  TestBed.configureTestingModule({
    providers: [
      provideRouter(routerRoutes),
      {
        provide: Session,
        useValue: {
          full: () => online,
          user: () => ({ id: 'synthetic-owner' }),
          offlineOwnerId: () => 'synthetic-owner',
          operationVersion: () => 0,
          cancellation: signal(new AbortController().signal),
        },
      },
      {
        provide: VaultWorkspaces,
        useValue: {
          page: signal(null),
          deleting: signal(null),
          loadFailure: signal(null),
          personalTarget: discover,
          resolveTarget: async (address: VaultAddress) => ({ ...address, product: legacyVaultProduct }),
          discoverPersonal: async () => {
            const workspace = await discover();

            return { target: workspace, pendingSetup: false };
          },
          householdTarget: discoverHousehold,
          load: vi.fn(),
          verifiedEnrollment: async () => ({ phase: 'enrolled', binding }),
          reset: vi.fn(),
        },
      },
      {
        provide: VaultProfile,
        useValue: {
          hydrate: async () => undefined,
          current: () => ({}),
          rpId: () => window.location.hostname,
          resumeBackup: vi.fn(),
          reset: vi.fn(),
        },
      },
      {
        provide: VaultSyncStatus,
        useValue: {
          networkOnline: () => online,
          reset: vi.fn(),
          setPending: vi.fn(),
          track: (work: () => Promise<void>) => work(),
        },
      },
      {
        provide: VaultResource,
        useValue: {
          recovery: { pin: signal('') },
          vault: {
            release: vi.fn(),
            localLatestBinding: async () => binding,
            localAlternate: async () => undefined,
            recheckWaiting: vi.fn(),
            pendingHousehold: vi.fn(() => undefined),
            hasWaitingPin: () => false,
            canResume: () => open,
          },
          ready: () => open,
          membership: () => (hasHousehold ? { registry: { phase: 'ready' } } : null),
          pending: () => false,
          synchronized: () => false,
          conflict: () => false,
          verifiedCursor: () => null,
          resume: vi.fn(),
          synchronize,
          close: vi.fn(),
          lockScope: vi.fn(),
        },
      },
    ],
  });

  const harness = await RouterTestingHarness.create();
  const { workspace } = await harness.navigateByUrl(url, WorkspaceFixture);

  await harness.fixture.whenStable();

  return { workspace, discover, discoverHousehold, synchronize, harness, router: TestBed.inject(Router) };
}

it.each([
  [
    '/personal?setup=local&entry=welcome#movements',
    '/welcome?returnTo=%2Fpersonal%3Fsetup%3Dlocal%26entry%3Dwelcome%23movements',
  ],
  ['/home', '/welcome'],
])('redirects from %s only after successful empty discovery', async (path, destination) => {
  const { workspace, discover, router } = await setup(path);
  let finish!: (value: null) => void;

  discover.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const discovery = workspace.detectPersonal(true);

  expect(router.url).toBe(path);
  finish(null);

  await discovery;

  expect(router.url).toBe(destination);
});

it('redirects a fresh account from Household', async () => {
  const { router } = await setup('/household');

  await vi.waitFor(() => expect(router.url).toBe('/welcome?returnTo=%2Fhousehold'));
});

it('uses verified Home discovery once when entering Welcome and discovers again on retry', async () => {
  const { workspace, discover, harness } = await setup('/home');

  await workspace.detectPersonal(true);

  const welcomeWorkspace = harness.routeDebugElement!.injector.get(VaultWorkspace);

  await welcomeWorkspace.detectPersonal(true);

  expect(discover).toHaveBeenCalledTimes(1);
  expect(welcomeWorkspace.bindingLoaded()).toBe(true);

  await welcomeWorkspace.detectPersonal(true);

  expect(discover).toHaveBeenCalledTimes(2);
});

it.each([false, true])('keeps a configured personal vault on the requested page when open = %s', async (open) => {
  const { workspace, discover, router } = await setup('/personal', { open });

  discover.mockResolvedValueOnce(target);

  await workspace.detectPersonal(true);

  expect(workspace.enrolled()).toBe(true);
  expect(router.url).toBe('/personal');
});

it('keeps Personal available after failed online discovery', async () => {
  const { workspace, discover, router } = await setup('/personal');
  const failure = new HttpErrorResponse({ status: 0 });

  discover.mockRejectedValueOnce(failure);

  await expect(workspace.detectPersonal()).rejects.toBe(failure);

  expect(router.url).toBe('/personal');
});

it('does not redirect Personal when the offline profile has no retained vault', async () => {
  const { workspace, router } = await setup('/personal', { online: false });

  await workspace.detectPersonal();

  expect(router.url).toBe('/personal');
});

it.each(['/vault', '/welcome', '/welcome/agent'])('allows setup itself at %s without a redirect loop', async (path) => {
  const { router, workspace } = await setup(path);

  if (path !== '/vault') {
    await workspace.detectPersonal(true);
  }

  expect(router.url).toBe(path);
});

it.each([
  { page: '/vault', product: legacyVaultProduct },
  { page: '/vault/devices', product: niveVaultProduct },
])('preserves the selected address when switching to $page/unlock and back', async ({ page, product }) => {
  const address = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    objectId: '33333333-3333-4333-8333-333333333333',
  };
  const selected = { ...address, product };
  const query = new URLSearchParams(address);
  const { harness, router } = await setup(`${page}?${query}`);
  const vaultPage = harness.routeDebugElement!.injector.get(VaultNavigation);

  await vaultPage.switchView(true, selected);

  expect(router.url).toBe(`${page}/unlock?${query}`);

  const unlockPage = harness.routeDebugElement!.injector.get(VaultNavigation);

  await unlockPage.switchView(false, selected);

  expect(router.url).toBe(`${page}?${query}`);
});

it.each(['/vault', '/vault/onboarding', '//external.example', 'https://external.example/personal'])(
  'rejects %s as a setup return target',
  (path) => expect(vaultSetupReturn(path)).toBeNull(),
);

it('reads the synced version when a Household editor resumes an open vault', async () => {
  const { synchronize, workspace } = await setup('/household/expenses/recurring', { open: true, hasHousehold: true });

  await vi.waitFor(() => expect(synchronize).toHaveBeenCalledWith(target, false));

  expect(workspace.vaultReady()).toBe(true);
});

it('accepts a Household read navigation once and rediscovers when the target changes', async () => {
  const { discoverHousehold, harness, workspace } = await setup('/household', { open: true, hasHousehold: true });
  const navigation = harness.routeDebugElement!.injector.get(VaultNavigation);
  const accept = vi.spyOn(navigation, 'acceptView');

  await vi.waitFor(() => expect(workspace.busy()).toBe(false));

  await harness.navigateByUrl('/household/settings', WorkspaceFixture);

  expect(accept).toHaveBeenCalledTimes(1);
  expect(discoverHousehold).toHaveBeenCalledTimes(1);

  await harness.navigateByUrl('/household/settings?objectId=other', WorkspaceFixture);

  await vi.waitFor(() => expect(discoverHousehold).toHaveBeenCalledTimes(2));

  expect(accept).toHaveBeenCalledTimes(2);
});

it('releases the open Personal ledger when an internal link changes the requested target', async () => {
  const { discover, harness, workspace } = await setup('/personal', { open: true });

  discover.mockResolvedValueOnce(target);

  await workspace.detectPersonal(true);

  await harness.navigateByUrl('/personal?objectId=other', WorkspaceFixture);

  expect(workspace.privateResource.lockScope).toHaveBeenCalledOnce();
});
