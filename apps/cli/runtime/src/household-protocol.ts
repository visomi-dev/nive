import {
  budgetPeriodSchema,
  currency,
  expenseItemHistoryResult,
  expenseItems,
  itemHistorySelection,
  merchantName,
  shoppingCategoryChoice,
  shoppingCategoryReadFields,
} from '@nive/finance';
import {
  householdAccountSchema,
  householdContributionSchema,
  householdSharedAccountSchema,
  householdTransferFields,
  householdTransferSchema,
  householdEntryLimit,
  householdBlockEntryLimit,
  type HouseholdCapacity,
  householdExpenseFields,
  householdExpenseSchema,
  createPurchaseInput,
  editPurchaseInput,
  maxHouseholdPurchases,
  plannedPurchaseSchema,
  purchaseItemInputSchema,
  recordPurchaseInput,
  repeatPurchaseInput,
  householdMonthSchema,
  householdRoleSchema,
  householdRecurringExpenseSchema,
} from '@nive/household';
import { z } from 'zod';

import { householdInviteReply } from './household-invite-protocol';
import { spendingMonthSelection, spendingReportSchema } from './spending-report';
import { householdShoppingComparisonSelection, shoppingComparisonData } from './shopping-comparison-report';

const expense = householdExpenseFields.omit({ voided: true, recurringId: true });
const contribution = householdContributionSchema.omit({ voided: true });
const transfer = householdTransferFields.omit({ voided: true });
const account = householdSharedAccountSchema.omit({ archived: true });
const addAccount = account.extend({
  openingMinor: householdSharedAccountSchema.shape.openingMinor.default('0'),
  openingDate: householdSharedAccountSchema.shape.openingDate.optional(),
});
const recurring = householdRecurringExpenseSchema.omit({ active: true });
const item = plannedPurchaseSchema.shape.items.element.omit({ id: true, done: true });
const hasChanges = (values: Record<string, unknown>) => Object.values(values).some((value) => value !== undefined);

export const householdOperations = {
  'add-account': z.strictObject({ kind: z.literal('add-account'), value: addAccount }),
  'edit-account': z.strictObject({
    kind: z.literal('edit-account'),
    id: z.uuid(),
    changes: account.omit({ id: true }).partial().refine(hasChanges),
  }),
  'archive-account': z.strictObject({ kind: z.literal('archive-account'), id: z.uuid() }),
  'add-expense': z.strictObject({ kind: z.literal('add-expense'), value: expense }),
  'edit-expense': z.strictObject({
    kind: z.literal('edit-expense'),
    id: z.uuid(),
    changes: expense
      .omit({ id: true })
      .extend({
        group: expense.shape.group.unwrap().nullable(),
        items: expenseItems.nullable(),
        merchantId: z.uuid().nullable(),
        account: expense.shape.account.unwrap().nullable(),
        accountId: z.uuid().nullable(),
      })
      .partial(),
  }),
  'void-expense': z.strictObject({ kind: z.literal('void-expense'), id: z.uuid() }),
  'add-contribution': z.strictObject({ kind: z.literal('add-contribution'), value: contribution }),
  'edit-contribution': z.strictObject({
    kind: z.literal('edit-contribution'),
    id: z.uuid(),
    changes: contribution.omit({ id: true }).extend({ accountId: z.uuid().nullable() }).partial(),
  }),
  'void-contribution': z.strictObject({ kind: z.literal('void-contribution'), id: z.uuid() }),
  'add-transfer': z.strictObject({ kind: z.literal('add-transfer'), value: transfer }),
  'edit-transfer': z.strictObject({
    kind: z.literal('edit-transfer'),
    id: z.uuid(),
    changes: transfer.omit({ id: true }).partial(),
  }),
  'void-transfer': z.strictObject({ kind: z.literal('void-transfer'), id: z.uuid() }),
  'create-purchase': z.strictObject({ kind: z.literal('create-purchase'), value: createPurchaseInput }),
  'edit-purchase': z.strictObject({ kind: z.literal('edit-purchase'), id: z.uuid(), changes: editPurchaseInput }),
  'archive-purchase': z.strictObject({ kind: z.literal('archive-purchase'), id: z.uuid(), archived: z.boolean() }),
  'add-purchase-item': z.strictObject({
    kind: z.literal('add-purchase-item'),
    id: z.uuid(),
    item: purchaseItemInputSchema,
  }),
  'edit-purchase-item': z.strictObject({
    kind: z.literal('edit-purchase-item'),
    id: z.uuid(),
    itemId: z.uuid(),
    changes: item
      .extend({
        category: shoppingCategoryChoice.optional(),
        unit: item.shape.unit.unwrap().nullable(),
        unitPriceMinor: item.shape.unitPriceMinor.unwrap().nullable(),
      })
      .partial()
      .refine(hasChanges),
  }),
  'remove-purchase-item': z.strictObject({ kind: z.literal('remove-purchase-item'), id: z.uuid(), itemId: z.uuid() }),
  'tick-purchase-item': z.strictObject({
    kind: z.literal('tick-purchase-item'),
    id: z.uuid(),
    itemId: z.uuid(),
    done: z.boolean(),
  }),
  'repeat-purchase': repeatPurchaseInput.extend({ kind: z.literal('repeat-purchase') }),
  'record-purchase': recordPurchaseInput.extend({ kind: z.literal('record-purchase') }),
  'delete-purchase': z.strictObject({ kind: z.literal('delete-purchase'), id: z.uuid() }),
  'add-recurring': z.strictObject({ kind: z.literal('add-recurring'), value: recurring }),
  'edit-recurring': z.strictObject({
    kind: z.literal('edit-recurring'),
    id: z.uuid(),
    changes: recurring.omit({ id: true }).extend({ accountId: z.uuid().nullable() }).partial().refine(hasChanges),
  }),
  'pause-recurring': z.strictObject({ kind: z.literal('pause-recurring'), id: z.uuid() }),
  'resume-recurring': z.strictObject({ kind: z.literal('resume-recurring'), id: z.uuid() }),
  'post-recurring': z.strictObject({
    kind: z.literal('post-recurring'),
    recurringId: z.uuid(),
    month: householdMonthSchema,
    expenseId: z.uuid(),
  }),
};

const householdOperation = z.discriminatedUnion('kind', [
  householdOperations['add-account'],
  householdOperations['edit-account'],
  householdOperations['archive-account'],
  householdOperations['add-expense'],
  householdOperations['edit-expense'],
  householdOperations['void-expense'],
  householdOperations['add-contribution'],
  householdOperations['edit-contribution'],
  householdOperations['void-contribution'],
  householdOperations['add-transfer'],
  householdOperations['edit-transfer'],
  householdOperations['void-transfer'],
  householdOperations['add-recurring'],
  householdOperations['edit-recurring'],
  householdOperations['pause-recurring'],
  householdOperations['resume-recurring'],
  householdOperations['post-recurring'],
  householdOperations['create-purchase'],
  householdOperations['edit-purchase'],
  householdOperations['archive-purchase'],
  householdOperations['add-purchase-item'],
  householdOperations['edit-purchase-item'],
  householdOperations['remove-purchase-item'],
  householdOperations['tick-purchase-item'],
  householdOperations['repeat-purchase'],
  householdOperations['record-purchase'],
  householdOperations['delete-purchase'],
]);

export const householdPurchaseBatch = z.array(createPurchaseInput).min(1).max(maxHouseholdPurchases);
export const householdBatch = z.array(householdOperation).min(2).max(20);

export const householdImportByteLimit = 16 * 1024 * 1024;
export const householdImportIssueLimit = 10;
const householdScopeId = z.uuid().transform((id) => id.toLowerCase());

export const householdImportRow = z.discriminatedUnion('kind', [
  householdOperations['add-expense'].extend({ currency, value: expense.omit({ accountId: true }) }),
  householdOperations['add-contribution'].extend({ currency, value: contribution.omit({ accountId: true }) }),
]);
export const householdImportFile = z.strictObject({
  scopeId: householdScopeId,
  rows: z.array(z.unknown()).min(1).max(householdBlockEntryLimit),
});
export const importHouseholdCommand = householdImportFile.extend({
  kind: z.literal('household-import'),
  rows: z.array(householdImportRow).min(1).max(householdBlockEntryLimit),
});
export const householdImportFailure = z.strictObject({
  error: z.literal('household_import_rows'),
  issues: z
    .array(
      z.strictObject({
        row: z.int().min(1).max(householdBlockEntryLimit),
        reason: z.enum(['invalid_row', 'currency_mismatch', 'participant_unavailable', 'entry_conflict']),
      }),
    )
    .min(1)
    .max(householdImportIssueLimit),
});
export type HouseholdImportRow = z.infer<typeof householdImportRow>;
export type HouseholdImportIssue = z.infer<typeof householdImportFailure>['issues'][number];

export class HouseholdImportRowsError extends Error {
  constructor(readonly issues: HouseholdImportIssue[]) {
    super('household_import_rows');
  }
}

export const householdQuery = z.discriminatedUnion('query', [
  itemHistorySelection.extend({ query: z.literal('item-history') }),
  z.strictObject({ query: z.literal('month'), month: householdMonthSchema.optional() }),
  spendingMonthSelection.extend({ query: z.literal('spending') }),
  householdShoppingComparisonSelection.extend({ query: z.literal('shopping-comparison') }),
  z.strictObject({ query: z.literal('months') }),
  z.strictObject({ query: z.literal('members') }),
  z.strictObject({ query: z.literal('recurring-list') }),
  z.strictObject({ query: z.literal('accounts') }),
  z.strictObject({ query: z.literal('purchase-plan'), date: z.iso.date().optional() }),
  z.strictObject({ query: z.literal('to-pay'), date: z.iso.date().optional() }),
  z.strictObject({ query: z.literal('recurring-due'), month: householdMonthSchema.optional() }),
]);
export const readHouseholdCommand = z.strictObject({ kind: z.literal('household-read'), read: householdQuery });
export const writeHouseholdCommand = z.strictObject({
  kind: z.literal('household-write'),
  requireApproval: z.literal(true).optional(),
  operations: z
    .array(householdOperation)
    .min(1)
    .max(maxHouseholdPurchases)
    .refine((operations) => operations.length <= 20 || operations.every(({ kind }) => kind === 'create-purchase')),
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
const planMinor = z.string().regex(/^(0|-?[1-9][0-9]*)$/);
const estimateSummary = { estimateMinor: planMinor, leftMinor: planMinor };
const paymentDetails = z.strictObject({ id: z.uuid(), name: z.string(), date: z.iso.date() });
const toPayGroup = z.strictObject({
  period: budgetPeriodSchema.extend({ kind: z.literal('biweekly') }),
  items: z.array(
    z.discriminatedUnion('kind', [
      paymentDetails.extend({ kind: z.literal('purchase'), amountMinor: planMinor.optional() }),
      paymentDetails.extend({ kind: z.literal('recurring'), month: householdMonthSchema, amountMinor: planMinor }),
    ]),
  ),
  totalMinor: planMinor,
  withoutAmount: z.int().nonnegative(),
});

export const householdReadData = z.union([
  shoppingComparisonData,
  spendingReportSchema,
  z.strictObject({
    currency,
    months: z.array(
      z.strictObject({ month: householdMonthSchema, spentMinor: planMinor, contributedMinor: planMinor }),
    ),
  }),
  z.strictObject({
    members: z.array(
      z.strictObject({ id: z.uuid(), name: z.string(), role: householdRoleSchema.nullable(), self: z.boolean() }),
    ),
  }),
  z.strictObject({ currency, accounts: z.array(householdSharedAccountSchema.extend({ balanceMinor: planMinor })) }),
  z.strictObject({ currency, itemHistory: expenseItemHistoryResult.nullable() }),
  z.strictObject({ currency, current: toPayGroup, next: toPayGroup }),
  z.strictObject({
    currency,
    period: z.strictObject({ kind: z.literal('biweekly'), start: z.iso.date(), end: z.iso.date() }),
    ...estimateSummary,
    groups: z.array(z.strictObject({ group: z.string().optional(), ...estimateSummary })),
    purchases: z.array(
      plannedPurchaseSchema.extend({
        items: z.array(plannedPurchaseSchema.shape.items.element.extend(shoppingCategoryReadFields)),
        estimateMinor: planMinor.optional(),
        actualMinor: planMinor.optional(),
        differenceMinor: planMinor.optional(),
      }),
    ),
  }),
  z.strictObject({
    month: householdMonthSchema,
    currency,
    totals: z.strictObject({
      spentMinor: z.string(),
      contributedMinor: z.string(),
      accounts: z.array(z.strictObject({ id: z.uuid(), name: z.string(), paidMinor: planMinor })).optional(),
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
    transfers: z.array(householdTransferSchema).optional(),
    capacity: capacity.optional(),
  }),
  z.strictObject({
    month: householdMonthSchema.optional(),
    currency,
    recurring: z.array(householdRecurringExpenseSchema.extend({ date: z.iso.date().optional() })),
  }),
]);
export const householdReply = z.union([
  householdInviteReply,
  z.strictObject({ status: z.literal('ok'), data: householdReadData }),
  z.strictObject({
    status: z.literal('imported'),
    data: z.strictObject({
      added: z.int().min(0).max(householdBlockEntryLimit),
      skipped: z.int().min(0).max(householdBlockEntryLimit),
      capacity: capacity.optional(),
    }),
  }),
  z.strictObject({
    status: z.literal('applied'),
    data: z.strictObject({ entryIds: z.array(z.uuid()), capacity: capacity.optional() }),
  }),
]);
export const householdReview = z.strictObject({
  scopeId: z.uuid(),
  revision: z.int().nonnegative(),
  personal: z.strictObject({ scopeId: z.uuid(), revision: z.int().nonnegative() }).optional(),
  summaryLines: z.array(z.string()).optional(),
  requireDetails: z.literal(true).optional(),
  lines: z.array(z.string()),
});
export const householdScopeSelection = z.strictObject({
  scopeId: householdScopeId.optional(),
});

export const householdShareInput = householdScopeSelection
  .extend({
    movementIds: z
      .array(z.uuid())
      .min(1)
      .max(householdBlockEntryLimit)
      .refine((ids) => new Set(ids).size === ids.length),
    kind: z.enum(['expense', 'contribution']),
    account: householdAccountSchema.optional(),
    accountId: z.uuid().optional(),
    merchant: z.union([z.strictObject({ merchantId: z.uuid() }), z.strictObject({ name: merchantName })]).optional(),
  })
  .refine(({ kind, merchant }) => kind === 'expense' || !merchant, { path: ['merchant'] })
  .refine(({ kind, accountId }) => kind === 'contribution' || accountId === undefined, { path: ['accountId'] })
  .refine(({ kind, account: label }) => kind === 'expense' || label === undefined, { path: ['account'] });

export type HouseholdShareInput = z.infer<typeof householdShareInput>;

export const shareHouseholdCommand = z.strictObject({
  kind: z.literal('share-household'),
  share: householdShareInput,
});

export type HouseholdQuery = z.infer<typeof householdQuery>;
export type HouseholdOperation = z.input<typeof householdOperation>;
export type HouseholdReview = z.infer<typeof householdReview>;

export const householdAssistantUpgrade = 'Update your connected AI assistants before saving.';
