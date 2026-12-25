import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { personalLedgerObjectId } from '@nive/finance';
import { householdLedgerObjectId } from '@nive/household';
import { Session } from '@nive/web-angular/auth/session/session';

import { ClientDatabase } from '../shared/db/database';
import { DatabaseHttp } from '../shared/db/http';
import { VaultSession } from '../shared/vault/vault-session';

import { VaultWorkspaces } from './vault-workspaces';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

it('removes only the confirmed vault while the directory refresh is pending', async () => {
  const selected = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    owner: true,
    createdAt: '2026-01-01T00:00:00.000Z',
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

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      VaultWorkspaces,
      { provide: DatabaseHttp, useValue: { vault } },
      { provide: ClientDatabase, useValue: {} },
      { provide: Session, useValue: {} },
      { provide: VaultSession, useValue: { localLatestBinding: async () => undefined } },
    ],
  });

  const directory = TestBed.inject(VaultWorkspaces);
  const signal = new AbortController().signal;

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

it('selects legacy Personal and Household independently across directory pages', async () => {
  const family = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    owner: true,
    kind: 'family',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const personal = {
    tenantId: '33333333-3333-4333-8333-333333333333',
    scopeId: '44444444-4444-4444-8444-444444444444',
    owner: true,
    createdAt: '2026-02-01T00:00:00.000Z',
  };
  const invited = { ...family, scopeId: '55555555-5555-4555-8555-555555555555', owner: false };
  const vault = vi
    .fn<DatabaseHttp['vault']>()
    .mockImplementation(async (path) =>
      path.includes('after=') ? { items: [personal, family], next: null } : { items: [invited], next: invited.scopeId },
    );

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      VaultWorkspaces,
      { provide: DatabaseHttp, useValue: { vault } },
      { provide: ClientDatabase, useValue: {} },
      { provide: Session, useValue: { full: () => true, user: () => ({ id: 'synthetic-resolution-owner' }) } },
      { provide: VaultSession, useValue: {} },
    ],
  });

  const directory = TestBed.inject(VaultWorkspaces);
  const signal = new AbortController().signal;

  await expect(directory.personalTarget(signal)).resolves.toEqual({
    tenantId: personal.tenantId,
    scopeId: personal.scopeId,
    objectId: personalLedgerObjectId,
  });

  const defaultHousehold = {
    target: {
      tenantId: family.tenantId,
      scopeId: family.scopeId,
      objectId: householdLedgerObjectId,
    },
    hasPersonal: true,
    isDefault: true,
  };

  await expect(directory.householdTarget(signal)).resolves.toEqual(defaultHousehold);

  await expect(directory.householdTarget(signal, false, family)).resolves.toEqual(defaultHousehold);

  await expect(directory.householdTarget(signal, false, invited)).resolves.toEqual({
    target: { tenantId: invited.tenantId, scopeId: invited.scopeId, objectId: householdLedgerObjectId },
    hasPersonal: true,
    isDefault: false,
  });

  localStorage.removeItem('nive:personal-workspace:synthetic-resolution-owner');
});

it('keeps an existing directory page available if the next page fails to load', async () => {
  const item = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    owner: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const first = { items: [item], next: item.scopeId };
  const other = { ...item, scopeId: '33333333-3333-4333-8333-333333333333' };
  const vault = vi
    .fn<DatabaseHttp['vault']>()
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error('Synthetic discovery failure'))
    .mockResolvedValueOnce({ items: [other], next: null });

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      VaultWorkspaces,
      { provide: DatabaseHttp, useValue: { vault } },
      { provide: ClientDatabase, useValue: {} },
      { provide: Session, useValue: {} },
      { provide: VaultSession, useValue: {} },
    ],
  });

  const directory = TestBed.inject(VaultWorkspaces);
  const signal = new AbortController().signal;

  await directory.load(signal);

  await directory.load(signal, first.next);

  expect(directory.page()).toEqual(first);
  expect(directory.loadFailure()).toEqual({ after: first.next });

  await directory.load(signal, directory.loadFailure()?.after);

  expect(directory.page()).toEqual({ items: [item, other], next: null });
  expect(directory.loadFailure()).toBeNull();
});
