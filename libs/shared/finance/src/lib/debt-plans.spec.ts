import { expect, it } from 'vitest';

import {
  addAccount,
  applyChangePlan,
  applyFinanceOperation,
  budgetPeriodContaining,
  budgetViewForPeriod,
  changePlanDigest,
  classifyFinanceChange,
  editMovement,
  emptyLedger,
  forecastDebtPlan,
  parseLedger,
  postMovement,
  proposeDebtPlan,
  proposeDebtPlanCancellation,
  setAccountProfile,
  voidMovement,
  type AccountProfile,
  type ChangePlan,
  type DebtPlanSnapshot,
} from '../index';

const id = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;
const today = '2026-01-19';
const terms = { startMonth: '2026-02', strategy: 'avalanche', currency: 'MXN', monthlyCapMinor: '600' } as const;
const card = {
  kind: 'debt',
  subtype: 'credit_card',
  annualRateBps: 1200,
  minimumPaymentMinor: '100',
  paymentDay: 31,
  statementCutDay: 25,
} as const;
const loan = {
  kind: 'debt',
  subtype: 'fixed_loan',
  annualRateBps: 0,
  fixedPaymentMinor: '200',
  paymentDay: 15,
} as const;
const debt = (account: number, amount: string, profile: DebtPlanSnapshot['debts'][number]['profile'] = card) => ({
  accountId: id(account),
  accountName: `Synthetic ${account}`,
  owedMinor: amount,
  profile,
});

it('allocates only to eligible debts after required payments, with stable strategy priorities and ties', () => {
  const debts = [debt(2, '600', { ...card, annualRateBps: 0 }), debt(1, '1000'), debt(3, '3000', loan)];
  const avalanche = forecastDebtPlan({ ...terms, debts });
  const snowball = forecastDebtPlan({ ...terms, debts, strategy: 'snowball' });

  expect(avalanche.forecast.status).toBe('paid_off');
  expect(avalanche.forecast.debts.map(({ firstPaymentMinor }) => firstPaymentMinor)).toEqual(['100', '300', '200']);
  expect(snowball.forecast.debts.map(({ firstPaymentMinor }) => firstPaymentMinor)).toEqual(['300', '100', '200']);
  expect(avalanche.forecast.debts[2]).toMatchObject({ estimatedPayoffDate: '2027-04-15', estimatedInterestMinor: '0' });

  for (const strategy of ['avalanche', 'snowball'] as const) {
    const tied = forecastDebtPlan({
      ...terms,
      strategy,
      debts: [debt(2, '101'), debt(1, '101')],
      monthlyCapMinor: '203',
    });

    expect(tied.forecast.debts.map(({ firstPaymentMinor }) => firstPaymentMinor)).toEqual(['101', '102']);
    expect(tied.forecast.debts[1].estimatedPayoffDate).toBe('2026-02-28');
  }
});

it('rounds interest half up and caps interest-free MSI principal at recorded debt', () => {
  const profile = {
    ...card,
    annualRateBps: 600,
    minimumPaymentMinor: '10',
    installments: [{ totalMinor: '601', months: 3, firstDueMonth: terms.startMonth, installmentMinor: '200' }],
  };
  const projected = forecastDebtPlan({ ...terms, debts: [debt(1, '701', profile)] });
  const capped = forecastDebtPlan({ ...terms, debts: [debt(1, '250', profile)] });
  const startedEarlier = forecastDebtPlan({ ...terms, startMonth: '2026-04', debts: [debt(1, '301', profile)] });

  expect(projected.forecast.debts[0]).toMatchObject({
    firstPaymentMinor: '301',
    estimatedInterestMinor: '1',
    estimatedPayoffDate: '2026-04-30',
  });
  expect([...projected.payments.values()].map((month) => month.get(id(1)))).toEqual([301n, 200n, 201n]);
  expect(capped.forecast.debts[0]).toMatchObject({
    firstPaymentMinor: '200',
    estimatedInterestMinor: '0',
    estimatedPayoffDate: '2026-03-31',
  });
  expect(capped.payments.get('2026-03')?.get(id(1))).toBe(50n);
  expect(startedEarlier.forecast.debts[0]).toMatchObject({ firstPaymentMinor: '302', estimatedInterestMinor: '1' });
});

it('reserves unpaid installments from the balance date and pays overdue principal in the first plan month', async () => {
  const profile = {
    ...card,
    installments: [{ totalMinor: '10000', months: 2, firstDueMonth: '2026-01', installmentMinor: '5000' }],
  };
  const ledger = addAccount(emptyLedger(), id(1), {
    name: 'Synthetic card',
    currency: 'MXN',
    openingMinor: '-10000',
    profile,
  });
  const input = { ...terms, monthlyCapMinor: '10000' };
  const { forecast, proposal } = await proposeDebtPlan(ledger, input, '2026-01-10');

  expect(proposal?.snapshot.balanceDate).toBe('2026-01-10');
  expect(forecast.debts[0]).toMatchObject({
    firstPaymentMinor: '10000',
    estimatedInterestMinor: '0',
    estimatedPayoffDate: '2026-02-28',
  });

  await expect(proposeDebtPlan(ledger, { ...input, monthlyCapMinor: '9999' }, '2026-01-10')).resolves.toMatchObject({
    forecast: { status: 'shortfall', shortfall: { requiredMinor: '10000' } },
    proposal: null,
  });

  const afterDueDate = setAccountProfile(ledger, id(1), { ...profile, paymentDay: 5 });
  const later = await proposeDebtPlan(afterDueDate, input, '2026-01-10');

  expect(later.forecast.debts[0].estimatedInterestMinor).toBe('51');
});

it('prioritizes the smallest balance after minimums and due installments in a snowball', () => {
  const zeroRate = { ...card, annualRateBps: 0 };
  const minimumOnly = { ...zeroRate, minimumPaymentMinor: '900' };
  const withInstallment = {
    ...zeroRate,
    minimumPaymentMinor: '800',
    installments: [{ totalMinor: '200', months: 2, firstDueMonth: terms.startMonth, installmentMinor: '100' }],
  };

  for (const [profile, otherBalance, firstPayment] of [
    [minimumOnly, '1000', '1100'],
    [withInstallment, '350', '1000'],
  ] as const) {
    const { forecast } = forecastDebtPlan({
      ...terms,
      strategy: 'snowball',
      monthlyCapMinor: '1200',
      debts: [debt(1, otherBalance, zeroRate), debt(2, '1100', profile)],
    });

    expect(forecast.debts[1].firstPaymentMinor).toBe(firstPayment);
  }
});

it('reports the first required payment shortfall and bounds the forecast', () => {
  const profile = {
    ...card,
    minimumPaymentMinor: '0',
    installments: [{ totalMinor: '601', months: 3, firstDueMonth: terms.startMonth, installmentMinor: '200' }],
  };
  const shortfall = forecastDebtPlan({ ...terms, debts: [debt(1, '601', profile)], monthlyCapMinor: '200' });
  const fixed = { ...loan, fixedPaymentMinor: '1' };
  const slow = forecastDebtPlan({ ...terms, debts: [debt(1, '601', fixed)], monthlyCapMinor: '1' });

  expect(shortfall.forecast).toMatchObject({
    status: 'shortfall',
    shortfall: { month: '2026-04', requiredMinor: '201', shortfallMinor: '1' },
  });
  expect(
    forecastDebtPlan({ ...terms, debts: [debt(1, '100', { ...fixed, annualRateBps: 1200 })] }).forecast.status,
  ).toBe('non_amortizing');
  expect(slow.forecast).toMatchObject({
    status: 'horizon',
    debts: [{ estimatedPayoffDate: null, estimatedInterestMinor: null }],
  });
  expect(slow.payments.size).toBe(600);
  expect(forecastDebtPlan({ ...terms, debts: [debt(1, '600', fixed)], monthlyCapMinor: '1' }).forecast.status).toBe(
    'paid_off',
  );
});

it('reports a repeated interest-only balance as non-amortizing once pending installments cannot change it', () => {
  const input = { ...terms, monthlyCapMinor: '200', debts: [debt(1, '10000'), debt(2, '10000')] };
  const stuck = forecastDebtPlan(input);

  expect(stuck.forecast.status).toBe('non_amortizing');
  expect(stuck.payments.size).toBe(1);

  const profile = {
    ...card,
    installments: [{ totalMinor: '200', months: 2, firstDueMonth: '2026-04', installmentMinor: '100' }],
  };
  const pending = forecastDebtPlan({ ...input, debts: [debt(1, '10200', profile), debt(2, '10000')] });

  expect(pending.forecast).toMatchObject({ status: 'shortfall', shortfall: { month: '2026-04' } });
});

const registered = (profiles: AccountProfile[] = [card]) =>
  profiles.reduce(
    (ledger, profile, index) =>
      addAccount(ledger, id(index + 1), {
        name: `Synthetic ${index + 1}`,
        currency: 'MXN',
        openingMinor: '-1000',
        profile,
      }),
    addAccount(emptyLedger(), id(0), { name: 'Synthetic funding', currency: 'MXN', openingMinor: '10000' }),
  );

async function planFor(
  ledger: ReturnType<typeof registered>,
  input: Parameters<typeof proposeDebtPlan>[1] = terms,
  asOf = today,
  request = 1000,
): Promise<ChangePlan> {
  const { proposal } = await proposeDebtPlan(ledger, input, asOf);

  if (!proposal) {
    throw new Error('Expected a feasible fixture');
  }

  return { requestId: id(request), operations: [{ kind: 'approve_debt_plan', proposal }] };
}

const transfer = (ledger: ReturnType<typeof registered>, date = today) =>
  postMovement(ledger, id(2000), {
    kind: 'transfer',
    accountId: id(0),
    destinationId: id(1),
    date,
    amountMinor: '150',
    note: '',
  });

it('revalidates the balance, terms, effective month and prior approvals, with an exact receipt for retries', async () => {
  const ledger = registered();
  const plan = await planFor(ledger);
  const digest = await changePlanDigest(plan);
  const newId = () => id(99);
  const approved = await applyChangePlan(ledger, plan, digest, newId, today);

  expect(classifyFinanceChange(ledger, plan.operations, today)).toBe('sensitive');
  expect(approved.results).toEqual([{ debtPlanCurrency: 'MXN' }]);
  expect(approved.ledger.movements).toEqual([]);
  expect(parseLedger(JSON.parse(JSON.stringify(approved.ledger)))).toEqual(approved.ledger);

  await expect(applyChangePlan(transfer(ledger), plan, digest, newId, today)).rejects.toThrow('debt_plan_stale');

  await expect(applyChangePlan(setAccountProfile(ledger, id(1), loan), plan, digest, newId, today)).rejects.toThrow(
    'debt_plan_stale',
  );

  await expect(applyChangePlan(ledger, plan, digest, newId, '2026-02-01')).rejects.toThrow('debt_plan_stale');

  const anotherRequest = { ...plan, requestId: id(1001) };
  const anotherDigest = await changePlanDigest(anotherRequest);

  await expect(applyChangePlan(approved.ledger, anotherRequest, anotherDigest, newId, today)).rejects.toThrow(
    'debt_plan_stale',
  );

  const afterPayment = transfer(approved.ledger, '2026-02-28');

  await expect(applyChangePlan(afterPayment, plan, digest, newId, '2026-03-01')).resolves.toEqual({
    ledger: afterPayment,
    results: approved.results,
  });

  await expect(proposeDebtPlan(registered(), { ...terms, monthlyCapMinor: '1' }, today)).resolves.toMatchObject({
    proposal: null,
    forecast: { status: 'shortfall' },
  });
});

it('requires a reviewed prospective cancellation before repurposing an account used by an approved plan', async () => {
  const ledger = registered();
  const first = await planFor(ledger);
  const newId = () => id(99);
  const initialDigest = await changePlanDigest(first);
  const approved = await applyChangePlan(ledger, first, initialDigest, newId, today);
  const paid = transfer(approved.ledger, '2026-02-28');
  const february = '2026-02-28';
  const march = '2026-03-01';
  const read = (data: typeof ledger, date: string) =>
    budgetViewForPeriod(data, budgetPeriodContaining('monthly', date), date).debtPayments;
  const savings = { kind: 'savings' } as const;
  const change = { kind: 'set_account_profile', accountId: id(1), profile: savings } as const;

  await expect(applyFinanceOperation(paid, change, newId, today)).rejects.toThrow('debt_profile_in_use');

  expect(() => setAccountProfile(paid, id(1), null, february)).toThrow('debt_profile_in_use');
  expect(() => setAccountProfile(paid, id(1), loan, february)).toThrow('debt_profile_in_use');
  expect(setAccountProfile(paid, id(1), { ...card }, february)).toEqual(paid);

  const replacement = await planFor(paid, { ...terms, startMonth: '2026-04' }, february, 1001);
  const replacementDigest = await changePlanDigest(replacement);
  const scheduled = await applyChangePlan(paid, replacement, replacementDigest, newId, february);
  const cancellation = await proposeDebtPlanCancellation(
    scheduled.ledger,
    { currency: 'MXN', startMonth: '2026-03' },
    february,
  );
  const plan: ChangePlan = { requestId: id(1002), operations: [{ kind: 'cancel_debt_plan', cancellation }] };
  const digest = await changePlanDigest(plan);

  expect(classifyFinanceChange(paid, plan.operations, february)).toBe('sensitive');

  await expect(applyChangePlan(paid, plan, digest, newId, february)).rejects.toThrow('debt_plan_stale');

  const cancelled = await applyChangePlan(scheduled.ledger, plan, digest, newId, february);
  const saved = parseLedger(JSON.parse(JSON.stringify(cancelled.ledger)));

  expect(() => setAccountProfile(saved, id(1), savings, february)).toThrow('debt_profile_in_use');
  expect(read(saved, '2026-04-30')).toEqual([]);

  await expect(applyChangePlan(saved, plan, digest, newId, march)).resolves.toEqual({
    ledger: saved,
    results: cancelled.results,
  });

  const repurposed = await applyFinanceOperation(saved, change, newId, march);
  const deposit = postMovement(repurposed.ledger, id(2001), {
    kind: 'transfer',
    accountId: id(0),
    destinationId: id(1),
    date: march,
    amountMinor: '100',
    note: '',
  });

  expect(read(deposit, february)).toEqual(read(paid, february));
  expect(read(deposit, february)[0]).toMatchObject({ plannedMinor: '600', paidMinor: '150' });
  expect(read(deposit, march)).toEqual([]);
});

it('projects by due date and reads incoming transfers by booked date, including edits and voids', async () => {
  const ledger = registered();
  const first = await planFor(ledger);
  const firstDigest = await changePlanDigest(first);
  const approved = await applyChangePlan(ledger, first, firstDigest, () => id(99), today);
  const paid = transfer(approved.ledger, '2026-02-28');
  const read = (data: typeof ledger, kind: 'weekly' | 'biweekly' | 'monthly', date: string, asOf = '2026-02-28') =>
    budgetViewForPeriod(data, budgetPeriodContaining(kind, date), asOf);

  for (const kind of ['weekly', 'biweekly', 'monthly'] as const) {
    expect(read(paid, kind, '2026-02-28', '2026-02-26')).toMatchObject({
      debtPayments: [{ plannedMinor: '600', paidMinor: '0', remainingMinor: '600' }],
    });
    expect(read(paid, kind, '2026-02-28')).toMatchObject({
      budgets: [],
      debtPayments: [{ plannedMinor: '600', paidMinor: '150', remainingMinor: '450' }],
    });
    expect(read(paid, kind, '2026-02-28', '2026-03-31').debtPayments[0].paidMinor).toBe('150');
  }

  expect(read(approved.ledger, 'monthly', today).debtPayments).toEqual([]);
  expect(read(paid, 'biweekly', '2026-02-01').debtPayments).toEqual([]);

  const moved = editMovement(paid, id(2000), { amountMinor: '200', date: '2026-02-05' });

  expect(read(moved, 'biweekly', '2026-02-01').debtPayments[0]).toMatchObject({
    plannedMinor: '0',
    paidMinor: '200',
    remainingMinor: '0',
  });
  expect(read(moved, 'monthly', '2026-02-01').debtPayments[0]).toMatchObject({
    paidMinor: '200',
    remainingMinor: '400',
  });
  expect(read(voidMovement(moved, id(2000)), 'monthly', '2026-02-01').debtPayments[0]).toMatchObject({
    paidMinor: '0',
    remainingMinor: '600',
  });

  const second = await planFor(paid, { ...terms, startMonth: '2026-03', monthlyCapMinor: '300' }, '2026-02-28', 1001);
  const secondDigest = await changePlanDigest(second);
  const replaced = await applyChangePlan(paid, second, secondDigest, () => id(99), '2026-02-28');

  expect(read(replaced.ledger, 'monthly', '2026-02-01')).toEqual(read(paid, 'monthly', '2026-02-01'));
  expect(read(replaced.ledger, 'monthly', '2026-03-01').debtPayments[0]).toMatchObject({
    plannedMinor: '300',
    paidMinor: '0',
  });
});

it('stores a full 600-month forecast as a snapshot within the ledger envelope size limit', async () => {
  const ledger = registered(
    Array.from({ length: 99 }, () => ({ ...card, annualRateBps: 0, minimumPaymentMinor: '1' })),
  );
  const input = { ...terms, monthlyCapMinor: '165' };
  const plan = await planFor(ledger, input);
  const digest = await changePlanDigest(plan);
  const approved = await applyChangePlan(ledger, plan, digest, () => id(99), today);
  const serialized = JSON.stringify(approved.ledger);

  expect(new TextEncoder().encode(serialized).length).toBeLessThan(1_048_576);
  expect(parseLedger(JSON.parse(serialized)).debtPlans).toEqual(approved.ledger.debtPlans);
});
