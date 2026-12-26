import type { HouseholdCapacity } from '@nive/household';

export function householdCapacityFull({ kind, limit }: Pick<HouseholdCapacity, 'kind' | 'limit'>): string {
  if (kind === 'combined') {
    return $localize`:@@householdCombinedCapacityFull:You’ve reached the limit of ${limit}:limit: entries.`;
  }

  return kind === 'expense'
    ? $localize`:@@householdExpenseCapacityFull:You’ve reached the limit of ${limit}:limit: expenses. Keep a separate list of new expenses for now.`
    : $localize`:@@householdContributionCapacityFull:You’ve reached the limit of ${limit}:limit: contributions. Keep a separate list of new contributions for now.`;
}

export function householdStorageLimitMessage(): string {
  return $localize`:@@householdStorageLimit:This change would exceed your Household storage limit.`;
}
