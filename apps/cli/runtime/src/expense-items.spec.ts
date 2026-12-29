import { randomUUID } from 'node:crypto';

import { localCalendarDate } from '@nive/finance';
import { createHouseholdLedger } from '@nive/household';
import { expect, it, vi } from 'vitest';

import { reviewMcpImport } from './bootstrap-mcp';
import { accountId, importFixture, importRow, request } from './finance-import.fixture';
import { queryHousehold, writeHousehold } from './household-ledger';
import type { RuntimeImportBatch } from './import-plan';

it('reviews imported expense items and reads their history from the saved vault', async () => {
  const { client, invoke, ledger } = importFixture();
  const item = { name: 'Synthetic jabón', quantity: '2', unitPriceMinor: '300', amountMinor: '600' };
  const input: RuntimeImportBatch = {
    requestId: randomUUID(),
    groups: [
      {
        account: { id: accountId },
        rows: [{ ...importRow, date: localCalendarDate(), items: [item] }],
        budgets: [],
      },
    ],
  };

  client.elicitInput.mockResolvedValueOnce({ action: 'accept', content: {} });

  await expect(reviewMcpImport(input, client, '/synthetic', request, invoke)).resolves.toEqual({ status: 'applied' });

  expect(client.elicitInput.mock.lastCall?.[0].message).toContain('Items: 1 · Not itemized: 125 minor units');
  expect(ledger().movements[0].movement).toMatchObject({ items: [item] });

  await expect(
    invoke(
      '/synthetic',
      {
        kind: 'finance-read',
        read: { query: 'item-history', name: ' SYNTHETIC JABON ', months: 3 },
      },
      request.signal,
    ),
  ).resolves.toEqual({
    status: 'ok',
    data: {
      itemHistory: [
        {
          currency: 'MXN',
          date: input.groups[0].rows[0].date,
          amountMinor: '600',
          unitPriceMinor: '300',
          purchases: 1,
        },
      ],
    },
  });
});

it('reviews Household expense items and validates edits against the saved breakdown', async () => {
  const member = { id: randomUUID(), name: 'Synthetic member' };
  const today = localCalendarDate();
  const save = vi
    .fn<(ledger: ReturnType<typeof createHouseholdLedger>) => Promise<void>>()
    .mockResolvedValue(undefined);
  const snapshot = {
    tenantId: randomUUID(),
    scopeId: randomUUID(),
    revision: 1,
    generation: 1,
    epoch: 1,
    active: new Set([member.id]),
    ledger: createHouseholdLedger('MXN', member),
    save,
  };
  const item = { name: 'Synthetic beans', quantity: '2', unitPriceMinor: '100', amountMinor: '200' };
  const value = {
    id: randomUUID(),
    date: today,
    payerId: member.id,
    description: 'Synthetic shopping',
    amountMinor: '250',
    items: [item],
  };
  const approve = vi.fn(async (digest: string) => digest);

  await expect(
    writeHousehold(async () => snapshot, [{ kind: 'add-expense', value }], request.signal, approve),
  ).resolves.toMatchObject({ status: 'applied' });

  expect(approve).toHaveBeenCalledWith(
    expect.any(String),
    request.signal,
    expect.objectContaining({
      lines: expect.arrayContaining(['Items: 1 · Not itemized: 50 minor units']),
    }),
  );

  const ledger = save.mock.calls[0][0];

  expect(queryHousehold({ ...snapshot, ledger }, { query: 'item-history', name: item.name })).toMatchObject({
    data: { currency: 'MXN', itemHistory: { amountMinor: '200', unitPriceMinor: '100', purchases: 1, date: today } },
  });

  await expect(
    writeHousehold(
      async () => ({ ...snapshot, ledger }),
      [{ kind: 'edit-expense', id: value.id, changes: { amountMinor: '150' } }],
      request.signal,
      approve,
    ),
  ).rejects.toThrow('expense_items_total');
});
