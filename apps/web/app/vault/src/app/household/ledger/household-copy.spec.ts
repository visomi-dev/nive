import {
  addAccount,
  budgetPeriodContaining,
  budgetsForPeriod,
  categorySpending,
  dailySummary,
  editMovement,
  emptyLedger,
  listDebts,
  listMovements,
  movementKind,
  personalMonths,
  postMovement,
  setBudget,
  summarize,
  voidMovement,
} from '@nive/finance';
import {
  changeHouseholdLedger,
  createHouseholdLedger,
  householdAccountBalances,
  householdMonth,
} from '@nive/household';

import {
  copyHouseholdEntries,
  householdCopyEntries,
  linkHouseholdCopies,
  prepareHouseholdCopies,
} from './household-copy';

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const scope = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
const accountId = crypto.randomUUID();
const id = crypto.randomUUID();
const expense = postMovement(
  addAccount(emptyLedger(), accountId, { currency: 'MXN', name: 'Synthetic cash', openingMinor: '0' }),
  id,
  { kind: 'expense', accountId, amountMinor: '300', date: '2026-12-14', note: 'Synthetic groceries' },
);

it.each(['expense', 'contribution'] as const)('reuses the reserved UUID when a %s copy is retried', (kind) => {
  const chosen = new Map([[id, kind]]);
  const reserved = prepareHouseholdCopies(expense, scope, 'MXN', chosen);
  const entries = householdCopyEntries(reserved, chosen);

  expect(reserved.movements[0].householdLink).toBeUndefined();
  expect(prepareHouseholdCopies(reserved, scope, 'MXN', chosen)).toEqual(reserved);
  expect(() => prepareHouseholdCopies(reserved, { ...scope, scopeId: crypto.randomUUID() }, 'MXN', chosen)).toThrow();
  expect(() => prepareHouseholdCopies(expense, scope, 'USD', chosen)).toThrow();

  const saved = copyHouseholdEntries(createHouseholdLedger('MXN', owner), owner.id, entries, 'Shared expense');

  expect([...saved.expenses, ...saved.contributions]).toHaveLength(1);
  expect(JSON.stringify(saved)).not.toContain(id);
  expect(JSON.stringify(saved)).not.toContain(scope.scopeId);
  expect(copyHouseholdEntries(saved, owner.id, entries, 'Shared expense')).toBe(saved);

  const linked = linkHouseholdCopies(reserved, entries);

  expect(linked.movements[0]).toMatchObject({ householdLink: entries[0].copy });
  expect(linked.movements[0].pendingHouseholdCopy).toBeUndefined();
  expect(linkHouseholdCopies(linked, entries)).toEqual(linked);
  expect(() => prepareHouseholdCopies(linked, scope, 'MXN', chosen)).toThrow();
});

it('carries the item amounts and quantity into Household without personal categories', () => {
  const item = { name: 'Synthetic apples', quantity: '2', unitPriceMinor: '100', amountMinor: '200' };
  const itemized = editMovement(expense, id, { items: [{ ...item, category: 'Food' }] });
  const chosen = new Map([[id, 'expense' as const]]);
  const reserved = prepareHouseholdCopies(itemized, scope, 'MXN', chosen);
  const entries = householdCopyEntries(reserved, chosen);
  const saved = copyHouseholdEntries(createHouseholdLedger('MXN', owner), owner.id, entries, 'Shared expense');

  expect(saved.expenses[0].items).toEqual([item]);
  expect(saved.expenses[0].amountMinor).toBe('300');
});

it('counts a shared card purchase once and keeps the balance effects of the charge and payment', async () => {
  const date = '2026-12-14';
  const month = date.slice(0, 7);
  const card = crypto.randomUUID();
  const checking = crypto.randomUUID();
  const cardName = 'Synthetic private card name';
  let ledger = addAccount(emptyLedger(), card, {
    currency: 'MXN',
    name: cardName,
    openingMinor: '0',
    profile: {
      kind: 'debt',
      subtype: 'credit_card',
      annualRateBps: 1200,
      paymentDay: 31,
      statementCutDay: 20,
      minimumPaymentMinor: '100',
    },
  });

  ledger = addAccount(ledger, checking, { currency: 'MXN', name: 'Synthetic cash', openingMinor: '10000' });
  ledger = setBudget(ledger, { accountId: card, category: 'Food', month, limitMinor: '3000', basisMonths: [] });
  ledger = postMovement(
    ledger,
    id,
    {
      kind: 'expense',
      accountId: card,
      amountMinor: '1500',
      date,
      note: 'Synthetic purchase',
      items: [{ name: 'Synthetic apples', amountMinor: '1000', quantity: '1', category: 'Food' }],
    },
    'Other',
  );

  const chosen = new Map([[id, 'expense' as const]]);
  const pending = prepareHouseholdCopies(ledger, scope, 'MXN', chosen);
  const entries = householdCopyEntries(pending, chosen, new Map([[id, 'Card']]));
  const household = copyHouseholdEntries(createHouseholdLedger('MXN', owner), owner.id, entries, 'Shared expense');

  expect(summarize(pending, month).totals[0].expenseMinor).toBe('1500');
  expect(summarize(pending, month).forHousehold.accounts).toEqual([]);
  expect(categorySpending(pending, card, 'Food', [month])).toBe('1000');
  expect(categorySpending(pending, card, 'Other', [month])).toBe('500');

  const linked = linkHouseholdCopies(pending, entries);
  const paid = postMovement(linked, crypto.randomUUID(), {
    kind: 'transfer',
    accountId: checking,
    destinationId: card,
    amountMinor: '1500',
    date: '2026-12-16',
    note: 'Synthetic card payment',
  });

  expect(listDebts(linked, date)).toMatchObject([{ accountId: card, owedMinor: '1500' }]);
  expect(listDebts(paid, '2026-12-16')).toMatchObject([{ accountId: card, owedMinor: '0' }]);
  expect(summarize(paid, month).accounts).toMatchObject([
    { id: card, balanceMinor: '0' },
    { id: checking, balanceMinor: '8500' },
  ]);

  expect(summarize(paid, month).totals[0].expenseMinor).toBe('0');
  expect(householdMonth(household, month).spentMinor).toBe('1500');
  expect(household.expenses[0]).toEqual({
    id: entries[0].copy.entryId,
    date,
    amountMinor: '1500',
    payerId: owner.id,
    description: 'Synthetic purchase',
    items: [{ name: 'Synthetic apples', amountMinor: '1000', quantity: '1' }],
    account: 'Card',
  });

  expect(categorySpending(paid, card, 'Food', [month])).toBe('0');
  expect(categorySpending(paid, card, 'Other', [month])).toBe('0');
  expect(personalMonths(paid)).toEqual([{ month, totals: [{ currency: 'MXN', minor: '0' }] }]);
  expect(budgetsForPeriod(paid, budgetPeriodContaining('monthly', date), date)).toMatchObject([
    { spentMinor: '0', availableMinor: '3000' },
  ]);

  expect(listMovements(paid, { month, kind: 'expense' })).toEqual([]);

  const daily = await dailySummary(paid, '2026-12-16');

  expect(daily).toMatchObject({
    available: [{ spentMinor: '0', availableMinor: '3000' }],
    forHousehold: {
      totals: [{ currency: 'MXN', minor: '1500' }],
      accounts: [{ accountId: card, accountName: cardName, currency: 'MXN', minor: '1500' }],
    },
    recent: [{ kind: 'transfer' }, { kind: 'household-expense' }],
  });

  const voided = changeHouseholdLedger(household, { kind: 'void-expense', id: entries[0].copy.entryId });

  expect(householdMonth(voided, month).spentMinor).toBe('0');
  expect(summarize(linked, month).forHousehold.totals).toEqual([{ currency: 'MXN', minor: '1500' }]);
  expect(summarize(voidMovement(linked, id), month)).toMatchObject({
    accounts: [{ balanceMinor: '0' }, { balanceMinor: '10000' }],
    forHousehold: { totals: [], accounts: [] },
    totals: [{ expenseMinor: '0' }],
  });
});

it('credits the selected Household account once and classifies the Personal side as a transfer', () => {
  const receiving = {
    id: crypto.randomUUID(),
    name: 'Synthetic shared cash',
    openingMinor: '100',
    openingDate: '2026-12-14',
  };
  const chosen = new Map([[id, 'contribution' as const]]);
  const reserved = prepareHouseholdCopies(expense, scope, 'MXN', chosen);
  const entries = householdCopyEntries(reserved, chosen, undefined, new Map([[id, receiving.id]]));
  const base = changeHouseholdLedger(createHouseholdLedger('MXN', owner), { kind: 'add-account', value: receiving });
  const saved = copyHouseholdEntries(base, owner.id, entries, 'Shared expense');
  const archived = changeHouseholdLedger(saved, { kind: 'archive-account', id: receiving.id });

  expect(householdAccountBalances(saved)[0].balanceMinor).toBe('400');
  expect(saved.contributions).toMatchObject([{ accountId: receiving.id, amountMinor: '300' }]);
  expect(householdMonth(saved, '2026-12')).toMatchObject({ spentMinor: '0', contributedMinor: '300' });
  expect(copyHouseholdEntries(archived, owner.id, entries, 'Shared expense')).toBe(archived);

  const personal = linkHouseholdCopies(reserved, entries);

  expect(movementKind(personal.movements[0])).toBe('transfer');
  expect(summarize(personal, '2026-12').totals[0].expenseMinor).toBe('0');
  expect(summarize(personal, '2026-12').accounts[0].balanceMinor).toBe('-300');
});
