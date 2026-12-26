import type { HouseholdLedger } from './household-ledger';

export const householdEntryLimit = 400;
export const householdCapacityNoticeAt = 320;
export const householdCapacityActionNoticeAt = 380;

export type HouseholdEntryKind = 'expense' | 'contribution';
export type HouseholdCapacity = {
  kind: HouseholdEntryKind;
  used: number;
  limit: number;
  remaining: number;
};

export function householdCapacity({ expenses, contributions }: Pick<HouseholdLedger, 'expenses' | 'contributions'>) {
  return [entryCapacity('expense', expenses.length), entryCapacity('contribution', contributions.length)] as const;
}

function entryCapacity(kind: HouseholdEntryKind, used: number): HouseholdCapacity {
  return { kind, used, limit: householdEntryLimit, remaining: Math.max(0, householdEntryLimit - used) };
}

export class HouseholdCapacityError extends Error {
  constructor(
    readonly code: 'household_capacity_full' | 'household_batch_capacity',
    readonly capacity: HouseholdCapacity[],
  ) {
    super(code);
  }
}

export function checkHouseholdCapacity(current: HouseholdLedger, next: HouseholdLedger, batch: boolean): void {
  const [expense, contribution] = householdCapacity(current);
  const exceeded = [
    ...(next.expenses.length > expense.limit ? [expense] : []),
    ...(next.contributions.length > contribution.limit ? [contribution] : []),
  ];

  if (exceeded.length) {
    throw new HouseholdCapacityError(batch ? 'household_batch_capacity' : 'household_capacity_full', exceeded);
  }
}
