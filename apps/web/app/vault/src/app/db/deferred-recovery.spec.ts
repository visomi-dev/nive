import { emptyLedger, type Ledger } from '@nive/finance';
import { afterEach, expect, it, vi } from 'vitest';

import type { DatabaseHttp } from '../shared/db/http';

import { DeferredRecovery, recoveryDeadline } from './deferred-recovery';

const day = 24 * 60 * 60 * 1000;
const approved = Date.parse('2026-12-01T00:00:00.000Z');

function expenses(count: number): Ledger {
  const ledger = emptyLedger();

  ledger.movements = Array.from({ length: count }, () => ({
    id: crypto.randomUUID(),
    movement: { kind: 'expense', accountId: crypto.randomUUID(), date: '2026-12-01', amountMinor: '100', note: '' },
  }));

  return ledger;
}

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

it('becomes due after seven elapsed days with no expenses', () => {
  expect(recoveryDeadline(emptyLedger(), approved, approved + 7 * day - 1)).toEqual({ due: false, hasExpense: false });
  expect(recoveryDeadline(emptyLedger(), approved, approved + 7 * day)).toEqual({ due: true, hasExpense: false });
});

it('counts a voided expense once and gives edits, repeats, and income no extra weight', () => {
  const ledger = expenses(9);
  const expense = ledger.movements[0];

  expense.voided = true;
  expense.revisions = [{ revision: 0, movement: expense.movement }];
  ledger.movements.push(expense, {
    ...expense,
    id: crypto.randomUUID(),
    movement: { ...expense.movement, kind: 'income' },
    revisions: [],
  });

  expect(recoveryDeadline(ledger, approved, approved).due).toBe(false);

  ledger.movements.push(...expenses(1).movements);
  expect(recoveryDeadline(ledger, approved, approved).due).toBe(true);

  ledger.movements.push(...expenses(1).movements);
  expect(recoveryDeadline(ledger, approved, approved).due).toBe(true);
});

it('evaluates an import against the ledger before and after the whole batch', () => {
  const ledger = expenses(9);

  expect(recoveryDeadline(ledger, approved, approved).due).toBe(false);
  const imported = { ...ledger, movements: [...ledger.movements, ...expenses(3).movements] };

  expect(recoveryDeadline(imported, approved, approved).due).toBe(true);
});

it('reopens offline in another tab with the last observed time and sends no count', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(approved + 7 * day);

  const api = {
    vault: vi.fn().mockResolvedValue({
      approvedAt: new Date(approved).toISOString(),
      eligible: true,
      serverTime: new Date(approved + 7 * day).toISOString(),
    }),
  };
  const makePolicy = () => new DeferredRecovery(api as unknown as DatabaseHttp, () => localStorage);
  const { signal } = new AbortController();
  const first = makePolicy();
  const path = '/synthetic';

  await first.read(path, null, signal, true);

  vi.setSystemTime(approved);
  const second = makePolicy();

  await second.read(path, null, signal, false);

  expect(second.status(path, expenses(0))?.due).toBe(true);
  expect(api.vault.mock.calls).toEqual([[`${path}/recovery-deferral`, undefined, signal]]);
});

it('leaves older Personal vaults outside the deadline even after large imports', async () => {
  const api = {
    vault: vi
      .fn()
      .mockResolvedValue({ approvedAt: null, eligible: false, serverTime: new Date(approved).toISOString() }),
  };
  const policy = new DeferredRecovery(api as unknown as DatabaseHttp, () => localStorage);

  await policy.read('/synthetic', null, new AbortController().signal, true);

  expect(policy.status('/synthetic', expenses(12))).toBeNull();
});

it.each([-14, 14])('uses server time when the device clock is off by %i days', async (skew) => {
  vi.useFakeTimers();
  vi.setSystemTime(approved + skew * day);
  const api = {
    vault: vi.fn().mockResolvedValue({
      approvedAt: new Date(approved).toISOString(),
      eligible: true,
      serverTime: new Date(approved).toISOString(),
    }),
  };
  const policy = new DeferredRecovery(api as unknown as DatabaseHttp, () => localStorage);

  await policy.read('/synthetic', null, new AbortController().signal, true);

  expect(policy.status('/synthetic', emptyLedger())?.due).toBe(false);
  vi.advanceTimersByTime(7 * day);
  expect(policy.status('/synthetic', emptyLedger())?.due).toBe(true);
});

it('permits writes with unknown status offline and checks the count once online', async () => {
  const api = {
    vault: vi.fn().mockResolvedValue({
      approvedAt: new Date(approved).toISOString(),
      eligible: true,
      serverTime: new Date(approved).toISOString(),
    }),
  };
  const path = '/paired';
  const policy = new DeferredRecovery(api as unknown as DatabaseHttp, () => localStorage);
  const { signal } = new AbortController();

  await policy.read(path, null, signal, false);

  expect(policy.status(path, expenses(10))).toBeNull();
  expect(api.vault).not.toHaveBeenCalled();

  await policy.read(path, null, signal, true);

  expect(policy.status(path, expenses(10))?.due).toBe(true);
});

it('uses the verified roster after revocation and reloads cached reminders without writing', async () => {
  const api = {
    vault: vi.fn().mockResolvedValue({
      approvedAt: new Date(approved).toISOString(),
      eligible: true,
      serverTime: new Date(approved + 7 * day).toISOString(),
    }),
  };
  const storage = vi.spyOn(Storage.prototype, 'setItem');
  const path = '/replacement';
  const policy = new DeferredRecovery(api as unknown as DatabaseHttp, () => localStorage);
  const other = new DeferredRecovery(api as unknown as DatabaseHttp, () => localStorage);
  const { signal } = new AbortController();
  const roster = (revoked: boolean) =>
    ({
      registry: {
        epoch: revoked ? 3 : 2,
        devices: [{ id: 'backup', recoveryCopyAvailable: true, revokedAt: revoked ? 'revoked' : null }],
      },
      verified: { head: { members: new Map(revoked ? [] : [['backup', { memberKind: 'recovery' }]]) } },
    }) as unknown as Parameters<DeferredRecovery['read']>[1];

  try {
    await policy.read(path, roster(false), signal, true);

    expect(policy.status(path, expenses(12))).toBeNull();

    await policy.read(path, roster(true), signal, true);

    expect(policy.status(path, expenses(12))).toMatchObject({ due: false, replace: true });

    storage.mockClear();
    other.readCached(path, null);
    expect(other.status(path, expenses(12))).toMatchObject({ due: false, replace: true });
    expect(storage).not.toHaveBeenCalled();
    expect(api.vault).toHaveBeenCalledTimes(1);
  } finally {
    storage.mockRestore();
  }
});

it('shares a recent server observation between screens and checks again after a minute', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(approved);

  const api = {
    vault: vi.fn(async () => ({
      approvedAt: new Date(approved).toISOString(),
      eligible: true,
      serverTime: new Date(Date.now()).toISOString(),
    })),
  };
  const path = '/linked-device';
  const { signal } = new AbortController();
  const open = async () => {
    const screen = new DeferredRecovery(api as unknown as DatabaseHttp, () => localStorage);

    await screen.read(path, null, signal, true, true);

    return screen;
  };

  await open();

  const next = await open();

  expect(api.vault).toHaveBeenCalledTimes(1);
  expect(next.status(path, expenses(0))).toMatchObject({ due: false });

  await vi.advanceTimersByTimeAsync(60_000);

  await open();

  expect(api.vault).toHaveBeenCalledTimes(2);

  localStorage.clear();

  await open();

  expect(api.vault).toHaveBeenCalledTimes(3);
});
