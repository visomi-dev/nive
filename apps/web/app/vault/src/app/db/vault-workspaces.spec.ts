import { TestBed } from '@angular/core/testing';
import { Injector } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { provideRouter } from '@angular/router';
import { personalLedgerObjectId } from '@nive/finance';
import { householdLedgerObjectId } from '@nive/household';
import { Session } from '@nive/web-angular/auth/session/session';
import { legacyVaultProduct, niveVaultProduct, vaultLocalKey, type KeyDomain } from '@visomi-stack/shared-db';

import { ClientDatabase } from '../shared/db/database';
import { DatabaseHttp } from '../shared/db/http';
import { VaultSession } from '../shared/vault/vault-session';

import { VaultWorkspaces } from './vault-workspaces';

const legacyAddress = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  scopeId: '22222222-2222-4222-8222-222222222222',
  objectId: personalLedgerObjectId,
};
const rememberedPersonal = 'nive:g1:nive:personal-workspace:synthetic-resolution-owner';

it('reopens a saved vault without a network request to resolve its product', async () => {
  const vault = vi.fn<DatabaseHttp['vault']>();
  const { directory, signal } = setup(vault);
  const { objectId, ...address } = legacyAddress;
  const stored = { ...address, product: 'nive' };

  localStorage.setItem(rememberedPersonal, JSON.stringify(stored));

  try {
    await expect(directory.resolveTarget(legacyAddress, signal)).resolves.toEqual({ ...stored, objectId });

    expect(vault).not.toHaveBeenCalled();
  } finally {
    localStorage.removeItem(rememberedPersonal);
  }
});

it('reads an unfamiliar address as legacy when the old server lacks the product route', async () => {
  const vault = vi.fn<DatabaseHttp['vault']>().mockRejectedValue(new HttpErrorResponse({ status: 404 }));
  const { directory, signal } = setup(vault);

  await expect(directory.resolveTarget(legacyAddress, signal)).resolves.toEqual({
    ...legacyAddress,
    product: 'synthetic-example',
  });

  expect(vault).toHaveBeenCalledExactlyOnceWith(
    `/workspaces/${legacyAddress.tenantId}/${legacyAddress.scopeId}/product`,
    undefined,
    signal,
  );
});

it.each([
  ['vault_migration_retained', true],
  ['policy_migration_required', false],
] as const)('reopens a bookmarked Household only when the older scope is retained (%s)', async (code, reopens) => {
  const previous = { ...legacyAddress, product: legacyVaultProduct };
  const family = {
    tenantId: '33333333-3333-4333-8333-333333333333',
    scopeId: '44444444-4444-4444-8444-444444444444',
    createdAt: '2026-01-01T00:00:00.000Z',
    kind: 'family',
    owner: true,
    product: niveVaultProduct,
  };
  const response = { items: [family], next: null };
  const vault = vi.fn<DatabaseHttp['vault']>().mockImplementation(async (path) => {
    if (path.endsWith('/product')) {
      return Promise.reject(new HttpErrorResponse({ status: 425, error: { error: code } }));
    }

    return response;
  });
  const { directory, signal } = setup(vault, [{ key: { ...vaultLocalKey(previous), generation: 1 } }]);
  const result = directory.householdTarget(signal, false, previous);

  if (reopens) {
    await expect(result).resolves.toMatchObject({
      target: { tenantId: family.tenantId, scopeId: family.scopeId, product: niveVaultProduct },
      isDefault: true,
    });
  } else {
    await expect(result).rejects.toMatchObject({ code: 'scope_access_denied' });
  }
});

it('preserves the remembered Nive workspace and refuses setup when a rolled-back directory omits it', async () => {
  const vault = vi.fn<DatabaseHttp['vault']>().mockResolvedValue({ items: [], next: null });
  const { directory, signal } = setup(vault);
  const { objectId, ...address } = legacyAddress;
  const cached = JSON.stringify({ ...address, product: 'nive' });

  localStorage.setItem(rememberedPersonal, cached);

  try {
    await expect(directory.discoverPersonal(signal)).rejects.toMatchObject({ code: 'unsupported-version' });

    await expect(directory.startSetup(signal)).rejects.toMatchObject({ code: 'unsupported-version' });

    expect(vault.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [
        '/workspaces?includeDeleting=true',
        undefined,
        signal,
        'GET',
        { onResponse: expect.any(Function) },
      ]),
    );

    expect(localStorage.getItem(rememberedPersonal)).toBe(cached);

    await expect(directory.personalTarget(signal, true)).resolves.toEqual({ ...address, objectId, product: 'nive' });
  } finally {
    localStorage.removeItem(rememberedPersonal);
  }
});

it.each([
  { product: legacyVaultProduct, marked: false, allowed: true },
  { product: legacyVaultProduct, marked: true, allowed: true },
  { product: niveVaultProduct, marked: false, allowed: false },
  { product: niveVaultProduct, marked: true, allowed: true },
])(
  'handles missing $product scopes during Personal discovery and setup with marker=$marked',
  async ({ product, marked, allowed }) => {
    const { objectId, ...address } = legacyAddress;
    const stale = { ...address, product };
    const other = { ...address, scopeId: '33333333-3333-4333-8333-333333333333', product: legacyVaultProduct };
    const household = { ...address, scopeId: '44444444-4444-4444-8444-444444444444', product };
    const cache = JSON.stringify(stale);
    const vault = vi.fn<DatabaseHttp['vault']>((path, _body, _signal, _method, options) => {
      if (typeof options === 'object') {
        options.onResponse?.(marked);
      }

      return Promise.resolve(
        path.endsWith('/setup')
          ? other
          : {
              items: [{ ...other, owner: true, kind: 'personal', createdAt: '2026-01-01T00:00:00.000Z' }],
              next: null,
            },
      );
    });
    const bindings = [stale, household].map((target) => ({ key: { ...vaultLocalKey(target), generation: 1 } }));
    const { directory, signal } = setup(vault, bindings);

    localStorage.setItem(rememberedPersonal, cache);

    try {
      if (allowed) {
        await expect(directory.discoverPersonal(signal)).resolves.toMatchObject({ target: { ...other, objectId } });

        await expect(directory.householdTarget(signal, false, household)).rejects.toMatchObject({
          code: 'scope_access_denied',
        });

        await expect(directory.startSetup(signal)).resolves.toEqual(other);

        await expect(directory.personalTarget(signal, true)).resolves.toEqual({ ...other, objectId });
      } else {
        await expect(directory.discoverPersonal(signal)).rejects.toMatchObject({ code: 'unsupported-version' });

        await expect(directory.householdTarget(signal, false, household)).rejects.toMatchObject({
          code: 'unsupported-version',
        });

        await expect(directory.startSetup(signal)).rejects.toMatchObject({ code: 'unsupported-version' });

        expect(vault.mock.calls.every(([path]) => !path.endsWith('/setup'))).toBe(true);
        expect(localStorage.getItem(rememberedPersonal)).toBe(cache);
      }
    } finally {
      localStorage.removeItem(rememberedPersonal);
    }
  },
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

function setup(vault: DatabaseHttp['vault'], bindings: { key: KeyDomain }[] = []) {
  const session = { ownerId: 'synthetic-resolution-owner', cancellation: new AbortController(), version: 0 };

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      VaultWorkspaces,
      { provide: DatabaseHttp, useValue: { vault } },
      {
        provide: ClientDatabase,
        useValue: { vault: async () => ({ latestBindings: async () => bindings, close: () => undefined }) },
      },
      {
        provide: Session,
        useValue: {
          full: () => Boolean(session.ownerId),
          user: () => ({ id: session.ownerId }),
          cancellation: () => session.cancellation.signal,
          operationVersion: () => session.version,
        },
      },
      { provide: VaultSession, useValue: { localLatestBinding: async () => undefined } },
    ],
  });

  return { directory: TestBed.inject(VaultWorkspaces), session, signal: new AbortController().signal };
}

it('removes only the confirmed vault while the directory refresh is pending', async () => {
  const selected = {
    product: 'synthetic-example' as const,
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    owner: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    kind: 'personal' as const,
  };
  const other = { ...selected, scopeId: '33333333-3333-4333-8333-333333333333' };
  const initial = { items: [selected, other], next: null };
  const refreshed = { ...initial, items: [other] };
  const response = deferred<{ changed: true }>();
  const refreshStarted = deferred<void>();
  const refresh = deferred<typeof refreshed>();
  const vault = vi
    .fn<DatabaseHttp['vault']>()
    .mockResolvedValueOnce(initial)
    .mockReturnValueOnce(response.promise)
    .mockImplementationOnce(() => {
      refreshStarted.resolve();

      return refresh.promise;
    });

  const { directory, signal } = setup(vault);

  await directory.load(signal);

  directory.deleting.set(selected);

  const deletion = directory.deleteSelected(signal);

  expect(directory.page()).toEqual(initial);
  expect(vault).toHaveBeenNthCalledWith(
    2,
    `/workspaces/${selected.tenantId}/${selected.scopeId}`,
    { confirmScopeId: selected.scopeId },
    signal,
    'DELETE',
  );

  response.resolve({ changed: true });

  await refreshStarted.promise;

  const pageWhileRefreshing = directory.page();
  const confirmationWhileRefreshing = directory.deleting();

  refresh.resolve(refreshed);

  await deletion;

  expect(pageWhileRefreshing).toEqual(refreshed);
  expect(confirmationWhileRefreshing).toBeNull();
  expect(directory.page()).toEqual(refreshed);
});

it('selects Personal and Household independently across directory pages', async () => {
  const family = {
    product: 'nive' as const,
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    owner: true,
    kind: 'family',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const personal = {
    product: 'synthetic-example' as const,
    tenantId: '33333333-3333-4333-8333-333333333333',
    scopeId: '44444444-4444-4444-8444-444444444444',
    owner: true,
    createdAt: '2026-02-01T00:00:00.000Z',
    kind: 'personal' as const,
  };
  const invited = { ...family, scopeId: '55555555-5555-4555-8555-555555555555', owner: false };
  const vault = vi
    .fn<DatabaseHttp['vault']>()
    .mockImplementation(async (path) =>
      path.includes('after=') ? { items: [personal, family], next: null } : { items: [invited], next: invited.scopeId },
    );

  const { directory, signal } = setup(vault);

  await expect(directory.personalTarget(signal)).resolves.toEqual({
    tenantId: personal.tenantId,
    scopeId: personal.scopeId,
    product: personal.product,
    objectId: personalLedgerObjectId,
  });

  vault.mockClear();

  await expect(directory.discoverPersonal(signal)).resolves.toEqual({
    target: {
      tenantId: personal.tenantId,
      scopeId: personal.scopeId,
      objectId: personalLedgerObjectId,
      product: personal.product,
    },
    pendingSetup: false,
    hasHousehold: true,
  });

  expect(vault).toHaveBeenCalledTimes(2);

  const defaultHousehold = {
    target: {
      tenantId: family.tenantId,
      scopeId: family.scopeId,
      product: family.product,
      objectId: householdLedgerObjectId,
    },
    hasPersonal: true,
    isDefault: true,
  };

  await expect(directory.householdTarget(signal)).resolves.toEqual(defaultHousehold);

  await expect(directory.householdTarget(signal, false, family)).resolves.toEqual(defaultHousehold);

  await expect(directory.householdTarget(signal, false, invited)).resolves.toEqual({
    target: {
      tenantId: invited.tenantId,
      scopeId: invited.scopeId,
      objectId: householdLedgerObjectId,
      product: invited.product,
    },
    hasPersonal: true,
    isDefault: false,
  });

  localStorage.removeItem('nive:g1:nive:personal-workspace:synthetic-resolution-owner');
});

it('keeps an existing directory page available if the next page fails to load', async () => {
  const item = {
    product: 'synthetic-example' as const,
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    owner: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    kind: 'personal' as const,
  };
  const first = { items: [item], next: item.scopeId };
  const other = { ...item, scopeId: '33333333-3333-4333-8333-333333333333' };
  const vault = vi
    .fn<DatabaseHttp['vault']>()
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error('Synthetic discovery failure'))
    .mockResolvedValueOnce({ items: [other], next: null });

  const { directory, signal } = setup(vault);

  await directory.load(signal);

  await directory.load(signal, first.next);

  expect(directory.page()).toEqual(first);
  expect(directory.loadFailure()).toEqual({ after: first.next });

  await directory.load(signal, directory.loadFailure()?.after);

  expect(directory.page()).toEqual({ items: [item, other], next: null });
  expect(directory.loadFailure()).toBeNull();
});

const workspace = {
  product: 'synthetic-example' as const,
  tenantId: '11111111-1111-4111-8111-111111111111',
  scopeId: '22222222-2222-4222-8222-222222222222',
  owner: true,
  kind: 'personal',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const directoryPage = { items: [workspace], next: null };
const emptyPage = { items: [], next: null };

it('reuses the remembered use on a second visit with a new directory provider', async () => {
  const vault = vi.fn<DatabaseHttp['vault']>().mockResolvedValueOnce(directoryPage);
  const { directory, signal } = setup(vault);

  await expect(directory.passkeyUse(workspace, signal)).resolves.toBe('personal');

  const revisit = Injector.create({ providers: [VaultWorkspaces], parent: TestBed.inject(Injector) });

  try {
    await expect(revisit.get(VaultWorkspaces).passkeyUse(workspace, signal)).resolves.toBe('personal');

    expect(vault).toHaveBeenCalledExactlyOnceWith('/workspaces?includeDeleting=true', undefined, signal, 'GET', {
      onResponse: expect.any(Function),
    });
  } finally {
    revisit.destroy();
  }
});

it('remembers kinds from directory loads and uses the exact tenant and scope', async () => {
  const vault = vi.fn<DatabaseHttp['vault']>().mockResolvedValueOnce(directoryPage).mockResolvedValue(emptyPage);
  const { directory, signal } = setup(vault);

  await directory.load(signal);

  await expect(directory.passkeyUse(workspace, signal)).resolves.toBe('personal');

  expect(vault).toHaveBeenCalledTimes(1);

  await expect(directory.passkeyUse({ ...workspace, tenantId: workspace.scopeId }, signal)).resolves.toBeUndefined();

  expect(vault).toHaveBeenCalledTimes(2);
});

it.each(['account change', 'sign-out', 'invalidation'] as const)(
  'clears remembered kinds on %s',
  async (transition) => {
    const vault = vi.fn<DatabaseHttp['vault']>().mockResolvedValueOnce(directoryPage).mockResolvedValue(emptyPage);
    const { directory, session, signal } = setup(vault);

    await directory.load(signal);

    if (transition === 'account change') {
      session.ownerId = 'other-synthetic-owner';
    } else {
      const ownerId = session.ownerId;

      if (transition === 'sign-out') {
        session.ownerId = '';
      }

      session.cancellation.abort();
      session.cancellation = new AbortController();
      session.version++;
      session.ownerId = ownerId;
    }

    await expect(directory.passkeyUse(workspace, signal)).resolves.toBeUndefined();

    expect(vault).toHaveBeenCalledTimes(2);
  },
);

it('does not remember kinds from a directory page returned after the account changes', async () => {
  const response = deferred<typeof directoryPage>();
  const vault = vi.fn<DatabaseHttp['vault']>().mockReturnValueOnce(response.promise).mockResolvedValue(emptyPage);
  const { directory, session, signal } = setup(vault);
  const firstLoad = directory.load(signal);

  session.ownerId = 'other-synthetic-owner';
  response.resolve(directoryPage);

  await firstLoad;

  await expect(directory.passkeyUse(workspace, signal)).resolves.toBeUndefined();

  expect(vault).toHaveBeenCalledTimes(2);
});

it('rejects a directory entry without a kind and reads the next valid response', async () => {
  const untypedWorkspace = { ...workspace, kind: undefined };
  const vault = vi
    .fn<DatabaseHttp['vault']>()
    .mockResolvedValueOnce({ items: [untypedWorkspace], next: null })
    .mockResolvedValueOnce(directoryPage);
  const { directory, signal } = setup(vault);

  await expect(directory.passkeyUse(workspace, signal)).rejects.toThrow();

  await expect(directory.passkeyUse(workspace, signal)).resolves.toBe('personal');

  expect(vault).toHaveBeenCalledTimes(2);
});

it('evicts a remembered kind when the directory reports a pending backup deletion', async () => {
  const deleting = { items: [{ ...workspace, deletingBackup: true }], next: null };
  const vault = vi.fn<DatabaseHttp['vault']>().mockResolvedValueOnce(directoryPage).mockResolvedValue(deleting);
  const { directory, signal } = setup(vault);

  await directory.load(signal);

  await directory.load(signal);

  await expect(directory.passkeyUse(workspace, signal)).resolves.toBeUndefined();

  expect(vault).toHaveBeenCalledTimes(3);
});

it('keeps the existing offline workspace after the directory supplies a different product', async () => {
  const { tenantId, scopeId } = workspace;
  const cacheKey = 'nive:g1:nive:personal-workspace:synthetic-resolution-owner';
  const saved = JSON.stringify({ tenantId, scopeId });
  const vault = vi.fn<DatabaseHttp['vault']>().mockResolvedValue({
    items: [{ ...workspace, product: 'nive' }],
    next: null,
  });
  const { directory, signal } = setup(vault);

  localStorage.setItem(cacheKey, saved);

  try {
    await expect(directory.personalTarget(signal)).rejects.toMatchObject({ code: 'unsupported-version' });

    expect(localStorage.getItem(cacheKey)).toBe(saved);

    await expect(directory.personalTarget(signal, true)).resolves.toEqual({
      tenantId,
      scopeId,
      product: workspace.product,
      objectId: personalLedgerObjectId,
    });

    expect(vault).toHaveBeenCalledExactlyOnceWith('/workspaces?includeDeleting=true', undefined, signal, 'GET', {
      onResponse: expect.any(Function),
    });
  } finally {
    localStorage.removeItem(cacheKey);
  }
});
