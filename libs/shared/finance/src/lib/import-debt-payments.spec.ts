import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';

import {
  accountAmounts,
  addAccount,
  applyChangePlan,
  applyImportReconciliation,
  budgetPeriodContaining,
  budgetViewForPeriod,
  changePlanDigest,
  classifyImportReconciliation,
  editMovement,
  emptyLedger,
  importDebtPaymentContext,
  postMovement,
  proposeDebtPlan,
  reviewImportDebtPayments,
  summarize,
  validateImportReconciliation,
  voidMovement,
  type AccountProfile,
  type ChangePlan,
  type Currency,
  type ImportBatch,
  type ImportReconciliationDecision,
  type ImportRow,
  type Ledger,
} from '../index';

const today = '2027-01-19';
const funding = randomUUID();
const debt = randomUUID();
const loan = {
  kind: 'debt',
  subtype: 'fixed_loan',
  fixedPaymentMinor: '1000',
  paymentDay: 15,
  annualRateBps: 0,
} as const;
const card = {
  kind: 'debt',
  subtype: 'credit_card',
  minimumPaymentMinor: '1000',
  paymentDay: 15,
  annualRateBps: 0,
  statementCutDay: 20,
} as const;
const instalments = {
  ...card,
  installments: [{ totalMinor: '2000', months: 2, installmentMinor: '1000', firstDueMonth: '2027-01' }],
};

function accounts(
  ledger = emptyLedger(),
  profile: AccountProfile = loan,
  currency: Currency = 'MXN',
  from = funding,
  to = debt,
) {
  return addAccount(addAccount(ledger, from, { name: 'Synthetic funding', currency, openingMinor: '20000' }), to, {
    name: 'Synthetic debt',
    currency,
    openingMinor: '-10000',
    profile,
  });
}

function payment(index = 0, overrides: Partial<ImportRow> = {}): ImportRow {
  return {
    source: { format: 'csv', reference: `PAY-${index}`, row: index + 2 },
    kind: 'transfer',
    date: '2020-03-18',
    currency: 'MXN',
    amountMinor: '725',
    category: null,
    needsReview: false,
    note: 'Synthetic payment',
    transfer: { side: 'debit', counterpartyAccountId: debt },
    ...overrides,
  };
}

const group = (id: string, ...rows: ImportRow[]) => ({ account: { id }, rows, budgets: [] });
const batch = (...groups: ImportBatch['groups']): ImportBatch => ({
  requestId: randomUUID(),
  groups,
  paymentsInCurrentBalance: true,
});

async function prepare(ledger: Ledger, input: ImportBatch, decisions: ImportReconciliationDecision[] = []) {
  const rowOptions = input.groups.flatMap(({ rows }, index) =>
    rows.map((_, row) => ({ position: { group: index + 1, row: row + 1 }, movementId: randomUUID() })),
  );
  const plan = await classifyImportReconciliation(ledger, input, rowOptions);

  return validateImportReconciliation(ledger, {
    ...plan,
    rows: plan.rows.map((entry, index) => ({ ...entry, decision: decisions[index] ?? entry.decision })),
  });
}

const balances = (ledger: Ledger, asOf = today) => accountAmounts(ledger, asOf);
const save = async (ledger: Ledger, input: ImportBatch, decisions?: ImportReconciliationDecision[]) => {
  const approved = await prepare(ledger, input, decisions);

  return applyImportReconciliation(
    ledger,
    approved,
    input.groups.map(({ account }) => (account && 'id' in account ? account.id : null)),
    undefined,
    today,
  );
};

it.each([loan, card, instalments])(
  'preserves every minor unit and saved terms for $subtype ($installments)',
  async (profile) => {
    const initial = postMovement(accounts(emptyLedger(), profile), randomUUID(), {
      kind: 'expense',
      accountId: funding,
      date: '2026-04-01',
      amountMinor: '125',
      note: 'Synthetic expense',
    });
    const input = batch(group(funding, payment()));
    const saved = await save(initial, input);

    expect(balances(saved)).toEqual(balances(initial));
    expect(saved.accounts.map(({ openingMinor }) => openingMinor)).toEqual(['20725', '-10725']);
    expect(saved.accounts[1].profile).toEqual(profile);
    expect(saved.movements[0]).toEqual(initial.movements[0]);
    expect(saved.movements[1].movement).toMatchObject({ date: '2020-03-18', amountMinor: '725', destinationId: debt });
    expect(summarize(saved, '2027-01')).toEqual(summarize(initial, '2027-01'));

    const id = saved.movements[1].id;

    expect(balances(voidMovement(saved, id))).toEqual(
      new Map([
        [funding, 20600n],
        [debt, -10725n],
      ]),
    );
    expect(balances(editMovement(saved, id, { amountMinor: '750' }))).toEqual(
      new Map([
        [funding, 19850n],
        [debt, -9975n],
      ]),
    );
  },
);

it('preserves a saved plan and prior-month figures, and credits this month for a payment dated today', async () => {
  const initial = accounts();
  const { proposal } = await proposeDebtPlan(
    initial,
    {
      currency: 'MXN',
      startMonth: '2027-01',
      monthlyCapMinor: '1200',
      strategy: 'snowball',
    },
    '2026-12-01',
  );

  if (!proposal) {
    throw new Error('Expected a feasible test plan');
  }

  const plan: ChangePlan = { requestId: randomUUID(), operations: [{ kind: 'approve_debt_plan', proposal }] };
  const digest = await changePlanDigest(plan);
  const { ledger } = await applyChangePlan(initial, plan, digest, randomUUID, '2026-12-01');
  const progress = (value: Ledger) =>
    budgetViewForPeriod(value, budgetPeriodContaining('monthly', today), today).debtPayments;

  const history = await save(ledger, batch(group(funding, payment())));

  expect(summarize(history, '2027-01')).toEqual(summarize(ledger, '2027-01'));
  expect(progress(history)).toEqual(progress(ledger));
  expect(progress(history)).toMatchObject([{ paidMinor: '0' }]);

  const current = await save(history, batch(group(funding, payment(1, { date: today }))));

  expect(balances(current)).toEqual(balances(ledger));
  expect(current.debtPlans).toEqual(ledger.debtPlans);
  expect(summarize(current, '2027-01').totals).toEqual(summarize(ledger, '2027-01').totals);
  expect(progress(current)).toMatchObject([{ paidMinor: '725' }]);
});

it.each(['USD', 'JPY', 'KWD'] as const)(
  'handles two debts and funding accounts across MXN and %s',
  async (currency) => {
    const otherFunding = randomUUID();
    const otherDebt = randomUUID();
    const before = accounts(accounts(), card, currency, otherFunding, otherDebt);
    const input = batch(
      group(funding, payment()),
      group(
        otherFunding,
        payment(1, { currency, amountMinor: '1', transfer: { side: 'debit', counterpartyAccountId: otherDebt } }),
      ),
    );
    const saved = await save(before, input);

    expect(balances(saved)).toEqual(balances(before));
    expect(saved.accounts.map(({ openingMinor }) => openingMinor)).toEqual(['20725', '-10725', '20001', '-10001']);
  },
);

it('leaves expense, future and skipped rows on their normal paths', async () => {
  const before = accounts();
  const future = payment(1, { date: '2027-01-20', amountMinor: '999' });
  const expense = payment(2, { kind: 'expense', amountMinor: '170', transfer: undefined });
  const uncertain = payment(3, { needsReview: true });
  const skipped = payment(4);
  const input = batch(group(funding, payment(0, { date: today }), future, expense, uncertain, skipped));
  const approved = await prepare(before, input, [
    { action: 'post' },
    { action: 'post' },
    { action: 'post' },
    { action: 'skip' },
    { action: 'skip' },
  ]);
  const context = importDebtPaymentContext(before, approved, [funding], today)!;

  expect(reviewImportDebtPayments(context, approved, [funding])).toMatchObject({
    currentMonth: 1,
    future: 1,
    other: 1,
    accounts: [
      { beforeMinor: '20000', afterMinor: '20000', count: 1, totalMinor: '725', openingChanges: true },
      { beforeMinor: '-10000', afterMinor: '-10000', count: 1, totalMinor: '725', openingChanges: true },
    ],
  });
  const saved = await applyImportReconciliation(before, approved, [funding], undefined, today);

  expect(balances(saved)).toEqual(
    new Map([
      [funding, 19830n],
      [debt, -10000n],
    ]),
  );
  expect(balances(saved, future.date!)).toEqual(
    new Map([
      [funding, 18831n],
      [debt, -9001n],
    ]),
  );
  expect(saved.movements).toHaveLength(3);
});

it('preserves default posting and rejects changing either saved request choice', async () => {
  const before = accounts();
  const enabled = batch(group(funding, payment()));
  const disabled = { ...enabled, paymentsInCurrentBalance: undefined };
  const normal = await save(before, disabled);

  expect(normal.accounts).toEqual(before.accounts);
  expect(balances(normal)).toEqual(
    new Map([
      [funding, 19275n],
      [debt, -9275n],
    ]),
  );

  await expect(save(normal, enabled)).rejects.toThrow('import_conflict');

  const saved = await save(before, enabled);

  await expect(save(saved, enabled)).resolves.toBe(saved);

  await expect(save(saved, disabled)).rejects.toThrow('import_conflict');

  await expect(save(saved, { ...disabled, requestId: randomUUID() })).resolves.toBe(saved);
});

it('reconciles the second statement leg and repeat uploads without a second adjustment', async () => {
  const before = accounts();
  const debit = batch(group(funding, payment()));
  const saved = await save(before, debit);
  const transferId = saved.movements[0].id;
  const credit = batch(
    group(
      debt,
      payment(1, {
        date: '2020-03-19',
        transfer: { side: 'credit', counterpartyAccountId: funding },
      }),
    ),
  );
  const reviewed = await classifyImportReconciliation(saved, credit);

  expect(reviewed.rows[0]).toMatchObject({ reason: 'possible_match', candidateIds: [transferId] });
  expect(reviewed.rows[0].decision).toBeUndefined();

  await expect(prepare(saved, credit)).rejects.toThrow('import_decision_required');

  const linked = await save(saved, credit, [{ action: 'link', targetId: transferId }]);

  expect(linked.accounts).toEqual(saved.accounts);
  expect(linked.movements).toHaveLength(1);
  expect(linked.movements[0].sources).toHaveLength(2);
  expect(linked.movements[0].movement.date).toBe('2020-03-18');

  await expect(save(linked, credit)).resolves.toBe(linked);

  await expect(save(linked, { ...debit, requestId: randomUUID() })).resolves.toBe(linked);

  const duplicate = batch(group(funding, payment(), payment(4, { date: '2020-03-25' })));
  const checked = await classifyImportReconciliation(linked, duplicate);

  expect(checked.rows[0]).toMatchObject({ reason: 'recorded_bank_reference', decision: { action: 'skip' } });
  expect(checked.rows[1].decision).toEqual({ action: 'post' });
  const withDuplicate = await save(linked, duplicate);

  expect(withDuplicate.movements).toHaveLength(2);
  expect(withDuplicate.accounts.map(({ openingMinor }) => openingMinor)).toEqual(['21450', '-11450']);
  expect(balances(withDuplicate)).toEqual(balances(before));
});

it('aborts atomically when an adjusted opening amount exceeds the stored precision', async () => {
  const before = accounts();

  before.accounts[0].openingMinor = '999999999999999999';
  const input = batch(group(funding, payment()));

  await expect(save(before, input)).rejects.toThrow('import_opening_limit');

  expect(before.accounts[0].openingMinor).toBe('999999999999999999');
  expect(before.imports).toEqual([]);
  expect(before.movements).toEqual([]);
});

it('keeps exact balances for all 1,344 individually dated payments', async () => {
  const before = accounts();
  const rows = Array.from({ length: 1344 }, (_, index) =>
    payment(index, {
      date: new Date(Date.UTC(2020, 0, index + 1)).toISOString().slice(0, 10),
      amountMinor: '1000000000001',
    }),
  );
  const input = batch(group(funding, ...rows));
  const saved = await save(before, input);

  expect(saved.movements).toHaveLength(1344);
  expect(saved.movements.map(({ movement }) => movement.date)).toEqual(rows.map(({ date }) => date));
  expect(balances(saved)).toEqual(balances(before));
  expect(saved.accounts.map(({ openingMinor }) => openingMinor)).toEqual(['1344000000021344', '-1344000000011344']);

  await expect(save(saved, input)).resolves.toBe(saved);
});
