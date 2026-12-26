import { currency } from '@nive/finance';
import {
  householdContributionSchema,
  householdEntryLimit,
  householdBlockEntryLimit,
  type HouseholdCapacity,
  householdExpenseSchema,
  householdMonthSchema,
  householdRecurringExpenseSchema,
} from '@nive/household';
import { z } from 'zod';

const expense = householdExpenseSchema.omit({ voided: true, recurringId: true });
const contribution = householdContributionSchema.omit({ voided: true });

export const householdOperations = {
  'add-expense': z.strictObject({ kind: z.literal('add-expense'), value: expense }),
  'edit-expense': z.strictObject({
    kind: z.literal('edit-expense'),
    id: z.uuid(),
    changes: expense.omit({ id: true }).partial(),
  }),
  'void-expense': z.strictObject({ kind: z.literal('void-expense'), id: z.uuid() }),
  'add-contribution': z.strictObject({ kind: z.literal('add-contribution'), value: contribution }),
  'edit-contribution': z.strictObject({
    kind: z.literal('edit-contribution'),
    id: z.uuid(),
    changes: contribution.omit({ id: true }).partial(),
  }),
  'void-contribution': z.strictObject({ kind: z.literal('void-contribution'), id: z.uuid() }),
  'post-recurring': z.strictObject({
    kind: z.literal('post-recurring'),
    recurringId: z.uuid(),
    month: householdMonthSchema,
    expenseId: z.uuid(),
  }),
};

const householdOperation = z.discriminatedUnion('kind', [
  householdOperations['add-expense'],
  householdOperations['edit-expense'],
  householdOperations['void-expense'],
  householdOperations['add-contribution'],
  householdOperations['edit-contribution'],
  householdOperations['void-contribution'],
  householdOperations['post-recurring'],
]);

export const householdBatch = z.array(householdOperation).min(2).max(20);

export const householdQuery = z.discriminatedUnion('query', [
  z.strictObject({ query: z.literal('month'), month: householdMonthSchema.optional() }),
  z.strictObject({ query: z.literal('recurring-list') }),
  z.strictObject({ query: z.literal('recurring-due'), month: householdMonthSchema.optional() }),
]);
export const readHouseholdCommand = z.strictObject({ kind: z.literal('household-read'), read: householdQuery });
export const writeHouseholdCommand = z.strictObject({
  kind: z.literal('household-write'),
  requireApproval: z.literal(true).optional(),
  operations: z.array(householdOperation).min(1).max(20),
});
const householdCapacity = z.union([
  z.strictObject({
    kind: z.enum(['expense', 'contribution']),
    used: z.int().min(0).max(householdEntryLimit),
    limit: z.literal(householdEntryLimit),
    remaining: z.int().min(0).max(householdEntryLimit),
  }),
  z.strictObject({
    kind: z.literal('combined'),
    used: z.int().min(0).max(householdBlockEntryLimit),
    limit: z.literal(householdBlockEntryLimit),
    remaining: z.int().min(0).max(householdBlockEntryLimit),
  }),
]) satisfies z.ZodType<HouseholdCapacity>;
const capacity = z.array(householdCapacity).min(1).max(2);

export const householdCapacityFailure = z.strictObject({
  error: z.enum(['household_capacity_full', 'household_batch_capacity']),
  capacity,
});
export const householdReadData = z.union([
  z.strictObject({
    month: householdMonthSchema,
    currency,
    totals: z.strictObject({
      spentMinor: z.string(),
      contributedMinor: z.string(),
      members: z.array(
        z.strictObject({
          id: z.uuid(),
          name: z.string(),
          active: z.boolean(),
          paidMinor: z.string(),
          contributedMinor: z.string(),
        }),
      ),
    }),
    expenses: z.array(householdExpenseSchema),
    contributions: z.array(householdContributionSchema),
    capacity: capacity.optional(),
  }),
  z.strictObject({
    month: householdMonthSchema.optional(),
    currency,
    recurring: z.array(householdRecurringExpenseSchema.extend({ date: z.iso.date().optional() })),
  }),
]);
export const householdReply = z.union([
  z.strictObject({ status: z.literal('ok'), data: householdReadData }),
  z.strictObject({
    status: z.literal('applied'),
    data: z.strictObject({ entryIds: z.array(z.uuid()), capacity: capacity.optional() }),
  }),
]);
export const householdReview = z.strictObject({
  scopeId: z.uuid(),
  revision: z.number().int().positive(),
  lines: z.array(z.string()),
});
export const householdScopeSelection = z.strictObject({
  scopeId: z
    .uuid()
    .transform((id) => id.toLowerCase())
    .optional(),
});

export type HouseholdQuery = z.infer<typeof householdQuery>;
export type HouseholdOperation = z.infer<typeof householdOperation>;
export type HouseholdReview = z.infer<typeof householdReview>;
