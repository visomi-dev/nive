import { Location } from '@angular/common';
import { provideLocationMocks } from '@angular/common/testing';
import { Component, computed, signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { TestBed } from '@angular/core/testing';
import { NavigationStart, provideRouter, Router, RouterOutlet } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { filter, firstValueFrom } from 'rxjs';
import { syntheticHybridPolicy, VaultError, type VaultState, type WrappingContext } from '@visomi-stack/shared-db';

import { appRoutes } from '../app.routes';
import { BrowserRealtimeSession } from '../auth/session/browser-realtime-session';
import { Session } from '../auth/session/session';
import { Navigation } from '../shared/navigation';
import { DatabaseHttp } from '../shared/db/http';
import { UnlockCapabilities } from '../shared/vault/unlock-capabilities';
import { VaultSyncStatus } from '../shared/vault/vault-sync-status';

import { VaultExampleNavigation } from './example/vault/vault-example-navigation';
import { DatabaseExample, DatabaseExampleRoute } from './example/example';
import { ExampleWorkspace } from './example-workspace';
import { ExampleVaultProfile } from './example-vault-profile';
import { exampleLocalKey } from './example-contracts';
import { ExampleVaultWorkspaces } from './example-vault-workspaces';
import { ExamplePrivateResource, type ExampleTarget } from './example-private-resource';

@Component({ selector: 'app-test-persistence-layout', imports: [RouterOutlet], template: '<router-outlet />' })
class TestLayout {}

const a: ExampleTarget = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  scopeId: '22222222-2222-4222-8222-222222222222',
  objectId: '33333333-3333-4333-8333-333333333333',
};
const b: ExampleTarget = {
  tenantId: '44444444-4444-4444-8444-444444444444',
  scopeId: '55555555-5555-4555-8555-555555555555',
  objectId: '66666666-6666-4666-8666-666666666666',
};
const url = (target: ExampleTarget) => `/db-example/${target.tenantId}/${target.scopeId}/${target.objectId}`;
const records = (target: ExampleTarget) =>
  `/tenants/${target.tenantId}/scopes/${target.scopeId}/domains/operations/records`;

function fixture(
  intercept?: (path: string, body: unknown, signal?: AbortSignal) => Promise<unknown> | undefined,
  guard: () => boolean | Promise<boolean> = () => true,
  support = 'unavailable',
  backed = false,
) {
  const owner = { id: '77777777-7777-4777-8777-777777777777' };
  const prf = signal(support);
  const capabilities = { prf, unavailable: vi.fn(() => prf.set('unavailable')) };
  const state = signal<VaultState>('locked');
  const plaintext = signal('');
  const enrollment: WrappingContext | undefined = backed
    ? {
        key: { ...exampleLocalKey(a), generation: 1 },
        ownerId: owner.id,
        deviceId: '88888888-8888-4888-8888-888888888888',
        method: 'passkey-prf',
        methodId: 'AQ',
        origin: document.location.origin,
      }
    : undefined;
  const access = enrollment && {
    deviceId: enrollment.deviceId,
    registry: { key: enrollment.key, epoch: 1, phase: 'ready' as const, devices: [] },
    verified: { head: { key: enrollment.key, members: new Map() } },
  };
  const lock = vi.fn(() => {
    state.set('locked');
    plaintext.set('');
  });
  const privateResource = {
    recovery: { pin: signal(''), recoveryDownload: signal('') },
    vault: {
      state,
      release: lock,
      localLatestBinding: vi.fn(async (): Promise<WrappingContext | undefined> => enrollment),
      localAlternate: vi.fn(async () => undefined),
      ready: computed(() => state() === 'ready'),
      plaintext,
      lock,
    },
    pending: signal(false),
    synchronized: signal(false),
    ready: computed(() => state() === 'ready'),
    conflict: signal(false),
    verifiedCursor: signal<number | null>(null),
    membership: signal(access ?? null),
    close: vi.fn(),
    resume: vi.fn(async () => undefined),
    unlock: vi.fn(async (_target: ExampleTarget, _rpId: string, _initialize: boolean, _pin?: Uint8Array) => {
      privateResource.synchronized.set(false);
      state.set('ready');
      plaintext.set('Synthetic private A');
    }),
    save: vi.fn(async () => undefined),
    synchronize: vi.fn(async (_target: ExampleTarget, _flush?: boolean) => undefined),
  };
  const requests: { path: string; body: unknown; signal?: AbortSignal }[] = [];
  const api = {
    async vault(path: string, body?: unknown, abortSignal?: AbortSignal) {
      requests.push({ path, body, signal: abortSignal });
      const delayed = intercept?.(path, body, abortSignal);

      if (delayed) {
        return delayed;
      }

      if (path === '/policy') {
        return {
          hybridHarness: true,
          policy: syntheticHybridPolicy,
          origin: document.location.origin,
          rpId: document.location.hostname,
        };
      }

      if (body !== undefined) {
        return {};
      }

      const target = path.startsWith(records(a)) ? a : b;

      return {
        items: [
          {
            id: target.objectId,
            title: 'Synthetic operations',
            body: target === a ? 'Cloud A' : 'Cloud B',
            revision: 1,
          },
        ],
      };
    },
  };
  const secured = appRoutes.find((route) => route.canActivateChild)!;
  const { loadComponent: _load, ...parent } = secured;
  const stopWatching = vi.fn();
  const watchVault = vi.fn((_proof: () => Promise<unknown>, notify: (cursor: number) => void) => {
    queueMicrotask(() => notify(0));

    return stopWatching;
  });

  TestBed.configureTestingModule({
    providers: [
      { provide: UnlockCapabilities, useValue: capabilities },
      { provide: BrowserRealtimeSession, useValue: { watchVault } },
      provideLocationMocks(),
      provideRouter([
        {
          ...parent,
          canActivateChild: [...(parent.canActivateChild ?? []), guard],
          component: TestLayout,
          children: backed
            ? [{ path: 'db-example/vault', component: DatabaseExample, data: { backedSample: true } }]
            : secured.children!.filter((route) => route.path?.startsWith('db-example')),
        },
      ]),
      {
        provide: Session,
        useValue: { user: () => owner, full: () => true, operationVersion: () => 0, load: async () => undefined },
      },
    ],
  });

  TestBed.overrideComponent(backed ? DatabaseExample : DatabaseExampleRoute, {
    set: {
      providers: [
        ExampleWorkspace,
        ExampleVaultProfile,
        VaultExampleNavigation,
        {
          provide: ExampleVaultWorkspaces,
          useValue: {
            deleting: signal(null),
            page: signal(null),
            reset: vi.fn(),
            verifiedEnrollment: async (binding?: WrappingContext) => binding && { phase: 'enrolled', binding },
            enrollment: vi.fn(async () => ({ phase: 'enrolled', binding: enrollment })),
          },
        },
        { provide: DatabaseHttp, useValue: api },
        { provide: ExamplePrivateResource, useValue: privateResource },
      ],
    },
  });

  return { privateResource, requests, capabilities, watchVault, stopWatching };
}

afterEach(() => vi.restoreAllMocks());

it('rebinds the real reused route before saving B and never writes the previous resource', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();

  await harness.navigateByUrl(url(a));

  const component = harness.routeDebugElement!.query(By.directive(DatabaseExample))
    .componentInstance as DatabaseExample;
  const page = component.workspace;

  await harness.fixture.whenStable();

  expect(page.cloudDraft()).toBe('Cloud A');

  await page.unlock();

  page.privateDraft.set('Synthetic unfinished A');

  await harness.navigateByUrl(url(b));

  await harness.fixture.whenStable();

  const reused = harness.routeDebugElement!.query(By.directive(DatabaseExample)).componentInstance as DatabaseExample;

  expect(reused).toBe(component);
  expect(TestBed.inject(Router).url).toBe(url(b));
  page.cloudDraft.set('Edit intended for B');

  await page.saveCloud();

  expect(f.requests.filter(({ body }) => body !== undefined).map(({ path }) => path)).toEqual([records(b)]);
  expect(page.target()).toEqual(b);
  expect(page.privateDraft()).toBe('');
  expect(f.privateResource.vault.ready()).toBe(false);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

async function navigateBacked(harness: RouterTestingHarness) {
  await harness.navigateByUrl(`/db-example/vault?${new URLSearchParams(a)}`);

  const page = workspace(harness);

  await vi.waitFor(() => expect(page.available() && !page.busy()).toBe(true));

  return page;
}

it('coalesces Vault hints, preserves the outbox, and checks for missed updates after joining again', async () => {
  const f = fixture(undefined, () => true, 'available', true);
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

it('waits for the opening Vault check, protects an empty edit from a remote hint, and cancels pending saves on lock', async () => {
  const f = fixture(undefined, () => true, 'available', true);
  const harness = await RouterTestingHarness.create();

  const page = await navigateBacked(harness);
  const openingPull = deferred<undefined>();

  f.privateResource.synchronize.mockImplementationOnce(() => openingPull.promise);

  await page.unlock();

  expect(page.editorReadOnly()).toBe(true);
  f.privateResource.synchronized.set(true);
  f.privateResource.verifiedCursor.set(1);
  expect(page.editorReadOnly()).toBe(false);

  await harness.fixture.whenStable();

  // A background pull must leave an already verified note editable.
  page.editPrivateText('');
  openingPull.resolve(undefined);

  await vi.waitFor(() => expect(page.editorReadOnly()).toBe(false));

  f.privateResource.synchronize.mockClear();
  f.watchVault.mock.calls[0][1](2);

  await harness.fixture.whenStable();

  expect(page.editor.displayed()).toBe('');
  expect(f.privateResource.synchronize).not.toHaveBeenCalled();

  f.privateResource.save.mockRejectedValueOnce(new VaultError('quota'));

  await page.saveDraft();

  expect(page.editor.saveFailed()).toBe(true);
  expect(page.editor.value()).toBe('');
  expect(f.privateResource.synchronize).not.toHaveBeenCalled();
  f.privateResource.save.mockClear();

  await page.saveDraft();

  expect(f.privateResource.save).toHaveBeenCalledExactlyOnceWith(a, '');
  expect(f.privateResource.synchronize).toHaveBeenCalledWith(a, true);

  await harness.fixture.whenStable();

  vi.useFakeTimers();

  try {
    page.editPrivateText('synthetic draft');
    page.lock();
    vi.advanceTimersByTime(1000);
    expect(page.editor.value()).toBeNull();
    expect(f.privateResource.save).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

function workspace(harness: RouterTestingHarness) {
  return (harness.routeDebugElement!.query(By.directive(DatabaseExample)).componentInstance as DatabaseExample)
    .workspace;
}

async function navigate(harness: RouterTestingHarness, target: ExampleTarget) {
  await harness.navigateByUrl(url(target));

  await harness.fixture.whenStable();

  return workspace(harness);
}

it('ignores an aborted late cloud read even when the transport returns it after B loads', async () => {
  const late = deferred<unknown>();
  const f = fixture((path, body) => (path.startsWith(records(a)) && body === undefined ? late.promise : undefined));
  const harness = await RouterTestingHarness.create();
  const page = await navigate(harness, a);
  const read = f.requests.find(({ path }) => path.startsWith(records(a)))!;

  expect(page.busy()).toBe(true);

  await navigate(harness, b);

  expect(read.signal?.aborted).toBe(true);
  expect(page.cloudDraft()).toBe('Cloud B');
  late.resolve({ items: [{ id: a.objectId, title: 'Late A', body: 'Late A', revision: 9 }] });

  await harness.fixture.whenStable();

  expect(page.target()).toEqual(b);
  expect(page.cloudDraft()).toBe('Cloud B');
  expect(page.notice()).toBe('');
  expect(page.vault.ready()).toBe(false);
});

it('does not refresh A or clear the busy state of B after an already dispatched A write completes', async () => {
  const lateA = deferred<unknown>();
  const lateB = deferred<unknown>();
  const pendingWrite = (path: string) => (path === records(a) ? lateA.promise : lateB.promise);
  const f = fixture((path, body) => (body === undefined ? undefined : pendingWrite(path)));
  const harness = await RouterTestingHarness.create();
  const page = await navigate(harness, a);

  page.cloudDraft.set('Edit A');
  const saveA = page.saveCloud();

  await navigate(harness, b);

  page.cloudDraft.set('Edit B');
  const saveB = page.saveCloud();

  lateA.resolve({});

  await saveA;

  expect(page.busy()).toBe(true);
  expect(page.cloudDraft()).toBe('Edit B');
  expect(page.notice()).toBe('');
  expect(f.requests.filter(({ path }) => path === `${records(a)}?limit=1`)).toHaveLength(1);
  lateB.resolve({});

  await saveB;

  expect(page.busy()).toBe(false);
  expect(f.requests.filter(({ body }) => body !== undefined).map(({ path }) => path)).toEqual([records(a), records(b)]);
});

it('invalidates the selected view synchronously before a pending guard resolves or change detection runs', async () => {
  const gate = deferred<boolean>();
  let guarded = false;
  const f = fixture(undefined, () => (guarded ? gate.promise : true));
  const harness = await RouterTestingHarness.create();
  const page = await navigate(harness, a);

  await page.unlock();

  page.privateDraft.set('Synthetic unfinished A');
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
  expect(page.privateDraft()).toBe('');
  expect(f.requests[0].signal?.aborted).toBe(true);

  await page.saveCloud();

  expect(f.requests.some(({ body }) => body !== undefined)).toBe(false);
  gate.resolve(false);

  const accepted = await pending;

  await harness.fixture.whenStable();

  expect(accepted).toBe(false);
  expect(navigation.active()).toBe(false);
  expect(page.target()).toEqual(a);
  expect(page.cloudDraft()).toBe('Cloud A');
  expect(page.vault.ready()).toBe(false);
});

it.each(['tenantId', 'scopeId', 'objectId'] as const)(
  'clears the selected view and drafts for a change to $0 alone',
  async (part) => {
    const f = fixture();
    const harness = await RouterTestingHarness.create();
    const page = await navigate(harness, a);

    await page.unlock();

    page.privateDraft.set('Unfinished A');

    await navigate(harness, { ...a, [part]: b[part] });

    expect(page.target()).toEqual({ ...a, [part]: b[part] });
    expect(page.privateDraft()).toBe('');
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
  page.cloudDraft.set('Back A');

  await page.saveCloud();

  location.forward();

  await vi.waitFor(() => expect(router.url).toBe(url(b)));

  await harness.fixture.whenStable();

  expect(page.target()).toEqual(b);
  expect(page.cloudDraft()).toBe('Cloud B');
  expect(page.vault.ready()).toBe(false);
  page.cloudDraft.set('Forward B');

  await page.saveCloud();

  expect(f.requests.filter(({ body }) => body !== undefined).map(({ path }) => path)).toEqual([records(a), records(b)]);
});

it('clears PIN drafts and rejects a pending PIN unlock after Router reuses the component for another target', async () => {
  const f = fixture();
  const harness = await RouterTestingHarness.create();
  const page = await navigate(harness, a);
  let complete!: () => void;

  f.privateResource.unlock.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
  );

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
  'offers new PIN setup only when PRF is unavailable: %s',
  async (support) => {
    fixture(undefined, undefined, support);

    const harness = await RouterTestingHarness.create();
    const page = await navigate(harness, a);

    expect(page.showPin()).toBe(support === 'unavailable');
    expect(page.showPrf()).toBe(support !== 'unavailable');
    expect(page.canInitialize()).toBe(true);
    expect(harness.routeNativeElement?.querySelector('#vault-pin') !== null).toBe(support === 'unavailable');
  },
);

it('offers PIN after confirmed PRF unavailability and leaves PIN setup hidden after cancellation or failure', async () => {
  const f = fixture(undefined, undefined, 'available');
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
    const f = fixture(undefined, undefined, method === 'passkey-prf' ? 'unavailable' : 'available');
    const local = {
      key: { ...exampleLocalKey(a), generation: 1 },
      ownerId: '77777777-7777-4777-8777-777777777777',
      deviceId: a.objectId,
      method,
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
