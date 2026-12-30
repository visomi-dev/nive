import { addAccount, emptyLedger, postMovement, setBudget, type Ledger } from '@nive/finance';

import { hasWelcomeAgentPlan, welcomeAgentCheckMessage, welcomeAgentPrompt } from './welcome-agent';

const today = '2026-12-14';

it.each([
  [0, 'Your accounts are here. You still need a budget.'],
  [1, 'One movement is here. You still need a budget.'],
  [2, '2 movements are here. You still need a budget.'],
] as const)('reports assistant progress for %s movements', (count, expected) => {
  const id = crypto.randomUUID();
  const ledger = addAccount(emptyLedger(), id, { name: 'Synthetic checking', currency: 'MXN', openingMinor: '0' });
  const withMovements = Array.from({ length: count }).reduce<Ledger>(
    (current) =>
      postMovement(current, crypto.randomUUID(), {
        kind: 'expense',
        accountId: id,
        date: today,
        amountMinor: '800',
        note: '',
      }),
    ledger,
  );

  expect(welcomeAgentCheckMessage(withMovements, 'spend', 'en')).toBe(expected);
});

it.each([
  ['spend', 'a budget from my statements', 'nive_bootstrap'],
  ['debt', 'debt payoff plan', 'nive_propose_debt_plan'],
  ['saving', 'savings plan', 'savings goal'],
] as const)('asks for a %s plan based on statements and gives the agent the approval tools', (goal, purpose, tool) => {
  const prompt = welcomeAgentPrompt(goal);

  expect(prompt).toContain(purpose);
  expect(prompt).toContain(tool);
  expect(prompt).toContain('statements');
  expect(prompt).toContain(
    'If the file tools aren’t available, read my bank statements and send the rows to nive_prepare_import.',
  );

  expect(prompt).toContain('nive_apply_plan');
  expect(prompt).toContain('my approval');
  expect(prompt).not.toMatch(/[0-9$]|nive_approve_import|nive_apply_import/);
});

it('accepts current and scheduled budgets of any cadence on active accounts', () => {
  const accountId = crypto.randomUUID();
  const ledger = addAccount(emptyLedger(), accountId, { name: 'Synthetic bank', currency: 'USD', openingMinor: '42' });
  const budget = { accountId, category: 'Groceries', limitMinor: '478999', basisMonths: [] };

  expect(hasWelcomeAgentPlan(null, 'spend', today)).toBe(false);
  expect(hasWelcomeAgentPlan(ledger, 'spend', today)).toBe(false);

  for (const month of ['2026-12', '2027-01', '2027-02']) {
    expect(hasWelcomeAgentPlan(setBudget(ledger, { ...budget, month }), 'spend', today)).toBe(true);
  }

  expect(hasWelcomeAgentPlan(setBudget(ledger, { ...budget, month: '2026-11' }), 'spend', today)).toBe(false);

  const weekly = setBudget(ledger, { ...budget, periodKind: 'weekly', periodStart: '2026-12-14' });
  const monthly = setBudget(ledger, { ...budget, month: '2026-12' });

  for (const goal of ['spend', 'debt', 'saving'] as const) {
    expect(hasWelcomeAgentPlan(weekly, goal, today)).toBe(true);
  }
  expect(welcomeAgentPrompt('spend', 'biweekly')).toContain('Set periodKind to biweekly');
  expect(
    hasWelcomeAgentPlan({ ...monthly, accounts: [{ ...ledger.accounts[0], archived: true }] }, 'spend', today),
  ).toBe(false);
});

it('waits for a savings goal on an active savings destination', () => {
  const accountId = crypto.randomUUID();
  const ledger = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic savings',
    currency: 'USD',
    openingMinor: '10000',
    profile: { kind: 'savings' },
  });
  const goal = {
    id: crypto.randomUUID(),
    accountId,
    name: 'Synthetic goal',
    currency: 'USD' as const,
    targetMinor: '432123',
    startDate: today,
    targetDate: '2027-04-12',
  };

  expect(hasWelcomeAgentPlan(ledger, 'saving', today)).toBe(false);
  expect(hasWelcomeAgentPlan({ ...ledger, goals: [goal] }, 'saving', today)).toBe(true);
  expect(hasWelcomeAgentPlan({ ...ledger, goals: [goal], accounts: [] }, 'saving', today)).toBe(false);
});

it('waits for an approved debt payoff plan and ignores cancelled revisions', () => {
  const accountId = crypto.randomUUID();
  const profile = {
    kind: 'debt',
    subtype: 'credit_card',
    annualRateBps: 1200,
    minimumPaymentMinor: '10000',
    paymentDay: 20,
    statementCutDay: 10,
  } as const;
  const ledger = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic card',
    currency: 'MXN',
    openingMinor: '-125000',
    profile,
  });
  const plan: NonNullable<Ledger['debtPlans']>[number] = {
    currency: 'MXN',
    startMonth: '2027-01',
    strategy: 'avalanche',
    monthlyCapMinor: '42800',
    debts: [{ accountId, accountName: 'Synthetic card', owedMinor: '125000', profile }],
  };
  const cancellation = { currency: 'MXN', startMonth: '2027-02', cancelled: true } as const;

  expect(hasWelcomeAgentPlan(ledger, 'debt', today)).toBe(false);
  expect(hasWelcomeAgentPlan({ ...ledger, debtPlans: [cancellation] }, 'debt', today)).toBe(false);
  expect(hasWelcomeAgentPlan({ ...ledger, debtPlans: [plan, cancellation] }, 'debt', today)).toBe(true);
  expect(hasWelcomeAgentPlan({ ...ledger, debtPlans: [plan, cancellation] }, 'debt', '2027-02-01')).toBe(false);
});
