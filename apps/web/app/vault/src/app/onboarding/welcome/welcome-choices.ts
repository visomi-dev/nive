import { budgetPeriodKind, type BudgetPeriodKind } from '@nive/finance';
import type { WelcomeArtKind } from '@nive/web-angular/shared/welcome-art/welcome-art';

export type ChoiceStep = 'goal' | 'period' | 'method' | 'budget' | 'savings-date' | 'debt-type' | 'household-question';

type Choice = { value: string; title: string; hint?: string; art?: WelcomeArtKind };

const budgetTitles: Record<BudgetPeriodKind, string> = {
  weekly: $localize`:@@guidedShapeTitleWeekly:How much do you want to spend each week?`,
  biweekly: $localize`:@@guidedShapeTitleBiweekly:How much do you want to spend each half-month?`,
  monthly: $localize`:@@guidedShapeTitle:How much do you want to spend each month?`,
};

const periodTitles: Record<BudgetPeriodKind, string> = {
  weekly: $localize`:@@guidedPeriodWeekly:Every week`,
  biweekly: $localize`:@@guidedPeriodBiweekly:Twice a month`,
  monthly: $localize`:@@guidedPeriodMonthly:Every month`,
};

const budgetHints: Record<BudgetPeriodKind, string> = {
  weekly: $localize`:@@guidedMonthWeekly:Per week`,
  biweekly: $localize`:@@guidedMonthBiweekly:Per half-month`,
  monthly: $localize`:@@guidedMonth:Per month`,
};

const guidedTitles = {
  goal: $localize`:@@guidedGoalTitle:What do you want to tackle first?`,
  method: $localize`:@@guidedMethodTitle:How do you want to start?`,
  'household-question': $localize`:@@guidedHouseholdQuestion:Do you organize expenses with family?`,
  period: $localize`:@@guidedPeriodTitle:How often do you get paid?`,
  'savings-date': $localize`:@@guidedSavingsHorizon:When do you want to reach your goal?`,
  'debt-type': $localize`:@@guidedDebtTitle:What type of debt do you have?`,
};

export function guidedTitle(step: ChoiceStep, period: BudgetPeriodKind): string {
  return step === 'budget' ? budgetTitles[period] : guidedTitles[step];
}

export function guidedChoices(locale: string, period: BudgetPeriodKind): Record<ChoiceStep, Choice[]> {
  const pesos = new Intl.NumberFormat(locale === 'es' ? 'es-MX' : locale);

  return {
    goal: [
      {
        value: 'spend',
        title: $localize`:@@guidedGoalSpend:Make it to payday`,
        hint: $localize`:@@guidedGoalSpendHint:See what’s left to spend`,
        art: 'spend',
      },
      {
        value: 'debt',
        title: $localize`:@@guidedGoalDebt:Get out of debt`,
        hint: $localize`:@@guidedGoalDebtHint:See what to pay off first`,
        art: 'debt',
      },
      {
        value: 'saving',
        title: $localize`:@@guidedGoalSaving:Save for something`,
        hint: $localize`:@@guidedGoalSavingHint:Give your goal a date`,
        art: 'saving',
      },
    ],
    'household-question': [
      { value: 'yes', title: $localize`:@@guidedHouseholdYes:Yes` },
      { value: 'later', title: $localize`:@@guidedHouseholdLater:Not now` },
    ],
    period: budgetPeriodKind.options.map((value) => ({ value, title: periodTitles[value], art: value })),
    method: [
      {
        value: 'web',
        title: $localize`:@@guidedMethodWeb:I’ll build it myself`,
        hint: $localize`:@@guidedMethodWebHint:Enter your amounts here`,
        art: 'web',
      },
      {
        value: 'agent',
        title: $localize`:@@guidedMethodAgent:With my AI assistant`,
        hint: $localize`:@@guidedMethodAgentHint:Your assistant drafts the plan and you approve it`,
        art: 'agent',
      },
      {
        value: 'import',
        title: $localize`:@@guidedMethodImport:Upload my bank statement`,
        hint: $localize`:@@guidedMethodImportHint:A bank statement in CSV or an invoice in XML`,
        art: 'import',
      },
    ],
    budget: (['6000', '12000', '18000'] as const).map((limit) => ({
      value: limit,
      title: `$${pesos.format(Number(limit))} MXN`,
      hint: budgetHints[period],
      art: limit,
    })),
    'savings-date': (['3', '6', '12'] as const).map((months) => ({
      value: months,
      title: $localize`:@@guidedSavingsMonths:${months}:months: months`,
      art: `horizon-${months}`,
    })),
    'debt-type': [
      { value: 'credit_card', title: $localize`:@@guidedDebtCard:Credit card`, art: 'credit-card' },
      { value: 'fixed_loan', title: $localize`:@@guidedDebtLoan:Loan`, art: 'loan' },
    ],
  };
}
