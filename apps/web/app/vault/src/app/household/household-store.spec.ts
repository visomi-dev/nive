import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { personalLedgerObjectId } from '@nive/finance';
import {
  changeHouseholdLedger,
  createHouseholdLedger,
  householdLedgerObjectId,
  householdLedgerSchema,
  type HouseholdDirectory,
} from '@nive/household';

import type { VaultTarget } from '../db/vault-contracts';
import { VaultWorkspace } from '../db/vault-workspace';

import { HouseholdDirectoryState } from './household-directory';
import { HouseholdApi } from './household-api';
import { HouseholdStore } from './household-store';
import { HouseholdLedgerView } from './ledger/household-ledger-view';

const allowed = () => true;

it('clears its view on lock or scope change and rejects writes to any other object', async () => {
  const scope = {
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

  expect(saveObject).toHaveBeenCalledTimes(1);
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
  const ledger = createHouseholdLedger('MXN', owner);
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
      { id: crypto.randomUUID(), label: null, role: 'owner' },
      { id: crypto.randomUUID(), label: 'Synthetic member B', role: 'member' },
      { id: self, label: 'Synthetic member A', role: 'member' },
    ],
    invites: [],
  });

  fixture.componentRef.setInput('ledger', store.ledger());

  await fixture.whenStable();

  expect(store.currentMemberId()).toBe(self);
});

it('clears legacy labels only after the encrypted ledger write has synchronized', async () => {
  const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
  const member = { id: crypto.randomUUID(), label: 'Synthetic member', role: 'member' as const };
  const invite = {
    id: crypto.randomUUID(),
    label: 'Synthetic invite',
    expiresAt: new Date().toISOString(),
    enrollmentReady: false,
  };
  const target = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID(), objectId: householdLedgerObjectId };
  const directory = signal<HouseholdDirectory>({ role: 'owner', self: owner.id, members: [member], invites: [invite] });
  const pending = signal(false);
  const ledger = createHouseholdLedger('MXN', owner);
  const object = signal({ text: JSON.stringify(ledger), household: ledger, revision: 1, draft: false });
  const request = vi.fn();
  const saveObject = vi.fn(async (text: string, revision: number, authorize: () => void) => {
    authorize();
    pending.set(true);
    object.set({ text, household: householdLedgerSchema.parse(JSON.parse(text)), revision: revision + 1, draft: true });
  });

  TestBed.configureTestingModule({
    providers: [
      HouseholdStore,
      { provide: HouseholdApi, useValue: { request } },
      { provide: HouseholdDirectoryState, useValue: { directory, refresh: vi.fn() } },
      {
        provide: VaultWorkspace,
        useValue: {
          target: () => target,
          vaultReady: allowed,
          canWriteObject: () => !pending(),
          busy: () => false,
          privateResource: {
            householdBlocksEnabled: () => false,
            householdUnreadable: () => false,
            object,
            pending,
            guard: () => allowed,
          },
          saveObject,
        },
      },
    ],
  });

  const store = TestBed.inject(HouseholdStore);

  TestBed.tick();

  await vi.waitFor(() => expect(saveObject).toHaveBeenCalledTimes(1));

  expect(store.ledger()?.members).toContainEqual({ id: member.id, name: member.label });
  expect(store.ledger()?.inviteLabels?.[invite.id]?.name).toBe(invite.label);
  expect(request).not.toHaveBeenCalled();

  await Promise.resolve();

  object.update((value) => ({ ...value, draft: false }));
  pending.set(false);
  TestBed.tick();

  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledExactlyOnceWith(target, '/labels/clear', {
      body: { revision: 2, members: [member.id], invites: [invite.id] },
      abortSignal: expect.any(AbortSignal),
    }),
  );

  directory.set({ ...directory(), members: [{ ...member, label: null }], invites: [] });
  expect(store.ledger()?.members).toContainEqual({ id: member.id, name: member.label });
});
