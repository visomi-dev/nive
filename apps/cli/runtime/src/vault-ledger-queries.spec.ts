import { addAccount, emptyLedger, localCalendarDate, postMovement } from '@nive/finance';
import { expect, it, vi } from 'vitest';

import { formatFinanceResult, parseFinanceArgs } from './finance-cli';
import { runFinanceTool } from './finance-mcp';
import { queryPersonal } from './vault-ledger-queries';
import type { callVault } from './vault-socket';

const signal = new AbortController().signal;

it('reports linked Household spending by Personal account and currency through both summaries', async () => {
  const today = localCalendarDate();
  const month = today.slice(0, 7);
  const accounts = [
    { id: crypto.randomUUID(), name: 'Synthetic peso card', currency: 'MXN', minor: '8500' },
    { id: crypto.randomUUID(), name: 'Synthetic dollar card', currency: 'USD', minor: '500' },
  ] as const;
  let ledger = emptyLedger();

  for (const { id, name, currency, minor } of accounts) {
    ledger = addAccount(ledger, id, { name, currency, openingMinor: '0' });
    ledger = postMovement(ledger, crypto.randomUUID(), {
      kind: 'expense',
      amountMinor: minor,
      date: today,
      accountId: id,
      note: 'Synthetic shared purchase',
    });
  }

  ledger = {
    ...ledger,
    movements: ledger.movements.map((entry) => ({
      ...entry,
      householdLink: {
        kind: 'expense',
        tenantId: crypto.randomUUID(),
        scopeId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
      },
    })),
  };

  const forHousehold = {
    totals: accounts.map(({ currency, minor }) => ({ currency, minor })),
    accounts: accounts.map(({ id, name, currency, minor }) => ({ accountId: id, accountName: name, currency, minor })),
  };
  const monthly = await queryPersonal(ledger, { query: 'summary', month });
  const daily = await queryPersonal(ledger, { query: 'daily-summary' });

  expect(monthly).toMatchObject({
    status: 'ok',
    data: { summary: { forHousehold, totals: [{ expenseMinor: '0' }, { expenseMinor: '0' }] } },
  });
  expect(daily).toMatchObject({
    status: 'ok',
    data: { dailySummary: { forHousehold, recent: [{ kind: 'household-expense' }, { kind: 'household-expense' }] } },
  });

  for (const reply of [monthly, daily]) {
    expect(formatFinanceResult(reply, false)).toContain('For the Household\nMXN 85.00\nUSD 5.00');
    expect(formatFinanceResult(reply, false)).toContain('Synthetic dollar card · USD 5.00');
  }

  const invoke = vi.fn<typeof callVault>().mockResolvedValue(monthly);

  await expect(runFinanceTool('nive_summary', { month }, '/synthetic', signal, invoke)).resolves.toEqual(monthly);

  expect(parseFinanceArgs(['tx', 'list', '--kind', 'household-expense'])).toMatchObject({
    read: { query: 'transactions', filters: { kind: 'household-expense' } },
  });
});
