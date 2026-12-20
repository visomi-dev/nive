import {
  applyImportReconciliation,
  budgetLinePeriod,
  changePlanDigest,
  classifyImportReconciliation,
  emptyLedger,
  importInput,
  validateImportReconciliation,
  type ImportReconciliationRowOptions,
  type Ledger,
} from '@nive/finance';

import type { LedgerStore } from '../../finance/personal/ledger-store';

import { saveWelcomeBudget, welcomeBudgetScope } from './welcome-budget';
import { defaultCheckpoint } from './welcome-checkpoint';
import { welcomeImportedCount } from './welcome-save';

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
      category: 'My spending',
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

  const savedInSpanish = {
    ...ledger,
    accounts: ledger.accounts.map((account) => ({ ...account, name: 'Cuenta principal' })),
    budgets: ledger.budgets.map((budget) => ({ ...budget, category: 'Mis gastos' })),
  };

  expect(welcomeBudgetScope('en', '2027-01-01', savedInSpanish, draft.saveId)).toBe(
    'December 2026 · Cuenta principal (MXN, starts at zero) · Mis gastos.',
  );

  await saveWelcomeBudget(store, draft, '2027-01-01', authorize);

  expect(update).toHaveBeenCalledTimes(1);

  const before = ledger;

  await saveWelcomeBudget(store, defaultCheckpoint(crypto.randomUUID()), '2027-01-01', authorize);

  expect(update).toHaveBeenCalledTimes(2);
  expect(ledger.accounts).toEqual([
    before.accounts[0],
    expect.objectContaining({ name: expect.stringMatching(/^Main account \([a-f0-9]{6}\)$/) }),
  ]);

  expect(ledger.budgets[0]).toEqual(before.budgets[0]);
});

it.each([
  ['weekly', '2026-12-14', '2026-12-20'],
  ['biweekly', '2026-12-16', '2026-12-31'],
] as const)('creates a %s budget for the window that contains today', async (period, start, end) => {
  let ledger = emptyLedger();
  const store = {
    guardReady: () => authorize,
    runtimeSnapshot: async () => ({ ledger, revision: 4 }),
    update: async (apply: (input: Ledger) => Ledger) => {
      ledger = apply(ledger);
    },
  } as unknown as LedgerStore;

  await saveWelcomeBudget(store, { ...defaultCheckpoint(crypto.randomUUID()), period }, '2026-12-18', authorize);

  expect(ledger.budgets).toHaveLength(1);
  expect(budgetLinePeriod(ledger.budgets[0])).toEqual({ kind: period, start, end });
  expect(ledger.budgets[0].limitMinor).toBe('1200000');
});

it('records the budget and approved import under separate IDs and keeps both through replay', async () => {
  let ledger = emptyLedger();
  const draft = defaultCheckpoint(crypto.randomUUID());
  const store = {
    guardReady: () => authorize,
    runtimeSnapshot: async () => ({ ledger, revision: 4 }),
    update: async (apply: (input: Ledger) => Ledger) => {
      ledger = apply(ledger);
    },
  } as unknown as LedgerStore;

  await saveWelcomeBudget(store, draft, '2026-12-14', authorize);

  const [{ id: accountId }] = ledger.accounts;
  const batch = importInput.parse({
    requestId: draft.importId,
    groups: [
      {
        account: { id: accountId },
        rows: [
          {
            source: { format: 'csv', row: 2 },
            date: '2026-12-14',
            kind: 'expense',
            currency: 'MXN',
            amountMinor: '100',
            note: 'Synthetic expense',
            category: 'My spending',
            needsReview: false,
          },
        ],
        budgets: [],
      },
    ],
  });
  const rowOptions: ImportReconciliationRowOptions[] = [
    {
      position: { group: 1, row: 1 },
      file: { kind: 'file', digest: 'a'.repeat(64), position: { row: 2 } },
      movementId: crypto.randomUUID(),
    },
  ];
  const review = await classifyImportReconciliation(ledger, batch, rowOptions);
  const approved = await validateImportReconciliation(ledger, review);

  const imported = await applyImportReconciliation(ledger, approved, [accountId]);

  ledger = imported;

  const restored = await classifyImportReconciliation(ledger, batch, rowOptions);
  const replay = await validateImportReconciliation(ledger, restored);
  const replayed = await applyImportReconciliation(ledger, replay, [accountId]);

  expect(restored.rows[0].reason).toBe('replay');
  expect(replayed).toBe(ledger);

  await saveWelcomeBudget(store, draft, '2026-12-14', authorize);

  expect(ledger.history).toEqual([expect.objectContaining({ requestId: draft.saveId })]);
  expect(ledger.imports).toEqual([expect.objectContaining({ id: draft.importId })]);
  expect(welcomeImportedCount(ledger, draft.importId)).toBe(1);
  expect(welcomeImportedCount(ledger, draft.saveId)).toBeNull();
  expect(ledger.accounts).toHaveLength(1);
  expect(ledger.budgets).toEqual([expect.objectContaining({ accountId, limitMinor: '1200000' })]);
  expect(ledger.movements).toEqual([expect.objectContaining({ id: rowOptions[0].movementId })]);
});
