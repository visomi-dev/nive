import { currency, expenseItemsFit, requireExpenseItemsFit, period, positiveMinor, type Currency } from '@nive/finance';
import { z } from 'zod';

import { householdLabelSchema } from './household-access';
import { checkHouseholdCapacity, householdBlockEntryLimit, householdEntryLimit } from './household-capacity';
import {
  changeHouseholdPurchase,
  householdExpenseItems,
  householdAccountSchema,
  householdGroupSchema,
  maxHouseholdPurchases,
  maxHouseholdPlanItems,
  maxPurchaseItems,
  plannedPurchasesSchema,
  purchaseItemEstimate,
  type HouseholdPurchaseChange,
} from './household-purchases';

const memberSchema = z.strictObject({ id: z.uuid(), name: z.string().trim().min(1).max(80) });
const entrySchema = z.strictObject({
  id: z.uuid(),
  date: z.iso.date(),
  amountMinor: positiveMinor,
  voided: z.boolean().optional(),
});

const descriptionSchema = z.string().trim().min(1).max(140);

export const householdExpenseFields = entrySchema.extend({
  payerId: z.uuid(),
  description: descriptionSchema,
  recurringId: z.uuid().optional(),
  group: householdGroupSchema.optional(),
  items: householdExpenseItems.optional(),
  account: householdAccountSchema.optional(),
});
export const householdExpenseSchema = householdExpenseFields.refine(expenseItemsFit, {
  path: ['items'],
  message: 'Household expense items cannot exceed the expense amount',
});
export const householdContributionSchema = entrySchema.extend({
  memberId: z.uuid(),
  note: z.string().trim().max(140).optional(),
});
const dayOfMonthSchema = z.number().int().min(1).max(28);

export const householdRecurringExpenseSchema = z.strictObject({
  id: z.uuid(),
  description: descriptionSchema,
  payerId: z.uuid(),
  amountMinor: positiveMinor,
  dayOfMonth: dayOfMonthSchema,
  active: z.boolean(),
});
export const householdMonthSchema = period;

function uniqueIds(records: { id: string }[]): boolean {
  return new Set(records.map(({ id }) => id)).size === records.length;
}

export const householdLedgerFields = z.strictObject({
  currency,
  name: householdLabelSchema.optional(),
  // One distinct participant per entry or recurring expense plus the currently enrolled household.
  members: z.array(memberSchema).min(1).max(915).refine(uniqueIds),
  recurring: z.array(householdRecurringExpenseSchema).max(50).refine(uniqueIds).optional(),
  inviteLabels: z
    .record(z.uuid(), z.strictObject({ name: householdLabelSchema, memberId: z.uuid().optional() }))
    .optional(),
  retiredLabels: z.record(z.uuid(), householdLabelSchema).optional(),
  plannedPurchases: plannedPurchasesSchema.optional(),
});

function householdReferences<
  T extends Pick<HouseholdLedgerFields, 'members' | 'recurring' | 'plannedPurchases'> & {
    expenses: HouseholdExpense[];
    contributions: HouseholdContribution[];
  },
>(schema: z.ZodType<T>) {
  return schema
    .refine(
      ({ members, expenses, contributions, recurring = [] }) => {
        const ids = new Set(members.map(({ id }) => id));

        return (
          expenses.every(({ payerId }) => ids.has(payerId)) &&
          contributions.every(({ memberId }) => ids.has(memberId)) &&
          recurring.every(({ payerId }) => ids.has(payerId))
        );
      },
      { message: 'Household entries must refer to members of the ledger' },
    )
    .refine(
      ({ expenses, recurring = [] }) => {
        const ids = new Set(recurring.map(({ id }) => id));

        return expenses.every(({ recurringId }) => recurringId === undefined || ids.has(recurringId));
      },
      { message: 'Household expenses must refer to recurring expenses of the ledger' },
    )
    .refine(
      ({ plannedPurchases = [], expenses }) => {
        if (plannedPurchases.every(({ expenseId }) => !expenseId)) {
          return true;
        }

        const active = new Set(expenses.filter(({ voided }) => !voided).map(({ id }) => id));
        const linked = plannedPurchases.flatMap(({ expenseId }) => (expenseId ? [expenseId] : []));

        return new Set(linked).size === linked.length && linked.every((id) => active.has(id));
      },
      { message: 'Planned purchases must refer to distinct active Household expenses' },
    );
}

type HouseholdLedgerFields = z.infer<typeof householdLedgerFields>;

// Keep the field order used when serializing planned writes.
const {
  recurring: recurringField,
  inviteLabels: inviteLabelsField,
  retiredLabels: retiredLabelsField,
  plannedPurchases: plannedPurchasesField,
  ...header
} = householdLedgerFields.shape;

export const householdLedgerSchema = householdReferences(
  z.strictObject({
    version: z.literal(2),
    ...header,
    expenses: z.array(householdExpenseSchema).max(householdEntryLimit).refine(uniqueIds),
    contributions: z.array(householdContributionSchema).max(householdEntryLimit).refine(uniqueIds),
    recurring: recurringField,
    inviteLabels: inviteLabelsField,
    retiredLabels: retiredLabelsField,
    plannedPurchases: plannedPurchasesField,
  }),
);

export const indexedHouseholdLedgerVersion = 3;

export const assembledHouseholdLedgerSchema = householdReferences(
  householdLedgerFields
    .extend({
      version: z.literal(indexedHouseholdLedgerVersion),
      expenses: z.array(householdExpenseSchema).max(householdBlockEntryLimit),
      contributions: z.array(householdContributionSchema).max(householdBlockEntryLimit),
    })
    .refine(
      ({ expenses, contributions }) =>
        expenses.length + contributions.length <= householdBlockEntryLimit &&
        uniqueIds([...expenses, ...contributions]),
    ),
);

export type HouseholdLedger = z.infer<typeof householdLedgerSchema> | z.infer<typeof assembledHouseholdLedgerSchema>;

export type HouseholdExpense = z.infer<typeof householdExpenseSchema>;
export type HouseholdContribution = z.infer<typeof householdContributionSchema>;

export type HouseholdRecurringExpense = z.infer<typeof householdRecurringExpenseSchema>;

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
  owner: z.infer<typeof memberSchema>,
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
  | { kind: 'add-recurring' | 'edit-recurring'; value: Omit<HouseholdRecurringExpense, 'active'> }
  | { kind: 'pause-recurring' | 'resume-recurring'; id: string }
  | { kind: 'post-recurring'; recurringId: string; month: string; expenseId: string };

export type HouseholdChange =
  | { kind: 'add-expense'; value: Omit<HouseholdExpense, 'voided' | 'recurringId'> }
  | {
      kind: 'edit-expense';
      value: Omit<HouseholdExpense, 'voided' | 'recurringId' | 'items' | 'group' | 'account'> & {
        account?: string | null;
        group?: string | null;
        items?: HouseholdExpense['items'] | null;
      };
    }
  | HouseholdPurchaseChange
  | { kind: 'add-contribution' | 'edit-contribution'; value: Omit<HouseholdContribution, 'voided'> }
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

  const apply = (change: HouseholdChange): HouseholdLedger => {
    switch (change.kind) {
      case 'add-expense':
        requireExpenseItemsFit(change.value);
        next = { ...next, expenses: expenses.append(householdExpenseFields.parse(change.value)) };
        break;
      case 'edit-expense':
        next = {
          ...next,
          expenses: expenses.update(change.value.id, (current) => editHouseholdExpense(current, change.value)),
        };
        break;
      case 'void-expense':
        next = unlinkHouseholdPurchase(
          { ...next, expenses: expenses.update(change.id, (entry) => ({ ...entry, voided: true })) },
          change.id,
        );
        break;
      case 'add-contribution':
        next = { ...next, contributions: contributions.append(householdContributionSchema.parse(change.value)) };
        break;
      case 'edit-contribution':
        next = {
          ...next,
          contributions: contributions.update(change.value.id, () => householdContributionSchema.parse(change.value)),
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
      case 'record-purchase':
        next = recordHouseholdPurchase(next, change, expenses, contributions.find);
        break;
      case 'add-recurring':
      case 'edit-recurring':
      case 'pause-recurring':
      case 'resume-recurring':
      case 'post-recurring':
        next = changeRecurring(next, change, expenses.append);
        break;
      default:
        next = changeHouseholdPurchase(next, change);
    }

    return next;
  };

  plan(apply, { expense: expenses.find, contribution: contributions.find });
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

  return next === ledger ? ledger : parseHouseholdLedger(next);
}

function editHouseholdExpense(
  current: HouseholdExpense,
  { account, group, items, ...fields }: Extract<HouseholdChange, { kind: 'edit-expense' }>['value'],
): HouseholdExpense {
  if (current.recurringId && current.date.slice(0, 7) !== fields.date.slice(0, 7)) {
    throw new Error('household_recurring_month');
  }

  const updated = householdExpenseFields.parse({
    ...current,
    ...fields,
    ...(items !== undefined && { items: items ?? undefined }),
    ...(group !== undefined && { group: group ?? undefined }),
    ...(account !== undefined && { account: account ?? undefined }),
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
  { id, expenseId, amountMinor, payerId, date, account }: Extract<HouseholdChange, { kind: 'record-purchase' }>,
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
      return {
        ...ledger,
        recurring: [...recurring, { ...change.value, active: true }],
      };
    case 'edit-recurring':
      return {
        ...ledger,
        recurring: updateEntry(recurring, change.value.id, (current) => ({ ...current, ...change.value })),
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

      if (!dueRecurring(ledger, month).includes(item)) {
        throw new Error('household_recurring_posted');
      }

      const { description, payerId, amountMinor, dayOfMonth } = item;
      const posted = {
        id: expenseId,
        description,
        payerId,
        amountMinor,
        date: recurringExpenseDate(month, dayOfMonth),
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

  return (ledger.recurring ?? []).filter(({ id, active }) => active && !posted.has(id));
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
