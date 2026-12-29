import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { changeHouseholdLedger, createHouseholdLedger, type HouseholdLedger } from '@nive/household';
import { Session } from '@nive/web-angular/auth/session/session';
import { VaultError } from '@visomi-stack/shared-db';
import { afterEach, expect, it, vi } from 'vitest';

import { VaultWorkspace } from '../../db/vault-workspace';
import { VaultSyncStatus } from '../../shared/vault/vault-sync-status';
import { HouseholdStore } from '../household-store';

import { HouseholdChecklist } from './household-checklist';

const target = { scopeId: crypto.randomUUID(), tenantId: crypto.randomUUID() };
const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const purchase = {
  id: crypto.randomUUID(),
  name: 'Synthetic market',
  date: '2027-01-10',
  items: Array.from({ length: 40 }, (_, index) => ({ id: crypto.randomUUID(), name: `Item ${index + 1}` })),
};

function setup() {
  const online = signal(true);
  const conflict = signal(false);
  const pending = signal(false);
  const ledger = signal(
    changeHouseholdLedger(createHouseholdLedger('MXN', owner), {
      kind: 'create-purchase',
      value: purchase,
    }),
  );
  const save = vi.fn(
    async (change: (current: HouseholdLedger) => HouseholdLedger, queued: (operationId: string) => void) => {
      queued('synthetic-checklist-operation');
      ledger.update(change);
    },
  );
  const recover = vi.fn(async () => {
    pending.set(false);
    conflict.set(false);
  });
  const version = signal(1);

  TestBed.configureTestingModule({
    providers: [
      HouseholdChecklist,
      { provide: Session, useValue: { operationVersion: version } },
      { provide: VaultSyncStatus, useValue: { networkOnline: online } },
      { provide: HouseholdStore, useValue: { canSave: online, save } },
      {
        provide: VaultWorkspace,
        useValue: {
          target: () => target,
          privateResource: {
            pending,
            conflict,
            canRetryChecklistWrite: (id: string) => id === 'synthetic-checklist-operation',
          },
          retainedHouseholdChecklist: () => false,
          keepChecklistForNavigation: vi.fn(),
          reconcileHouseholdChecklist: recover,
          vaultReady: online,
        },
      },
    ],
  });
  const checklist = TestBed.inject(HouseholdChecklist);
  const detail = () => ledger().plannedPurchases![0];

  return { checklist, conflict, detail, ledger, online, pending, recover, save, version };
}

afterEach(() => vi.useRealTimers());

it('shows 40 one-second taps immediately and saves one revision after the pause', async () => {
  vi.useFakeTimers();
  const { checklist, detail, save } = setup();

  for (const [index, item] of purchase.items.entries()) {
    checklist.tick({ kind: 'tick-purchase-item', id: purchase.id, itemId: item.id, done: true });
    expect(checklist.items(detail()).filter(({ done }) => done)).toHaveLength(index + 1);
    TestBed.tick();

    await vi.advanceTimersByTimeAsync(index === 39 ? 1999 : 1000);
  }

  expect(save).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);

  expect(save).toHaveBeenCalledTimes(1);
  expect(detail().items.every(({ done }) => done)).toBe(true);
  expect(checklist.pending()).toBe(false);
});

it('retains checks offline and replays a rejected batch without losing another member’s tick', async () => {
  vi.useFakeTimers();
  const { checklist, conflict, detail, ledger, online, pending, recover, save } = setup();
  const [first, removed, otherMember] = purchase.items;

  online.set(false);
  checklist.tick({ kind: 'tick-purchase-item', id: purchase.id, itemId: first.id, done: true });
  checklist.tick({ kind: 'tick-purchase-item', id: purchase.id, itemId: removed.id, done: true });
  TestBed.tick();

  await vi.advanceTimersByTimeAsync(3000);

  expect(save).not.toHaveBeenCalled();
  expect(
    checklist
      .items(detail())
      .slice(0, 2)
      .map(({ done }) => done),
  ).toEqual([true, true]);

  save.mockImplementationOnce(async (_change, queued) => {
    queued('synthetic-checklist-operation');
    conflict.set(true);
    pending.set(true);
    ledger.update((current) =>
      changeHouseholdLedger(current, {
        kind: 'tick-purchase-item',
        id: purchase.id,
        itemId: otherMember.id,
        done: true,
      }),
    );

    ledger.update((current) =>
      changeHouseholdLedger(current, {
        kind: 'remove-purchase-item',
        id: purchase.id,
        itemId: removed.id,
      }),
    );

    throw new VaultError('revision-conflict');
  });

  online.set(true);
  TestBed.tick();

  await vi.advanceTimersByTimeAsync(1);

  expect(recover).toHaveBeenCalledExactlyOnceWith('synthetic-checklist-operation');
  expect(save).toHaveBeenCalledTimes(2);
  expect(
    detail()
      .items.filter(({ done }) => done)
      .map(({ id }) => id),
  ).toEqual([first.id, otherMember.id]);

  expect(checklist.pending()).toBe(false);
});

it('keeps a failed check waiting and drops the in-memory queue when the account session ends', async () => {
  const { checklist, detail, save, version } = setup();
  const [item] = purchase.items;

  save.mockRejectedValueOnce(new Error('Synthetic failed upload'));
  checklist.tick({ kind: 'tick-purchase-item', id: purchase.id, itemId: item.id, done: true });

  await expect(checklist.flushBeforeChange()).resolves.toBe(false);

  expect(checklist.items(detail())[0].done).toBe(true);
  expect(checklist.pending()).toBe(true);

  version.set(2);
  expect(checklist.pending()).toBe(false);
});
