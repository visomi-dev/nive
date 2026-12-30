import { expenseItemsFit, requireExpenseItemsFit, type Currency } from '@nive/finance';

import {
  changeHouseholdAccount,
  householdAccountIssue,
  householdTransferSchema,
  requireHouseholdAccountChoice,
  type HouseholdAccountChange,
  type HouseholdTransfer,
  type HouseholdTransferChange,
} from './household-accounts';
import { checkHouseholdCapacity } from './household-capacity';
import {
  assembledHouseholdLedgerSchema,
  dayOfMonthSchema,
  householdContributionSchema,
  householdExpenseFields,
  householdExpenseSchema,
  householdLedgerSchema,
  householdMonthSchema,
  indexedHouseholdLedgerVersion,
  type HouseholdContribution,
  type HouseholdExpense,
  type HouseholdLedger,
  type HouseholdRecurringExpense,
} from './household-ledger-schema';
import {
  changeHouseholdPurchase,
  maxHouseholdPurchases,
  maxHouseholdPlanItems,
  maxPurchaseItems,
  purchaseItemEstimate,
  type HouseholdPurchaseChange,
} from './household-purchases';

export {
  assembledHouseholdLedgerSchema,
  householdContributionSchema,
  householdExpenseFields,
  householdExpenseSchema,
  householdLedgerFields,
  householdLedgerSchema,
  householdMonthSchema,
  householdRecurringExpenseSchema,
  indexedHouseholdLedgerVersion,
  type HouseholdContribution,
  type HouseholdExpense,
  type HouseholdLedger,
  type HouseholdRecurringExpense,
} from './household-ledger-schema';

export function mergeHouseholdParticipants(
  ledger: HouseholdLedger,
  participants: readonly { id: string }[],
): HouseholdLedger {
  const [owner] = ledger.members;
  const stored = new Map(ledger.members.map(({ id, name }) => [id, name]));
  const fromInvite = new Map(
    Object.entries(ledger.inviteLabels ?? {}).map(([id, { name, memberId }]) => [memberId ?? id, name]),
  );
  const active = participants.flatMap(({ id }) => {
    const name = stored.get(id) ?? fromInvite.get(id) ?? ledger.retiredLabels?.[id];

    return id !== owner.id && name ? [{ id, name }] : [];
  });
  const known = new Set([owner.id, ...active.map(({ id }) => id)]);
  const used = new Set([
    ...ledger.expenses.map(({ payerId }) => payerId),
    ...ledger.contributions.map(({ memberId }) => memberId),
    ...(ledger.recurring ?? []).map(({ payerId }) => payerId),
  ]);
  const former = ledger.members.filter(({ id }) => !known.has(id) && used.has(id));

  return { ...ledger, members: [owner, ...active, ...former] };
}

export function createHouseholdLedger(
  code: Currency,
  owner: HouseholdLedger['members'][number],
  name?: string,
): HouseholdLedger {
  return householdLedgerSchema.parse({
    version: 2,
    currency: code,
    ...(name !== undefined && { name }),
    members: [owner],
    expenses: [],
    contributions: [],
  });
}

type RecurringChange =
  | { kind: 'add-recurring'; value: Omit<HouseholdRecurringExpense, 'active'> }
  | {
      kind: 'edit-recurring';
      value: Omit<HouseholdRecurringExpense, 'active' | 'accountId'> & { accountId?: string | null };
    }
  | { kind: 'pause-recurring' | 'resume-recurring'; id: string }
  | { kind: 'post-recurring'; recurringId: string; month: string; expenseId: string };

export type HouseholdChange =
  | { kind: 'add-expense'; value: Omit<HouseholdExpense, 'voided' | 'recurringId'> }
  | {
      kind: 'edit-expense';
      value: Omit<HouseholdExpense, 'voided' | 'recurringId' | 'items' | 'group' | 'account' | 'accountId'> & {
        account?: string | null;
        accountId?: string | null;
        group?: string | null;
        items?: HouseholdExpense['items'] | null;
      };
    }
  | HouseholdPurchaseChange
  | HouseholdAccountChange
  | HouseholdTransferChange
  | { kind: 'add-contribution'; value: Omit<HouseholdContribution, 'voided'> }
  | {
      kind: 'edit-contribution';
      value: Omit<HouseholdContribution, 'voided' | 'accountId'> & { accountId?: string | null };
    }
  | { kind: 'void-expense' | 'void-contribution'; id: string }
  | { kind: 'rename-member'; id: string; name: string }
  | RecurringChange;

function updateEntry<Entry extends { id: string }>(
  entries: Entry[],
  id: string,
  update: (entry: Entry) => Entry,
): Entry[] {
  const position = entries.findIndex((item) => item.id === id);
  const current = entries[position];

  if (!current || ('voided' in current && current.voided)) {
    throw new Error('household_entry_unavailable');
  }

  const next = [...entries];

  next[position] = update(current);

  return next;
}

export class HouseholdReadOnly extends Error {
  constructor() {
    super('household_read_only');
  }
}

export function requireWritableHousehold(ledger: unknown, blocks = false): void {
  if (
    !blocks &&
    ledger &&
    typeof ledger === 'object' &&
    'version' in ledger &&
    ledger.version === indexedHouseholdLedgerVersion
  ) {
    throw new HouseholdReadOnly();
  }
}

export function checkHouseholdEntryLimit(ledger: HouseholdLedger): void {
  checkHouseholdCapacity(ledger, ledger, false);
}

export function parseHouseholdLedger(ledger: HouseholdLedger): HouseholdLedger {
  checkHouseholdEntryLimit(ledger);

  return ledger.version === 3 ? assembledHouseholdLedgerSchema.parse(ledger) : householdLedgerSchema.parse(ledger);
}

export function changeHouseholdLedger(ledger: HouseholdLedger, change: HouseholdChange): HouseholdLedger {
  return planHouseholdLedger(ledger, false, (apply) => apply(change));
}

function entryDraft<Entry extends { id: string; voided?: boolean }>(original: Entry[]) {
  let rows = original;
  let positions: Map<string, number> | undefined;

  const findPosition = (id: string) => {
    if (!positions) {
      positions = new Map();

      for (const [position, entry] of rows.entries()) {
        if (!positions.has(entry.id)) {
          positions.set(entry.id, position);
        }
      }
    }

    return positions.get(id) ?? -1;
  };
  const writable = () => {
    if (rows === original) {
      rows = [...original];
    }

    return rows;
  };

  return {
    find: (id: string): Entry | undefined => rows[findPosition(id)],
    append(entry: Entry) {
      if (positions && !positions.has(entry.id)) {
        positions.set(entry.id, rows.length);
      }

      writable().push(entry);

      return rows;
    },
    update(id: string, transform: (entry: Entry) => Entry) {
      const position = findPosition(id);
      const current = rows[position];

      if (!current || current.voided) {
        throw new Error('household_entry_unavailable');
      }

      writable()[position] = transform(current);

      return rows;
    },
  };
}

export type HouseholdEntryLookup = {
  expense: (id: string) => HouseholdExpense | undefined;
  contribution: (id: string) => HouseholdContribution | undefined;
  transfer: (id: string) => HouseholdTransfer | undefined;
};

/** Resolve operations in order, then check the complete plan before it can be reviewed or saved. */
export function planHouseholdLedger(
  ledger: HouseholdLedger,
  batch: boolean,
  plan: (apply: (change: HouseholdChange) => HouseholdLedger, entries: HouseholdEntryLookup) => void,
): HouseholdLedger {
  let next = ledger;
  const expenses = entryDraft(ledger.expenses);
  const contributions = entryDraft(ledger.contributions);
  const transfers = entryDraft(ledger.transfers ?? []);

  const applyAccountOrPurchase = (
    change: HouseholdAccountChange | HouseholdTransferChange | HouseholdPurchaseChange,
  ): HouseholdLedger => {
    switch (change.kind) {
      case 'add-account':
      case 'edit-account':
      case 'archive-account':
        return changeHouseholdAccount(next, change);
      case 'add-transfer':
        if (expenses.find(change.value.id) || contributions.find(change.value.id) || transfers.find(change.value.id)) {
          throw new Error('household_entry_conflict');
        }

        return { ...next, transfers: transfers.append(validateTransfer(next, change.value)) };
      case 'edit-transfer':
        return {
          ...next,
          transfers: transfers.update(change.value.id, (current) => validateTransfer(next, change.value, current)),
        };
      case 'void-transfer':
        return { ...next, transfers: transfers.update(change.id, (current) => ({ ...current, voided: true })) };
      case 'record-purchase':
        return recordHouseholdPurchase(next, change, expenses, contributions.find);
      default:
        return changeHouseholdPurchase(next, change);
    }
  };

  const apply = (change: HouseholdChange): HouseholdLedger => {
    switch (change.kind) {
      case 'add-expense':
        requireHouseholdAccountChoice(next, change.value.accountId);
        requireExpenseItemsFit(change.value);
        next = { ...next, expenses: expenses.append(householdExpenseFields.parse(change.value)) };
        break;
      case 'edit-expense':
        next = {
          ...next,
          expenses: expenses.update(change.value.id, (current) => {
            requireHouseholdAccountChoice(next, change.value.accountId, current.accountId);

            return editHouseholdExpense(current, change.value);
          }),
        };
        break;
      case 'void-expense':
        next = unlinkHouseholdPurchase(
          { ...next, expenses: expenses.update(change.id, (entry) => ({ ...entry, voided: true })) },
          change.id,
        );
        break;
      case 'add-contribution':
        requireHouseholdAccountChoice(next, change.value.accountId);
        next = { ...next, contributions: contributions.append(householdContributionSchema.parse(change.value)) };
        break;
      case 'edit-contribution':
        next = {
          ...next,
          contributions: contributions.update(change.value.id, (current) => {
            const { accountId, ...fields } = change.value;

            requireHouseholdAccountChoice(next, accountId, current.accountId);

            return householdContributionSchema.parse({
              ...fields,
              ...editedAccountId(accountId, current.accountId),
            });
          }),
        };
        break;
      case 'void-contribution':
        next = {
          ...next,
          contributions: contributions.update(change.id, (entry) => ({ ...entry, voided: true })),
        };
        break;
      case 'rename-member':
        next = {
          ...next,
          members: updateEntry(next.members, change.id, (value) => ({ ...value, name: change.name })),
        };
        break;
      case 'add-recurring':
      case 'edit-recurring':
      case 'pause-recurring':
      case 'resume-recurring':
      case 'post-recurring':
        next = changeRecurring(next, change, expenses.append);
        break;
      default:
        next = applyAccountOrPurchase(change);
    }

    return next;
  };

  plan(apply, { expense: expenses.find, contribution: contributions.find, transfer: transfers.find });
  checkHouseholdCapacity(ledger, next, batch);

  if (next.plannedPurchases !== ledger.plannedPurchases && next.plannedPurchases) {
    if (next.plannedPurchases.length > maxHouseholdPurchases) {
      throw new Error('household_purchase_limit');
    }

    if (
      next.plannedPurchases.some(({ items }) => items.length > maxPurchaseItems) ||
      next.plannedPurchases.reduce((sum, { items }) => sum + items.length, 0) > maxHouseholdPlanItems
    ) {
      throw new Error('household_purchase_items_limit');
    }
  }

  const issue = householdAccountIssue(next);

  if (issue) {
    throw new Error(issue);
  }

  return next === ledger ? ledger : parseHouseholdLedger(next);
}

function validateTransfer(ledger: HouseholdLedger, value: HouseholdTransfer, previous?: HouseholdTransfer) {
  if (value.fromAccountId === value.toAccountId) {
    throw new Error('household_transfer_same_account');
  }

  // Existing transfers may retain archived accounts, including when viewed from the receiving side.
  const permitted = (id: string) => {
    if (id !== previous?.fromAccountId && id !== previous?.toAccountId) {
      requireHouseholdAccountChoice(ledger, id);
    }
  };

  permitted(value.fromAccountId);
  permitted(value.toAccountId);

  return householdTransferSchema.parse(value);
}

function editedAccountId(accountId: string | null | undefined, current: string | undefined) {
  if (accountId === undefined) {
    return current ? { accountId: current } : {};
  }

  return { accountId: accountId ?? undefined };
}

function editHouseholdExpense(
  current: HouseholdExpense,
  { account, accountId, group, items, ...fields }: Extract<HouseholdChange, { kind: 'edit-expense' }>['value'],
): HouseholdExpense {
  if (account && accountId) {
    throw new Error('household_account_conflict');
  }

  if (current.recurringId && current.date.slice(0, 7) !== fields.date.slice(0, 7)) {
    throw new Error('household_recurring_month');
  }

  const updated = householdExpenseFields.parse({
    ...current,
    ...fields,
    ...(items !== undefined && { items: items ?? undefined }),
    ...(group !== undefined && { group: group ?? undefined }),
    ...(account !== undefined && { account: account ?? undefined }),
    ...(accountId && { account: undefined }),
    ...editedAccountId(accountId, current.accountId),
  });

  requireExpenseItemsFit(updated);

  return updated;
}

function unlinkHouseholdPurchase(ledger: HouseholdLedger, id: string): HouseholdLedger {
  if (!ledger.plannedPurchases || ledger.plannedPurchases.every(({ expenseId }) => expenseId !== id)) {
    return ledger;
  }

  return {
    ...ledger,
    plannedPurchases: ledger.plannedPurchases.map((purchase) =>
      purchase.expenseId === id ? { ...purchase, expenseId: undefined } : purchase,
    ),
  };
}

function recordHouseholdPurchase(
  ledger: HouseholdLedger,
  {
    id,
    expenseId,
    amountMinor,
    payerId,
    date,
    account,
    accountId,
  }: Extract<HouseholdChange, { kind: 'record-purchase' }>,
  expenses: Pick<ReturnType<typeof entryDraft<HouseholdExpense>>, 'append' | 'find'>,
  contribution: HouseholdEntryLookup['contribution'],
): HouseholdLedger {
  const purchase = ledger.plannedPurchases?.find((row) => row.id === id);

  if (!purchase || purchase.archived || purchase.expenseId) {
    throw new Error('household_purchase_unavailable');
  }

  if (expenses.find(expenseId) || contribution(expenseId)) {
    throw new Error('household_entry_conflict');
  }

  requireHouseholdAccountChoice(ledger, accountId);

  const items = purchase.items.flatMap(({ done, name, quantity, unitPriceMinor }) => {
    const price = done ? purchaseItemEstimate({ quantity, unitPriceMinor }) : undefined;

    return price === undefined ? [] : [{ name, quantity, unitPriceMinor, amountMinor: price.toString() }];
  });
  const expense = householdExpenseSchema.parse({
    id: expenseId,
    amountMinor,
    payerId,
    date,
    description: purchase.name,
    ...(account !== undefined && { account }),
    ...(accountId !== undefined && { accountId }),
    ...(purchase.group && { group: purchase.group }),
    ...(items.length && expenseItemsFit({ items, amountMinor }) && { items }),
  });

  return {
    ...ledger,
    expenses: expenses.append(expense),
    plannedPurchases: ledger.plannedPurchases?.map((row) => (row === purchase ? { ...row, expenseId } : row)),
  };
}

function changeRecurring(
  ledger: HouseholdLedger,
  change: RecurringChange,
  appendExpense: (entry: HouseholdExpense) => HouseholdExpense[],
): HouseholdLedger {
  const recurring = ledger.recurring ?? [];

  switch (change.kind) {
    case 'add-recurring':
      requireHouseholdAccountChoice(ledger, change.value.accountId);

      return {
        ...ledger,
        recurring: [...recurring, { ...change.value, active: true }],
      };
    case 'edit-recurring':
      return {
        ...ledger,
        recurring: updateEntry(recurring, change.value.id, (current) => {
          const { accountId, ...fields } = change.value;

          requireHouseholdAccountChoice(ledger, accountId, current.accountId);

          return { ...current, ...fields, ...editedAccountId(accountId, current.accountId) };
        }),
      };
    case 'pause-recurring':
    case 'resume-recurring':
      return {
        ...ledger,
        recurring: updateEntry(recurring, change.id, (current) => ({
          ...current,
          active: change.kind === 'resume-recurring',
        })),
      };
    case 'post-recurring': {
      const { recurringId, month, expenseId } = change;
      const item = recurring.find(({ id }) => id === recurringId);

      if (!item?.active) {
        throw new Error('household_entry_unavailable');
      }

      const date = recurringExpenseDate(month, item.dayOfMonth);
      const account = ledger.accounts?.find(({ id }) => id === item.accountId);

      if (account && date < account.openingDate) {
        throw new Error('household_account_before_opening');
      }

      if (!dueRecurring(ledger, month).includes(item)) {
        throw new Error('household_recurring_posted');
      }

      const { description, payerId, amountMinor, accountId } = item;
      const posted = {
        id: expenseId,
        description,
        payerId,
        amountMinor,
        date,
        ...(accountId && { accountId }),
        recurringId,
      };

      return { ...ledger, expenses: appendExpense(posted) };
    }
  }
}

export function recurringExpenseDate(month: string, dayOfMonth: number): string {
  return `${householdMonthSchema.parse(month)}-${String(dayOfMonthSchema.parse(dayOfMonth)).padStart(2, '0')}`;
}

export function dueRecurring(ledger: HouseholdLedger, month: string): HouseholdRecurringExpense[] {
  const prefix = `${householdMonthSchema.parse(month)}-`;
  const posted = new Set<string>();

  for (const entry of ledger.expenses) {
    if (entry.recurringId && !entry.voided && entry.date.startsWith(prefix)) {
      posted.add(entry.recurringId);
    }
  }

  const openingDates = new Map(ledger.accounts?.map(({ id, openingDate }) => [id, openingDate]));

  return (ledger.recurring ?? []).filter(({ id, active, accountId, dayOfMonth }) => {
    const opening = accountId && openingDates.get(accountId);

    return active && !posted.has(id) && (!opening || recurringExpenseDate(month, dayOfMonth) >= opening);
  });
}

export function householdAccounts(ledger: Pick<HouseholdLedger, 'expenses'>) {
  const names = new Set<string>();

  for (const { account, voided } of ledger.expenses) {
    if (account && !voided) {
      names.add(account);
    }
  }

  return [...names].sort((left, right) => left.localeCompare(right));
}
