/* eslint-disable max-lines -- Vault route cases share the real router and workspace fixture. */
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Location } from '@angular/common';
import { provideLocationMocks } from '@angular/common/testing';
import { Component, computed, signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { TestBed } from '@angular/core/testing';
import { NavigationStart, provideRouter, Router, RouterOutlet } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { filter, firstValueFrom } from 'rxjs';
import { emptyLedger, addAccount } from '@nive/finance';
import { createHouseholdLedger, householdLedgerObjectId } from '@nive/household';
import { syntheticHybridPolicy, VaultError, type VaultState, type WrappingContext } from '@visomi-stack/shared-db';
import { Navigation } from '@nive/web-angular/shared/navigation';
import { Session } from '@nive/web-angular/auth/session/session';

import { LedgerChanges } from '../finance/personal/ledger-changes';
import { LedgerStore } from '../finance/personal/ledger-store';
import { householdMatcher } from '../household/household-route';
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

import { VaultWorkspace } from './vault-workspace';
import { RecoveryEnrollmentStatus, keepAllRecoveryWords, recoveryBackupReady } from './recovery-enrollment-status';
import { VaultProfile } from './vault-profile';
import { vaultLocalKey } from './vault-contracts';
import { VaultWorkspaces } from './vault-workspaces';
import { PendingUploadError, VaultResource, type VaultTarget } from './vault-resource';

@Component({ selector: 'app-test-persistence-layout', imports: [RouterOutlet], template: '<router-outlet />' })
class TestLayout {}

const a: VaultTarget = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  scopeId: '22222222-2222-4222-8222-222222222222',
  objectId: '33333333-3333-4333-8333-333333333333',
};
const b: VaultTarget = {
  tenantId: '44444444-4444-4444-8444-444444444444',
  scopeId: '55555555-5555-4555-8555-555555555555',
  objectId: '66666666-6666-4666-8666-666666666666',
};
const url = (target: VaultTarget, path = '/vault') => `${path}?${new URLSearchParams(target)}`;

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
      records: [],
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
      ready: computed(() => state() === 'ready'),
      canResume: () => state() === 'ready',
      plaintext,
      lock,
      lockExplicitly: lock,
    },
    object: signal<{ text: string | null; revision: number; draft?: string }>({ text: null, revision: 0 }),
    pending: signal(false),
    draftAuthorizationLost: signal(false),
    synchronized: signal(false),
    ready,
    conflict: signal(false),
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
          policy: syntheticHybridPolicy,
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
  const watchVault = vi.fn((_proof: () => Promise<unknown>, notify: (cursor: number) => void) => {
    queueMicrotask(() => notify(0));

    return stopWatching;
  });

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
            { matcher: householdMatcher, data: { householdVault: true }, component: VaultPage },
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

  TestBed.overrideComponent(VaultPage, {
    set: {
      providers: [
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
      ],
    },
  });

  return {
    privateResource,
    requests,
    capabilities,
    watchVault,
    stopWatching,
    personalTarget,
    householdTarget,
    sessionVersion,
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
    f.privateResource.object.set({ text: JSON.stringify(ledger), revision: 1 });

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
      f.privateResource.object.set({ text: JSON.stringify({ ...ledger, name: 'Synthetic synced name' }), revision: 2 });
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
      false,
    );
  },
);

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

  expect(resource.savePersonalLedger).toHaveBeenCalledExactlyOnceWith(a, ledger, 1, expect.any(Function), true);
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

  expect(resource.savePersonalLedger).toHaveBeenCalledExactlyOnceWith(a, ledger, 1, expect.any(Function), true);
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
