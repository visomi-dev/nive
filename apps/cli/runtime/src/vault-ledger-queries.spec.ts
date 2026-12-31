import { addAccount, emptyLedger, localCalendarDate, postMovement } from '@nive/finance';
import { expect, it, vi } from 'vitest';

import { formatFinanceResult, parseFinanceArgs } from './finance-cli';
import { runFinanceTool } from './finance-mcp';
import { queryPersonal } from './vault-ledger-queries';
import type { callVault } from './vault-socket';

const signal = new AbortController().signal;

it('exposes the same Personal to-pay groups in the CLI and MCP', async () => {
  const accountId = crypto.randomUUID();
  const ledger = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic card',
    currency: 'MXN',
    openingMinor: '-40000',
    profile: {
      kind: 'debt',
      subtype: 'credit_card',
      annualRateBps: 0,
      paymentDay: 30,
      statementCutDay: 20,
      minimumPaymentMinor: '9500',
    },
  });
  const date = '2026-12-31';
  const read = { query: 'to-pay', date } as const;
  const reply = await queryPersonal(ledger, read);
  const invoke = vi.fn<typeof callVault>().mockResolvedValue(reply);

  expect(parseFinanceArgs(['to-pay', '--date', date])).toMatchObject({ read });
  expect(parseFinanceArgs(['to-pay'])).toMatchObject({ read: { query: 'to-pay' } });
  expect(() => parseFinanceArgs(['to-pay', '--date', '2026-02-30'])).toThrow();
  expect(reply).toMatchObject({
    status: 'ok',
    data: {
      current: { items: [{ accountId, date: '2026-12-30' }], totals: [{ currency: 'MXN', totalMinor: '9500' }] },
      next: { items: [] },
      shopping: [],
    },
  });
  expect(formatFinanceResult(reply, false)).toContain('2026-12-16 – 2026-12-31 · MXN 95.00');

  await expect(runFinanceTool('nive_to_pay', { date }, '/synthetic', signal, invoke)).resolves.toEqual(reply);

  expect(invoke.mock.calls[0][1]).toEqual({ kind: 'finance-read', read });
});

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
