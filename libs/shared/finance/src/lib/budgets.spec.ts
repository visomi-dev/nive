import { describe, expect, it } from 'vitest';

import {
  addAccount,
  applyCarryover,
  applyChangePlan,
  applyShoppingOperation,
  archiveAccount,
  budgetLinePeriod,
  budgetPeriodContaining,
  budgetsForPeriod,
  changePlanDigest,
  changePlanListing,
  classifyFinanceChange,
  dailySummary,
  emptyLedger,
  editMovement,
  ledgerSchema,
  nextBudgetPeriod,
  postMovement,
  previousBudgetPeriod,
  proposeCarryovers,
  setBudget,
  shoppingListsView,
  voidMovement,
  type BudgetLine,
  type BudgetPeriodKind,
  type ChangePlan,
  type Ledger,
} from '../index';

const accountId = '10000000-0000-4000-8000-000000000001';
const yenId = '10000000-0000-4000-8000-000000000002';
const movementId = '10000000-0000-4000-8000-000000000003';
const requestId = '10000000-0000-4000-8000-000000000004';

const createLedger = () =>
  addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });

const planMonth = (ledger: Ledger, month: string, limitMinor: string, overrides: Partial<BudgetLine> = {}) =>
  setBudget(ledger, { accountId, month, limitMinor, category: 'Books', basisMonths: [], ...overrides });

const expense = (ledger: Ledger, date: string, amountMinor: string) =>
  postMovement(ledger, movementId, { kind: 'expense', accountId, date, amountMinor, note: '' }, 'Books');

describe('budget periods', () => {
  it.each<[BudgetPeriodKind, string, string, string]>([
    ['monthly', '2025-01-31', '2025-01-01', '2025-01-31'],
    ['monthly', '2025-02-28', '2025-02-01', '2025-02-28'],
    ['monthly', '2024-02-29', '2024-02-01', '2024-02-29'],
    ['monthly', '2025-04-30', '2025-04-01', '2025-04-30'],
    ['weekly', '2025-01-01', '2024-12-30', '2025-01-05'],
    ['weekly', '2025-06-01', '2025-05-26', '2025-06-01'],
    ['weekly', '2025-06-02', '2025-06-02', '2025-06-08'],
    ['biweekly', '2025-02-01', '2025-02-01', '2025-02-15'],
    ['biweekly', '2025-02-15', '2025-02-01', '2025-02-15'],
    ['biweekly', '2025-02-16', '2025-02-16', '2025-02-28'],
    ['biweekly', '2024-02-29', '2024-02-16', '2024-02-29'],
  ])('finds the inclusive %s period containing %s', (kind, date, start, end) => {
    const period = budgetPeriodContaining(kind, date);

    expect(period).toEqual({ kind, start, end });
    expect(previousBudgetPeriod(nextBudgetPeriod(period))).toEqual(period);
    expect(nextBudgetPeriod(previousBudgetPeriod(period))).toEqual(period);
  });

  it('keeps legacy lines unchanged and replaces the matching period when edited', () => {
    const old = { accountId, month: '2025-01', category: 'Books', limitMinor: '1000', basisMonths: ['2024-12'] };
    const ledger = ledgerSchema.parse({ ...createLedger(), budgets: [old] });

    expect(ledger.budgets).toEqual([old]);
    expect(budgetLinePeriod(old)).toEqual({ kind: 'monthly', start: '2025-01-01', end: '2025-01-31' });

    const updated = setBudget(ledger, {
      accountId,
      periodStart: '2025-01-01',
      category: 'Books',
      limitMinor: '2000',
      basisMonths: old.basisMonths,
    });

    expect(updated.budgets).toHaveLength(1);
    expect(updated.budgets[0].limitMinor).toBe('2000');
    expect(() =>
      setBudget(updated, {
        ...old,
        month: undefined,
        periodKind: 'weekly',
        periodStart: '2025-01-06',
      }),
    ).toThrow('budget_period_conflict');
    expect(() =>
      setBudget(ledger, {
        ...old,
        month: undefined,
        periodKind: 'weekly',
        periodStart: '2025-01-07',
      }),
    ).toThrow('Use the first date');
  });
});

describe('reviewed carryover', () => {
  it('counts only expenses dated through today in expense-only periods across budgets, Today, and Shopping', async () => {
    const today = '2024-03-10';
    const future = '2024-03-25';
    const period = budgetPeriodContaining('monthly', today);
    const january = planMonth(createLedger(), '2024-01', '100');
    const [carryover] = await proposeCarryovers(january, today);
    const approved = await applyCarryover(january, carryover, today);
    const { ledger } = applyShoppingOperation(
      expense(approved, future, '25'),
      { kind: 'create_shopping_list', list: { name: 'Synthetic list', accountId, category: 'Books' } },
      () => requestId,
    );

    expect(budgetsForPeriod(ledger, period, today)).toEqual([]);

    await expect(dailySummary(ledger, today)).resolves.toMatchObject({
      balances: [{ currency: 'MXN', balanceMinor: '0' }],
      available: [],
      recent: [],
    });

    expect(shoppingListsView(ledger, today)[0]).toMatchObject({ budget: undefined, estimateDifferenceMinor: null });

    const withCurrentExpense = postMovement(
      ledger,
      yenId,
      { kind: 'expense', accountId, date: today, amountMinor: '10', note: '' },
      'Books',
    );

    expect(budgetsForPeriod(withCurrentExpense, period, today)).toMatchObject([{ spentMinor: '10' }]);

    await expect(dailySummary(withCurrentExpense, today)).resolves.toMatchObject({
      available: [{ spentMinor: '10', overspentMinor: '10' }],
    });

    expect(shoppingListsView(withCurrentExpense, today)[0].budget?.availableMinor).toBe('-10');
    expect(budgetsForPeriod(ledger, period, future)).toMatchObject([{ spentMinor: '25' }]);
    expect(budgetsForPeriod(planMonth(ledger, '2024-03', '40'), period, today)).toMatchObject([{ spentMinor: '25' }]);

    const [february] = await proposeCarryovers(ledger, today);
    const withIncoming = await applyCarryover(ledger, february, today);

    expect(budgetsForPeriod(withIncoming, period, today)).toMatchObject([{ spentMinor: '25' }]);
  });

  it('closes an unplanned period when spending uses its full incoming carryover', async () => {
    const january = planMonth(createLedger(), '2024-01', '100');
    const [remainder] = await proposeCarryovers(january, '2024-02-01');
    const approved = await applyCarryover(january, remainder, '2024-02-01');
    const february = expense(approved, '2024-02-29', '100');

    await expect(proposeCarryovers(february, '2024-03-01')).resolves.toMatchObject([
      { plannedMinor: '0', carryoverMinor: '100', spentMinor: '100', availableMinor: '0' },
    ]);
  });

  it('carries spending in an unplanned period after an approved zero', async () => {
    const january = planMonth(createLedger(), '2024-01', '100');
    const spent = postMovement(
      january,
      requestId,
      {
        kind: 'expense',
        accountId,
        date: '2024-01-31',
        amountMinor: '100',
        note: '',
      },
      'Books',
    );
    const [zero] = await proposeCarryovers(spent, '2024-02-01');
    const approved = await applyCarryover(spent, zero, '2024-02-01');
    const february = expense(approved, '2024-02-29', '3');
    const march = planMonth(february, '2024-03', '10');
    const [deficit] = await proposeCarryovers(march, '2024-04-01');

    expect(zero.availableMinor).toBe('0');
    expect(deficit).toMatchObject({
      source: { end: '2024-02-29' },
      destination: { start: '2024-03-01' },
      plannedMinor: '0',
      carryoverMinor: '0',
      spentMinor: '3',
      availableMinor: '-3',
    });

    const chained = await applyCarryover(march, deficit, '2024-04-01');
    const corrected = editMovement(chained, movementId, { amountMinor: '4' });
    const [next] = await proposeCarryovers(corrected, '2024-04-01');

    expect(corrected.carryovers).toEqual([zero, deficit]);
    expect(budgetsForPeriod(corrected, deficit.source, '2024-04-01')[0].spentMinor).toBe('4');
    expect(next).toMatchObject({ source: deficit.destination, carryoverMinor: '-3', availableMinor: '7' });
  });

  it('carries a later deficit across an empty unplanned period after an approved zero', async () => {
    const january = postMovement(
      planMonth(createLedger(), '2024-01', '100'),
      requestId,
      { kind: 'expense', accountId, date: '2024-01-31', amountMinor: '100', note: '' },
      'Books',
    );
    const [zero] = await proposeCarryovers(january, '2024-02-01');
    const approved = await applyCarryover(january, zero, '2024-02-01');
    const march = expense(approved, '2024-03-15', '25');
    const marchPeriod = budgetPeriodContaining('monthly', '2024-03-15');

    expect(zero.availableMinor).toBe('0');
    expect(budgetsForPeriod(march, marchPeriod, '2024-03-15')).toMatchObject([
      { period: marchPeriod, plannedMinor: '0', carryoverMinor: '0', spentMinor: '25', availableMinor: '-25' },
    ]);

    await expect(proposeCarryovers(march, '2024-03-31')).resolves.toEqual([]);

    const april = '2024-04-01';
    const proposals = await proposeCarryovers(march, april);

    expect(proposals).toMatchObject([
      {
        source: { start: '2024-03-01' },
        destination: { start: april },
        plannedMinor: '0',
        carryoverMinor: '0',
        spentMinor: '25',
        availableMinor: '-25',
      },
    ]);

    const next = await applyCarryover(march, proposals[0], april);

    expect(next.carryovers).toEqual([zero, proposals[0]]);
    expect(budgetsForPeriod(next, proposals[0].destination, april)).toMatchObject([{ carryoverMinor: '-25' }]);
  });

  it.each([
    ['700', '300'],
    ['1300', '-300'],
    ['1000', '0'],
  ])('moves the approved remainder when spending is %s', async (spent, remainder) => {
    const ledger = expense(planMonth(createLedger(), '2025-01', '1000'), '2025-01-31', spent);
    const february = budgetPeriodContaining('monthly', '2025-02-01');

    await expect(proposeCarryovers(ledger, '2025-01-31')).resolves.toEqual([]);

    const [proposal] = await proposeCarryovers(ledger, '2025-02-01');

    expect(proposal).toMatchObject({
      plannedMinor: '1000',
      spentMinor: spent,
      carryoverMinor: '0',
      availableMinor: remainder,
      destination: february,
    });
    expect(proposal.digest).toMatch(/^[a-f0-9]{64}$/);

    await expect(proposeCarryovers(ledger, '2025-02-02')).resolves.toEqual([proposal]);

    expect(budgetsForPeriod(ledger, february, '2025-02-01')).toEqual([]);

    const saved = await applyCarryover(ledger, proposal, '2025-02-01');

    expect(saved.movements).toBe(ledger.movements);
    expect(budgetsForPeriod(saved, february, '2025-02-01')).toMatchObject([
      { plannedMinor: '0', spentMinor: '0', carryoverMinor: remainder, availableMinor: remainder, incoming: proposal },
    ]);

    await expect(applyCarryover(saved, proposal, '2025-02-02')).resolves.toBe(saved);

    await expect(proposeCarryovers(saved, '2025-02-02')).resolves.toEqual([]);
  });

  it('reviews a chain in order, including an intermediate period without a new budget', async () => {
    const ledger = expense(
      planMonth(planMonth(createLedger(), '2025-01', '1000'), '2025-03', '2000'),
      '2025-02-28',
      '1200',
    );
    const today = '2025-04-02';
    const first = await proposeCarryovers(ledger, today);

    expect(first.map(({ source }) => source.start)).toEqual(['2025-01-01']);

    const afterFirst = await applyCarryover(ledger, first[0], today);
    const second = await proposeCarryovers(afterFirst, today);

    expect(second).toMatchObject([
      {
        source: { start: '2025-02-01' },
        plannedMinor: '0',
        carryoverMinor: '1000',
        spentMinor: '1200',
        availableMinor: '-200',
      },
    ]);

    const afterSecond = await applyCarryover(afterFirst, second[0], today);
    const third = await proposeCarryovers(afterSecond, today);

    expect(third).toMatchObject([
      { source: { start: '2025-03-01' }, plannedMinor: '2000', carryoverMinor: '-200', availableMinor: '1800' },
    ]);

    const afterThird = await applyCarryover(afterSecond, third[0], today);
    const april = budgetPeriodContaining('monthly', today);

    expect(budgetsForPeriod(afterThird, april, today)).toMatchObject([{ availableMinor: '1800', incoming: third[0] }]);
    expect(afterThird.carryovers).toEqual([first[0], second[0], third[0]]);
    expect(ledgerSchema.parse(JSON.parse(JSON.stringify(afterThird)))).toEqual(afterThird);
  });

  it('rejects stale or altered calculations and recomputes after a spending correction', async () => {
    const today = '2025-02-01';
    const base = expense(planMonth(createLedger(), '2025-01', '1000'), '2025-01-10', '700');
    const [original] = await proposeCarryovers(base, today);
    const modified = voidMovement(base, movementId);

    await expect(applyCarryover(modified, original, today)).rejects.toThrow('carryover_stale');

    await expect(applyCarryover(base, { ...original, availableMinor: '500' }, today)).rejects.toThrow(
      'carryover_stale',
    );

    expect(modified.carryovers).toBeUndefined();
    const [recomputed] = await proposeCarryovers(modified, today);

    expect(recomputed.availableMinor).toBe('1000');
    expect(recomputed.digest).not.toBe(original.digest);
  });

  it('keeps amounts exact and independent per currency and excludes archived accounts from approval', async () => {
    const today = '2025-02-01';
    const funded = addAccount(createLedger(), yenId, { name: 'Synthetic yen', currency: 'JPY', openingMinor: '0' });
    const base = planMonth(planMonth(funded, '2025-01', '900719925474099399'), '2025-01', '900', { accountId: yenId });
    const ledger = expense(base, '2025-01-31', '900719925474099301');
    const archived = archiveAccount(ledger, yenId);

    const proposals = await proposeCarryovers(ledger, today);

    expect(proposals).toMatchObject([
      { currency: 'MXN', availableMinor: '98' },
      { currency: 'JPY', availableMinor: '900' },
    ]);
    const [, pendingYen] = proposals;

    await expect(applyCarryover(archived, pendingYen, today)).rejects.toThrow('carryover_stale');

    await expect(proposeCarryovers(archived, today)).resolves.toMatchObject([
      { currency: 'MXN', availableMinor: '98' },
    ]);

    expect(budgetsForPeriod(archived, budgetPeriodContaining('monthly', '2025-01-01'), today)).toMatchObject([
      { currency: 'MXN', spentMinor: '900719925474099301', archived: false },
      { currency: 'JPY', spentMinor: '0', archived: true },
    ]);
  });

  it('requires a sensitive plan and records duplicate approvals without repeating the carryover', async () => {
    const today = '2025-02-01';
    const ledger = planMonth(createLedger(), '2025-01', '1000');
    const [proposal] = await proposeCarryovers(ledger, today);
    const plan: ChangePlan = { requestId, operations: [{ kind: 'apply_carryover', proposal }] };
    const digest = await changePlanDigest(plan);

    expect(classifyFinanceChange(ledger, plan.operations, today)).toBe('sensitive');
    expect(changePlanListing(plan)[0]).toContain(
      'planned MXN 10.00 plus incoming carryover MXN 0.00 minus spent MXN 0.00',
    );

    await expect(applyChangePlan(ledger, plan, '0'.repeat(64), () => '', today)).rejects.toThrow('plan_changed');

    const applied = await applyChangePlan(ledger, plan, digest, () => '', today);
    const retry = { ...plan, requestId: movementId };
    const retryDigest = await changePlanDigest(retry);
    const repeated = await applyChangePlan(applied.ledger, retry, retryDigest, () => '', today);

    expect(repeated.ledger.carryovers).toEqual([proposal]);
    expect(repeated.ledger.history).toEqual([
      { requestId, digest, results: [{ accountId }] },
      { requestId: retry.requestId, digest: retryDigest, results: [{ accountId }] },
    ]);
  });
});
