import { expect, it } from 'vitest';

import { setAccountProfile } from './account-profile';
import { budgetPeriodContaining } from './budget-period';
import { budgetViewForPeriod } from './budgets';
import {
  applyChangePlan,
  changePlanDigest,
  changePlanListing,
  classifyFinanceChange,
  type ChangePlan,
} from './change-plan';
import { applyDebtPlan, proposeDebtPlan } from './debt-plans';
import {
  addAccount,
  archiveAccount,
  editMovement,
  emptyLedger,
  parseLedger,
  postMovement,
  voidMovement,
  type Ledger,
} from './ledger';
import { proposeGoalContributions } from './goal-contributions';
import { addSavingsGoal } from './savings-goals';

const id = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const cash = id(1);
const savings = id(2);
const debt = id(3);
const foreign = id(4);
const firstGoal = id(5);
const secondGoal = id(6);
const today = '2026-10-15';
const terms = { currency: 'MXN', startMonth: '2026-11' } as const;

function ledgerWithGoals() {
  let ledger = addAccount(emptyLedger(), cash, { name: 'Cash', currency: 'MXN', openingMinor: '0' });

  ledger = addAccount(ledger, savings, {
    name: 'Savings',
    currency: 'MXN',
    openingMinor: '0',
    profile: { kind: 'savings' },
  });
  ledger = addAccount(ledger, debt, {
    name: 'Loan',
    currency: 'MXN',
    openingMinor: '-350',
    profile: { kind: 'debt', subtype: 'fixed_loan', annualRateBps: 0, fixedPaymentMinor: '300', paymentDay: 1 },
  });
  ledger = addAccount(ledger, foreign, { name: 'Foreign', currency: 'USD', openingMinor: '0' });
  const goal = { accountId: savings, currency: 'MXN', startDate: '2026-10-01', targetDate: '2026-11-30' } as const;

  ledger = addSavingsGoal(ledger, secondGoal, { ...goal, name: 'Second goal', targetMinor: '400' });

  return addSavingsGoal(ledger, firstGoal, { ...goal, name: 'First goal', targetMinor: '300' });
}

function cashFlow(ledger: Ledger, movementId: number, date: string, kind: 'income' | 'expense', amountMinor: string) {
  return postMovement(ledger, id(movementId), { accountId: cash, date, kind, amountMinor, note: '' });
}

function observedLedger() {
  let ledger = ledgerWithGoals();

  for (const [index, month] of ['07', '08', '09'].entries()) {
    ledger = cashFlow(ledger, 10 + index, `2026-${month}-11`, 'income', '1000');
    ledger = cashFlow(ledger, 20 + index, `2026-${month}-12`, 'expense', '200');
  }

  ledger = cashFlow(ledger, 30, '2026-06-30', 'income', '10000');
  ledger = cashFlow(ledger, 31, today, 'income', '10000');
  ledger = postMovement(ledger, id(32), {
    accountId: foreign,
    date: '2026-09-30',
    kind: 'income',
    amountMinor: '10000',
    note: '',
  });

  return postMovement(ledger, id(33), {
    accountId: debt,
    date: '2026-09-15',
    kind: 'expense',
    amountMinor: '100',
    note: '',
  });
}

async function approveDebt(ledger: Ledger, startMonth: string = terms.startMonth) {
  const { proposal } = await proposeDebtPlan(
    ledger,
    { ...terms, startMonth, monthlyCapMinor: '500', strategy: 'avalanche' },
    today,
  );

  return applyDebtPlan(ledger, proposal!, today);
}

async function contributionPlan(
  ledger: Ledger,
  monthlyFloorMinor?: string,
  startMonth = '2026-11',
  requestId = id(50),
) {
  const { proposal } = await proposeGoalContributions(ledger, { ...terms, monthlyFloorMinor, startMonth }, today);
  const plan: ChangePlan = { requestId, operations: [{ kind: 'approve_goal_contributions', proposal: proposal! }] };
  const digest = await changePlanDigest(plan);

  return { plan, digest };
}

it('reserves scheduled debt first and allocates the affordable floor with stable target-date ties', async () => {
  const ledger = await approveDebt(observedLedger());
  const { estimate, proposal } = await proposeGoalContributions(ledger, terms, today);

  expect(proposal).toBeTruthy();
  expect(estimate).toMatchObject({
    status: 'ready',
    assumesNoNewBorrowing: true,
    observation: {
      fromDate: '2026-07-01',
      throughDate: '2026-09-30',
      months: 3,
      incomeMinor: '3000',
      cashSpendingMinor: '600',
      averageSurplusMinor: '800',
    },
    debtReserveMinor: '300',
    residualMinor: '500',
    monthlyFloorMinor: '500',
    allocations: [
      { goalId: firstGoal, targetDateShortfallMinor: '0' },
      { goalId: secondGoal, targetDateShortfallMinor: '200' },
    ],
  });
  expect(estimate.schedule[0]).toEqual({
    startMonth: terms.startMonth,
    months: 1,
    installments: [
      { goalId: firstGoal, monthlyMinor: '300' },
      { goalId: secondGoal, monthlyMinor: '200' },
    ],
  });

  const smaller = await proposeGoalContributions(ledger, { ...terms, monthlyFloorMinor: '250' }, today);

  expect(smaller.estimate.allocations).toMatchObject([
    { goalId: firstGoal, targetDateShortfallMinor: '50' },
    { goalId: secondGoal, targetDateShortfallMinor: '400' },
  ]);

  await expect(proposeGoalContributions(ledger, { ...terms, monthlyFloorMinor: '501' }, today)).rejects.toThrow(
    'goal_contribution_unaffordable',
  );
});

it('reports insufficient history and zero surplus and counts only month-ends on or before the target', async () => {
  let ledger = ledgerWithGoals();
  const early = addSavingsGoal(ledger, id(7), {
    accountId: savings,
    currency: 'MXN',
    name: 'Mid-month goal',
    startDate: '2026-10-01',
    targetDate: '2026-12-15',
    targetMinor: '100',
  });

  await expect(proposeGoalContributions(ledger, terms, today)).resolves.toMatchObject({
    estimate: { status: 'insufficient_history', observation: null },
    proposal: null,
  });

  ledger = cashFlow(ledger, 10, '2026-09-01', 'income', '100');
  ledger = cashFlow(ledger, 11, '2026-09-02', 'expense', '100');

  await expect(proposeGoalContributions(ledger, terms, today)).resolves.toMatchObject({
    estimate: { status: 'zero_surplus', observation: { months: 1, fromDate: '2026-09-01' } },
    proposal: null,
  });

  const funded = cashFlow(early, 10, '2026-09-01', 'income', '1000');

  await expect(proposeGoalContributions(funded, terms, today)).resolves.toMatchObject({
    estimate: {
      monthlyFloorMinor: '800',
      allocations: expect.arrayContaining([
        {
          goalId: id(7),
          goalName: 'Mid-month goal',
          targetDate: '2026-12-15',
          remainingTargetMinor: '100',
          monthlyNeedMinor: '100',
          preservedInstallmentsMinor: '0',
          targetDateShortfallMinor: '0',
        },
      ]),
    },
  });

  await expect(proposeGoalContributions(funded, { ...terms, startMonth: '2026-12' }, today)).resolves.toMatchObject({
    estimate: {
      allocations: expect.arrayContaining([
        expect.objectContaining({ goalId: id(7), targetDateShortfallMinor: '100' }),
      ]),
    },
  });
});

it('checks current cash flow, goal progress and the debt plan, preserving exact retries and prior months', async () => {
  const ledger = observedLedger();
  const { plan, digest } = await contributionPlan(ledger, '250');
  const apply = (data: Ledger, date = today) => applyChangePlan(data, plan, digest, () => id(99), date);
  const debtApproved = await approveDebt(ledger, '2026-12');
  const progressed = postMovement(ledger, id(40), {
    kind: 'transfer',
    accountId: cash,
    destinationId: savings,
    goalId: firstGoal,
    amountMinor: '1',
    date: today,
    note: '',
  });

  expect(classifyFinanceChange(ledger, plan.operations, today)).toBe('sensitive');
  expect(changePlanListing(plan).join('\n')).toContain('Observed 2026-07-01 to 2026-09-30');

  await expect(apply(debtApproved)).rejects.toThrow('goal_contribution_stale');

  await expect(apply(progressed)).rejects.toThrow('goal_contribution_stale');

  await expect(apply(editMovement(ledger, id(10), { amountMinor: '999' }))).rejects.toThrow('goal_contribution_stale');

  await expect(apply(ledger, '2026-11-01')).rejects.toThrow('goal_contribution_stale');

  const approved = await apply(ledger);

  expect(approved.results).toEqual([{ goalContributionCurrency: 'MXN' }]);
  expect(approved.ledger.movements).toBe(ledger.movements);
  expect(parseLedger(approved.ledger).goalContributionPlans).toEqual([
    {
      ...terms,
      schedule: expect.arrayContaining([
        { startMonth: '2026-11', months: 1, installments: [{ goalId: firstGoal, monthlyMinor: '250' }] },
      ]),
    },
  ]);

  const debtChanged = await approveDebt(approved.ledger, '2026-12');
  const read = (data: Ledger, month: string) =>
    budgetViewForPeriod(data, budgetPeriodContaining('monthly', `${month}-01`), today).goalContributions.find(
      ({ goalId }) => goalId === firstGoal,
    );

  expect(read(debtChanged, '2026-10')).toMatchObject({ plannedMinor: '0', needsReview: false });
  expect(read(debtChanged, '2026-11')).toMatchObject({ plannedMinor: '250', needsReview: false });
  expect(read(debtChanged, '2026-12')).toMatchObject({ plannedMinor: '50', needsReview: true });

  await expect(apply(debtChanged, '2026-12-01')).resolves.toEqual({ ledger: debtChanged, results: approved.results });

  const replacement = await contributionPlan(debtChanged, '150', '2026-12', id(51));
  const revised = await applyChangePlan(debtChanged, replacement.plan, replacement.digest, () => id(99), today);

  expect(read(revised.ledger, '2026-11')).toMatchObject({ plannedMinor: '250', needsReview: false });
  expect(read(revised.ledger, '2026-12')).toMatchObject({ plannedMinor: '50', needsReview: false });
});

it('projects the same month-end contribution across cadences and measures deposits by their booked dates', async () => {
  const ledger = observedLedger();
  const { plan, digest } = await contributionPlan(ledger, '200');
  const approved = await applyChangePlan(ledger, plan, digest, () => id(99), today);
  const transfer = { kind: 'transfer', accountId: cash, destinationId: savings, amountMinor: '70', note: '' } as const;
  let deposited = postMovement(approved.ledger, id(40), { ...transfer, date: '2026-11-15', goalId: firstGoal });

  deposited = postMovement(deposited, id(41), {
    ...transfer,
    date: '2026-11-30',
    goalId: firstGoal,
    amountMinor: '20',
  });
  deposited = postMovement(deposited, id(42), { ...transfer, date: '2026-12-01' });
  deposited = postMovement(deposited, id(43), {
    ...transfer,
    date: '2026-12-01',
    goalId: firstGoal,
    accountId: savings,
    destinationId: cash,
    amountMinor: '10',
  });
  deposited = voidMovement(deposited, id(41));
  const read = (kind: 'weekly' | 'biweekly' | 'monthly', date: string) => {
    const view = budgetViewForPeriod(deposited, budgetPeriodContaining(kind, date), today);

    expect(view.budgets).toEqual([]);

    return view.goalContributions.find(({ goalId }) => goalId === firstGoal);
  };

  expect(read('monthly', '2026-11-01')).toMatchObject({
    plannedMinor: '200',
    depositedMinor: '70',
    remainingMinor: '130',
    progressMinor: '70',
  });
  expect(read('biweekly', '2026-11-15')).toMatchObject({
    plannedMinor: '0',
    depositedMinor: '70',
    remainingMinor: '0',
  });
  expect(read('biweekly', '2026-11-30')).toMatchObject({
    plannedMinor: '200',
    depositedMinor: '0',
    progressMinor: '70',
  });
  expect(read('weekly', '2026-11-30')).toMatchObject({
    plannedMinor: '200',
    depositedMinor: '0',
    remainingMinor: '200',
    progressMinor: '60',
  });
});

const monthlyRows = (ledger: Ledger, month: string) =>
  budgetViewForPeriod(ledger, budgetPeriodContaining('monthly', `${month}-01`), today).goalContributions;

async function approveContributions(
  ledger: Ledger,
  floor: string,
  month: string = terms.startMonth,
  requestId = id(50),
) {
  const { plan, digest } = await contributionPlan(ledger, floor, month, requestId);
  const result = await applyChangePlan(ledger, plan, digest, () => id(99), today);

  return result.ledger;
}

function singleGoal(targetMinor: string, targetDate: string) {
  const ledger = observedLedger();

  return {
    ...ledger,
    goals: [{ ...ledger.goals!.find((goal) => goal.id === firstGoal)!, targetMinor, targetDate }],
  };
}

it('offers a reviewed pause with no surplus or no eligible goals only when a plan already exists', async () => {
  const ledger = singleGoal('500', '2027-02-28');
  const zero = { ...terms, startMonth: '2026-12', monthlyFloorMinor: '0' };
  const updatedDebt = setAccountProfile(ledger, debt, {
    kind: 'debt',
    subtype: 'fixed_loan',
    annualRateBps: 0,
    fixedPaymentMinor: '800',
    paymentDay: 1,
  });
  const withDebt = postMovement(updatedDebt, id(70), {
    kind: 'expense',
    accountId: debt,
    date: '2026-09-30',
    amountMinor: '800',
    note: '',
  });
  const active = await approveContributions(withDebt, '100');
  const { proposal } = await proposeDebtPlan(
    active,
    { ...terms, startMonth: zero.startMonth, monthlyCapMinor: '800', strategy: 'avalanche' },
    today,
  );
  const unaffordable = await applyDebtPlan(active, proposal!, today);
  const archived = archiveAccount(active, savings, today);

  expect(monthlyRows(unaffordable, '2026-12')[0]).toMatchObject({ plannedMinor: '100', needsReview: true });

  await expect(proposeGoalContributions(unaffordable, zero, today)).resolves.toMatchObject({
    estimate: { residualMinor: '0', pausesContributions: true, schedule: [] },
    proposal: expect.anything(),
  });

  await expect(proposeGoalContributions(archived, zero, today)).resolves.toMatchObject({
    estimate: { allocations: [], pausesContributions: true },
    proposal: expect.anything(),
  });

  await expect(proposeGoalContributions(ledger, zero, today)).resolves.toMatchObject({
    estimate: { status: 'no_plan_to_pause' },
    proposal: null,
  });

  const paused = await approveContributions(unaffordable, '0', zero.startMonth, id(51));

  expect(monthlyRows(paused, '2026-11')[0]).toMatchObject({ plannedMinor: '100' });
  expect(monthlyRows(paused, '2026-12')[0]).toMatchObject({ plannedMinor: '0', needsReview: false });
});

it('allocates at each month-end to goals that have started and reviews the same schedule used by budgets', async () => {
  const activeGoal = singleGoal('600', '2027-04-30');
  const both = addSavingsGoal(activeGoal, secondGoal, {
    name: 'Later start',
    accountId: savings,
    currency: 'MXN',
    startDate: '2027-01-31',
    targetDate: '2027-01-31',
    targetMinor: '100',
  });
  const { plan, digest } = await contributionPlan(both, '100');
  const listing = changePlanListing(plan).join('\n');
  const { ledger } = await applyChangePlan(both, plan, digest, () => id(99), today);

  expect(listing).toContain('2026-11 to 2026-12 · Monthly contributions · "First goal" MXN 1.00');
  expect(listing).toContain('2027-01 · Monthly contributions · "Later start" MXN 1.00');
  expect(listing).toContain('2027-02 to 2027-05 · Monthly contributions · "First goal" MXN 1.00');
  expect(monthlyRows(ledger, '2026-11')).toMatchObject([{ goalId: firstGoal, plannedMinor: '100' }]);
  expect(monthlyRows(ledger, '2026-12')).toMatchObject([{ goalId: firstGoal, plannedMinor: '100' }]);
  expect(monthlyRows(ledger, '2027-01')).toMatchObject([
    { goalId: firstGoal, plannedMinor: '0' },
    { goalId: secondGoal, plannedMinor: '100' },
  ]);
  expect(monthlyRows(ledger, '2027-02')[0]).toMatchObject({ plannedMinor: '100' });
});

it('discloses each superseded effective month and rejects a changed or omitted revision list', async () => {
  const later = await approveContributions(singleGoal('1000', '2027-09-30'), '70', '2027-03');
  const { plan, digest } = await contributionPlan(later, '100', '2027-01', id(51));
  const operation = plan.operations[0];

  if (operation.kind !== 'approve_goal_contributions') {
    throw new Error('Expected contribution proposal');
  }

  expect(operation.proposal.estimate.supersededStartMonths).toEqual(['2027-03']);
  expect(changePlanListing(plan)).toContain('Supersedes the approved revision effective 2027-03.');

  const changed = await approveContributions(later, '70', '2027-04', id(52));

  await expect(applyChangePlan(changed, plan, digest, () => id(99), today)).rejects.toThrow('goal_contribution_stale');

  operation.proposal.estimate.supersededStartMonths = [];
  const omittedDigest = await changePlanDigest(plan);

  await expect(applyChangePlan(later, plan, omittedDigest, () => id(99), today)).rejects.toThrow(
    'goal_contribution_stale',
  );

  const replacement = await approveContributions(later, '100', '2027-01', id(51));

  expect(replacement.goalContributionPlans?.map(({ startMonth }) => startMonth)).toEqual(['2027-01']);
});

it('projects preserved installments before the replacement without counting booked deposits twice', async () => {
  const approved = await approveContributions(singleGoal('400', '2027-02-28'), '100');
  const booked = postMovement(approved, id(70), {
    kind: 'transfer',
    accountId: cash,
    destinationId: savings,
    goalId: firstGoal,
    date: '2026-11-10',
    amountMinor: '40',
    note: '',
  });
  const { plan, digest } = await contributionPlan(booked, '100', '2027-02', id(51));
  const listing = changePlanListing(plan).join('\n');
  const { ledger } = await applyChangePlan(booked, plan, digest, () => id(99), today);

  expect(listing).toContain('Projected balances assume preserved installments before the start month are funded');
  expect(listing).toContain('Preserved installments still to fund MXN 2.60 · Projected remaining at start MXN 1.00');
  expect(listing).toContain('Target-date shortfall MXN 0.00');
  for (const month of ['2026-11', '2026-12', '2027-01', '2027-02']) {
    expect(monthlyRows(ledger, month)[0]).toMatchObject({ plannedMinor: '100', needsReview: false });
  }
  expect(monthlyRows(ledger, '2027-03')[0]).toMatchObject({ plannedMinor: '0', unfundedMinor: '360' });
});

it('suspends installments due on and after archive, preserving the approved schedule and booked progress', async () => {
  const approved = await approveContributions(singleGoal('400', '2027-02-28'), '100');
  const funded = postMovement(approved, id(70), {
    kind: 'transfer',
    accountId: cash,
    destinationId: savings,
    goalId: firstGoal,
    date: '2026-11-20',
    amountMinor: '40',
    note: '',
  });
  const archive: ChangePlan = { requestId: id(51), operations: [{ kind: 'archive_account', accountId: savings }] };
  const digest = await changePlanDigest(archive);
  const { ledger } = await applyChangePlan(funded, archive, digest, () => id(99), '2026-12-31');
  const stored = parseLedger(ledger);

  expect(stored.goalContributionPlans).toEqual(approved.goalContributionPlans);
  expect(monthlyRows(stored, '2026-11')[0]).toMatchObject({
    plannedMinor: '100',
    depositedMinor: '40',
    progressMinor: '40',
    needsReview: false,
  });
  for (const month of ['2026-12', '2027-01']) {
    expect(monthlyRows(stored, month)[0]).toMatchObject({
      plannedMinor: '0',
      remainingMinor: '0',
      progressMinor: '40',
      needsReview: true,
      suspended: true,
    });
  }
});

it.each(['reviewed', 'legacy'])(
  'shows unfunded balances when a %s schedule runs out without deposits',
  async (kind) => {
    const starting = singleGoal('300', '2027-02-28');
    let ledger = parseLedger({
      ...starting,
      goalContributionPlans: [
        { ...terms, allocations: [{ goalId: firstGoal, monthlyMinor: '100', remainingTargetMinor: '300' }] },
      ],
    });

    if (kind === 'reviewed') {
      const approved = await approveContributions(starting, '100');

      ledger = approved;
    }

    for (const month of ['2026-11', '2026-12', '2027-01']) {
      expect(monthlyRows(ledger, month)[0]).toMatchObject({ plannedMinor: '100', needsReview: false });
    }
    expect(monthlyRows(ledger, '2027-02')[0]).toMatchObject({
      plannedMinor: '0',
      unfundedMinor: '300',
      progressMinor: '0',
      needsReview: true,
    });

    const funded = postMovement(ledger, id(70), {
      kind: 'transfer',
      accountId: cash,
      destinationId: savings,
      goalId: firstGoal,
      date: '2027-02-05',
      amountMinor: '300',
      note: '',
    });

    expect(monthlyRows(funded, '2027-02')[0]).toMatchObject({
      plannedMinor: '0',
      unfundedMinor: '0',
      progressMinor: '300',
      needsReview: false,
    });
  },
);

it('excludes household transfers from the observed income and spending for goal contributions', async () => {
  const baseline = observedLedger();
  let ledger = cashFlow(baseline, 62, '2026-09-12', 'expense', '800');

  ledger = cashFlow(ledger, 63, '2026-09-12', 'income', '400');
  const scope = { tenantId: id(64), scopeId: id(65), entryId: id(66) };

  ledger.movements = ledger.movements.map((entry) => {
    if (entry.id === id(62)) {
      return { ...entry, householdLink: { ...scope, kind: 'contribution' } };
    }

    if (entry.id === id(63)) {
      return { ...entry, householdLink: { kind: 'withdrawal' } };
    }

    return entry;
  });

  const { estimate } = await proposeGoalContributions(ledger, terms, today);
  const before = await proposeGoalContributions(baseline, terms, today);

  expect(estimate).toHaveProperty('observation', before.estimate.observation);
});
