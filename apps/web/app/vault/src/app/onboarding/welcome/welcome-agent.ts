import { budgetLinePeriod, calendarMonthIndex, isSavingsDestination, type Ledger } from '@nive/finance';

import type { WelcomeGoal } from './welcome-flow';

const prompts: Record<WelcomeGoal, string> = {
  spend: $localize`:@@guidedAgentBuildBudget:Help me make next month’s budget from my statements. Review my spending with me and agree on limits. Use nive_bootstrap for an empty ledger or submit set_budget operations with nive_apply_plan.`,
  debt: $localize`:@@guidedAgentBuildDebt:Help me make a debt payoff plan from my statements. Review my balances, rates and what I can pay. Use nive_apply_plan to add any missing debt accounts. Run nive_propose_debt_plan and submit the proposed plan with nive_apply_plan.`,
  saving: $localize`:@@guidedAgentBuildSavings:Help me make a savings plan from my statements. Review what I can set aside and agree on a target and date. Submit my savings goal and any new savings account with nive_apply_plan.`,
};

export function welcomeAgentPrompt(goal: WelcomeGoal): string {
  const review = $localize`:@@guidedAgentBuildReview:Ask for the statements you need and check any missing details with me. If we need to import movements, send only structured rows to nive_prepare_import. Show me what will change and wait for my approval in this chat before saving.`;

  const household = $localize`:@@guidedAgentHousehold:After I approve my plan, ask whether there are expenses I want to organize with my family. If I say yes, tell me to create my household in the web vault.`;

  return `${prompts[goal]}\n\n${review}\n\n${household}`;
}

export function hasWelcomeAgentPlan(ledger: Ledger | null, goal: WelcomeGoal, today: string): boolean {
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

  const currentMonth = calendarMonthIndex(today);

  return ledger.budgets.some((budget) => {
    const period = budgetLinePeriod(budget);
    const offset = calendarMonthIndex(period.start) - currentMonth;

    return accounts.has(budget.accountId) && period.kind === 'monthly' && (offset === 0 || offset === 1);
  });
}
