import { expect, it } from 'vitest';

import { budgetPeriodContaining } from './budget-period';
import { budgetViewForPeriod } from './budgets';
import { dailySummary } from './daily-summary';
import {
  addAccount,
  emptyLedger,
  listMovements,
  markHouseholdWithdrawal,
  parseLedger,
  postMovement,
  setBudget,
} from './ledger';
import { categorySpending, summarize } from './ledger-queries';

const accountId = crypto.randomUUID();
const entryId = crypto.randomUUID();
const tenantId = crypto.randomUUID();
const scopeId = crypto.randomUUID();
const date = '2026-12-12';

it.each([
  ['expense', 'expense', '0', '0', { balance: '-250', display: 'household-expense' }],
  ['contribution', 'expense', '0', '0', { balance: '-250', display: 'transfer' }],
  ['withdrawal', 'income', '0', '0', { balance: '250', display: 'transfer' }],
  [undefined, 'expense', '0', '250', { balance: '-250', display: 'expense' }],
  [undefined, 'income', '250', '0', { balance: '250', display: 'income' }],
] as const)(
  'classifies %s %s across reports while preserving its balance',
  async (kind, input, incomeMinor, expenseMinor, { balance, display }) => {
    const id = crypto.randomUUID();
    const category = 'Synthetic category';
    const starting = addAccount(emptyLedger(), accountId, { name: 'Cash', currency: 'MXN', openingMinor: '0' });
    const posted = postMovement(starting, id, { accountId, kind: input, amountMinor: '250', date, note: '' }, category);
    let ledger = setBudget(posted, { accountId, month: '2026-12', limitMinor: '500', basisMonths: [], category });

    if (kind === 'withdrawal') {
      ledger = markHouseholdWithdrawal(ledger, id);
    } else if (kind) {
      ledger = parseLedger({
        ...ledger,
        movements: [{ ...posted.movements[0], householdLink: { entryId, tenantId, scopeId, kind } }],
      });
    }

    expect(summarize(ledger, '2026-12')).toMatchObject({
      totals: [{ currency: 'MXN', incomeMinor, expenseMinor }],
      accounts: [{ balanceMinor: balance }],
      forHousehold: { totals: kind === 'expense' ? [{ currency: 'MXN', minor: '250' }] : [] },
    });
    expect(categorySpending(ledger, accountId, category, ['2026-12'])).toBe(expenseMinor);
    expect(budgetViewForPeriod(ledger, budgetPeriodContaining('monthly', date), date)).toMatchObject({
      budgets: [{ spentMinor: expenseMinor }],
    });
    expect(listMovements(ledger, { kind: display })).toHaveLength(1);

    await expect(dailySummary(ledger, date)).resolves.toMatchObject({
      balances: [{ balanceMinor: balance }],
      recent: [{ kind: display }],
    });
  },
);
