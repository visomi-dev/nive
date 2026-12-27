import type { HouseholdCapacity, HouseholdCapacityError } from '@nive/household';

export function householdCapacityMessage(
  { kind, used, limit, remaining }: HouseholdCapacity,
  { batch = false, locale = Intl.DateTimeFormat().resolvedOptions().locale } = {},
): string {
  if (kind === 'combined') {
    return combinedCapacityMessage({ used, limit, remaining }, batch, locale);
  }

  if (/^es(?:-|$)/i.test(locale)) {
    if (batch) {
      return `Este plan supera el límite del Hogar. Guarda hasta ${remaining} de este tipo y anota el resto en una lista aparte.`;
    }

    if (remaining === 0) {
      return kind === 'expense'
        ? `Llegaste al límite de ${limit} gastos. Por ahora, anota los gastos nuevos en una lista aparte.`
        : `Llegaste al límite de ${limit} aportaciones. Por ahora, anota las aportaciones nuevas en una lista aparte.`;
    }

    return kind === 'expense'
      ? `Has registrado ${used} de ${limit} gastos. Los gastos anulados también cuentan.`
      : `Has registrado ${used} de ${limit} aportaciones. Las aportaciones anuladas también cuentan.`;
  }

  if (batch) {
    return `This plan exceeds the Household limit. Save up to ${remaining} of this type and keep a separate list for the rest.`;
  }

  if (remaining === 0) {
    return kind === 'expense'
      ? `You’ve reached the limit of ${limit} expenses. Keep a separate list of new expenses for now.`
      : `You’ve reached the limit of ${limit} contributions. Keep a separate list of new contributions for now.`;
  }

  return kind === 'expense'
    ? `You’ve used ${used} of ${limit} expense slots. Voided expenses still count.`
    : `You’ve used ${used} of ${limit} contribution slots. Voided contributions still count.`;
}

function combinedCapacityMessage(
  { used, limit, remaining }: Omit<HouseholdCapacity, 'kind'>,
  batch: boolean,
  locale: string,
) {
  if (/^es(?:-|$)/i.test(locale)) {
    return remaining && !batch
      ? `Has registrado ${used} de ${limit} gastos y aportaciones. Los anulados también cuentan.`
      : `Llegaste al límite de ${limit} gastos y aportaciones.`;
  }

  return remaining && !batch
    ? `You’ve used ${used} of ${limit} entries. Voided ones count.`
    : `You’ve reached the limit of ${limit} entries.`;
}

export function householdCapacityErrorMessage(
  { code, capacity }: HouseholdCapacityError,
  locale = Intl.DateTimeFormat().resolvedOptions().locale,
): string {
  const batch = code === 'household_batch_capacity';
  const labels = /^es(?:-|$)/i.test(locale)
    ? { expense: 'Gastos', contribution: 'Aportaciones' }
    : { expense: 'Expenses', contribution: 'Contributions' };

  return capacity
    .map((entry) => {
      const message = householdCapacityMessage(entry, { batch, locale });

      return batch && entry.kind !== 'combined' ? `${labels[entry.kind]}\n${message}` : message;
    })
    .join('\n');
}
