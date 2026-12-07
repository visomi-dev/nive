import { currency, positiveMinor, type Currency } from '@nive/finance';
import { z } from 'zod';

const memberSchema = z.strictObject({ id: z.uuid(), name: z.string().trim().min(1).max(80) });
const entrySchema = z.strictObject({
  id: z.uuid(),
  date: z.iso.date(),
  amountMinor: positiveMinor,
  voided: z.boolean().optional(),
});

const expense = entrySchema.extend({ payerId: z.uuid(), description: z.string().trim().min(1).max(140) });
const contribution = entrySchema.extend({ memberId: z.uuid(), note: z.string().trim().max(140).optional() });
const monthSchema = z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/);

function uniqueIds(records: { id: string }[]): boolean {
  return new Set(records.map(({ id }) => id)).size === records.length;
}

export const householdLedgerSchema = z
  .strictObject({
    version: z.literal(1),
    currency,
    // Up to 800 distinct historical payers/contributors plus the currently enrolled household.
    members: z.array(memberSchema).min(1).max(865).refine(uniqueIds),
    expenses: z.array(expense).max(400).refine(uniqueIds),
    contributions: z.array(contribution).max(400).refine(uniqueIds),
  })
  .refine(
    ({ members, expenses, contributions }) => {
      const ids = new Set(members.map(({ id }) => id));

      return (
        expenses.every(({ payerId }) => ids.has(payerId)) && contributions.every(({ memberId }) => ids.has(memberId))
      );
    },
    { message: 'Household entries must refer to members of the ledger' },
  );

export type HouseholdLedger = z.infer<typeof householdLedgerSchema>;
export type HouseholdExpense = z.infer<typeof expense>;
export type HouseholdContribution = z.infer<typeof contribution>;

export function createHouseholdLedger(code: Currency, owner: z.infer<typeof memberSchema>): HouseholdLedger {
  return householdLedgerSchema.parse({ version: 1, currency: code, members: [owner], expenses: [], contributions: [] });
}

export type HouseholdChange =
  | { kind: 'add-expense' | 'edit-expense'; value: Omit<HouseholdExpense, 'voided'> }
  | { kind: 'add-contribution' | 'edit-contribution'; value: Omit<HouseholdContribution, 'voided'> }
  | { kind: 'void-expense' | 'void-contribution'; id: string }
  | { kind: 'rename-member'; id: string; name: string };

function updateEntry<Entry extends { id: string; voided?: boolean }>(
  entries: Entry[],
  id: string,
  update: (entry: Entry) => Entry,
): Entry[] {
  const current = entries.find((item) => item.id === id);

  if (!current || current.voided) {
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
        expenses: updateEntry(ledger.expenses, change.value.id, () => change.value),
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
  }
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
