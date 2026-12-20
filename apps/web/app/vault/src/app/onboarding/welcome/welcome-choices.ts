import type { WelcomeArtKind } from './welcome-art/welcome-art';

export type ChoiceStep = 'goal' | 'method' | 'budget' | 'savings-date' | 'debt-type' | 'household-question';

type Choice = { value: string; title: string; hint?: string; art?: WelcomeArtKind };

export const guidedTitles = {
  goal: $localize`:@@guidedGoalTitle:What do you want to achieve?`,
  method: $localize`:@@guidedMethodTitle:How do you want to start?`,
  'household-question': $localize`:@@guidedHouseholdQuestion:Do you organize expenses with family?`,
  budget: $localize`:@@guidedShapeTitle:What’s your budget?`,
  'savings-date': $localize`:@@guidedSavingsHorizon:When do you want to reach your goal?`,
  'debt-type': $localize`:@@guidedDebtTitle:What type of debt do you have?`,
};

export function guidedChoices(locale: string): Record<ChoiceStep, Choice[]> {
  const pesos = new Intl.NumberFormat(locale === 'es' ? 'es-MX' : locale);

  return {
    goal: [
      {
        value: 'spend',
        title: $localize`:@@guidedGoalSpend:Control spending`,
        hint: $localize`:@@guidedGoalSpendHint:Make a monthly budget`,
        art: 'spend',
      },
      {
        value: 'debt',
        title: $localize`:@@guidedGoalDebt:Pay off debt`,
        hint: $localize`:@@guidedGoalDebtHint:Make a payment plan`,
        art: 'debt',
      },
      {
        value: 'saving',
        title: $localize`:@@guidedGoalSaving:Save money`,
        hint: $localize`:@@guidedGoalSavingHint:Give your goal a date`,
        art: 'saving',
      },
    ],
    'household-question': [
      { value: 'yes', title: $localize`:@@guidedHouseholdYes:Yes` },
      { value: 'later', title: $localize`:@@guidedHouseholdLater:Not now` },
    ],
    method: [
      {
        value: 'web',
        title: $localize`:@@guidedMethodWeb:Set up on the web`,
        hint: $localize`:@@guidedMethodWebHint:Set up here`,
        art: 'web',
      },
      {
        value: 'agent',
        title: $localize`:@@guidedMethodAgent:Use my AI assistant`,
        hint: $localize`:@@guidedMethodAgentHint:Approve the plan`,
        art: 'agent',
      },
      {
        value: 'import',
        title: $localize`:@@guidedMethodImport:Import a file`,
        hint: $localize`:@@guidedMethodImportHint:Bring transactions from CSV or CFDI`,
        art: 'import',
      },
    ],
    budget: (['6000', '12000', '18000'] as const).map((limit) => ({
      value: limit,
      title: `$${pesos.format(Number(limit))} MXN`,
      hint: $localize`:@@guidedMonth:Per month`,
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
