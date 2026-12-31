import { ledgerAccount, type Currency, type HouseholdCopy, type Ledger } from '@nive/finance';

import { householdCapacity, HouseholdCapacityError } from './household-capacity';
import {
  householdAccounts,
  planHouseholdLedger,
  requireWritableHousehold,
  type HouseholdLedger,
} from './household-ledger';

type Scope = Pick<HouseholdCopy, 'tenantId' | 'scopeId'>;
export type HouseholdCopyKind = HouseholdCopy['kind'];

export type HouseholdCopyDestination = ReturnType<typeof householdCopyDestination>;

export function householdCopyDestination(ledger: HouseholdLedger, blocksEnabled = false) {
  return {
    currency: ledger.currency,
    version: ledger.version,
    blocksEnabled,
    capacity: householdCapacity(ledger),
    accountLabels: householdAccounts(ledger),
    accounts: ledger.accounts ?? [],
    entryIds: {
      expense: new Set(ledger.expenses.map(({ id }) => id)),
      contribution: new Set(ledger.contributions.map(({ id }) => id)),
    },
  };
}

export function sameHousehold(left: Scope, right: Scope): boolean {
  return left.tenantId === right.tenantId && left.scopeId === right.scopeId;
}

export function isCopyKind(value: string): value is HouseholdCopyKind {
  return value === 'expense' || value === 'contribution';
}

export function prepareHouseholdCopies(
  ledger: Ledger,
  target: Scope,
  currency: Currency,
  selected: ReadonlyMap<string, HouseholdCopyKind>,
): Ledger {
  let matched = 0;
  const movements = ledger.movements.map((entry) => {
    const kind = selected.get(entry.id);

    if (!kind) {
      return entry;
    }

    matched++;
    const { movement, householdLink, pendingHouseholdCopy } = entry;

    if (
      householdLink ||
      entry.voided ||
      movement.kind !== 'expense' ||
      (kind === 'contribution' && movement.items?.length)
    ) {
      throw new Error('household_copy_unavailable');
    }

    if (ledgerAccount(ledger, movement.accountId).currency !== currency) {
      throw new Error('household_copy_currency');
    }

    if (pendingHouseholdCopy) {
      if (!sameHousehold(pendingHouseholdCopy, target) || pendingHouseholdCopy.kind !== kind) {
        throw new Error('household_copy_pending');
      }

      return entry;
    }

    const { tenantId, scopeId } = target;

    return { ...entry, pendingHouseholdCopy: { tenantId, scopeId, entryId: crypto.randomUUID(), kind } };
  });

  if (matched !== selected.size) {
    throw new Error('household_copy_unavailable');
  }

  return replaceMovements(ledger, movements);
}

export function householdCopyEntries(
  ledger: Ledger,
  selected: ReadonlyMap<string, HouseholdCopyKind>,
  approvedAccounts?: ReadonlyMap<string, string>,
  receivingAccounts?: ReadonlyMap<string, string>,
) {
  return ledger.movements.flatMap(({ id, movement, pendingHouseholdCopy }) =>
    selected.has(id) && pendingHouseholdCopy
      ? [
          {
            id,
            movement,
            copy: pendingHouseholdCopy,
            account: approvedAccounts?.get(id),
            ...(receivingAccounts?.has(id) && { accountId: receivingAccounts.get(id) }),
          },
        ]
      : [],
  );
}

export function checkHouseholdCopyCapacity(
  destination: HouseholdCopyDestination,
  entries: ReturnType<typeof householdCopyEntries>,
): void {
  requireWritableHousehold(destination, destination.blocksEnabled);

  const exceeded = destination.capacity.filter(({ kind, remaining }) => {
    const added = new Set(
      entries
        .filter(
          ({ copy }) =>
            (kind === 'combined' || copy.kind === kind) && !destination.entryIds[copy.kind].has(copy.entryId),
        )
        .map(({ copy }) => copy.entryId),
    );

    return added.size > remaining;
  });

  if (exceeded.length) {
    throw new HouseholdCapacityError('household_capacity_full', exceeded);
  }
}

export function releaseHouseholdCopyReservations(ledger: Ledger, reserved: ReadonlyMap<string, string>): Ledger {
  const movements = ledger.movements.map((entry) => {
    if (!entry.pendingHouseholdCopy || reserved.get(entry.id) !== entry.pendingHouseholdCopy.entryId) {
      return entry;
    }

    const { pendingHouseholdCopy: _pending, ...movement } = entry;

    return movement;
  });

  return replaceMovements(ledger, movements);
}

export function copyHouseholdEntries(
  ledger: HouseholdLedger,
  memberId: string,
  entries: ReturnType<typeof householdCopyEntries>,
  description: string,
  blocksEnabled = false,
): HouseholdLedger {
  requireWritableHousehold(ledger, blocksEnabled);

  return planHouseholdLedger(ledger, false, (apply, lookup) => {
    for (const { movement, copy, account, accountId } of entries) {
      const expense = copy.kind === 'expense';
      const existingExpense = lookup.expense(copy.entryId);
      const existingContribution = lookup.contribution(copy.entryId);
      const conflictingKind = expense ? existingContribution : existingExpense;

      if (conflictingKind || lookup.transfer(copy.entryId)) {
        throw new Error('household_copy_kind');
      }

      if (existingExpense || existingContribution) {
        continue;
      }

      const common = { id: copy.entryId, date: movement.date, amountMinor: movement.amountMinor };

      if (expense) {
        apply({
          kind: 'add-expense',
          value: {
            ...common,
            payerId: memberId,
            description: movement.note || description,
            ...(account && { account }),
            ...(movement.kind === 'expense' &&
              movement.items && {
                items: movement.items.map(({ category: _category, ...item }) => item),
              }),
          },
        });
      } else {
        apply({
          kind: 'add-contribution',
          value: { ...common, memberId, note: movement.note || undefined, ...(accountId && { accountId }) },
        });
      }
    }
  });
}

export function linkHouseholdCopies(ledger: Ledger, entries: ReturnType<typeof householdCopyEntries>): Ledger {
  const copies = new Map(entries.map(({ id, copy }) => [id, copy]));

  const movements = ledger.movements.map((entry) => {
    const copy = copies.get(entry.id);

    if (!copy) {
      return entry;
    }

    if (entry.householdLink && 'entryId' in entry.householdLink && entry.householdLink.entryId === copy.entryId) {
      return entry;
    }

    if (entry.householdLink || entry.pendingHouseholdCopy?.entryId !== copy.entryId) {
      throw new Error('household_copy_pending');
    }

    const { pendingHouseholdCopy: _pending, ...movement } = entry;

    return { ...movement, householdLink: copy };
  });

  return replaceMovements(ledger, movements);
}

function replaceMovements(ledger: Ledger, movements: Ledger['movements']): Ledger {
  return movements.every((entry, index) => entry === ledger.movements[index]) ? ledger : { ...ledger, movements };
}
