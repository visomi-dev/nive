import type { HouseholdCapacity } from '@nive/household';

export function householdCapacityFull({ kind, limit }: Pick<HouseholdCapacity, 'kind' | 'limit'>): string {
  return kind === 'expense'
    ? $localize`:@@householdExpenseCapacityFull:You’ve reached the limit of ${limit}:limit: expenses. Keep a separate list of new expenses for now.`
    : $localize`:@@householdContributionCapacityFull:You’ve reached the limit of ${limit}:limit: contributions. Keep a separate list of new contributions for now.`;
}
