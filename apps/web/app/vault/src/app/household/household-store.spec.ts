import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { personalLedgerObjectId } from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';
import { VaultError } from '@visomi-stack/shared-db';
import {
  changeHouseholdLedger,
  createHouseholdLedger,
  householdLedgerObjectId,
  householdLedgerSchema,
  type HouseholdDirectory,
} from '@nive/household';

import { FinanceSaveNotice } from '../finance/finance-save-notice';
import type { VaultTarget } from '../db/vault-contracts';
import { VaultWorkspace } from '../db/vault-workspace';

import { HouseholdDirectoryState } from './household-directory';
import { HouseholdStore } from './household-store';
import { HouseholdLedgerView } from './ledger/household-ledger-view';

const allowed = () => true;

it('clears its view on lock or scope change and rejects writes to any other object', async () => {
  const scope = {
    product: 'synthetic-example' as const,
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
  };
  const ledger = createHouseholdLedger('MXN', {
    id: '33333333-3333-4333-8333-333333333333',
    name: 'Synthetic owner',
  });
  const target = signal<VaultTarget | null>({ ...scope, objectId: householdLedgerObjectId });
  const ready = signal(true);
  const busy = signal<'interactive' | 'background' | null>(null);
  const object = signal({ text: JSON.stringify(ledger), household: ledger, revision: 1 });
  const saveObject = vi.fn(async (_value: string, _version: number, authorize: () => void) => authorize());

  TestBed.configureTestingModule({
    providers: [
      HouseholdStore,
      {
        provide: VaultWorkspace,
        useValue: {
          target,
          vaultReady: ready,
          canWriteObject: () => true,
          busy: () => busy() !== null,
          interactiveBusy: () => busy() === 'interactive',
          saveObject,
          privateResource: {
            householdBlocksEnabled: () => false,
            householdUnreadable: () => false,
            object,
            guard: () => allowed,
          },
        },
      },
    ],
  });

  const store = TestBed.inject(HouseholdStore);

  expect(store.ledger()).toEqual(ledger);

  busy.set('background');
  expect(store.canWrite()).toBe(false);
  expect(store.canSave()).toBe(true);

  busy.set('interactive');
  expect(store.canSave()).toBe(false);

  busy.set(null);

  await expect(store.save(() => ledger)).resolves.toBeUndefined();

  const beforeWrite = vi.fn();

  await expect(
    store.save(() => ({ ...ledger, name: 'Synthetic change' }), undefined, beforeWrite),
  ).rejects.toMatchObject({
    code: 'unavailable',
  });

  expect(beforeWrite).not.toHaveBeenCalled();

  object.set({ text: '{"version":3,"blocks":[]}', household: { ...ledger, version: 3 }, revision: 2 });

  expect(store.ledger()?.version).toBe(3);
  expect(store.canSave()).toBe(false);
  const overwrite = vi.fn(() => ledger);

  await expect(store.save(overwrite)).rejects.toThrow('household_read_only');

  await expect(store.saveInviteLabel(crypto.randomUUID(), 'Synthetic invite')).rejects.toThrow('household_read_only');

  expect(overwrite).not.toHaveBeenCalled();

  ready.set(false);
  expect(store.ledger()).toBeNull();
  expect(store.canSave()).toBe(false);

  ready.set(true);
  target.set({ ...scope, objectId: personalLedgerObjectId });
  expect(store.ledger()).toBeNull();

  await expect(store.save(() => ledger)).rejects.toThrow();

  expect(saveObject).toHaveBeenCalledTimes(2);
});

it('keeps a former member referenced by a recurring expense in the ledger', () => {
  const owner = { id: '33333333-3333-4333-8333-333333333333', name: 'Synthetic owner' };
  const former = { id: '44444444-4444-4444-8444-444444444444', name: 'Synthetic former member' };
  const ledger = changeHouseholdLedger(
    { ...createHouseholdLedger('MXN', owner), members: [owner, former] },
    {
      kind: 'add-recurring',
      value: {
        id: '55555555-5555-4555-8555-555555555555',
        description: 'Synthetic utilities',
        payerId: former.id,
        amountMinor: '500',
        dayOfMonth: 8,
      },
    },
  );

  TestBed.configureTestingModule({
    providers: [
      HouseholdStore,
      {
        provide: HouseholdDirectoryState,
        useValue: { directory: () => ({ role: 'owner', self: crypto.randomUUID(), members: [] }) },
      },
      {
        provide: VaultWorkspace,
        useValue: {
          target: () => ({ objectId: householdLedgerObjectId }),
          vaultReady: allowed,
          privateResource: {
            householdBlocksEnabled: () => false,
            householdUnreadable: () => false,
            object: () => ({ text: JSON.stringify(ledger), household: ledger, revision: 1 }),
          },
        },
      },
    ],
  });

  const store = TestBed.inject(HouseholdStore);

  expect(store.activeMembers()).toEqual([owner]);
  expect(store.currentMemberId()).toBe(owner.id);
  expect(householdLedgerSchema.parse(store.ledger())).toEqual(ledger);
});

it('identifies the caller when the directory contains two members with the same role', async () => {
  const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
  const self = crypto.randomUUID();
  const peer = crypto.randomUUID();
  const ledger = householdLedgerSchema.parse({
    ...createHouseholdLedger('MXN', owner),
    version: 2,
    inviteLabels: { [self]: { name: 'Synthetic member A' } },
    retiredLabels: { [peer]: 'Synthetic member B' },
  });
  const directory = signal<HouseholdDirectory | null>(null);

  TestBed.configureTestingModule({
    imports: [HouseholdLedgerView],
    providers: [
      provideRouter([]),
      HouseholdStore,
      { provide: HouseholdDirectoryState, useValue: { directory } },
      {
        provide: VaultWorkspace,
        useValue: {
          target: () => ({ objectId: householdLedgerObjectId }),
          vaultReady: allowed,
          canWriteObject: allowed,
          busy: () => false,
          interactiveBusy: () => false,
          privateResource: {
            householdBlocksEnabled: () => false,
            householdUnreadable: () => false,
            object: () => ({ text: JSON.stringify(ledger), household: ledger, revision: 1 }),
          },
        },
      },
    ],
  });

  const store = TestBed.inject(HouseholdStore);
  const fixture = TestBed.createComponent(HouseholdLedgerView);

  fixture.componentRef.setInput('ledger', store.ledger());

  await fixture.whenStable();

  directory.set({
    role: 'member',
    self,
    members: [
      { id: owner.id, role: 'owner' },
      { id: peer, role: 'member' },
      { id: self, role: 'member' },
    ],
    invites: [],
  });

  fixture.componentRef.setInput('ledger', store.ledger());

  await fixture.whenStable();

  expect(store.currentMemberId()).toBe(self);
  expect(store.activeMembers()).toEqual([
    owner,
    { id: peer, name: 'Synthetic member B' },
    { id: self, name: 'Synthetic member A' },
  ]);
});

it('gates only the first account and rechecks the setting before authorizing the write', async () => {
  const ledger = createHouseholdLedger('MXN', { id: crypto.randomUUID(), name: 'Synthetic owner' });
  const value = { id: crypto.randomUUID(), name: 'Shared cash', openingMinor: '300', openingDate: '2026-05-01' };
  const withAccount = changeHouseholdLedger(ledger, { kind: 'add-account', value });
  const target = { objectId: householdLedgerObjectId };
  const accountsEnabled = signal(false);
  const object = signal({ text: JSON.stringify(ledger), household: ledger, revision: 1 });
  const saveObject = vi.fn(async (_text: string, _revision: number, authorize: () => void) => {
    accountsEnabled.set(false);
    authorize();
  });

  TestBed.configureTestingModule({
    providers: [
      HouseholdStore,
      {
        provide: VaultWorkspace,
        useValue: {
          target: () => target,
          vaultReady: allowed,
          canWriteObject: allowed,
          saveObject,
          privateResource: {
            householdBlocksEnabled: () => false,
            householdAccountsEnabled: accountsEnabled,
            householdUnreadable: () => false,
            object,
            guard: () => allowed,
          },
        },
      },
    ],
  });

  const store = TestBed.inject(HouseholdStore);

  expect(store.accountsAvailable()).toBe(false);

  await expect(store.save(() => withAccount)).rejects.toThrow('household_accounts_disabled');

  expect(saveObject).not.toHaveBeenCalled();

  accountsEnabled.set(true);
  expect(store.accountsAvailable()).toBe(true);

  await expect(store.save(() => withAccount)).rejects.toThrow('household_accounts_disabled');

  object.set({ text: JSON.stringify(withAccount), household: withAccount, revision: 2 });
  expect(store.accountsAvailable()).toBe(true);

  await expect(
    store.save(() =>
      changeHouseholdLedger(withAccount, {
        kind: 'edit-account',
        value: { ...value, openingMinor: '400' },
      }),
    ),
  ).resolves.toBeUndefined();

  expect(saveObject).toHaveBeenLastCalledWith(
    expect.stringContaining('"openingMinor":"400"'),
    2,
    expect.any(Function),
    undefined,
  );
});

it('reports an unconfirmed Household expense after leaving its editor', async () => {
  const ledger = createHouseholdLedger('MXN', { id: crypto.randomUUID(), name: 'Synthetic owner' });
  let reject!: (error: VaultError) => void;
  const pending = new Promise<void>((_, fail) => {
    reject = fail;
  });
  const save = vi.fn((_transform: unknown, _checklist: unknown, beforeWrite?: () => void) => {
    beforeWrite?.();

    return pending;
  });

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      FinanceSaveNotice,
      { provide: Session, useValue: { operationVersion: signal(0) } },
      {
        provide: HouseholdStore,
        useValue: {
          ledger: () => ledger,
          canWrite: allowed,
          canSave: allowed,
          activeMembers: () => ledger.members,
          currentMemberId: () => ledger.members[0].id,
          save,
        },
      },
    ],
  });

  const notice = TestBed.inject(FinanceSaveNotice);
  const fixture = TestBed.createComponent(HouseholdLedgerView);
  const host = fixture.nativeElement as HTMLElement;

  fixture.componentRef.setInput('ledger', ledger);
  fixture.componentRef.setInput('screen', 'expenses/add');

  await fixture.whenStable();

  for (const [name, value] of [
    ['Amount', '18'],
    ['Description', 'Synthetic expense'],
    ['Date', '2026-02-15'],
  ]) {
    const label = [...host.querySelectorAll('label')].find((item) => item.textContent?.trim() === name)!;
    const field = label.control as HTMLInputElement;

    field.value = value;
  }

  host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  expect(save).toHaveBeenCalledOnce();

  fixture.destroy();
  reject(new VaultError('stale-operation'));

  await vi.waitFor(() =>
    expect(notice.message()).toBe('We couldn’t confirm your change was saved. Check Household before trying again.'),
  );
});
