import { changeHouseholdLedger, createHouseholdLedger, type HouseholdLedger } from '@nive/household';
import { expect, it, vi } from 'vitest';

import { parseHouseholdArgs } from './household-cli';
import { queryHousehold, writeHousehold } from './household-ledger';

const today = '2026-12-21';
const signal = new AbortController().signal;

it('reads shared accounts and reviews both sides of transfers before saving', async () => {
  const first = { id: crypto.randomUUID(), name: 'Joint cash', openingMinor: '500', openingDate: '2026-12-01' };
  const second = { id: crypto.randomUUID(), name: 'Joint savings', openingMinor: '-10', openingDate: '2026-12-01' };
  const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
  const expense = {
    id: crypto.randomUUID(),
    date: today,
    payerId: owner.id,
    amountMinor: '90',
    description: 'Synthetic expense',
  };
  const personalPaid = changeHouseholdLedger(createHouseholdLedger('MXN', owner), {
    kind: 'add-expense',
    value: expense,
  });
  const snapshot = {
    tenantId: crypto.randomUUID(),
    scopeId: crypto.randomUUID(),
    revision: 1,
    generation: 1,
    epoch: 1,
    active: new Set([owner.id]),
    save: vi.fn<(ledger: HouseholdLedger) => Promise<void>>().mockResolvedValue(undefined),
  };
  let ledger = changeHouseholdLedger(personalPaid, { kind: 'add-account', value: first });

  ledger = changeHouseholdLedger(ledger, { kind: 'add-account', value: second });
  const load = async () => ({ ...snapshot, ledger });
  const approval = vi.fn(async (digest: string) => digest);
  const transfer = {
    id: crypto.randomUUID(),
    fromAccountId: first.id,
    toAccountId: second.id,
    date: today,
    amountMinor: '90',
  };
  const operation = { kind: 'add-transfer', value: transfer } as const;

  await expect(writeHousehold(load, [operation], signal)).resolves.toEqual({ status: 'declined' });

  expect(snapshot.save).not.toHaveBeenCalled();

  await expect(writeHousehold(load, [operation], signal, approval)).resolves.toMatchObject({ status: 'applied' });

  expect(approval).toHaveBeenCalledWith(
    expect.any(String),
    signal,
    expect.objectContaining({
      lines: expect.arrayContaining(['Household account: Joint cash → Joint savings']),
    }),
  );

  ledger = snapshot.save.mock.calls[0][0];

  const paid = await load();

  expect(queryHousehold(paid, { query: 'accounts' })).toMatchObject({
    data: {
      accounts: [
        { id: first.id, balanceMinor: '410' },
        { id: second.id, balanceMinor: '80' },
      ],
    },
  });

  expect(queryHousehold(paid, { query: 'month', month: today.slice(0, 7) })).toMatchObject({
    data: { transfers: [transfer], totals: { spentMinor: expense.amountMinor } },
  });

  await writeHousehold(load, [operation], signal);

  expect(snapshot.save).toHaveBeenCalledTimes(1);

  await writeHousehold(
    load,
    [{ kind: 'edit-transfer', id: transfer.id, changes: { amountMinor: '100' } }],
    signal,
    approval,
  );

  ledger = snapshot.save.mock.calls[1][0];

  await writeHousehold(load, [{ kind: 'void-transfer', id: transfer.id }], signal, approval);

  ledger = snapshot.save.mock.calls[2][0];

  const restored = await load();

  expect(queryHousehold(restored, { query: 'accounts' })).toMatchObject({
    data: {
      accounts: [
        { id: first.id, balanceMinor: '500' },
        { id: second.id, balanceMinor: '-10' },
      ],
    },
  });

  await writeHousehold(
    load,
    [
      {
        kind: 'edit-expense',
        id: expense.id,
        changes: { accountId: first.id },
      },
    ],
    signal,
    approval,
  );

  expect(approval).toHaveBeenLastCalledWith(
    expect.any(String),
    signal,
    expect.objectContaining({
      lines: expect.arrayContaining(['Household account: Joint cash']),
    }),
  );

  expect(snapshot.save.mock.calls[3][0].expenses[0].accountId).toBe(first.id);
});

it('parses the account read and accepts explicit account IDs for transfer operations', async () => {
  const from = crypto.randomUUID();
  const to = crypto.randomUUID();

  await expect(parseHouseholdArgs(['accounts', '--json'])).resolves.toMatchObject({
    json: true,
    command: { command: { kind: 'household-read', read: { query: 'accounts' } } },
  });

  await expect(
    parseHouseholdArgs(['transfer', 'add', '--from', from, '--to', to, '--amount-minor', '80', '--date', today]),
  ).resolves.toMatchObject({
    command: {
      command: {
        kind: 'household-write',
        operations: [
          {
            kind: 'add-transfer',
            value: { fromAccountId: from, toAccountId: to, amountMinor: '80', date: today },
          },
        ],
      },
    },
  });
});
