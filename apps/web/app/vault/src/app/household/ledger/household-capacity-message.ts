import { householdBlockActionNoticeAt, type HouseholdCapacity } from '@nive/household';

export function householdCapacityFull(
  { kind, limit }: Pick<HouseholdCapacity, 'kind' | 'limit'>,
  locale = 'en-US',
): string {
  if (kind === 'combined') {
    const count = limit.toLocaleString(locale === 'es' ? 'es-MX' : locale);

    return $localize`:@@householdCombinedCapacityFull:You’ve reached the limit of ${count}:limit: entries.`;
  }

  return kind === 'expense'
    ? $localize`:@@householdExpenseCapacityFull:You’ve reached the limit of ${limit}:limit: expenses. Keep a separate list of new expenses for now.`
    : $localize`:@@householdContributionCapacityFull:You’ve reached the limit of ${limit}:limit: contributions. Keep a separate list of new contributions for now.`;
}

export function householdCombinedCapacityNotice(entry: HouseholdCapacity, locale: string): string {
  const { used, limit, remaining } = entry;

  if (!remaining) {
    return householdCapacityFull(entry, locale);
  }

  const count = (value: number) => value.toLocaleString(locale === 'es' ? 'es-MX' : locale);

  return used >= householdBlockActionNoticeAt
    ? $localize`:@@householdCombinedCapacityNear:You have ${count(remaining)}:remaining: of ${count(limit)}:limit: entry slots left. Voided entries count.`
    : $localize`:@@householdCombinedCapacityNotice:You’ve used ${count(used)}:used: of ${count(limit)}:limit: entries. Voided ones count.`;
}

export function householdStorageLimitMessage(): string {
  return $localize`:@@householdStorageLimit:This change would exceed your Household storage limit.`;
}
