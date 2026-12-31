import type { BudgetPeriodKind, Ledger } from '@nive/finance';

import { activeBudgetPeriods, hasDebtPlan, hasSavingsGoal } from '../../finance/personal/personal-summary';

import type { WelcomeGoal } from './welcome-flow';

export const welcomeAgentActions = {
  spend: {
    missing: $localize`:@@guidedAgentMissingBudget:You still need a budget.`,
    label: $localize`:@@guidedAgentMakeBudget:Set your plan`,
    path: '/personal/budget',
  },
  debt: {
    missing: $localize`:@@guidedAgentMissingDebt:You still need a debt payoff plan.`,
    label: $localize`:@@guidedAgentMakeDebt:Make your debt plan`,
    path: '/personal/debts',
  },
  saving: {
    missing: $localize`:@@guidedAgentMissingSavings:You still need a savings goal.`,
    label: $localize`:@@guidedAgentMakeSavings:Set a savings goal`,
    path: '/personal/goals',
  },
} satisfies Record<WelcomeGoal, { missing: string; label: string; path: string }>;

export function welcomeAgentMissing(ledger: Ledger | null, goal: WelcomeGoal): string {
  return goal === 'spend' && ledger && activeBudgetPeriods(ledger).length
    ? $localize`:@@guidedAgentPastBudget:Your last budget has ended. You still need the next one.`
    : welcomeAgentActions[goal].missing;
}

export function welcomeAgentCheckMessage(ledger: Ledger, goal: WelcomeGoal, locale: string): string {
  const count = ledger.movements.filter(({ voided }) => !voided).length;

  if (count === 0 && !ledger.accounts.length) {
    return $localize`:@@guidedAgentNothingArrived:Nothing has arrived from your assistant yet.`;
  }

  let received = $localize`:@@guidedAgentAccountsArrived:Your accounts are here.`;

  if (count === 1) {
    received = $localize`:@@guidedAgentMovementArrived:One movement is here.`;
  } else if (count > 1) {
    const formatted = new Intl.NumberFormat(locale).format(count);

    received = $localize`:@@guidedAgentMovementsArrived:${formatted}:count: movements are here.`;
  }

  return `${received} ${welcomeAgentMissing(ledger, goal)}`;
}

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

export function hasWelcomeAgentPlan(ledger: Ledger | null, goal: WelcomeGoal, today: string): boolean {
  if (!ledger) {
    return false;
  }

  return (
    activeBudgetPeriods(ledger).some(({ end }) => end >= today) ||
    (goal === 'debt' && hasDebtPlan(ledger, today, true)) ||
    (goal === 'saving' && hasSavingsGoal(ledger))
  );
}
