import { currency, positiveMinor, type Currency } from '@nive/finance';
import { z } from 'zod';

const memberSchema = z.strictObject({ id: z.uuid(), name: z.string().trim().min(1).max(80) });
const entrySchema = z.strictObject({
  id: z.uuid(),
  date: z.iso.date(),
  amountMinor: positiveMinor,
  voided: z.boolean().optional(),
});

const descriptionSchema = z.string().trim().min(1).max(140);
const expense = entrySchema.extend({
  payerId: z.uuid(),
  description: descriptionSchema,
  recurringId: z.uuid().optional(),
});
const contribution = entrySchema.extend({ memberId: z.uuid(), note: z.string().trim().max(140).optional() });
const dayOfMonthSchema = z.number().int().min(1).max(28);
const recurringExpense = z.strictObject({
  id: z.uuid(),
  description: descriptionSchema,
  payerId: z.uuid(),
  amountMinor: positiveMinor,
  dayOfMonth: dayOfMonthSchema,
  active: z.boolean(),
});
const monthSchema = z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/);

function uniqueIds(records: { id: string }[]): boolean {
  return new Set(records.map(({ id }) => id)).size === records.length;
}

export const householdLedgerSchema = z
  .strictObject({
    version: z.literal(1),
    currency,
    // One distinct participant per entry or recurring expense plus the currently enrolled household.
    members: z.array(memberSchema).min(1).max(915).refine(uniqueIds),
    expenses: z.array(expense).max(400).refine(uniqueIds),
    contributions: z.array(contribution).max(400).refine(uniqueIds),
    recurring: z.array(recurringExpense).max(50).refine(uniqueIds).optional(),
  })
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

export type HouseholdLedger = z.infer<typeof householdLedgerSchema>;
export type HouseholdExpense = z.infer<typeof expense>;
export type HouseholdContribution = z.infer<typeof contribution>;
export type HouseholdRecurringExpense = z.infer<typeof recurringExpense>;

export function createHouseholdLedger(code: Currency, owner: z.infer<typeof memberSchema>): HouseholdLedger {
  return householdLedgerSchema.parse({ version: 1, currency: code, members: [owner], expenses: [], contributions: [] });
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

export function changeHouseholdLedger(ledger: HouseholdLedger, change: HouseholdChange): HouseholdLedger {
  switch (change.kind) {
    case 'add-expense':
      return householdLedgerSchema.parse({ ...ledger, expenses: [...ledger.expenses, change.value] });
    case 'edit-expense':
      return householdLedgerSchema.parse({
        ...ledger,
        expenses: updateEntry(ledger.expenses, change.value.id, (current) => ({ ...current, ...change.value })),
      });
    case 'void-expense':
      return householdLedgerSchema.parse({
        ...ledger,
        expenses: updateEntry(ledger.expenses, change.id, (value) => ({ ...value, voided: true })),
      });
    case 'add-contribution':
      return householdLedgerSchema.parse({ ...ledger, contributions: [...ledger.contributions, change.value] });
    case 'edit-contribution':
      return householdLedgerSchema.parse({
        ...ledger,
        contributions: updateEntry(ledger.contributions, change.value.id, () => change.value),
      });
    case 'void-contribution':
      return householdLedgerSchema.parse({
        ...ledger,
        contributions: updateEntry(ledger.contributions, change.id, (value) => ({ ...value, voided: true })),
      });
    case 'rename-member':
      return householdLedgerSchema.parse({
        ...ledger,
        members: updateEntry(ledger.members, change.id, (value) => ({ ...value, name: change.name })),
      });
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
      return householdLedgerSchema.parse({
        ...ledger,
        recurring: [...recurring, { ...change.value, active: true }],
      });
    case 'edit-recurring':
      return householdLedgerSchema.parse({
        ...ledger,
        recurring: updateEntry(recurring, change.value.id, (current) => ({ ...current, ...change.value })),
      });
    case 'pause-recurring':
    case 'resume-recurring':
      return householdLedgerSchema.parse({
        ...ledger,
        recurring: updateEntry(recurring, change.id, (current) => ({
          ...current,
          active: change.kind === 'resume-recurring',
        })),
      });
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

      return householdLedgerSchema.parse({ ...ledger, expenses: [...ledger.expenses, posted] });
    }
  }
}

export function recurringExpenseDate(month: string, dayOfMonth: number): string {
  return `${monthSchema.parse(month)}-${String(dayOfMonthSchema.parse(dayOfMonth)).padStart(2, '0')}`;
}

export function dueRecurring(ledger: HouseholdLedger, month: string): HouseholdRecurringExpense[] {
  const prefix = `${monthSchema.parse(month)}-`;
  const posted = new Set(
    ledger.expenses.filter((entry) => !entry.voided && entry.date.startsWith(prefix)).map((entry) => entry.recurringId),
  );

  return (ledger.recurring ?? []).filter(({ id, active }) => active && !posted.has(id));
}

function sum(entries: { amountMinor: string }[]): string {
  return entries.reduce((total, entry) => total + BigInt(entry.amountMinor), BigInt(0)).toString();
}

export function householdMonth(ledger: HouseholdLedger, month: string) {
  const prefix = `${monthSchema.parse(month)}-`;
  const active = (entry: { date: string; voided?: boolean }) => entry.date.startsWith(prefix) && !entry.voided;
  const expenses = ledger.expenses.filter(active);
  const contributions = ledger.contributions.filter(active);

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
