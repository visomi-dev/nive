import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { personalLedgerObjectId } from '@nive/finance';
import { createHouseholdLedger, householdLedgerObjectId } from '@nive/household';

import type { VaultTarget } from '../db/vault-contracts';
import { VaultWorkspace } from '../db/vault-workspace';

import { HouseholdStore } from './household-store';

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
          busy: () => false,
          saveObject,
          privateResource: {
            object: signal({ text: JSON.stringify(ledger), revision: 1 }),
            guard: () => allowed,
          },
        },
      },
    ],
  });

  const store = TestBed.inject(HouseholdStore);

  expect(store.ledger()).toEqual(ledger);

  await expect(store.save(() => ledger)).resolves.toBeUndefined();

  ready.set(false);
  expect(store.ledger()).toBeNull();

  ready.set(true);
  target.set({ ...scope, objectId: personalLedgerObjectId });
  expect(store.ledger()).toBeNull();

  await expect(store.save(() => ledger)).rejects.toThrow();

  expect(saveObject).toHaveBeenCalledTimes(1);
});
