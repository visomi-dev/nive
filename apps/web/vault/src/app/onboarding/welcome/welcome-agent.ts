import {
  budgetLinePeriod,
  canonicalFinanceInput,
  type BootstrapPlan,
  type ChangePlan,
  type Ledger,
} from '@nive/finance';

import { formatLedgerDate, formatLedgerMoney } from '../../finance/personal/ledger-view';

import { budgetAccountName, budgetCategory } from './welcome-budget';
import type { WelcomeCheckpoint } from './welcome-checkpoint';
import { savedWelcomeDebt, type WelcomeDebtAccount } from './welcome-debt';
import { savingsAccountName, savingsGoalName, savingsTargetDate } from './welcome-savings';
import { welcomeSaveReceipt } from './welcome-save';

function budgetPlan(draft: WelcomeCheckpoint, startDate: string): BootstrapPlan {
  return {
    accounts: [{ name: budgetAccountName, currency: 'MXN', openingMinor: '0' }],
    transactions: [],
    budgets: [
      {
        account: budgetAccountName,
        month: startDate.slice(0, 7),
        category: budgetCategory,
        limitMinor: `${draft.limit}00`,
        basisMonths: [],
      },
    ],
  };
}

function savingsPlan(
  draft: WelcomeCheckpoint,
  agent: NonNullable<WelcomeCheckpoint['agent']>,
  targetMinor: string,
): ChangePlan {
  const { accountId, startDate, requestId } = agent;

  return {
    requestId,
    operations: [
      {
        kind: 'add_account',
        accountId,
        account: { name: savingsAccountName, currency: 'MXN', openingMinor: '0', profile: { kind: 'savings' } },
      },
      {
        kind: 'add_goal',
        goal: {
          accountId,
          name: savingsGoalName,
          currency: 'MXN',
          targetMinor,
          startDate,
          targetDate: savingsTargetDate(startDate, draft.horizon),
        },
      },
    ],
  };
}

export function welcomeAgentPrompt(
  draft: WelcomeCheckpoint,
  locale: string,
  targetMinor: string | null,
  debt?: WelcomeDebtAccount | null,
): string {
  const agent = draft.agent;

  if (!agent) {
    return '';
  }

  if (draft.goal === 'spend') {
    const plan = budgetPlan(draft, agent.startDate);
    const [budget] = plan.budgets;
    const month = formatLedgerDate(agent.startDate.slice(0, 7), locale, true);
    const limit = formatLedgerMoney(budget.limitMinor, 'MXN', locale);
    const prompt = $localize`:@@guidedAgentBudgetPrompt:Set up my ${limit}:limit: budget for ${month}:month:. Use nive_bootstrap or nive bootstrap --plan with the plan below and show it for my approval.`;

    return `${prompt}\n\n${JSON.stringify(plan, null, 2)}`;
  }

  if (draft.goal === 'saving' && targetMinor) {
    const target = formatLedgerMoney(targetMinor, 'MXN', locale);
    const date = formatLedgerDate(savingsTargetDate(agent.startDate, draft.horizon), locale);
    const prompt = $localize`:@@guidedAgentSavingsPrompt:Set up my ${target}:target: savings goal by ${date}:date: (${draft.horizon}:months: months). Use nive_apply_plan or nive apply --plan with the plan below and show it for my approval.`;

    return `${prompt}\n\n${JSON.stringify(savingsPlan(draft, agent, targetMinor), null, 2)}`;
  }

  if (draft.goal === 'debt' && debt) {
    const plan: ChangePlan = {
      requestId: agent.requestId,
      operations: [{ kind: 'add_account', accountId: agent.accountId, account: debt }],
    };
    const balance = formatLedgerMoney(debt.openingMinor.slice(1), 'MXN', locale);
    const prompt = $localize`:@@guidedAgentDebtPrompt:Record my debt of ${balance}:balance: using this account plan. Show it for my approval with nive_apply_plan or nive apply --plan. Then ask me for payment plan terms and use nive_propose_debt_plan or nive debt propose. Show me the payoff plan for separate approval.`;

    return `${prompt}\n\n${JSON.stringify(plan, null, 2)}`;
  }

  return '';
}

export function matchesWelcomeAgentPlan(
  ledger: Ledger | null,
  draft: WelcomeCheckpoint,
  targetMinor: string | null,
  debt?: WelcomeDebtAccount | null,
): boolean {
  const agent = draft.agent;

  if (!ledger || !agent) {
    return false;
  }

  if (draft.goal === 'spend') {
    const [expected] = budgetPlan(draft, agent.startDate).budgets;

    return ledger.budgets.some((budget) => {
      const account = ledger.accounts.find(({ id }) => id === budget.accountId);
      const period = budgetLinePeriod(budget);

      return (
        account?.name === expected.account &&
        !account.archived &&
        account.currency === 'MXN' &&
        account.openingMinor === '0' &&
        budget.category === expected.category &&
        budget.limitMinor === expected.limitMinor &&
        period.kind === 'monthly' &&
        period.start === `${agent.startDate.slice(0, 7)}-01`
      );
    });
  }

  if (draft.goal === 'debt') {
    const saved = savedWelcomeDebt(ledger, draft);

    if (saved?.id !== agent.accountId) {
      return false;
    }

    return (
      !debt ||
      (saved.openingMinor === debt.openingMinor &&
        canonicalFinanceInput(saved.profile) === canonicalFinanceInput(debt.profile))
    );
  }

  return matchesSavingsPlan(ledger, draft, agent, targetMinor);
}

function matchesSavingsPlan(
  ledger: Ledger,
  draft: WelcomeCheckpoint,
  agent: NonNullable<WelcomeCheckpoint['agent']>,
  targetMinor: string | null,
): boolean {
  if (!targetMinor && draft.step !== 'achievement') {
    return false;
  }

  const receipt = welcomeSaveReceipt(ledger, agent.requestId);
  const goalRef = receipt?.results.find((reference) => 'goalId' in reference);
  const goal = ledger.goals?.find(({ id }) => id === goalRef?.goalId);
  const account = ledger.accounts.find(
    ({ id, archived, name, openingMinor, profile, currency }) =>
      id === agent.accountId &&
      !archived &&
      name === savingsAccountName &&
      openingMinor === '0' &&
      profile?.kind === 'savings' &&
      currency === 'MXN',
  );

  if (!account || !goal) {
    return false;
  }

  return (
    goal.accountId === account.id &&
    goal.currency === 'MXN' &&
    goal.name === savingsGoalName &&
    goal.startDate === agent.startDate &&
    goal.targetDate === savingsTargetDate(agent.startDate, draft.horizon) &&
    (targetMinor === null || goal.targetMinor === targetMinor)
  );
}
