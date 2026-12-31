import type { HouseholdLedger } from './household-ledger';

export const householdEntryLimit = 400;
// Wide block-format imports must leave room for encrypted sync history and later writes.
export const householdBlockEntryLimit = 15_000;
export const householdCapacityNoticeAt = 320;
export const householdCapacityActionNoticeAt = 380;

export type HouseholdEntryKind = 'expense' | 'contribution';
export const householdBlockNoticeAt = householdBlockEntryLimit * 0.8;
export const householdBlockActionNoticeAt = householdBlockEntryLimit * 0.95;

export type HouseholdCapacity = {
  kind: HouseholdEntryKind | 'combined';
  used: number;
  limit: number;
  remaining: number;
};

export function householdCapacity({
  expenses,
  contributions,
  transfers = [],
  version,
}: Pick<HouseholdLedger, 'expenses' | 'contributions' | 'transfers'> & { version?: number }) {
  if (version === 3) {
    const used = expenses.length + contributions.length + transfers.length;
    const limit = householdBlockEntryLimit;

    return [{ kind: 'combined', used, limit, remaining: Math.max(0, limit - used) }] as const;
  }

  return [
    entryCapacity('expense', expenses.length),
    entryCapacity('contribution', contributions.length + transfers.length),
  ] as const;
}

export function householdCapacityNotices(
  ledger: Pick<HouseholdLedger, 'version' | 'expenses' | 'contributions' | 'transfers'>,
) {
  const threshold = ledger.version === 3 ? householdBlockNoticeAt : householdCapacityNoticeAt;
  const capacity = householdCapacity(ledger).filter(({ used }) => used >= threshold);

  return capacity.length ? { capacity } : {};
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
    if (next.expenses.length + next.contributions.length + (next.transfers?.length ?? 0) > householdBlockEntryLimit) {
      throw new HouseholdCapacityError(batch ? 'household_batch_capacity' : 'household_capacity_full', [
        ...householdCapacity(current),
      ]);
    }

    return;
  }

  const expense = entryCapacity('expense', current.expenses.length);
  const contribution = entryCapacity('contribution', current.contributions.length + (current.transfers?.length ?? 0));
  const exceeded = [
    ...(next.expenses.length > expense.limit ? [expense] : []),
    ...(next.contributions.length + (next.transfers?.length ?? 0) > contribution.limit ? [contribution] : []),
  ];

  if (exceeded.length) {
    throw new HouseholdCapacityError(batch ? 'household_batch_capacity' : 'household_capacity_full', exceeded);
  }
}
