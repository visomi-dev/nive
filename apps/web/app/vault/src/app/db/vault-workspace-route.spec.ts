/* eslint-disable max-lines -- Vault route cases share the real router and workspace fixture. */
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Location } from '@angular/common';
import { provideLocationMocks } from '@angular/common/testing';
import { Component, computed, signal, type Provider } from '@angular/core';
import { By } from '@angular/platform-browser';
import { TestBed } from '@angular/core/testing';
import { NavigationStart, provideRouter, Router, RouterOutlet, type Route } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { filter, firstValueFrom } from 'rxjs';
import { emptyLedger, addAccount } from '@nive/finance';
import { createHouseholdLedger, householdLedgerObjectId, type HouseholdLedger } from '@nive/household';
import {
  vaultPolicy,
  legacyVaultProduct,
  VaultError,
  type MembershipRecord,
  type VaultState,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { Navigation } from '@nive/web-angular/shared/navigation';
import { Session } from '@nive/web-angular/auth/session/session';

import { LedgerChanges } from '../finance/personal/ledger-changes';
import { LedgerStore } from '../finance/personal/ledger-store';
import { Household } from '../household/household';
import { HouseholdApi } from '../household/household-api';
import { HouseholdDirectoryState } from '../household/household-directory';
import { householdMatcher } from '../household/household-route';
import { HouseholdChecklist } from '../household/purchases/household-checklist';
import { HouseholdStore } from '../household/household-store';
import { saveWelcomePlan } from '../onboarding/welcome/welcome-save';
import { DatabaseHttp } from '../shared/db/http';
import { VaultUnlockPaused } from '../shared/db/vault-retry';
import { UnlockCapabilities } from '../shared/vault/unlock-capabilities';
import { VaultSyncStatus } from '../shared/vault/vault-sync-status';
import { VaultNavigation } from '../vault/vault-navigation';
import { VaultPage } from '../vault/vault-page';
import { vaultRoutes } from '../vault/vault-routes';
import { BrowserRealtimeSession } from '../shared/realtime/browser-realtime-session';

import { HouseholdSaveDeferred, vaultAddress, vaultLocalKey, type VaultObject } from './vault-contracts';
import type { CheckedMembership } from './example-membership';
import { membershipRemoval } from './vault-membership-removal';
import { VaultWorkspace } from './vault-workspace';
import { RecoveryEnrollmentStatus, keepAllRecoveryWords, recoveryBackupReady } from './recovery-enrollment-status';
import { VaultProfile } from './vault-profile';
import { VaultWorkspaces } from './vault-workspaces';
import { PendingUploadError, VaultResource, type VaultTarget } from './vault-resource';

@Component({ selector: 'app-test-persistence-layout', imports: [RouterOutlet], template: '<router-outlet />' })
class TestLayout {}

const a: VaultTarget = {
  product: 'synthetic-example' as const,
  tenantId: '11111111-1111-4111-8111-111111111111',
  scopeId: '22222222-2222-4222-8222-222222222222',
  objectId: '33333333-3333-4333-8333-333333333333',
};
const b: VaultTarget = {
  product: 'synthetic-example' as const,
  tenantId: '44444444-4444-4444-8444-444444444444',
  scopeId: '55555555-5555-4555-8555-555555555555',
  objectId: '66666666-6666-4666-8666-666666666666',
};
const url = (target: VaultTarget, path = '/vault') => `${path}?${new URLSearchParams(vaultAddress(target))}`;

function fixture(
  guard: () => boolean | Promise<boolean> = () => true,
  support = 'available',
  enrolled = true,
  method: WrappingContext['method'] = 'passkey-prf',
) {
  const owner = { id: '77777777-7777-4777-8777-777777777777' };
  const cancellation = new AbortController();
  const sessionVersion = signal(0);
  let unlocked = new AbortController();
  const prf = signal(support);
  const capabilities = { prf, unavailable: vi.fn(() => prf.set('unavailable')) };
  const state = signal<VaultState>('locked');
  const plaintext = signal('');
  const enrollment: WrappingContext | undefined = enrolled
    ? {
        key: { ...vaultLocalKey(a), generation: 1 },
        ownerId: owner.id,
        deviceId: '88888888-8888-4888-8888-888888888888',
        method,
        ...(method === 'passkey-prf' && { use: 'personal' as const }),
        methodId: 'AQ',
        origin: document.location.origin,
      }
    : undefined;
  const access = enrollment && {
    deviceId: enrollment.deviceId,
    registry: {
      key: enrollment.key,
      epoch: 1,
      phase: 'ready' as 'ready' | 'rotating',
      devices: [] as { id: string }[],
    },
    verified: {
      head: { key: enrollment.key, members: new Map(), pin: { checkpoint: 'synthetic-checkpoint' } },
      records: [] as MembershipRecord[],
    },
  };
  const lock = vi.fn(() => {
    unlocked.abort();
    unlocked = new AbortController();
    state.set('locked');
    plaintext.set('');
  });
  const ready = computed(() => state() === 'ready');
  const guardVault = () => ready;
  const privateResource = {
    recovery: { pin: signal(''), passphrase: signal(''), status: new RecoveryEnrollmentStatus() },
    vault: {
      state,
      cancellation: () => unlocked.signal,
      release: lock,
      localLatestBinding: vi.fn(async (): Promise<WrappingContext | undefined> => enrollment),
      localAlternate: vi.fn(async () => undefined),
      recheckWaiting: vi.fn(),
      hasWaitingPin: vi.fn(() => false),
      pendingHousehold: vi.fn(() => undefined),
      prepareWaitingPin: vi.fn(),
      ready: computed(() => state() === 'ready'),
      canResume: () => state() === 'ready',
      plaintext,
      lock,
      lockExplicitly: lock,
    },
    householdBlocksEnabled: signal(false),
    householdUnreadable: signal(false),
    object: signal<VaultObject>({ text: null, revision: 0 }),
    pending: signal(false),
    volatileWrite: signal(false),
    volatileRetryBlocked: signal(false),
    draftAuthorizationLost: signal(false),
    synchronized: signal(false),
    ready,
    conflict: signal(false),
    batchOutcomeUnknown: () => false,
    competingSave: () => false,
    keptLedgerCopy: () => undefined,
    syncQuotaRejected: () => false,
    pinRetirement: () => null,
    pinRecoveryConflict: () => null,
    verifiedCursor: signal<number | null>(null),
    membership: signal(access ?? null),
    recoveryReminder: () => null,
    checkRecoveryReminder: async () => undefined,
    close: vi.fn(),
    lockScope: lock,
    resume: vi.fn<VaultResource['resume']>(async () => undefined),
    unlock: vi.fn(async (_target: VaultTarget, _rpId: string, _initialize: boolean, _pin?: Uint8Array) => {
      privateResource.synchronized.set(false);
      state.set('ready');
      plaintext.set('Synthetic private A');
    }),
    save: vi.fn<VaultResource['save']>(async () => undefined),
    savePersonalLedger: vi.fn<VaultResource['savePersonalLedger']>(async () => undefined),
    enrollWithMethod: vi.fn(async () => undefined),
    changeAccess: vi.fn<VaultResource['changeAccess']>(async () => undefined),
    guard: guardVault,
    readObject: vi.fn<() => Promise<void>>(async () => undefined),
    useSynchronized: vi.fn(async () => undefined),
    synchronize: vi.fn(async (_target: VaultTarget, _flush?: boolean): Promise<void> => undefined),
  };
  const requests: { path: string; body: unknown; signal?: AbortSignal }[] = [];
  const api = {
    async vault(path: string, body?: unknown, abortSignal?: AbortSignal) {
      requests.push({ path, body, signal: abortSignal });

      if (path === '/policy') {
        return {
          objectBackups: true,
          policy: vaultPolicy(legacyVaultProduct),
          origin: document.location.origin,
          rpId: document.location.hostname,
        };
      }

      throw new Error('unexpected_fixture_request');
    },
  };
  const stopWatching = vi.fn();
  const personalTarget = vi.fn(async () => a);
  const householdTarget = vi.fn(async () => ({ target: a, hasPersonal: true, isDefault: true }));
  const verifyRecoveryAccount = vi.fn<VaultWorkspaces['verifyRecoveryAccount']>(async () => undefined);
  const watchVault = vi.fn((_proof: () => Promise<unknown>, notify: (cursor: number) => void) => {
    queueMicrotask(() => notify(0));

    return stopWatching;
  });

  const householdRoute: Route = { matcher: householdMatcher, data: { householdVault: true }, component: VaultPage };

  TestBed.configureTestingModule({
    providers: [
      { provide: UnlockCapabilities, useValue: capabilities },
      { provide: BrowserRealtimeSession, useValue: { watchVault, vaultPairingChanges: vi.fn() } },
      provideLocationMocks(),
      provideRouter([
        {
          path: '',
          canActivateChild: [guard],
          component: TestLayout,
          children: [
            { ...vaultRoutes[0].children![0], path: 'vault', runGuardsAndResolvers: 'paramsOrQueryParamsChange' },
            { path: 'vault/devices', data: { vaultSection: 'devices' }, component: VaultPage },
            { path: 'vault/words', data: { vaultSection: 'words' }, component: VaultPage },
            householdRoute,
            {
              path: 'personal',
              data: { personalVault: true, offlinePersonal: true },
              component: VaultPage,
              children: [
                { path: '', component: TestLayout },
                { path: 'accounts/detail', component: TestLayout },
              ],
            },
            { path: 'home', data: { personalVault: true }, component: VaultPage },
          ],
        },
      ]),
      {
        provide: Session,
        useValue: {
          user: () => owner,
          full: () => true,
          operationVersion: sessionVersion,
          cancellation: () => cancellation.signal,
          load: async () => undefined,
        },
      },
    ],
  });

  const providers = [
    VaultWorkspace,
    HouseholdStore,
    LedgerChanges,
    LedgerStore,
    VaultProfile,
    VaultNavigation,
    {
      provide: VaultWorkspaces,
      useValue: {
        personalTarget,
        householdTarget,
        resolveTarget: async (address: Omit<VaultTarget, 'product'>) => ({ ...address, product: legacyVaultProduct }),
        verifyRecoveryAccount,
        deleting: signal(null),
        loadFailure: signal(null),
        page: signal(null),
        reset: vi.fn(),
        verifiedEnrollment: async (binding?: WrappingContext) => binding && { phase: 'enrolled', binding },
        enrollment: vi.fn(async (_target: VaultTarget, binding?: WrappingContext) => {
          return binding ? { phase: 'enrolled', binding } : { phase: 'empty' };
        }),
      },
    },
    { provide: DatabaseHttp, useValue: api },
    { provide: VaultResource, useValue: privateResource },
  ];

  TestBed.overrideComponent(VaultPage, { set: { providers } });

  return {
    privateResource,
    requests,
    capabilities,
    watchVault,
    stopWatching,
    personalTarget,
    householdTarget,
    verifyRecoveryAccount,
    sessionVersion,
    renderHousehold(overrides: Provider[] = []) {
      householdRoute.component = Household;
      TestBed.overrideComponent(Household, {
        set: {
          providers: [
            ...providers,
            HouseholdChecklist,
            {
              provide: HouseholdDirectoryState,
              useValue: { directory: () => null, canManage: () => false, failure: () => false, refresh: vi.fn() },
            },
            ...overrides,
          ],
        },
      });
    },
  };
}

afterEach(() => vi.restoreAllMocks());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

async function navigateBacked(harness: RouterTestingHarness, address = url(a)) {
  await harness.navigateByUrl(address);

  const page = workspace(harness);

  await vi.waitFor(() => expect(page.available() && !page.busy()).toBe(true));

  return page;
}

it('stops automatically retrying a held edit after a permanent rejection', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);

  await page.unlock();

  f.privateResource.synchronize.mockClear();
  f.privateResource.synchronize.mockImplementation(async () => {
    f.privateResource.volatileRetryBlocked.set(true);

    throw new VaultError('unsupported-version');
  });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    f.privateResource.pending.set(true);
    f.privateResource.volatileWrite.set(true);
    TestBed.tick();

    await vi.advanceTimersByTimeAsync(3_000);

    TestBed.tick();

    await vi.advanceTimersByTimeAsync(12_000);

    TestBed.tick();

    expect(f.privateResource.synchronize).toHaveBeenCalledTimes(1);
    expect(f.privateResource.pending()).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])(
  'returns from an explicit Household backup to the default selection (same: %s)',
  async (same) => {
    const f = fixture();

    f.householdTarget.mockResolvedValueOnce({ target: a, hasPersonal: true, isDefault: same });
    f.householdTarget.mockResolvedValueOnce({ target: b, hasPersonal: true, isDefault: true });
    f.watchVault.mockReturnValue(f.stopWatching);
    f.privateResource.verifiedCursor.set(1);

    const harness = await RouterTestingHarness.create();
    const selection = new URLSearchParams({ tenantId: a.tenantId, scopeId: a.scopeId });

    await harness.navigateByUrl(`/household/settings/backup?${selection}`);

    const page = workspace(harness);

    await vi.waitFor(() => expect(page.available() && !page.busy()).toBe(true));

    await page.unlock();

    await harness.fixture.whenStable();

    expect(page.vaultReady()).toBe(true);
    expect(f.watchVault).toHaveBeenCalledOnce();

    const requestsBefore = f.requests.length;
    const reconciliationsBefore = f.privateResource.synchronize.mock.calls.length;

    await harness.navigateByUrl('/household');

    if (same) {
      expect(page.vaultReady()).toBe(true);
      expect(f.householdTarget).toHaveBeenCalledOnce();
      expect(f.watchVault).toHaveBeenCalledOnce();
      expect(f.stopWatching).not.toHaveBeenCalled();
      expect(f.requests).toHaveLength(requestsBefore);
      expect(f.privateResource.synchronize).toHaveBeenCalledTimes(reconciliationsBefore);
    } else {
      await vi.waitFor(() => expect(page.target()).toEqual(b));

      expect(f.householdTarget).toHaveBeenCalledTimes(2);
      expect(f.stopWatching).toHaveBeenCalledOnce();
      expect(page.vaultReady()).toBe(false);
    }
  },
);

it.each(['current', 'stale'] as const)(
  'opens a Household editor during reconciliation and queues a %s ledger save',
  async (revision) => {
    const f = fixture();
    const target = { ...a, objectId: householdLedgerObjectId };
    const ledger = createHouseholdLedger('MXN', { id: crypto.randomUUID(), name: 'Synthetic owner' });
    const pull = deferred<undefined>();

    f.householdTarget.mockResolvedValue({ target, hasPersonal: true, isDefault: true });
    f.watchVault.mockReturnValue(f.stopWatching);
    f.privateResource.verifiedCursor.set(1);
    f.privateResource.object.set({ text: JSON.stringify(ledger), household: ledger, revision: 1 });

    const harness = await RouterTestingHarness.create('/household');
    const page = workspace(harness);
    const store = harness.fixture.debugElement.query(By.directive(VaultPage)).injector.get(HouseholdStore);

    await vi.waitFor(() => expect(page.available() && !page.busy()).toBe(true));

    await page.unlock();

    await harness.fixture.whenStable();

    f.privateResource.synchronized.set(true);
    f.privateResource.synchronize.mockReturnValueOnce(pull.promise);
    f.watchVault.mock.lastCall![1](0);
    TestBed.tick();

    expect(page.busy()).toBe(true);

    await harness.navigateByUrl('/household/expenses/add');

    expect(f.householdTarget).toHaveBeenCalledOnce();
    expect(f.stopWatching).not.toHaveBeenCalled();
    expect(store.canSave()).toBe(true);

    const commit = vi.fn();

    f.privateResource.save.mockImplementation(async (_target, _text, _revision, authorize) => {
      authorize?.();
      commit();
    });

    const rename = () => ({ ...ledger, name: 'Synthetic new name' });
    const saving = store.save(rename);

    expect(store.canSave()).toBe(false);
    expect(f.privateResource.save).not.toHaveBeenCalled();

    await expect(store.save(rename)).rejects.toMatchObject({ code: 'unavailable' });

    if (revision === 'stale') {
      const synced = { ...ledger, name: 'Synthetic synced name' };

      f.privateResource.object.set({ text: JSON.stringify(synced), household: synced, revision: 2 });
      pull.resolve(undefined);

      await expect(saving).rejects.toMatchObject({ code: 'revision-conflict' });

      expect(commit).not.toHaveBeenCalled();
    } else {
      pull.resolve(undefined);

      await expect(saving).resolves.toBeUndefined();

      expect(commit).toHaveBeenCalledOnce();
    }

    expect(f.privateResource.save).toHaveBeenCalledExactlyOnceWith(
      target,
      JSON.stringify(rename()),
      1,
      expect.any(Function),
      { editDraft: false },
    );
  },
);

async function openHouseholdAddForm() {
  const f = fixture();

  f.renderHousehold();
  f.watchVault.mockReturnValue(f.stopWatching);

  const resource = f.privateResource;
  const target = { ...a, objectId: householdLedgerObjectId };
  const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
  const member = { id: crypto.randomUUID(), name: 'Synthetic member' };
  const ledger: HouseholdLedger = { ...createHouseholdLedger('MXN', owner), version: 3, members: [owner, member] };

  const show = (value: HouseholdLedger, revision: number) =>
    resource.object.set({ text: JSON.stringify(value), household: value, revision });

  f.householdTarget.mockResolvedValue({ target, hasPersonal: true, isDefault: true });
  resource.householdBlocksEnabled.set(true);
  resource.verifiedCursor.set(1);
  show(ledger, 1);

  const harness = await RouterTestingHarness.create('/household');
  const household = () => harness.fixture.debugElement.query(By.directive(Household));
  const page = household().injector.get(VaultWorkspace);

  await vi.waitFor(() => expect(page.available() && !page.busy()).toBe(true));

  await page.unlock();

  resource.synchronized.set(true);
  harness.detectChanges();

  await harness.navigateByUrl('/household/expenses/add');

  const component = () => harness.routeNativeElement!.querySelector('app-household-ledger-view')!;
  const form = () => component().querySelector('form')!;
  const input = (name: string) => form().querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const store = () => household().injector.get(HouseholdStore);
  const submit = async () => {
    await vi.waitFor(() => expect(store().canSave()).toBe(true));

    form().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    harness.detectChanges();

    await vi.waitFor(() => expect(page.busy()).toBe(false));

    await harness.fixture.whenStable();

    harness.detectChanges();
  };

  input('amount').value = '30.75';
  input('description').value = 'Synthetic local expense';

  return { harness, page, resource, ledger, show, input, store, submit, member };
}

it('keeps the form and its entry ID after an unanswered Household publish', async () => {
  const { harness, input, resource, show, store, submit } = await openHouseholdAddForm();

  input('description').value = '  Synthetic local expense  ';

  resource.save.mockImplementationOnce(async (_target, _text, _revision, authorize) => {
    authorize?.();
    resource.pending.set(true);

    throw new HouseholdSaveDeferred('publish', new HttpErrorResponse({ status: 0 }));
  });

  await submit();

  expect(harness.routeNativeElement?.textContent).toContain('A Household upload is waiting to sync.');
  expect(harness.routeNativeElement?.textContent).not.toMatch(/was saved|couldn’t save/i);
  expect(store().ledger()?.expenses).toEqual([]);

  const queued = JSON.parse(resource.save.mock.calls[0][1]) as HouseholdLedger;

  expect(queued.expenses[0].description).toBe('Synthetic local expense');
  show(queued, 2);
  resource.pending.set(false);
  harness.detectChanges();

  await submit();

  expect(resource.save).toHaveBeenCalledOnce();
  expect(store().ledger()?.expenses).toEqual(queued.expenses);
  expect(harness.routeNativeElement?.textContent).toContain('Synthetic local expense');
  expect(harness.routeNativeElement?.querySelector('input[name="description"]')).toBeNull();
});

it('shows the pending publish when returning to the Household form and the entry after sync', async () => {
  const { harness, resource, show, store, submit } = await openHouseholdAddForm();

  resource.save.mockImplementationOnce(async () => {
    resource.pending.set(true);
    resource.synchronized.set(false);

    throw new HouseholdSaveDeferred('publish', new HttpErrorResponse({ status: 0 }));
  });

  await submit();

  await harness.navigateByUrl('/household');

  await harness.navigateByUrl('/household/expenses/add');

  expect(harness.routeNativeElement?.textContent).toContain('A Household upload is waiting to sync.');
  expect(harness.routeNativeElement?.textContent).not.toMatch(/was saved|couldn’t save/i);
  expect(store().canSave()).toBe(false);

  const queued = JSON.parse(resource.save.mock.calls[0][1]) as HouseholdLedger;

  resource.synchronize.mockImplementationOnce(async (_target, flush) => {
    expect(flush).toBe(true);
    show(queued, 2);
    resource.pending.set(false);
    resource.synchronized.set(true);
  });

  TestBed.inject(VaultSyncStatus).retry();

  await vi.waitFor(() => expect(store().ledger()?.expenses).toEqual(queued.expenses));

  await harness.navigateByUrl('/household/expenses');

  expect(harness.routeNativeElement?.textContent).not.toContain('A Household upload is waiting to sync.');
  expect(harness.routeNativeElement?.textContent).toContain('Synthetic local expense');
});

it('keeps the Household entry in the form after an interrupted stage and saves it on retry', async () => {
  const { harness, resource, input, show, store, submit } = await openHouseholdAddForm();

  resource.save.mockImplementationOnce(async () => {
    resource.pending.set(true);

    throw new HouseholdSaveDeferred('stage', new HttpErrorResponse({ status: 0 }));
  });

  await submit();

  expect(harness.routeNativeElement?.textContent).toContain('Your details are still in this form.');
  expect(harness.routeNativeElement?.textContent).not.toContain('Your household change was saved.');
  expect(input('description').value).toBe('Synthetic local expense');
  expect(store().ledger()?.expenses).toEqual([]);

  resource.pending.set(false);
  resource.save.mockImplementationOnce(async (_target, text) => {
    show(JSON.parse(text) as HouseholdLedger, 2);

    return 'synchronized';
  });

  await submit();

  const [first, second] = resource.save.mock.calls.map(([, text]) => JSON.parse(text) as HouseholdLedger);

  expect(second.expenses).toEqual(first.expenses);
  expect(store().ledger()?.expenses).toEqual(first.expenses);
});

it('keeps typed values through a Household conflict and saves both members’ entries after reload', async () => {
  const { harness, page, resource, ledger, show, input, store, submit, member } = await openHouseholdAddForm();
  const remote = {
    id: crypto.randomUUID(),
    date: input('date').value,
    payerId: member.id,
    amountMinor: '1100',
    description: 'Synthetic other member expense',
  };
  const synced = { ...ledger, expenses: [remote] };

  resource.save.mockImplementationOnce(async () => {
    show(synced, 2);
    resource.conflict.set(true);
    resource.pending.set(true);

    return Promise.reject(new HttpErrorResponse({ status: 409, error: { error: 'sync_conflict' } }));
  });

  await submit();

  expect(harness.routeNativeElement?.textContent).toContain(
    'We couldn’t verify what changed. You can discard the local copy.',
  );

  expect(store().ledger()?.expenses).toEqual([remote]);
  expect(input('amount').value).toBe('30.75');
  expect(input('description').value).toBe('Synthetic local expense');
  expect(store().canSave()).toBe(false);

  resource.useSynchronized.mockImplementationOnce(async () => {
    resource.pending.set(false);
    resource.conflict.set(false);
  });

  await page.discardConflict();

  resource.save.mockImplementationOnce(async (_target, text, revision) => {
    expect(revision).toBe(2);
    show(JSON.parse(text) as HouseholdLedger, 3);

    return 'synchronized';
  });

  await submit();

  const attempted = JSON.parse(resource.save.mock.calls[0][1]) as HouseholdLedger;

  expect(store().ledger()?.expenses).toEqual([remote, ...attempted.expenses]);
});

it.each(['unlock', 'resume'] as const)('reconciles after %s without a realtime notification', async (action) => {
  const f = fixture();

  f.watchVault.mockImplementation(() => f.stopWatching);

  if (action === 'resume') {
    f.privateResource.resume.mockImplementationOnce(async () => {
      f.privateResource.vault.state.set('ready');

      return undefined;
    });
  }

  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);

  if (action === 'unlock') {
    await page.unlock();
  }

  await harness.fixture.whenStable();

  expect(f.watchVault).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.any(Function), {
    checkOnFirstConnection: false,
  });

  expect(f.privateResource.synchronize).toHaveBeenCalledExactlyOnceWith(a, false);
});

it('uses the realtime watcher to reconcile an already verified local replica', async () => {
  const f = fixture();

  f.watchVault.mockImplementation(() => f.stopWatching);
  f.privateResource.resume.mockImplementationOnce(async () => {
    f.privateResource.verifiedCursor.set(1);
    f.privateResource.vault.state.set('ready');

    return undefined;
  });

  const harness = await RouterTestingHarness.create();

  await navigateBacked(harness);

  await harness.fixture.whenStable();

  expect(f.watchVault).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.any(Function), {
    checkOnFirstConnection: true,
  });

  expect(f.privateResource.synchronize).not.toHaveBeenCalled();

  f.watchVault.mock.calls[0][1](0);

  await harness.fixture.whenStable();

  expect(f.privateResource.synchronize).toHaveBeenCalledExactlyOnceWith(a, false);
});

it('keeps the ledger read-only while the open workspace verifies its local replica', async () => {
  const f = fixture();
  const resume = deferred<undefined>();
  const resource = f.privateResource;

  f.watchVault.mockImplementation(() => f.stopWatching);
  resource.resume.mockImplementationOnce(() => {
    resource.object.set({ text: JSON.stringify(emptyLedger()), revision: 1 });
    resource.verifiedCursor.set(1);
    resource.vault.state.set('ready');

    return resume.promise;
  });

  const harness = await RouterTestingHarness.create();

  await harness.navigateByUrl(url(a));

  const page = workspace(harness);
  const ledger = emptyLedger();
  const authorize = vi.fn();

  try {
    await vi.waitFor(() => expect(page.vaultReady()).toBe(true));

    expect(page.interactiveBusy()).toBe(true);
    expect(resource.object()?.revision).toBe(1);
    expect(page.canWriteObject()).toBe(false);
  } finally {
    resume.resolve(undefined);

    await harness.fixture.whenStable();
  }

  await vi.waitFor(() => expect(page.canWriteObject()).toBe(true));

  await page.savePersonalLedger(ledger, 1, authorize);

  expect(resource.savePersonalLedger).toHaveBeenCalledExactlyOnceWith(a, ledger, 1, expect.any(Function), {
    online: true,
    beforeWrite: undefined,
  });
});

it('coalesces Vault hints, preserves the outbox, and checks for missed updates after joining again', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);
  const header = TestBed.inject(VaultSyncStatus);

  await page.unlock();

  f.privateResource.verifiedCursor.set(1);

  await harness.fixture.whenStable();

  expect(f.privateResource.synchronize).toHaveBeenCalledWith(a, false);
  f.privateResource.synchronize.mockClear();
  const invalidate = f.watchVault.mock.calls[0][1];

  invalidate(1);
  invalidate(1);

  await harness.fixture.whenStable();

  expect(f.privateResource.synchronize).not.toHaveBeenCalled();

  f.privateResource.pending.set(true);
  invalidate(3);
  invalidate(2);

  await harness.fixture.whenStable();

  expect(f.privateResource.synchronize).not.toHaveBeenCalled();

  const pull = deferred<void>();

  f.privateResource.synchronize.mockImplementationOnce(async () => {
    await pull.promise;

    f.privateResource.verifiedCursor.set(3);
    f.privateResource.synchronized.set(true);
  });

  f.privateResource.pending.set(false);
  TestBed.tick();

  expect(header.phase()).toBe('syncing');
  expect(f.privateResource.synchronize).toHaveBeenCalledExactlyOnceWith(a, false);
  invalidate(3);
  invalidate(2);
  pull.resolve();

  await harness.fixture.whenStable();

  expect(header.phase()).toBe('synced');
  expect(f.watchVault).toHaveBeenCalledTimes(1);
  expect(f.privateResource.synchronize).toHaveBeenCalledTimes(1);

  page.lock();

  await harness.fixture.whenStable();

  expect(header.phase()).toBe('idle');
  expect(f.stopWatching).toHaveBeenCalledOnce();

  await page.unlock();

  await harness.fixture.whenStable();

  expect(f.watchVault).toHaveBeenCalledTimes(2);
  expect(f.privateResource.synchronize).toHaveBeenCalledTimes(2);
  expect(f.privateResource.synchronize).toHaveBeenLastCalledWith(a, false);
});

const expiredSync = () => new HttpErrorResponse({ status: 409, error: { error: 'operation_expired' } });
const expiredSyncNotice = 'The time to retry this change expired.';

it.each(['synced', 'pending', 'conflict', 'idle'] as const)(
  'reconciles a failed pull notice after a retry ending in %s',
  async (result) => {
    const f = fixture();
    const harness = await RouterTestingHarness.create();
    const page = await navigateBacked(harness);
    const sync = TestBed.inject(VaultSyncStatus);

    f.privateResource.synchronize.mockRejectedValueOnce(expiredSync());

    await page.unlock();

    await harness.fixture.whenStable();

    expect(sync.phase()).toBe('retry');
    const failure = page.notice();

    expect(failure).toContain(expiredSyncNotice);

    f.privateResource.synchronize.mockImplementationOnce(async () => {
      f.privateResource.pending.set(result === 'pending');
      f.privateResource.conflict.set(result === 'conflict');
      f.privateResource.synchronized.set(result !== 'idle');
    });

    sync.retry();

    await harness.fixture.whenStable();

    expect(f.privateResource.synchronize).toHaveBeenCalledTimes(2);
    expect(sync.phase()).toBe(result === 'idle' ? 'idle' : 'synced');
    expect(page.notice()).toBe(result === 'synced' ? '' : failure);
  },
);

it.each(['failure', 'confirmation'] as const)('keeps a membership %s after a successful pull', async (outcome) => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);
  const sync = TestBed.inject(VaultSyncStatus);
  const confirmation = 'Device removed.';

  await page.unlock();

  await harness.fixture.whenStable();

  if (outcome === 'failure') {
    f.privateResource.changeAccess.mockRejectedValueOnce(expiredSync());
  }

  const checkpoint = f.privateResource.membership()!.verified.head.pin.checkpoint;

  const committed = await page.changeMembership({ ids: [b.objectId], checkpoint }, confirmation);
  const notice = page.notice();

  expect(committed).toBe(outcome === 'confirmation');
  expect(notice).toContain(outcome === 'confirmation' ? confirmation : expiredSyncNotice);

  f.privateResource.synchronize.mockImplementationOnce(async () => f.privateResource.synchronized.set(true));
  f.watchVault.mock.lastCall![1](1);

  await harness.fixture.whenStable();

  expect(sync.phase()).toBe('synced');
  expect(page.notice()).toBe(notice);
});

it('keeps the failed pull notice when a cancelled retry settles', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);
  const sync = TestBed.inject(VaultSyncStatus);
  const pull = deferred<void>();

  f.privateResource.synchronize.mockRejectedValueOnce(expiredSync());

  await page.unlock();

  await harness.fixture.whenStable();

  const failure = page.notice();

  expect(failure).toContain(expiredSyncNotice);

  f.privateResource.synchronize.mockImplementationOnce(async () => {
    await pull.promise;

    f.privateResource.synchronized.set(true);
  });

  sync.retry();

  await vi.waitFor(() => expect(sync.phase()).toBe('syncing'));

  page.lock();
  TestBed.tick();

  expect(page.busy()).toBe(false);
  pull.resolve();

  await harness.fixture.whenStable();

  expect(sync.phase()).toBe('idle');
  expect(page.notice()).toBe(failure);
});

it('reserves recovery setup while a background Vault pull finishes', async () => {
  const f = fixture();

  f.watchVault.mockImplementation(() => f.stopWatching);

  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);

  await page.unlock();

  await vi.waitFor(() => expect(f.watchVault).toHaveBeenCalled());

  await vi.waitFor(() => expect(page.busy()).toBe(false));

  const blocked = deferred<undefined>();

  f.privateResource.synchronize.mockClear();
  f.privateResource.synchronize.mockReturnValueOnce(blocked.promise);
  f.watchVault.mock.lastCall![1](0);

  await vi.waitFor(() => expect(page.busy()).toBe(true));

  expect(page.interactiveBusy()).toBe(false);

  const recovery = page.enrollRecovery();

  expect(page.interactiveBusy()).toBe(true);
  expect(f.privateResource.enrollWithMethod).not.toHaveBeenCalled();

  blocked.resolve(undefined);

  await recovery;

  expect(f.privateResource.enrollWithMethod).toHaveBeenCalledExactlyOnceWith(a, 'passkey-prf');
  expect(page.notice()).toBe('');
});

it('keeps PIN entry focused and editable during a background Vault pull', async () => {
  const { privateResource, watchVault, stopWatching } = fixture(undefined, 'unavailable', true, 'pin-argon2id');

  watchVault.mockImplementation(() => stopWatching);

  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness, url(a, '/vault/words'));

  page.pinDraft.set('048261');

  await page.unlockWithPin();

  await vi.waitFor(() => expect(privateResource.synchronize).toHaveBeenCalledOnce());

  await harness.fixture.whenStable();

  const input = harness.routeNativeElement!.querySelector<HTMLInputElement>('#recovery-pin')!;
  const pull = deferred<undefined>();

  input.focus();
  input.value = '048';
  input.dispatchEvent(new Event('input'));

  expect(input.ownerDocument.activeElement).toBe(input);
  expect(page.recoveryPin()).toBe('048');

  privateResource.synchronize.mockReturnValueOnce(pull.promise);
  watchVault.mock.lastCall![1](0);

  try {
    await vi.waitFor(() => expect(page.busy()).toBe(true));

    harness.detectChanges();

    expect(page.interactiveBusy()).toBe(false);
    expect(input.disabled).toBe(false);
    expect(input.ownerDocument.activeElement).toBe(input);

    input.value += '261';
    input.dispatchEvent(new Event('input'));

    expect(page.recoveryPin()).toBe('048261');
  } finally {
    pull.resolve(undefined);
  }

  await harness.fixture.whenStable();

  expect(page.busy()).toBe(false);
  expect(input.disabled).toBe(false);
  expect(input.ownerDocument.activeElement).toBe(input);
  expect(input.value).toBe('048261');
});

it.each([false, true])('keeps the backup setup and PIN through reconciliation (rotation = %s)', async (rotating) => {
  const { privateResource, watchVault, stopWatching } = fixture(undefined, 'unavailable', true, 'pin-argon2id');

  watchVault.mockImplementation(() => stopWatching);

  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness, url(a, '/vault/words'));

  page.pinDraft.set('048261');

  await page.unlockWithPin();

  await vi.waitFor(() => expect(privateResource.synchronize).toHaveBeenCalledOnce());

  const host = harness.routeNativeElement!;
  const input = () => host.querySelector<HTMLInputElement>('#recovery-pin');

  await vi.waitFor(() => expect(input()?.disabled).toBe(false));

  input()!.value = '048';
  input()!.dispatchEvent(new Event('input'));

  expect(page.recoveryPin()).toBe('048');

  const access = privateResource.membership()!;
  const key = { ...access.registry.key, generation: rotating ? 2 : 1 };
  const pull = deferred<undefined>();

  privateResource.synchronize.mockClear();

  if (rotating) {
    privateResource.synchronize.mockImplementationOnce(async () => {
      privateResource.membership.set({ ...access, registry: { ...access.registry, phase: 'rotating' } });
    });
  }

  privateResource.synchronize.mockImplementationOnce(async () => {
    await pull.promise;

    privateResource.membership.set({
      ...access,
      registry: { ...access.registry, key },
      verified: {
        ...access.verified,
        head: { ...access.verified.head, key, members: new Map([['backup', { memberKind: 'recovery' }]]) },
      },
    });
  });

  watchVault.mock.lastCall![1](0);

  await vi.waitFor(() => expect(privateResource.synchronize).toHaveBeenCalledTimes(rotating ? 2 : 1));

  expect(page.busy()).toBe(true);
  expect(page.vaultReady()).toBe(true);
  expect(Boolean(input())).toBe(!rotating);

  pull.resolve(undefined);

  await vi.waitFor(() => expect(page.busy()).toBe(false));

  await harness.fixture.whenStable();

  expect(input()?.value).toBe('048');
  expect(input()?.disabled).toBe(false);
});

async function reviewDeviceRemoval() {
  const f = fixture();

  f.watchVault.mockImplementation(() => f.stopWatching);

  const access = f.privateResource.membership()!;
  const id = '99999999-9999-4999-8999-999999999999';
  const challenge = { ownerId: '77777777-7777-4777-8777-777777777777' };

  f.privateResource.membership.set({
    ...access,
    registry: { ...access.registry, devices: [{ id }] },
    verified: {
      ...access.verified,
      head: {
        ...access.verified.head,
        members: new Map([
          [access.deviceId, { challenge }],
          [id, { challenge, memberKind: 'device' }],
        ]),
      },
    },
  });

  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness, url(a, '/vault/devices'));

  await page.unlock();

  await harness.fixture.whenStable();

  const host = harness.routeNativeElement!;
  const dialog = host.querySelector('dialog#vault-access-dialog') as HTMLDialogElement;

  Object.defineProperties(dialog, {
    showModal: { value: () => dialog.setAttribute('open', '') },
    close: { value: () => dialog.removeAttribute('open') },
  });

  host.querySelector<HTMLButtonElement>(`#vault-revoke-${id}`)!.click();

  await harness.fixture.whenStable();

  const confirm = [...dialog.querySelectorAll('button')].find(
    (button) => button.textContent.trim() === 'I no longer use it',
  )!;

  const cancel = [...dialog.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Cancel')!;

  const startPull = () => {
    const pull = deferred<undefined>();

    f.privateResource.synchronize.mockReturnValueOnce(pull.promise);
    f.watchVault.mock.lastCall![1](0);
    TestBed.tick();
    expect(page.busy()).toBe(true);
    expect(page.interactiveBusy()).toBe(false);

    return () => pull.resolve(undefined);
  };

  return { ...f, harness, page, dialog, confirm, cancel, id, startPull };
}

async function openHouseholdMembershipSettings(section: 'people' | 'backup') {
  const f = fixture();
  const resource = f.privateResource;
  const target = { ...a, objectId: householdLedgerObjectId };
  const memberId = b.tenantId;
  const checkpoint = resource.membership()!.verified.head.pin.checkpoint;
  const roster = signal({
    role: 'owner',
    self: a.tenantId,
    members: [
      { id: a.tenantId, role: 'owner' },
      { id: memberId, role: 'member' },
    ],
    invites: [],
  });
  const review = deferred<{ ids: string[]; checkpoint: string }>();
  const request = vi.fn(() => review.promise);
  const refresh = vi.fn(async () => {
    roster.update((current) => ({ ...current, members: current.members.filter(({ id }) => id !== memberId) }));
  });

  f.renderHousehold([
    { provide: HouseholdApi, useValue: { request } },
    {
      provide: HouseholdDirectoryState,
      useValue: { directory: roster, canManage: () => true, failure: () => false, refresh },
    },
  ]);

  TestBed.overrideTemplate(
    Household,
    section === 'people'
      ? '<app-household-members ownerLabel="Synthetic owner" [ledgerReady]="true" />'
      : '<app-household-recovery />',
  );

  f.householdTarget.mockResolvedValue({ target, hasPersonal: true, isDefault: true });
  f.watchVault.mockReturnValue(f.stopWatching);
  resource.verifiedCursor.set(1);

  const harness = await RouterTestingHarness.create(`/household/settings/${section}`);
  const page = harness.fixture.debugElement.query(By.directive(Household)).injector.get(VaultWorkspace);

  await vi.waitFor(() => expect(page.available() && !page.busy()).toBe(true));

  await page.unlock();

  await harness.fixture.whenStable();

  const button = (label: string) =>
    [...harness.routeNativeElement!.querySelectorAll('button')].find((item) => item.textContent.trim() === label)!;
  const startPull = (finish?: () => void) => {
    const pull = deferred<undefined>();

    resource.synchronize.mockImplementationOnce(async () => {
      await pull.promise;

      finish?.();
      resource.synchronized.set(true);
    });

    f.watchVault.mock.lastCall![1](0);
    TestBed.tick();

    expect(page.busy()).toBe(true);
    expect(page.interactiveBusy()).toBe(false);

    return () => pull.resolve(undefined);
  };

  return { ...f, resource, target, memberId, checkpoint, review, request, refresh, page, harness, button, startPull };
}

it('honors the native Household removal click when a background pull starts during activation', async () => {
  const { harness, button, startPull, page, resource, request, review, memberId, checkpoint, target, refresh } =
    await openHouseholdMembershipSettings('people');
  const notice = 'Household access updated. Check whether you need new recovery words.';
  const decision = { ids: [b.objectId], checkpoint };

  await page.changeMembership({ ids: [], checkpoint: '' }, notice);

  resource.changeAccess.mockClear();

  button('Remove member').click();

  await harness.fixture.whenStable();

  const confirm = button('Remove from Household');

  expect(confirm.disabled).toBe(false);
  expect(page.notice()).toBe(notice);

  const finishPull = startPull();

  try {
    harness.detectChanges();

    // Native activation is suppressed if the button became disabled during the press.
    confirm.click();
    review.resolve(decision);

    expect(resource.changeAccess).not.toHaveBeenCalled();
  } finally {
    finishPull();
  }

  await vi.waitFor(() => expect(page.busy()).toBe(false));

  await harness.fixture.whenStable();

  const screen = harness.routeNativeElement!;

  expect({
    reviewRequests: request.mock.calls.length,
    membershipWrites: resource.changeAccess.mock.calls.length,
    directoryRefreshes: refresh.mock.calls.length,
    memberRows: screen.querySelectorAll('app-household-members li').length,
    confirmationOpen: Boolean(screen.querySelector('#household-remove-heading')),
    confirmationDisabled: screen.contains(confirm) ? confirm.disabled : null,
    alert: screen.querySelector('app-household-members [role="alert"]')?.textContent ?? null,
    notice: page.notice(),
    sync: TestBed.inject(VaultSyncStatus).displayPhase(),
  }).toEqual({
    reviewRequests: 1,
    membershipWrites: 1,
    directoryRefreshes: 1,
    memberRows: 1,
    confirmationOpen: false,
    confirmationDisabled: null,
    alert: null,
    notice,
    sync: 'synced',
  });

  expect(resource.changeAccess).toHaveBeenCalledExactlyOnceWith(target, {
    ...decision,
    householdMemberId: memberId,
    retrySignal: expect.any(AbortSignal),
  });
});

it.each(['current review', 'cancel', 'leave', 'new checkpoint'] as const)(
  'handles a confirmed Household removal during a background pull (%s)',
  async (outcome) => {
    const f = await openHouseholdMembershipSettings('people');
    const { harness, checkpoint, memberId, resource, target, button } = f;
    const review = { ids: [b.objectId], checkpoint };
    const write = vi.fn();
    const access = resource.membership()!;

    resource.membership.set({
      ...access,
      verified: {
        ...access.verified,
        head: { ...access.verified.head, members: new Map([[b.objectId, { challenge: { ownerId: memberId } }]]) },
      },
    });

    resource.changeAccess.mockImplementation(async (_target, decision) => {
      membershipRemoval(resource.membership() as unknown as CheckedMembership, decision);
      write();
    });

    button('Remove member').click();

    await harness.fixture.whenStable();

    button('Remove from Household').click();
    expect(f.request).toHaveBeenCalledOnce();

    const finishPull = f.startPull(() => {
      if (outcome !== 'new checkpoint') {
        return;
      }

      const current = resource.membership()!;

      resource.membership.set({
        ...current,
        verified: { ...current.verified, head: { ...current.verified.head, pin: { checkpoint: 'new-checkpoint' } } },
      });
    });

    try {
      f.review.resolve(review);

      await vi.waitFor(() => expect(f.page.interactiveBusy()).toBe(true));

      expect(resource.changeAccess).not.toHaveBeenCalled();

      if (outcome === 'cancel') {
        button('Cancel').click();
      } else if (outcome === 'leave') {
        await harness.navigateByUrl('/home');
      }
    } finally {
      finishPull();
    }

    await vi.waitFor(() => expect(f.page.busy()).toBe(false));

    await harness.fixture.whenStable();

    if (outcome === 'current review') {
      expect(resource.changeAccess).toHaveBeenCalledExactlyOnceWith(target, {
        ...review,
        householdMemberId: memberId,
        retrySignal: expect.any(AbortSignal),
      });

      expect(write).toHaveBeenCalledOnce();
      expect(f.refresh).toHaveBeenCalledOnce();
      expect(harness.routeNativeElement!.querySelector('#household-remove-heading')).toBeNull();
    } else {
      expect(write).not.toHaveBeenCalled();
      expect(f.refresh).not.toHaveBeenCalled();
    }

    if (outcome === 'new checkpoint') {
      expect(resource.changeAccess).toHaveBeenCalledExactlyOnceWith(target, {
        ...review,
        householdMemberId: memberId,
        retrySignal: expect.any(AbortSignal),
      });

      expect(harness.routeNativeElement!.querySelector('app-household-members [role="alert"]')?.textContent).toContain(
        'We couldn’t remove this member. Try again.',
      );
    } else if (outcome !== 'current review') {
      expect(resource.changeAccess).not.toHaveBeenCalled();
    }
  },
);

it.each(['stay', 'leave', 'cannot start', 'operation rejected'])(
  'handles a reviewed Household backup retirement after account verification (%s)',
  async (action) => {
    const f = await openHouseholdMembershipSettings('backup');
    const { harness, resource, checkpoint, memberId } = f;
    const oldId = b.objectId;
    const newId = b.scopeId;
    const access = resource.membership()!;
    const verification = deferred<undefined>();

    resource.membership.set({
      ...access,
      registry: {
        ...access.registry,
        devices: [oldId, newId].map((id) => ({ id, ownerId: memberId, approvedAt: '2026-01-01T00:00:00Z' })),
      },
      verified: {
        ...access.verified,
        records: [oldId, newId].map((deviceId) => ({
          payload: { change: { kind: 'approve', memberKind: 'recovery', proof: { deviceId } } },
        })) as MembershipRecord[],
      },
    });

    f.verifyRecoveryAccount.mockReturnValueOnce(verification.promise);
    harness.detectChanges();
    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('app-household-recovery app-more-options [app-action-row]')!
      .click();

    harness.detectChanges();

    const select = harness.routeNativeElement!.querySelector<HTMLSelectElement>('#household-old-backup')!;

    select.value = oldId;
    select.dispatchEvent(new Event('change'));
    select.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(f.verifyRecoveryAccount).toHaveBeenCalledOnce();

    if (action === 'cannot start') {
      vi.spyOn(f.page, 'changeMembership').mockResolvedValueOnce(false);
      verification.resolve(undefined);

      await harness.fixture.whenStable();

      expect(harness.routeNativeElement!.querySelector('app-household-recovery [role="alert"]')?.textContent).toContain(
        'We couldn’t open your vault. Try again later.',
      );

      expect(select.value).toBe(oldId);
      expect(resource.changeAccess).not.toHaveBeenCalled();

      return;
    }

    if (action === 'operation rejected') {
      resource.changeAccess.mockRejectedValueOnce(new VaultError('revision-conflict'));
    }

    const finishPull = f.startPull();

    try {
      verification.resolve(undefined);

      await vi.waitFor(() => expect(f.page.interactiveBusy()).toBe(true));

      expect(resource.changeAccess).not.toHaveBeenCalled();

      if (action === 'leave') {
        await harness.navigateByUrl('/home');
      }
    } finally {
      finishPull();
    }

    await vi.waitFor(() => expect(f.page.busy()).toBe(false));

    if (action === 'operation rejected') {
      expect(f.page.notice()).toContain('There’s a newer encrypted change.');
      expect(harness.routeNativeElement!.querySelector('app-household-recovery [role="alert"]')).toBeNull();
    }

    if (action === 'leave') {
      expect(resource.changeAccess).not.toHaveBeenCalled();
    } else {
      expect(resource.changeAccess).toHaveBeenCalledExactlyOnceWith(f.target, {
        recoveryReplacement: { oldId, newId, checkpoint, memberBackup: true },
      });
    }
  },
);

it('honors a device removal tap as background reconciliation starts', async () => {
  const { privateResource, harness, dialog, confirm, id, startPull } = await reviewDeviceRemoval();

  expect(confirm.disabled).toBe(false);
  const finishPull = startPull();

  // Deliver the tap even if change detection has caught up and disabled the button.
  confirm.dispatchEvent(new MouseEvent('click'));
  confirm.dispatchEvent(new MouseEvent('click'));

  expect(privateResource.changeAccess).not.toHaveBeenCalled();

  finishPull();

  await harness.fixture.whenStable();

  expect(privateResource.changeAccess).toHaveBeenCalledExactlyOnceWith(
    a,
    expect.objectContaining({ ids: [id], lostOrStolen: false }),
  );

  expect(dialog.open).toBe(false);
});

it.each(['cancel', 'lock', 'sign out', 'checkpoint change'])('drops queued removal after %s', async (action) => {
  const { privateResource, harness, page, dialog, confirm, cancel, sessionVersion, startPull } =
    await reviewDeviceRemoval();
  const finishPull = startPull();

  confirm.click();

  await harness.fixture.whenStable();

  expect(dialog.querySelector('[role="status"]')?.textContent.trim()).toBe('Updating vault access…');
  expect(cancel.disabled).toBe(false);

  switch (action) {
    case 'cancel':
      cancel.click();
      expect(dialog.open).toBe(false);
      break;
    case 'lock':
      page.lock();
      break;
    case 'sign out':
      sessionVersion.update((version) => version + 1);
      break;
    case 'checkpoint change': {
      const access = privateResource.membership()!;

      privateResource.membership.set({
        ...access,
        verified: { ...access.verified, head: { ...access.verified.head, pin: { checkpoint: 'new-checkpoint' } } },
      });
      break;
    }
  }

  finishPull();

  await vi.waitFor(() => expect(page.busy()).toBe(false));

  expect(privateResource.changeAccess).not.toHaveBeenCalled();
  expect(harness.routeNativeElement?.querySelector('#vault-access-dialog [role="status"]')).toBeNull();

  if (action === 'checkpoint change') {
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Vault access could not be updated.');
  }
});

it.each(['before confirmation', 'while queued'])(
  'releases a reviewed removal when sync is rate-limited %s',
  async (when) => {
    TestBed.configureTestingModule({ providers: [DatabaseHttp, provideHttpClient(), provideHttpClientTesting()] });

    const { privateResource, harness, page, dialog, confirm, cancel, startPull } = await reviewDeviceRemoval();
    const finishPull = startPull();
    const rateLimit = async () => {
      const response = expect(TestBed.inject(DatabaseHttp).vault('/policy')).rejects.toMatchObject({ status: 429 });

      TestBed.inject(HttpTestingController)
        .expectOne('/api/vault/policy')
        .flush(null, {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'Retry-After': '60' },
        });

      await response;
    };

    try {
      if (when === 'before confirmation') {
        await rateLimit();
      }

      confirm.click();

      if (when === 'while queued') {
        await harness.fixture.whenStable();

        expect(dialog.querySelector('[role="status"]')?.textContent.trim()).toBe('Updating vault access…');
        expect(cancel.disabled).toBe(false);

        await rateLimit();
      }

      await vi.waitFor(() => {
        expect(dialog.querySelector('[role="alert"]')?.textContent ?? '').toContain(
          'Vault access could not be updated.',
        );
      });

      expect(dialog.querySelector('[role="status"]')).toBeNull();
      expect(cancel.disabled).toBe(false);
      expect(page.busy()).toBe(true);
      expect(page.interactiveBusy()).toBe(false);
      expect(privateResource.changeAccess).not.toHaveBeenCalled();
    } finally {
      finishPull();
    }

    await vi.waitFor(() => expect(page.busy()).toBe(false));

    expect(privateResource.changeAccess).not.toHaveBeenCalled();
  },
);

it('shows progress while the membership read is pending and the existing alert if it fails', async () => {
  const { privateResource, harness, dialog, confirm, cancel } = await reviewDeviceRemoval();
  const read = deferred<undefined>();

  privateResource.changeAccess.mockImplementationOnce(async () => {
    await read.promise;

    throw new Error('synthetic roster read failure');
  });

  confirm.click();
  confirm.click();

  await harness.fixture.whenStable();

  expect(privateResource.changeAccess).toHaveBeenCalledOnce();
  expect(dialog.querySelector('[role="status"]')?.textContent.trim()).toBe('Updating vault access…');
  expect(cancel.disabled).toBe(true);

  read.resolve(undefined);

  await vi.waitFor(() => {
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Vault access could not be updated.');
  });

  expect(dialog.querySelector('[role="status"]')).toBeNull();
  expect(cancel.disabled).toBe(false);
});

it('visibly blocks device removal while another interactive operation is running', async () => {
  const { privateResource, harness, page, dialog, confirm } = await reviewDeviceRemoval();
  const enrollment = deferred<undefined>();

  privateResource.enrollWithMethod.mockReturnValueOnce(enrollment.promise);

  const saving = page.enrollRecovery();

  await harness.fixture.whenStable();

  expect(confirm.disabled).toBe(true);
  expect(dialog.querySelector('[role="status"]')?.textContent.trim()).toBe(
    'Wait for the current vault action to finish.',
  );

  enrollment.resolve(undefined);

  await saving;

  expect(privateResource.changeAccess).not.toHaveBeenCalled();
});

it('saves a Personal ledger change between two background pulls', async () => {
  const f = fixture();

  f.watchVault.mockImplementation(() => f.stopWatching);

  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);

  await page.unlock();

  await harness.fixture.whenStable();

  const resource = f.privateResource;
  const first = deferred<undefined>();
  const second = deferred<undefined>();
  const hint = f.watchVault.mock.lastCall![1];

  resource.synchronized.set(true);
  resource.synchronize.mockClear();
  resource.synchronize.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  hint(0);
  TestBed.tick();

  expect(page.busy()).toBe(true);
  expect(page.interactiveBusy()).toBe(false);

  const ledger = emptyLedger();
  const authorize = vi.fn();
  const saved = page.savePersonalLedger(ledger, 1, authorize).catch((error: unknown) => error);

  hint(0);
  first.resolve(undefined);

  // Process the queued hint as soon as the first pull releases the workspace.
  for (let turn = 0; turn < 20 && page.busy() && !page.interactiveBusy(); turn++) {
    await Promise.resolve();
  }

  TestBed.tick();
  second.resolve(undefined);

  await expect(saved).resolves.toBeUndefined();

  expect(resource.savePersonalLedger).toHaveBeenCalledExactlyOnceWith(a, ledger, 1, expect.any(Function), {
    online: true,
    beforeWrite: undefined,
  });
});

it('saves a quick expense once when a background pull republishes the same ledger', async () => {
  const f = fixture();
  const resource = f.privateResource;
  const pull = deferred<void>();
  const accountId = '99999999-9999-4999-8999-999999999999';
  const requestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const date = '2026-12-08';
  const ledger = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic account',
    currency: 'MXN',
    openingMinor: '0',
  });
  const before = { text: JSON.stringify(ledger), revision: 1 };

  f.watchVault.mockImplementation(() => f.stopWatching);

  const harness = await RouterTestingHarness.create('/home');
  const page = workspace(harness);
  const store = harness.routeDebugElement!.query(By.directive(VaultPage)).injector.get(LedgerStore);

  await page.detectPersonal();

  await page.openPersonal();

  await harness.fixture.whenStable();

  resource.synchronized.set(true);
  resource.object.set(before);
  resource.synchronize.mockImplementationOnce(async () => {
    await pull.promise;

    resource.object.set({ ...before });
  });

  resource.savePersonalLedger.mockImplementation(async (_target, updated, revision, authorize) => {
    authorize();
    resource.object.set({ text: JSON.stringify(updated), revision: revision + 1 });
  });

  f.watchVault.mock.lastCall![1](0);
  TestBed.tick();

  const save = () =>
    saveWelcomePlan(
      store,
      requestId,
      date,
      () => [
        {
          kind: 'add_transaction',
          movementId: requestId,
          movement: { kind: 'expense', accountId, amountMinor: '1280', date, note: '' },
        },
      ],
      { authorize: () => true, compareReceipt: true },
    );

  expect(page.busy()).toBe(true);
  expect(page.canWriteObject()).toBe(true);

  const saving = save();

  try {
    await vi.waitFor(() => expect(page.interactiveBusy()).toBe(true));

    expect(resource.savePersonalLedger).not.toHaveBeenCalled();
  } finally {
    pull.resolve();
  }

  await expect(saving).resolves.toBeUndefined();

  await expect(save()).resolves.toBeUndefined();

  expect(resource.savePersonalLedger).toHaveBeenCalledOnce();
  expect(store.ledger()?.movements.map(({ id }) => id)).toEqual([requestId]);
});

it('announces syncing while an online write is queued and its upload has yet to start', async () => {
  const f = fixture();

  f.watchVault.mockImplementation(() => f.stopWatching);

  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);
  const sync = TestBed.inject(VaultSyncStatus);
  const queued = deferred<void>();
  const release = deferred<void>();

  await page.unlock();

  f.privateResource.synchronized.set(true);
  f.privateResource.savePersonalLedger.mockImplementationOnce(async () => {
    f.privateResource.pending.set(true);
    queued.resolve();

    await release.promise;
  });

  f.privateResource.synchronize.mockImplementationOnce(async () => {
    f.privateResource.pending.set(false);

    return undefined;
  });

  const save = page.savePersonalLedger(emptyLedger(), 0, () => undefined);

  await queued.promise;

  TestBed.tick();

  try {
    expect(f.privateResource.synchronize).not.toHaveBeenCalled();
    expect(sync.displayPhase()).toBe('syncing');
  } finally {
    release.resolve();

    await save;
  }

  await harness.fixture.whenStable();

  expect(sync.displayPhase()).toBe('synced');
});

it('releases a locked vault from background reconciliation before the network settles', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);
  const pending = deferred<undefined>();

  f.privateResource.synchronize.mockImplementationOnce(() => pending.promise);

  await page.unlock();

  await vi.waitFor(() => expect(page.busy()).toBe(true));

  page.vault.lock();
  TestBed.tick();

  expect(page.vaultReady()).toBe(false);
  expect(page.enrolled()).toBe(true);
  expect(page.hasBinding()).toBe(true);
  expect(page.busy()).toBe(false);

  pending.resolve(undefined);

  await harness.fixture.whenStable();

  expect(page.notice()).toBe('');
});

it('clears a failed save notice after the queued ledger uploads', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);
  const sync = TestBed.inject(VaultSyncStatus);
  const resource = f.privateResource;
  const failure = new HttpErrorResponse({ status: 503, error: { error: 'vault_backup_unavailable' } });

  await page.unlock();

  resource.verifiedCursor.set(1);

  await harness.fixture.whenStable();

  resource.savePersonalLedger.mockImplementationOnce(async () => resource.pending.set(true));
  resource.synchronize.mockRejectedValueOnce(failure);

  await expect(page.savePersonalLedger(emptyLedger(), 0, () => undefined)).rejects.toBe(failure);

  expect(resource.pending()).toBe(true);
  expect(page.notice()).toContain('We couldn’t verify your backup.');

  resource.synchronize.mockImplementationOnce(async () => {
    resource.pending.set(false);
    resource.synchronized.set(true);
  });

  sync.retry();

  await harness.fixture.whenStable();

  expect(resource.synchronize).toHaveBeenLastCalledWith(a, true);
  expect(sync.phase()).toBe('synced');
  expect(page.notice()).toBe('');
});

it('retains a staged ledger when its immediate backup conflicts', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);

  await page.unlock();

  await harness.fixture.whenStable();

  f.privateResource.verifiedCursor.set(1);
  f.privateResource.save.mockImplementationOnce(async () => {
    f.privateResource.pending.set(true);

    return undefined;
  });

  f.privateResource.synchronize.mockImplementationOnce(async () => {
    f.privateResource.conflict.set(true);

    throw new VaultError('revision-conflict');
  });

  await expect(page.saveObject('Synthetic ledger edit', 1, () => undefined)).rejects.toMatchObject({
    code: 'revision-conflict',
  });

  expect(f.privateResource.pending()).toBe(true);
  expect(f.privateResource.conflict()).toBe(true);
  expect(page.notice()).toContain('resolve the conflict');
  expect(f.privateResource.useSynchronized).not.toHaveBeenCalled();
  expect(page.canWriteObject()).toBe(false);
});

it('preserves the operation error and shows the recovery advice only while it applies', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);

  f.privateResource.unlock.mockImplementationOnce(async () => {
    f.privateResource.recovery.status.notice.set(keepAllRecoveryWords());

    throw new VaultError('revision-conflict');
  });

  await page.unlock();

  const failure = 'There’s a newer encrypted change. Sync and resolve the conflict before trying again.';

  expect(page.notice()).toBe(`${failure} ${keepAllRecoveryWords()}`);
  f.privateResource.recovery.status.notice.set(recoveryBackupReady());
  expect(page.notice()).toBe(failure);
});

it('reports a pending upload when the reviewed ledger loses its editable draft', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);
  const changes = harness.routeDebugElement!.query(By.directive(VaultPage)).injector.get(LedgerChanges);

  await page.unlock();

  await harness.fixture.whenStable();

  const resource = f.privateResource;
  const staged = { text: JSON.stringify(emptyLedger()), revision: 1 };

  resource.object.set({ ...staged, draft: 'synthetic-draft' });
  resource.pending.set(true);
  resource.verifiedCursor.set(1);
  resource.readObject.mockImplementationOnce(async () => resource.object.set(staged));

  await expect(
    changes.save({
      kind: 'add_account',
      account: { name: 'Synthetic account', currency: 'MXN', openingMinor: '0' },
    }),
  ).rejects.toBeInstanceOf(PendingUploadError);

  expect(resource.save).not.toHaveBeenCalled();
  expect(page.notice()).toBe('');
});

function workspace(harness: RouterTestingHarness) {
  return (harness.routeDebugElement!.query(By.directive(VaultPage)).componentInstance as VaultPage).workspace;
}

async function navigate(harness: RouterTestingHarness, target: VaultTarget) {
  await harness.navigateByUrl(url(target));

  const page = workspace(harness);

  await vi.waitFor(() => expect(page.loading()).toBe(false));

  await harness.fixture.whenStable();

  return page;
}

it('invalidates the selected view synchronously before a pending guard resolves or change detection runs', async () => {
  const gate = deferred<boolean>();
  let guarded = false;
  const f = fixture(() => (guarded ? gate.promise : true));
  const harness = await RouterTestingHarness.create();
  const page = await navigate(harness, a);

  await page.unlock();

  const router = TestBed.inject(Router);
  const navigation = TestBed.inject(Navigation);
  const previous = navigation.context();
  const started = firstValueFrom(router.events.pipe(filter((event) => event instanceof NavigationStart)));

  guarded = true;
  const pending = router.navigateByUrl(url(b));

  await started;

  expect(previous.cancellation.aborted).toBe(true);
  expect(navigation.active()).toBe(true);
  expect(page.vault.ready()).toBe(false);
  expect(f.requests[0].signal?.aborted).toBe(true);

  expect(f.requests.some(({ body }) => body !== undefined)).toBe(false);
  gate.resolve(false);

  const accepted = await pending;

  await harness.fixture.whenStable();

  expect(accepted).toBe(false);
  expect(navigation.active()).toBe(false);
  expect(page.target()).toEqual(a);
  expect(page.vault.ready()).toBe(false);
});

it('finishes opening Personal when the person returns to its index during discovery', async () => {
  const transition = deferred<boolean>();
  const discovery = deferred<VaultTarget>();
  let guarded = false;
  const f = fixture(() => (guarded ? transition.promise : true));
  const harness = await RouterTestingHarness.create('/personal/accounts/detail');
  const page = workspace(harness);
  const router = TestBed.inject(Router);
  const started = firstValueFrom(router.events.pipe(filter((event) => event instanceof NavigationStart)));

  f.personalTarget.mockReturnValueOnce(discovery.promise);
  f.privateResource.resume.mockImplementationOnce(async () => f.privateResource.vault.state.set('ready'));
  const opening = page.detectPersonal();

  guarded = true;
  const navigating = router.navigateByUrl('/personal');

  await started;

  discovery.resolve(a);

  try {
    await opening;
  } finally {
    transition.resolve(true);

    await navigating;
  }

  expect(page.vaultReady()).toBe(true);
  expect(f.personalTarget).toHaveBeenCalledOnce();
});

it('keeps Home usable when sync completes during a cancelled departure', async () => {
  const guard = deferred<boolean>();
  const syncing = deferred<void>();
  const finish = deferred<void>();
  let leaving = false;
  const f = fixture(() => (leaving ? guard.promise : true));
  const harness = await RouterTestingHarness.create('/home');
  const page = workspace(harness);
  const router = TestBed.inject(Router);
  const sync = harness.routeDebugElement!.query(By.directive(VaultPage)).injector.get(VaultSyncStatus);

  await page.detectPersonal();

  await page.unlock();

  await harness.fixture.whenStable();

  f.privateResource.synchronize.mockImplementationOnce(async () => {
    syncing.resolve();

    await finish.promise;

    f.privateResource.synchronized.set(true);
  });

  f.watchVault.mock.calls.at(-1)![1](0);

  await syncing.promise;

  leaving = true;
  const started = firstValueFrom(router.events.pipe(filter((event) => event instanceof NavigationStart)));
  const departing = router.navigateByUrl('/personal');

  try {
    await started;

    finish.resolve();

    await vi.waitFor(() => expect(page.busy()).toBe(false));

    const returned = await router.navigateByUrl('/home');

    expect(returned).toBe(false);
  } finally {
    guard.resolve(false);

    await departing;
  }

  expect(workspace(harness)).toBe(page);
  expect(page.vaultReady()).toBe(true);
  expect(page.canWriteObject()).toBe(true);
  expect(page.notice()).toBe('');
  expect(sync.displayPhase()).toBe('synced');
  expect(f.privateResource.close).not.toHaveBeenCalled();

  leaving = false;

  await harness.navigateByUrl('/personal');

  expect(workspace(harness)).not.toBe(page);
  expect(f.privateResource.close).toHaveBeenCalledOnce();
  expect(page.vaultReady()).toBe(false);
});

it.each(['tenantId', 'scopeId', 'objectId'] as const)(
  'clears the selected view for a change to $0 alone',
  async (part) => {
    const f = fixture();
    const harness = await RouterTestingHarness.create();
    const page = await navigate(harness, a);

    await page.unlock();

    await navigate(harness, { ...a, [part]: b[part] });

    expect(page.target()).toEqual({ ...a, [part]: b[part] });
    expect(page.vault.plaintext()).toBe('');
    expect(page.vault.ready()).toBe(false);
    expect(f.privateResource.close).toHaveBeenCalled();
    expect(f.privateResource.save).not.toHaveBeenCalled();
  },
);

it('rebinds browser history without implicit unlock when no opened local binding can resume', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigate(harness, a);

  await navigate(harness, b);

  await page.unlock();

  const location = TestBed.inject(Location);
  const router = TestBed.inject(Router);

  router.setUpLocationChangeListener();
  location.back();

  await vi.waitFor(() => expect(router.url).toBe(url(a)));

  await harness.fixture.whenStable();

  expect(page.target()).toEqual(a);
  expect(page.vault.ready()).toBe(false);
  location.forward();

  await vi.waitFor(() => expect(router.url).toBe(url(b)));

  await harness.fixture.whenStable();

  expect(page.target()).toEqual(b);
  expect(page.vault.ready()).toBe(false);
  expect(f.privateResource.save).not.toHaveBeenCalled();
});

it('clears PIN drafts and rejects a pending PIN unlock after Router reuses the component for another target', async () => {
  const f = fixture(undefined, 'unavailable', false);
  const harness = await RouterTestingHarness.create();
  const page = await navigate(harness, a);
  let complete!: () => void;

  f.privateResource.unlock.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
  );

  page.selectPinSetup();
  page.pinDraft.set('012345');
  page.pinConfirmation.set('012345');
  const pending = page.unlockWithPin(true);

  expect(page.pinDraft()).toBe('');
  expect(page.pinConfirmation()).toBe('');
  const bytes = f.privateResource.unlock.mock.calls[0][3]!;

  expect(new TextDecoder().decode(bytes)).toBe('012345');

  await navigate(harness, b);

  complete();

  await pending;

  expect(page.target()).toEqual(b);
  expect(page.vault.ready()).toBe(false);
  expect(page.pinDraft()).toBe('');
  expect(page.notice()).toBe('');
  expect(bytes.every((byte) => byte === 0)).toBe(true);
});

it.each(['available', 'unknown', 'unavailable'])(
  'defaults to PIN only when PRF is unavailable and requires explicit selection: %s',
  async (support) => {
    fixture(undefined, support, false);

    const harness = await RouterTestingHarness.create();
    const page = await navigate(harness, a);

    expect(page.showPin()).toBe(support === 'unavailable');
    expect(page.showPrf()).toBe(support !== 'unavailable');
    expect(page.canInitialize()).toBe(true);
    expect(harness.routeNativeElement?.querySelector('#vault-pin')).toBeNull();
    page.selectPinSetup();
    TestBed.tick();
    expect(harness.routeNativeElement?.querySelector('#vault-pin')).not.toBeNull();
  },
);

it('offers PIN after confirmed PRF unavailability and leaves PIN setup hidden after cancellation or failure', async () => {
  const f = fixture(undefined, 'available', false);
  const harness = await RouterTestingHarness.create();
  const page = await navigate(harness, a);

  f.privateResource.unlock.mockRejectedValueOnce(new VaultError('cancelled'));

  await page.unlock(true);

  expect(page.showPin()).toBe(false);
  f.privateResource.unlock.mockRejectedValueOnce(new VaultError('unavailable'));

  await page.unlock(true);

  expect(page.showPin()).toBe(false);
  f.privateResource.unlock.mockRejectedValueOnce(new VaultError('unsupported-prf'));

  await page.unlock(true);

  expect(page.showPin()).toBe(true);
  expect(f.capabilities.unavailable).toHaveBeenCalledOnce();
});

it.each(['passkey-prf', 'pin-argon2id'] as const)(
  'honors an existing %s binding regardless of current capabilities',
  async (method) => {
    const f = fixture(undefined, method === 'passkey-prf' ? 'unavailable' : 'available', false);
    const local = {
      key: { ...vaultLocalKey(a), generation: 1 },
      ownerId: '77777777-7777-4777-8777-777777777777',
      deviceId: a.objectId,
      method,
      ...(method === 'passkey-prf' && { use: 'personal' as const }),
      methodId: method === 'pin-argon2id' ? 'A'.repeat(43) : 'AQ',
      origin: document.location.origin,
    };

    f.privateResource.vault.localLatestBinding.mockResolvedValue(local);

    const harness = await RouterTestingHarness.create();
    const page = await navigate(harness, a);

    expect(page.showPin()).toBe(method === 'pin-argon2id');
    expect(page.showPrf()).toBe(method === 'passkey-prf');
    expect(page.canInitialize()).toBe(false);
  },
);

it('opens an enrolled PIN vault locally when the browser goes offline with a full session', async () => {
  const f = fixture(undefined, 'unavailable', false);

  f.privateResource.vault.localLatestBinding.mockResolvedValue({
    key: { ...vaultLocalKey(a), generation: 1 },
    ownerId: '77777777-7777-4777-8777-777777777777',
    deviceId: a.objectId,
    method: 'pin-argon2id',
    methodId: 'A'.repeat(43),
    origin: document.location.origin,
  });

  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);

  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));

  page.pinDraft.set('048261');

  await page.unlockWithPin();

  expect(f.privateResource.unlock).toHaveBeenCalledExactlyOnceWith(
    a,
    document.location.hostname,
    false,
    expect.anything(),
    {
      mode: 'local',
      method: 'pin-argon2id',
    },
  );
});

it('keeps a manual PIN retry after a waiting key arrives for the same form', async () => {
  const f = fixture(undefined, 'unavailable', false);

  f.privateResource.vault.localLatestBinding.mockResolvedValue({
    key: { ...vaultLocalKey(a), generation: 1 },
    ownerId: '77777777-7777-4777-8777-777777777777',
    deviceId: a.objectId,
    method: 'pin-argon2id',
    methodId: 'A'.repeat(43),
    origin: document.location.origin,
  });

  f.privateResource.unlock.mockRejectedValueOnce(new VaultError('pin-retry'));

  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);

  page.pinDraft.set('048261');

  await page.unlockWithPin(false, true);

  f.privateResource.vault.hasWaitingPin.mockReturnValue(true);

  expect(page.canUseWaitingPin()).toBe(false);

  await page.unlockWaitingPin();

  expect(f.privateResource.unlock).toHaveBeenCalledOnce();
});

it('refreshes the ledger signal when the workspace reconciles a remote cursor hint', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigateBacked(harness);
  const ledger = harness.routeDebugElement!.query(By.directive(VaultPage)).injector.get(LedgerStore);

  await page.unlock();

  await harness.fixture.whenStable();

  expect(ledger.ledger()).toEqual(emptyLedger());

  const next = addAccount(emptyLedger(), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
    name: 'Synthetic account from the paired device',
    currency: 'MXN',
    openingMinor: '0',
  });

  f.privateResource.synchronize.mockImplementationOnce(async () => {
    f.privateResource.object.set({ text: JSON.stringify(next), revision: 1 });
    f.privateResource.verifiedCursor.set(1);
  });

  f.watchVault.mock.calls[0][1](1);

  await harness.fixture.whenStable();

  expect(ledger.ledger()).toEqual(next);
});

it.each(['retry', 'lock', 'leave'] as const)(
  'ends a paused PIN unlock when the person chooses to %s',
  async (action) => {
    const f = fixture();
    const harness = await RouterTestingHarness.create();
    const page = await navigateBacked(harness);

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

    try {
      f.privateResource.unlock.mockRejectedValueOnce(new VaultUnlockPaused(Date.now() + 60_000));
      page.pinDraft.set('048261');

      await page.unlockWithPin(false, true);

      expect(page.busy()).toBe(false);
      expect(page.vaultReady()).toBe(false);
      expect(page.pinUnlockError()).toBe('');
      expect(page.unlockPauseMessage()).toBe('Wait a moment and try again.');
      expect(page.canUnlockPin()).toBe(false);
      expect(page.pinDraft()).toBe('');

      TestBed.tick();

      if (action === 'lock') {
        page.lock();
      } else if (action === 'leave') {
        await navigate(harness, b);
      }

      await vi.advanceTimersByTimeAsync(60_000);

      expect(f.privateResource.unlock).toHaveBeenCalledOnce();

      if (action !== 'retry') {
        expect(page.unlockPauseMessage()).toBe('');

        return;
      }

      expect(page.canUnlockPin()).toBe(true);
      expect(page.unlockPauseMessage()).toBe('Try unlocking again.');

      page.pinDraft.set('048261');

      await page.unlockWithPin(false, true);

      expect(f.privateResource.unlock).toHaveBeenCalledTimes(2);
      expect(page.vaultReady()).toBe(true);
      expect(page.unlockPauseMessage()).toBe('');
    } finally {
      vi.useRealTimers();
    }
  },
);
