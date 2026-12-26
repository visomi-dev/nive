import { currency, period, positiveMinor, type Currency } from '@nive/finance';
import { z } from 'zod';

import { householdLabelSchema, type HouseholdParticipants } from './household-access';
import { checkHouseholdCapacity, householdBlockEntryLimit, householdEntryLimit } from './household-capacity';

const memberSchema = z.strictObject({ id: z.uuid(), name: z.string().trim().min(1).max(80) });
const entrySchema = z.strictObject({
  id: z.uuid(),
  date: z.iso.date(),
  amountMinor: positiveMinor,
  voided: z.boolean().optional(),
});

const descriptionSchema = z.string().trim().min(1).max(140);

export const householdExpenseSchema = entrySchema.extend({
  payerId: z.uuid(),
  description: descriptionSchema,
  recurringId: z.uuid().optional(),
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
});

function householdReferences<
  T extends Pick<HouseholdLedgerFields, 'members' | 'recurring'> & {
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
    );
}

type HouseholdLedgerFields = z.infer<typeof householdLedgerFields>;

// Keep legacy field order, which is also used when serializing planned writes.
const {
  recurring: recurringField,
  inviteLabels: inviteLabelsField,
  retiredLabels: retiredLabelsField,
  ...header
} = householdLedgerFields.shape;

export const householdLedgerSchema = householdReferences(
  z
    .strictObject({
      version: z.union([z.literal(1), z.literal(2)]),
      ...header,
      expenses: z.array(householdExpenseSchema).max(householdEntryLimit).refine(uniqueIds),
      contributions: z.array(householdContributionSchema).max(householdEntryLimit).refine(uniqueIds),
      recurring: recurringField,
      inviteLabels: inviteLabelsField,
      retiredLabels: retiredLabelsField,
    })
    .refine(({ version, inviteLabels, retiredLabels }) => version === 2 || (!inviteLabels && !retiredLabels)),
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
  participants: HouseholdParticipants,
): HouseholdLedger {
  const [owner] = ledger.members;
  const stored = new Map(ledger.members.map(({ id, name }) => [id, name]));
  const fromInvite = new Map(
    Object.entries(ledger.inviteLabels ?? {}).map(([id, { name, memberId }]) => [memberId ?? id, name]),
  );
  const active = participants.flatMap(({ id, label }) => {
    const name = stored.get(id) ?? fromInvite.get(id) ?? ledger.retiredLabels?.[id] ?? label;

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
    version: 1,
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
  | { kind: 'add-expense' | 'edit-expense'; value: Omit<HouseholdExpense, 'voided' | 'recurringId'> }
  | { kind: 'add-contribution' | 'edit-contribution'; value: Omit<HouseholdContribution, 'voided'> }
  | { kind: 'void-expense' | 'void-contribution'; id: string }
  | { kind: 'rename-member'; id: string; name: string }
  | RecurringChange;

function updateEntry<Entry extends { id: string }>(
  entries: Entry[],
  id: string,
  update: (entry: Entry) => Entry,
): Entry[] {
  const current = entries.find((item) => item.id === id);

  if (!current || ('voided' in current && current.voided)) {
    throw new Error('household_entry_unavailable');
  }

  return entries.map((item) => (item === current ? update(current) : item));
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

/** Resolve operations in order, then check the complete plan before it can be reviewed or saved. */
export function planHouseholdLedger(
  ledger: HouseholdLedger,
  batch: boolean,
  plan: (apply: (change: HouseholdChange) => HouseholdLedger) => void,
): HouseholdLedger {
  let next = ledger;

  plan((change) => {
    next = applyChange(next, change);

    return next;
  });
  checkHouseholdCapacity(ledger, next, batch);

  return next === ledger ? ledger : parseHouseholdLedger(next);
}

function applyChange(ledger: HouseholdLedger, change: HouseholdChange): HouseholdLedger {
  switch (change.kind) {
    case 'add-expense':
      return { ...ledger, expenses: [...ledger.expenses, householdExpenseSchema.parse(change.value)] };
    case 'edit-expense':
      return {
        ...ledger,
        expenses: updateEntry(ledger.expenses, change.value.id, (current) => {
          if (current.recurringId && current.date.slice(0, 7) !== change.value.date.slice(0, 7)) {
            throw new Error('household_recurring_month');
          }

          return householdExpenseSchema.parse({ ...current, ...change.value });
        }),
      };
    case 'void-expense':
      return {
        ...ledger,
        expenses: updateEntry(ledger.expenses, change.id, (value) => ({ ...value, voided: true })),
      };
    case 'add-contribution':
      return { ...ledger, contributions: [...ledger.contributions, householdContributionSchema.parse(change.value)] };
    case 'edit-contribution':
      return {
        ...ledger,
        contributions: updateEntry(ledger.contributions, change.value.id, () =>
          householdContributionSchema.parse(change.value),
        ),
      };
    case 'void-contribution':
      return {
        ...ledger,
        contributions: updateEntry(ledger.contributions, change.id, (value) => ({ ...value, voided: true })),
      };
    case 'rename-member':
      return {
        ...ledger,
        members: updateEntry(ledger.members, change.id, (value) => ({ ...value, name: change.name })),
      };
    case 'add-recurring':
    case 'edit-recurring':
    case 'pause-recurring':
    case 'resume-recurring':
    case 'post-recurring':
      return changeRecurring(ledger, change);
  }
}

function changeRecurring(ledger: HouseholdLedger, change: RecurringChange): HouseholdLedger {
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

      return { ...ledger, expenses: [...ledger.expenses, posted] };
    }
  }
}

export function recurringExpenseDate(month: string, dayOfMonth: number): string {
  return `${householdMonthSchema.parse(month)}-${String(dayOfMonthSchema.parse(dayOfMonth)).padStart(2, '0')}`;
}

export function dueRecurring(ledger: HouseholdLedger, month: string): HouseholdRecurringExpense[] {
  const posted = new Set(
    householdEntriesForMonth(ledger, month)
      .expenses.filter((entry) => !entry.voided)
      .map((entry) => entry.recurringId),
  );

  return (ledger.recurring ?? []).filter(({ id, active }) => active && !posted.has(id));
}

function sum(entries: { amountMinor: string }[]): string {
  return entries.reduce((total, entry) => total + BigInt(entry.amountMinor), BigInt(0)).toString();
}

export function householdEntriesForMonth(ledger: HouseholdLedger, month: string) {
  const prefix = `${householdMonthSchema.parse(month)}-`;
  const inMonth = ({ date }: { date: string }) => date.startsWith(prefix);

  return { expenses: ledger.expenses.filter(inMonth), contributions: ledger.contributions.filter(inMonth) };
}

export function householdMonth(ledger: HouseholdLedger, month: string) {
  const entries = householdEntriesForMonth(ledger, month);
  const expenses = entries.expenses.filter(({ voided }) => !voided);
  const contributions = entries.contributions.filter(({ voided }) => !voided);

  return {
    spentMinor: sum(expenses),
    contributedMinor: sum(contributions),
    members: ledger.members.map((member) => ({
      ...member,
      paidMinor: sum(expenses.filter(({ payerId }) => payerId === member.id)),
      contributedMinor: sum(contributions.filter(({ memberId }) => memberId === member.id)),
    })),
  };
}
