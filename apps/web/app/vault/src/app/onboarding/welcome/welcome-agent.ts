import {
  budgetLinePeriod,
  budgetPeriodContaining,
  isSavingsDestination,
  nextBudgetPeriod,
  type BudgetPeriodKind,
  type Ledger,
} from '@nive/finance';

import type { WelcomeGoal } from './welcome-flow';

const prompts: Record<Exclude<WelcomeGoal, 'spend'>, string> = {
  debt: $localize`:@@guidedAgentBuildDebt:Help me make a debt payoff plan from my statements. Review my balances, rates and what I can pay. Use nive_apply_plan to add any missing debt accounts. Run nive_propose_debt_plan and submit the proposed plan with nive_apply_plan.`,
  saving: $localize`:@@guidedAgentBuildSavings:Help me make a savings plan from my statements. Review what I can set aside and agree on a target and date. Submit my savings goal and any new savings account with nive_apply_plan.`,
};

export function welcomeAgentPrompt(goal: WelcomeGoal, kind: BudgetPeriodKind = 'monthly'): string {
  const period = {
    weekly: $localize`:@@guidedAgentPeriodWeekly:weekly (Monday through Sunday)`,
    biweekly: $localize`:@@guidedAgentPeriodBiweekly:twice a month (the first through the fifteenth, then the sixteenth through the end of the month)`,
    monthly: $localize`:@@guidedAgentPeriodMonthly:monthly`,
  }[kind];
  const plan =
    goal === 'spend'
      ? $localize`:@@guidedAgentBuildBudget:Help me make a budget from my statements. My budget runs ${period}:period:. Review my spending and agree on limits for the current or next budget window. Use nive_bootstrap for an empty ledger or submit set_budget operations with nive_apply_plan. Set periodKind to ${kind}:kind: and use the matching periodStart date.`
      : prompts[goal];
  const review = $localize`:@@guidedAgentBuildReview:Ask for the files you need. Use nive_preview_file for CSV or XLSX and nive_import_file for CSV, XLSX or invoice XML from a local path. If the file tools aren’t available, read my bank statements and send the rows to nive_prepare_import. Use nive_prepare_import for other bank statement formats too. Show me what will change and wait for my approval before saving.`;

  const household = $localize`:@@guidedAgentHousehold:After I approve my plan, ask whether there are expenses I want to organize with my family. If I say yes, tell me to set up a Household in Nive on the web.`;

  return `${plan}\n\n${review}\n\n${household}`;
}

export function hasWelcomeAgentPlan(
  ledger: Ledger | null,
  goal: WelcomeGoal,
  today: string,
  kind: BudgetPeriodKind = 'monthly',
): boolean {
  if (!ledger) {
    return false;
  }

  if (goal === 'debt') {
    const plans = ledger.debtPlans ?? [];
    const currentMonth = today.slice(0, 7);

    return plans.some(
      (plan) =>
        'debts' in plan &&
        plans.every(
          (later) =>
            later.currency !== plan.currency || later.startMonth <= plan.startMonth || later.startMonth > currentMonth,
        ),
    );
  }

  const accounts = new Map(ledger.accounts.filter(({ archived }) => !archived).map((account) => [account.id, account]));

  if (goal === 'saving') {
    return ledger.goals?.some(({ accountId }) => isSavingsDestination(accounts.get(accountId)?.profile)) ?? false;
  }

  const current = budgetPeriodContaining(kind, today);
  const next = nextBudgetPeriod(current);

  return ledger.budgets.some((budget) => {
    const period = budgetLinePeriod(budget);

    return accounts.has(budget.accountId) && period.kind === kind && [current.start, next.start].includes(period.start);
  });
}
