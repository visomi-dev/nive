import type { HouseholdLedger } from './household-ledger';

export const householdEntryLimit = 400;
export const householdBlockEntryLimit = 5000;
export const householdCapacityNoticeAt = 320;
export const householdCapacityActionNoticeAt = 380;

export type HouseholdEntryKind = 'expense' | 'contribution';
export const householdBlockNoticeAt = 4000;
export const householdBlockActionNoticeAt = 4750;

export type HouseholdCapacity = {
  kind: HouseholdEntryKind | 'combined';
  used: number;
  limit: number;
  remaining: number;
};

export function householdCapacity({
  expenses,
  contributions,
  version,
}: Pick<HouseholdLedger, 'expenses' | 'contributions'> & { version?: number }) {
  if (version === 3) {
    const used = expenses.length + contributions.length;
    const limit = householdBlockEntryLimit;

    return [{ kind: 'combined', used, limit, remaining: Math.max(0, limit - used) }] as const;
  }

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
  if (current.version === 3) {
    if (next.expenses.length + next.contributions.length > householdBlockEntryLimit) {
      throw new HouseholdCapacityError(batch ? 'household_batch_capacity' : 'household_capacity_full', [
        ...householdCapacity(current),
      ]);
    }

    return;
  }

  const expense = entryCapacity('expense', current.expenses.length);
  const contribution = entryCapacity('contribution', current.contributions.length);
  const exceeded = [
    ...(next.expenses.length > expense.limit ? [expense] : []),
    ...(next.contributions.length > contribution.limit ? [contribution] : []),
  ];

  if (exceeded.length) {
    throw new HouseholdCapacityError(batch ? 'household_batch_capacity' : 'household_capacity_full', exceeded);
  }
}
