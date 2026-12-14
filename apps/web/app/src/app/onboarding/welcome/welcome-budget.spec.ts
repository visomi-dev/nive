import { changePlanDigest, emptyLedger, type Ledger } from '@nive/finance';

import type { LedgerStore } from '../../finance/personal/ledger-store';

import { hasWelcomeSave, saveWelcomeBudget, welcomeBudgetScope } from './welcome-budget';
import { defaultCheckpoint } from './welcome-checkpoint';

const authorize = () => true;

it('creates the starter account and monthly budget together and recognizes a saved request after month rollover', async () => {
  let ledger = emptyLedger();
  const draft = defaultCheckpoint(crypto.randomUUID());
  const update = vi.fn(async (apply: (input: Ledger) => Ledger) => {
    ledger = apply(ledger);
  });
  const store = {
    guardReady: () => authorize,
    runtimeSnapshot: async () => ({ ledger, revision: 4 }),
    update,
  } as unknown as LedgerStore;

  await saveWelcomeBudget(store, draft, '2026-12-31', authorize);

  expect(update).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), 4);
  expect(ledger.accounts).toEqual([
    { id: expect.any(String), name: 'Main account', openingMinor: '0', currency: 'MXN' },
  ]);

  expect(ledger.budgets).toEqual([
    {
      accountId: ledger.accounts[0].id,
      category: 'Monthly spending',
      month: '2026-12',
      limitMinor: '1200000',
      basisMonths: [],
    },
  ]);

  const [{ id: accountId, ...starterAccount }] = ledger.accounts;
  const [starterBudget] = ledger.budgets;
  const digest = await changePlanDigest({
    requestId: draft.saveId,
    operations: [
      { kind: 'add_account', accountId, account: starterAccount },
      { kind: 'set_budget', budget: starterBudget },
    ],
  });

  expect(ledger.history).toEqual([{ requestId: draft.saveId, digest, results: [{ accountId }, { accountId }] }]);
  expect(hasWelcomeSave(ledger, draft.saveId)).toBe(true);

  const savedInSpanish = {
    ...ledger,
    accounts: ledger.accounts.map((account) => ({ ...account, name: 'Cuenta principal' })),
    budgets: ledger.budgets.map((budget) => ({ ...budget, category: 'Gastos del mes' })),
  };

  expect(welcomeBudgetScope('en', '2027-01-01', savedInSpanish, draft.saveId)).toBe(
    'December 2026 · Cuenta principal (MXN, starts at zero) · Gastos del mes.',
  );

  await saveWelcomeBudget(store, draft, '2027-01-01', authorize);

  expect(update).toHaveBeenCalledTimes(1);

  await expect(
    saveWelcomeBudget(store, defaultCheckpoint(crypto.randomUUID()), '2027-01-01', authorize),
  ).rejects.toMatchObject({ code: 'revision-conflict' });

  expect(update).toHaveBeenCalledTimes(1);
});
