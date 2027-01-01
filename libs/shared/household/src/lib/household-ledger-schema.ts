import { currency, expenseItemsFit, merchantRequestsField, merchantsField, period, positiveMinor } from '@nive/finance';
import { z } from 'zod';

import {
  householdAccountIssue,
  householdSharedAccountsSchema,
  householdTransferSchema,
  type HouseholdTransfer,
} from './household-accounts';
import { householdLabelSchema } from './household-access';
import { householdBlockEntryLimit, householdEntryLimit } from './household-capacity';
import {
  householdAccountSchema,
  householdExpenseItems,
  householdGroupSchema,
  plannedPurchasesSchema,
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
  accountId: z.uuid().optional(),
  merchantId: z.uuid().optional(),
});
export const householdExpenseSchema = householdExpenseFields
  .refine(expenseItemsFit, {
    path: ['items'],
    message: 'Household expense items cannot exceed the expense amount',
  })
  .refine(({ account, accountId }) => !account || !accountId, {
    message: 'An expense can use only one Household account',
  });
export const householdContributionSchema = entrySchema.extend({
  memberId: z.uuid(),
  accountId: z.uuid().optional(),
  note: z.string().trim().max(140).optional(),
});
export const dayOfMonthSchema = z.number().int().min(1).max(28);

export const householdRecurringExpenseSchema = z.strictObject({
  id: z.uuid(),
  description: descriptionSchema,
  payerId: z.uuid(),
  amountMinor: positiveMinor,
  dayOfMonth: dayOfMonthSchema,
  active: z.boolean(),
  accountId: z.uuid().optional(),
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
  accounts: householdSharedAccountsSchema.optional(),
  merchants: merchantsField,
  merchantRequests: merchantRequestsField,
});

function householdReferences<
  T extends Pick<
    HouseholdLedgerFields,
    'members' | 'recurring' | 'plannedPurchases' | 'accounts' | 'merchants' | 'merchantRequests'
  > & {
    expenses: HouseholdExpense[];
    contributions: HouseholdContribution[];
    transfers?: HouseholdTransfer[];
  },
>(schema: z.ZodType<T>) {
  return schema
    .superRefine((ledger, context) => {
      const issue = householdAccountIssue(ledger);

      if (issue) {
        context.addIssue({ code: 'custom', message: issue });
      }
    })
    .refine(({ merchants, merchantRequests, expenses }) => {
      if (merchantRequests && !merchants) {
        return false;
      }

      const ids = new Set(merchants?.map(({ id }) => id));

      return expenses.every(({ merchantId }) => !merchantId || ids.has(merchantId));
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
  accounts: accountsField,
  ...header
} = householdLedgerFields.shape;

export const householdLedgerSchema = householdReferences(
  z
    .strictObject({
      version: z.literal(2),
      ...header,
      expenses: z.array(householdExpenseSchema).max(householdEntryLimit).refine(uniqueIds),
      contributions: z.array(householdContributionSchema).max(householdEntryLimit).refine(uniqueIds),
      recurring: recurringField,
      inviteLabels: inviteLabelsField,
      retiredLabels: retiredLabelsField,
      plannedPurchases: plannedPurchasesField,
      accounts: accountsField,
      transfers: z.array(householdTransferSchema).min(1).max(householdEntryLimit).optional(),
    })
    .refine(({ expenses, contributions, transfers = [] }) => {
      const entryIds = new Set([...expenses, ...contributions].map(({ id }) => id));

      return (
        contributions.length + transfers.length <= householdEntryLimit &&
        uniqueIds(transfers) &&
        transfers.every(({ id }) => !entryIds.has(id))
      );
    }),
);

export const indexedHouseholdLedgerVersion = 3;

export const assembledHouseholdLedgerSchema = householdReferences(
  householdLedgerFields
    .extend({
      version: z.literal(indexedHouseholdLedgerVersion),
      expenses: z.array(householdExpenseSchema).max(householdBlockEntryLimit),
      contributions: z.array(householdContributionSchema).max(householdBlockEntryLimit),
      transfers: z.array(householdTransferSchema).min(1).max(householdBlockEntryLimit).optional(),
    })
    .refine(
      ({ expenses, contributions, transfers = [] }) =>
        expenses.length + contributions.length + transfers.length <= householdBlockEntryLimit &&
        uniqueIds([...expenses, ...contributions, ...transfers]),
    ),
);

export type HouseholdLedger = z.infer<typeof householdLedgerSchema> | z.infer<typeof assembledHouseholdLedgerSchema>;

export type HouseholdExpense = z.infer<typeof householdExpenseSchema>;
export type HouseholdContribution = z.infer<typeof householdContributionSchema>;

export type HouseholdRecurringExpense = z.infer<typeof householdRecurringExpenseSchema>;
