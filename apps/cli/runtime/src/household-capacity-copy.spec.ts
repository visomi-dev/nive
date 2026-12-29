import { expect, it } from 'vitest';

import { householdCapacityMessage } from './household-capacity-copy';

it.each([
  {
    used: 12_000,
    en: 'You’ve used 12,000 of 15,000 entries.',
    es: 'Has registrado 12,000 de 15,000 gastos y aportaciones.',
  },
  {
    used: 14_250,
    en: 'You have 750 of 15,000 entry slots left.',
    es: 'Te quedan 750 de 15,000 espacios para gastos y aportaciones.',
  },
  {
    used: 15_000,
    en: 'You’ve reached the limit of 15,000 entries.',
    es: 'Llegaste al límite de 15,000 gastos y aportaciones.',
  },
])('formats the Household capacity notice at $used for the CLI and agent', ({ used, en, es }) => {
  const capacity = { kind: 'combined', limit: 15_000, used, remaining: 15_000 - used } as const;

  expect(householdCapacityMessage(capacity, { locale: 'en-US' })).toContain(en);
  expect(householdCapacityMessage(capacity, { locale: 'es-MX' })).toContain(es);
});
