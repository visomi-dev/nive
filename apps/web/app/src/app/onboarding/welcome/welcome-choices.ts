import type { WelcomeArtKind } from './welcome-art/welcome-art';

export type ChoiceStep = 'goal' | 'method' | 'shape' | 'horizon' | 'debtType' | 'secure';

type Choice = { value: string; title: string; hint?: string; art: WelcomeArtKind };

export const guidedTitles = {
  goal: $localize`:@@guidedGoalTitle:What do you want to achieve?`,
  method: $localize`:@@guidedMethodTitle:How do you want to start?`,
  shape: $localize`:@@guidedShapeTitle:What’s your budget?`,
  horizon: $localize`:@@guidedSavingsHorizon:When do you want to reach your goal?`,
  debtType: $localize`:@@guidedDebtTitle:What type of debt do you have?`,
  secure: $localize`:@@guidedSecureTitle:How do you want to protect your information?`,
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
    method: [
      {
        value: 'web',
        title: $localize`:@@guidedMethodWeb:On the web`,
        hint: $localize`:@@guidedMethodWebHint:Set up here`,
        art: 'web',
      },
      {
        value: 'agent',
        title: $localize`:@@guidedMethodAgent:With my agent`,
        hint: $localize`:@@guidedMethodAgentHint:Review its proposal`,
        art: 'agent',
      },
      {
        value: 'import',
        title: $localize`:@@guidedMethodImport:Import a file`,
        hint: $localize`:@@guidedMethodImportHint:Bring transactions from CSV or CFDI`,
        art: 'import',
      },
    ],
    shape: (['6000', '12000', '18000'] as const).map((limit) => ({
      value: limit,
      title: `$${pesos.format(Number(limit))} MXN`,
      hint: $localize`:@@guidedMonth:Per month`,
      art: limit,
    })),
    horizon: (['3', '6', '12'] as const).map((months) => ({
      value: months,
      title: $localize`:@@guidedSavingsMonths:${months}:months: months`,
      art: `horizon-${months}`,
    })),
    debtType: [
      { value: 'credit_card', title: $localize`:@@guidedDebtCard:Credit card`, art: 'credit-card' },
      { value: 'fixed_loan', title: $localize`:@@guidedDebtLoan:Loan`, art: 'loan' },
    ],
    secure: [
      {
        value: 'passkey',
        title: $localize`:@@authMethodPasskey:Passkey`,
        hint: $localize`:@@guidedPasskeyHint:Use your device`,
        art: 'passkey',
      },
      { value: 'pin', title: $localize`:@@guidedPin:PIN`, hint: $localize`:@@guidedPinHint:6 digits`, art: 'pin' },
    ],
  };
}
