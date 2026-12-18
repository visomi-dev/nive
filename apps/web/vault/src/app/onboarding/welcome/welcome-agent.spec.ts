import {
  applyBootstrap,
  applyChangePlan,
  bootstrapDigest,
  bootstrapPlanSchema,
  changePlanDigest,
  changePlanSchema,
  emptyLedger,
} from '@nive/finance';

import { matchesWelcomeAgentPlan, welcomeAgentPrompt } from './welcome-agent';
import { defaultCheckpoint, type WelcomeCheckpoint } from './welcome-checkpoint';
import { welcomeDebtAccount } from './welcome-debt';

function setup(goal: WelcomeCheckpoint['goal']): WelcomeCheckpoint {
  return {
    ...defaultCheckpoint(crypto.randomUUID()),
    goal,
    method: 'agent',
    step: 'agent',
    agent: {
      startDate: '2026-08-31',
      requestId: crypto.randomUUID(),
      accountId: crypto.randomUUID(),
      presetTarget: false,
    },
  };
}

it('waits for a budget with the selected month, amount, account and category', async () => {
  const draft = setup('spend');
  const prompt = welcomeAgentPrompt(draft, 'en', null);
  const plan = bootstrapPlanSchema.parse(JSON.parse(prompt.slice(prompt.indexOf('{'))));
  const digest = await bootstrapDigest(plan);
  const ledger = await applyBootstrap(emptyLedger(), plan, digest, () => crypto.randomUUID());
  const [budget] = ledger.budgets;

  expect(prompt).toContain('August 2026');
  expect(prompt).toContain('12,000.00');
  expect(matchesWelcomeAgentPlan(emptyLedger(), draft, null)).toBe(false);
  expect(matchesWelcomeAgentPlan(ledger, draft, null)).toBe(true);
  expect(matchesWelcomeAgentPlan(ledger, { ...draft, limit: '18000' }, null)).toBe(false);
  expect(matchesWelcomeAgentPlan({ ...ledger, budgets: [{ ...budget, category: 'Other' }] }, draft, null)).toBe(false);
  expect(matchesWelcomeAgentPlan({ ...ledger, budgets: [{ ...budget, month: '2026-09' }] }, draft, null)).toBe(false);
  expect(
    matchesWelcomeAgentPlan({ ...ledger, accounts: [{ ...ledger.accounts[0], archived: true }] }, draft, null),
  ).toBe(false);
});

it('requires the approved savings receipt and exact target before restoring Achievement', async () => {
  const draft = setup('saving');
  const target = '432123';
  const prompt = welcomeAgentPrompt(draft, 'en', target);
  const plan = changePlanSchema.parse(JSON.parse(prompt.slice(prompt.indexOf('{'))));
  const digest = await changePlanDigest(plan);
  const { ledger } = await applyChangePlan(emptyLedger(), plan, digest, () => crypto.randomUUID(), '2026-08-31');

  expect(prompt).toContain('2027-02-28');
  expect(plan.requestId).toBe(draft.agent?.requestId);
  expect(plan.requestId).not.toBe(draft.saveId);
  expect(matchesWelcomeAgentPlan({ ...ledger, history: [] }, draft, target)).toBe(false);
  expect(matchesWelcomeAgentPlan(ledger, draft, '600000')).toBe(false);
  expect(matchesWelcomeAgentPlan(ledger, draft, null)).toBe(false);
  expect(matchesWelcomeAgentPlan(ledger, draft, target)).toBe(true);
  expect(matchesWelcomeAgentPlan(ledger, { ...draft, step: 'achievement' }, null)).toBe(true);
});

it('hands debt to the agent as an account write and matches the approved account before a payment plan exists', async () => {
  const draft = setup('debt');
  const account = welcomeDebtAccount(
    {
      kind: 'debt',
      subtype: 'credit_card',
      annualRateBps: 1200,
      minimumPaymentMinor: '10000',
      paymentDay: 20,
      statementCutDay: 10,
    },
    draft.debtType,
    '125000',
  )!;
  const prompt = welcomeAgentPrompt(draft, 'en', null, account);
  const plan = changePlanSchema.parse(JSON.parse(prompt.slice(prompt.indexOf('{'))));
  const digest = await changePlanDigest(plan);
  const { ledger } = await applyChangePlan(emptyLedger(), plan, digest, () => crypto.randomUUID(), '2026-08-31');

  expect(prompt).toContain('nive_propose_debt_plan');
  expect(plan.operations.map(({ kind }) => kind)).toEqual(['add_account']);
  expect(matchesWelcomeAgentPlan(emptyLedger(), draft, null, account)).toBe(false);
  expect(matchesWelcomeAgentPlan(ledger, draft, null, { ...account, openingMinor: '-1' })).toBe(false);
  expect(matchesWelcomeAgentPlan(ledger, draft, null, account)).toBe(true);
  expect(matchesWelcomeAgentPlan(ledger, draft, null)).toBe(true);
});
