import {
  canonicalFinanceInput,
  distinctLedgerLabel,
  entryWithoutRevision,
  editMovement,
  postMovement,
  reviewableEntryOverwrite,
  voidMovement,
  type Currency,
  type Ledger,
} from '@nive/finance';
import { changeHouseholdLedger, mergeHouseholdParticipants, type HouseholdLedger } from '@nive/household';

import { replayKeptBalanceImport, type KeptBalanceImport } from './kept-balance-import';

export type LedgerValue = Ledger | HouseholdLedger;
type Movement = Ledger['movements'][number];
type Expense = HouseholdLedger['expenses'][number];
type Contribution = HouseholdLedger['contributions'][number];
type Transfer = NonNullable<HouseholdLedger['transfers']>[number];
type Row = Movement | Expense | Contribution | Transfer;
type Entry = { id: string; voided?: boolean };
type Delta<T extends Entry> = { id: string; before?: T; after?: T };

type EntryChange =
  | { type: 'movement'; delta: Delta<Movement> }
  | { type: 'expense'; delta: Delta<Expense> }
  | { type: 'contribution'; delta: Delta<Contribution> }
  | { type: 'transfer'; delta: Delta<Transfer> };

export type ReviewValue = {
  kind: 'income' | 'expense' | 'transfer' | 'contribution';
  currency?: Currency;
  amount: string;
  label?: string | null;
  account?: string;
  destination?: string;
  member?: string;
  date: string;
  category?: string | null;
  voided?: boolean;
};

export type ReviewRow = {
  kind: 'add' | 'edit' | 'remove';
  before?: ReviewValue;
  proposed?: ReviewValue;
  current?: ReviewValue;
  issue?: 'changed' | 'unavailable' | 'present';
  overwriteBlocked?: 'missing' | 'reference' | 'details';
};

const equal = (left: unknown, right: unknown) =>
  canonicalFinanceInput(left ?? null) === canonicalFinanceInput(right ?? null);

export function ledgerEntryDifferences<T extends Entry>(
  before: readonly T[],
  after: readonly T[],
  same: (left: T, right: T) => boolean = equal,
): Delta<T>[] {
  const previous = new Map(before.map((row) => [row.id, row]));
  const changes: Delta<T>[] = [];

  for (const row of after) {
    const base = previous.get(row.id);

    previous.delete(row.id);

    if (!base || !same(base, row)) {
      changes.push({ id: row.id, before: base, after: row });
    }
  }

  return [...changes, ...Array.from(previous.values(), (row) => ({ id: row.id, before: row }))];
}

export function isPersonal(value: LedgerValue): value is Ledger {
  return 'movements' in value;
}

export function hasNewImportReceipt(base: LedgerValue, proposal: LedgerValue): boolean {
  return isPersonal(base) && isPersonal(proposal) && base.imports.length < proposal.imports.length;
}

function differences(base: LedgerValue, proposal: LedgerValue): EntryChange[] {
  if (isPersonal(base)) {
    return isPersonal(proposal)
      ? ledgerEntryDifferences(base.movements, proposal.movements).map((delta) => ({ type: 'movement', delta }))
      : [];
  }

  return isPersonal(proposal)
    ? []
    : [
        ...ledgerEntryDifferences(base.expenses, proposal.expenses).map((delta) => ({
          type: 'expense' as const,
          delta,
        })),
        ...ledgerEntryDifferences(base.contributions, proposal.contributions).map((delta) => ({
          type: 'contribution' as const,
          delta,
        })),
        ...ledgerEntryDifferences(base.transfers ?? [], proposal.transfers ?? []).map((delta) => ({
          type: 'transfer' as const,
          delta,
        })),
      ];
}

function reviewValue(entry: Row | undefined, ledger: LedgerValue): ReviewValue | undefined {
  if (!entry) {
    return undefined;
  }

  if ('movement' in entry) {
    return isPersonal(ledger) ? personalReviewValue(entry, ledger) : undefined;
  }

  return isPersonal(ledger) ? undefined : householdReviewValue(entry, ledger);
}

function personalReviewValue({ movement, category, voided }: Movement, ledger: Ledger): ReviewValue {
  const account = ledger.accounts.find(({ id }) => id === movement.accountId);
  const destination = movement.kind === 'transfer' && ledger.accounts.find(({ id }) => id === movement.destinationId);

  return {
    kind: movement.kind,
    currency: account?.currency,
    account: account && distinctLedgerLabel(ledger.accounts, account),
    amount: movement.amountMinor,
    label: movement.note,
    date: movement.date,
    category,
    voided,
    ...(destination && { destination: distinctLedgerLabel(ledger.accounts, destination) }),
  };
}

function householdReviewValue(entry: Expense | Contribution | Transfer, ledger: HouseholdLedger): ReviewValue {
  if ('fromAccountId' in entry) {
    return {
      kind: 'transfer',
      currency: ledger.currency,
      amount: entry.amountMinor,
      date: entry.date,
      label: entry.note,
      voided: entry.voided,
      account: referenceLabel(ledger.accounts, entry.fromAccountId),
      destination: referenceLabel(ledger.accounts, entry.toAccountId),
    };
  }

  const expense = 'payerId' in entry;
  const member = referenceLabel(ledger.members, expense ? entry.payerId : entry.memberId);
  const account = referenceLabel(ledger.accounts, entry.accountId);

  return {
    kind: expense ? 'expense' : 'contribution',
    amount: entry.amountMinor,
    currency: ledger.currency,
    label: expense ? entry.description : entry.note,
    date: entry.date,
    member,
    account: account ?? (expense && entry.account ? entry.account : undefined),
    voided: entry.voided,
    category: expense ? entry.group : undefined,
  };
}

function referenceLabel(entries: readonly { id: string; name: string }[] = [], id?: string) {
  const entry = entries.find((value) => value.id === id);

  return entry && distinctLedgerLabel(entries, entry);
}

function entryKind({ before, after }: Delta<Row>): ReviewRow['kind'] {
  if (!after || after.voided) {
    return 'remove';
  }

  return before ? 'edit' : 'add';
}

function currentEntry(ledger: LedgerValue, { type, delta }: EntryChange): Row | undefined {
  if (isPersonal(ledger)) {
    return ledger.movements.find(({ id }) => id === delta.id);
  }

  if (type === 'transfer') {
    return ledger.transfers?.find(({ id }) => id === delta.id);
  }

  const rows = type === 'expense' ? ledger.expenses : ledger.contributions;

  return rows.find(({ id }) => id === delta.id);
}

function editPersonal(ledger: Ledger, before: Movement, after: Movement): Ledger {
  const { movement, category } = after;
  const { movement: original } = before;

  if (movement.kind !== original.kind) {
    throw new Error('Unsupported entry');
  }

  // The review lists these fields. Other changes, including line items and links, require the original editor.
  const fields = {
    ...(movement.accountId !== original.accountId && { accountId: movement.accountId }),
    ...(movement.amountMinor !== original.amountMinor && { amountMinor: movement.amountMinor }),
    ...(movement.date !== original.date && { date: movement.date }),
    ...(movement.note !== original.note && { note: movement.note }),
    ...(category !== before.category && { category: category ?? null }),
    ...(movement.kind === 'transfer' &&
      original.kind === 'transfer' &&
      movement.destinationId !== original.destinationId && { destinationId: movement.destinationId }),
  };

  return editMovement(ledger, after.id, fields);
}

function applyPersonal(ledger: Ledger, { id, before, after }: Delta<Movement>): Ledger {
  if (!after || after.voided) {
    return voidMovement(ledger, id);
  }

  const movement = after.movement;

  if (movement.kind === 'expense') {
    const linkedAdd = !before && movement.merchantId;

    if (movement.items?.length || linkedAdd) {
      throw new Error('Unsupported entry');
    }
  }

  return before ? editPersonal(ledger, before, after) : postMovement(ledger, id, after.movement, after.category);
}

function applyExpense(ledger: HouseholdLedger, { before, after, id }: Delta<Expense>) {
  if (!after || after.voided) {
    return changeHouseholdLedger(ledger, { kind: 'void-expense', id });
  }

  if (after.recurringId || after.items?.length || after.merchantId !== before?.merchantId) {
    throw new Error('Unsupported entry');
  }

  if (!before) {
    return changeHouseholdLedger(ledger, { kind: 'add-expense', value: after });
  }

  return changeHouseholdLedger(ledger, {
    kind: 'edit-expense',
    value: {
      ...after,
      ...(before.accountId && !after.accountId && { accountId: null }),
      ...(before.account && !after.account && { account: null }),
      ...(before.group && !after.group && { group: null }),
    },
  });
}

function applyHousehold(ledger: HouseholdLedger, change: Exclude<EntryChange, { type: 'movement' }>) {
  if (change.type === 'expense') {
    return applyExpense(ledger, change.delta);
  }

  if (change.type === 'transfer') {
    const { before, after, id } = change.delta;

    if (!after || after.voided) {
      return changeHouseholdLedger(ledger, { kind: 'void-transfer', id });
    }

    return changeHouseholdLedger(ledger, { kind: before ? 'edit-transfer' : 'add-transfer', value: after });
  }

  const { before, after, id } = change.delta;

  if (!after || after.voided) {
    return changeHouseholdLedger(ledger, { kind: 'void-contribution', id });
  }

  return before
    ? changeHouseholdLedger(ledger, {
        kind: 'edit-contribution',
        value: {
          ...after,
          ...(before.accountId && !after.accountId && { accountId: null }),
        },
      })
    : changeHouseholdLedger(ledger, { kind: 'add-contribution', value: after });
}

function applyChange(ledger: LedgerValue, change: EntryChange): LedgerValue {
  if (change.type === 'movement' && isPersonal(ledger)) {
    return applyPersonal(ledger, change.delta);
  }

  if (change.type !== 'movement' && !isPersonal(ledger)) {
    return applyHousehold(ledger, change);
  }

  throw new Error('Wrong ledger');
}

function entryAccountIds(entry: Row): (string | undefined)[] {
  if ('fromAccountId' in entry) {
    return [entry.fromAccountId, entry.toAccountId];
  }

  if ('movement' in entry) {
    const { movement } = entry;

    return movement.kind === 'transfer' ? [movement.accountId, movement.destinationId] : [movement.accountId];
  }

  return [entry.accountId];
}

function available(entry: Row | undefined, ledger: LedgerValue, memberIds?: readonly string[]): boolean {
  if (!entry || entry.voided) {
    return true;
  }

  const accountActive = entryAccountIds(entry).every(
    (id) => !id || ledger.accounts?.some((account) => account.id === id && !account.archived),
  );

  if ('movement' in entry || 'fromAccountId' in entry) {
    return accountActive;
  }

  const member = 'payerId' in entry ? entry.payerId : entry.memberId;

  return accountActive && (memberIds?.includes(member) ?? false);
}

function withoutReviewedEntries(ledger: LedgerValue) {
  if (isPersonal(ledger)) {
    const { movements: _movements, ...rest } = ledger;

    return rest;
  }

  const { expenses: _expenses, contributions: _contributions, transfers: _transfers, ...rest } = ledger;

  return rest;
}

function reviewSideEffects(latest: LedgerValue, next: LedgerValue, changes: readonly EntryChange[], useMine: boolean) {
  if (!equal(withoutReviewedEntries(latest), withoutReviewedEntries(next))) {
    return true;
  }

  const expected = changes.flatMap((change) => {
    const before = currentEntry(latest, change);
    const after = useMine && before && change.delta.after?.voided ? { ...before, voided: true } : change.delta.after;

    return equal(before, after) ? [] : [{ ...change, delta: { ...change.delta, before, after } }];
  });
  const applied = differences(latest, next);
  const key = ({ type, delta }: { type: EntryChange['type']; delta: Delta<Row> }) => `${type}:${delta.id}`;
  const byId = new Map(expected.map((change) => [key(change), change]));

  return (
    applied.length !== expected.length ||
    applied.some((change) => {
      const reviewed = byId.get(key(change));

      return useMine
        ? !equal(change.delta.before, reviewed?.delta.before) ||
            !equal(entryWithoutRevision(change.delta.after), entryWithoutRevision(reviewed?.delta.after))
        : !equal(change, reviewed);
    })
  );
}

export type KeptChange = { base: LedgerValue; proposal: LedgerValue; balanceImport?: KeptBalanceImport };

function blockedOverwrite(
  { before, after }: Delta<Row>,
  current: Row | undefined,
  references: boolean,
  supported: boolean,
): ReviewRow['overwriteBlocked'] {
  if (!before || !current || current.voided) {
    return 'missing';
  }

  if (!references) {
    return 'reference';
  }

  return supported && [before, current, after].every((entry) => !entry || reviewableEntryOverwrite(entry))
    ? undefined
    : 'details';
}

function originalLedger(base: LedgerValue, proposal: LedgerValue): LedgerValue {
  if (isPersonal(base) || isPersonal(proposal) || equal(base.members, proposal.members)) {
    return base;
  }

  // The editor resolves participant names from the saved invite labels before writing entries.
  return mergeHouseholdParticipants(base, proposal.members);
}

export function reviewKeptLedger({ base, proposal }: KeptChange, latest: LedgerValue, memberIds?: readonly string[]) {
  const changes = differences(base, proposal);
  let supported = false;

  try {
    const reproduced = changes.reduce(applyChange, originalLedger(base, proposal));

    supported = changes.length > 0 && equal(reproduced, proposal);
  } catch {
    // Other domain operations can have related effects. Only replay an exact, supported change.
  }

  let next = latest;
  const entries = changes.map((change) => currentEntry(latest, change));
  const rows = changes.map((change, index): ReviewRow => {
    const { before, after } = change.delta;
    const entry = entries[index];
    const targetAvailable = available(after, latest, memberIds);
    const row = {
      kind: entryKind(change.delta),
      before: reviewValue(before, equal(entry, before) ? latest : base),
      proposed: reviewValue(after, targetAvailable ? latest : proposal),
    };

    if (equal(entry, after)) {
      return { ...row, issue: 'present' };
    }

    const changed = !equal(entry, before);
    const reason = changed
      ? blockedOverwrite(change.delta, entry, targetAvailable && available(entry, latest, memberIds), supported)
      : undefined;
    const conflict = { ...row, current: reviewValue(entry, latest), issue: 'changed' as const };

    if (reason || !supported || !targetAvailable) {
      return changed
        ? { ...conflict, overwriteBlocked: reason ?? 'details' }
        : { ...row, current: reviewValue(entry, latest), issue: 'unavailable' };
    }

    try {
      // The entry was looked up in the same collection as this difference.
      next = applyChange(
        next,
        changed ? ({ ...change, delta: { ...change.delta, before: entry } } as EntryChange) : change,
      );

      return changed ? conflict : row;
    } catch {
      return changed
        ? { ...conflict, overwriteBlocked: 'details' }
        : { ...row, current: reviewValue(entry, latest), issue: 'unavailable' };
    }
  });
  const useMine = rows.some(({ issue }) => issue === 'changed');
  const blocked = rows.some(({ issue, overwriteBlocked }) => issue === 'unavailable' || overwriteBlocked);

  if (supported && !blocked && reviewSideEffects(latest, next, changes, useMine)) {
    const blockedRows = rows.map((row, index): ReviewRow =>
      row.issue === 'present'
        ? row
        : {
            ...row,
            ...(row.issue === 'changed' ? { overwriteBlocked: 'details' } : { issue: 'unavailable' }),
            current: reviewValue(currentEntry(latest, changes[index]), latest),
          },
    );

    return { rows: blockedRows, entries, useMine, supported, next: undefined };
  }

  return { rows, entries, useMine, supported, next: supported && !blocked ? next : undefined };
}

export async function reviewKeptLedgerReplay(
  { base, proposal, balanceImport }: KeptChange,
  latest: LedgerValue,
  memberIds?: readonly string[],
): Promise<ReturnType<typeof reviewKeptLedger>> {
  if (balanceImport && isPersonal(base) && isPersonal(proposal) && isPersonal(latest)) {
    const next = await replayKeptBalanceImport({ base, proposal, balanceImport }, latest);

    if (next) {
      const review = reviewKeptLedger({ base: latest, proposal: next }, latest, memberIds);

      return { ...review, rows: review.rows.map(({ issue: _issue, ...row }) => row), supported: true, next };
    }
  }

  return reviewKeptLedger({ base, proposal }, latest, memberIds);
}
